import {
  type ChatToolPayload,
  type ExtendedHumanInterventionConfig,
  type HumanInterventionConfig,
  type HumanInterventionPolicy,
} from '@lobechat/types';

import { createDefaultGlobalAudits, DEFAULT_SECURITY_BLACKLIST } from '../audit';
import { InterventionChecker } from '../core';
import {
  type Agent,
  type AgentInstruction,
  type AgentInstructionCompressContext,
  type AgentRuntimeContext,
  type AgentState,
  type GeneralAgentCallingToolInstructionPayload,
  type GeneralAgentCallLLMInstructionPayload,
  type GeneralAgentCallLLMResultPayload,
  type GeneralAgentCallToolResultPayload,
  type GeneralAgentCallToolsBatchInstructionPayload,
  type GeneralAgentCompressionResultPayload,
  type GeneralAgentConfig,
  type HumanAbortPayload,
  type TaskResultPayload,
  type TasksBatchResultPayload,
} from '../types';
import { findActiveTurnStartIndex, hasCompressibleHistory } from '../utils/activeTurn';
import { calculateMessageTokens, estimateTokens, shouldCompress } from '../utils/tokenCounter';
import { isToolErrorCircuitBreakerTripped } from '../utils/toolErrorCircuitBreaker';

// Leave 35% of the model window after the first compression so a small
// follow-up does not immediately trigger another summarization pass.
const DEFAULT_RECOMPRESSION_THRESHOLD_RATIO = 0.65;

// Stop retrying auto-compression within the same operation after 2 consecutive
// failures so a broken/unavailable summarizer never loops on every tool step.
const MAX_CONSECUTIVE_COMPRESSION_FAILURES = 2;

// Fallback ratio for mid-turn emergency compression when only physicalWindowToken is configured.
const DEFAULT_MID_TURN_THRESHOLD_RATIO = 0.85;

// For price-cliff mid-turn compression well below the model's physical window, require
// enough compressible prior history to justify breaking warm prompt cache.
const MID_TURN_MIN_COMPRESSIBLE_SHARE = 0.25;
const MID_TURN_MIN_COMPRESSIBLE_TOKENS = 20_000;
const MID_TURN_PHYSICAL_SAFETY_RATIO = 0.85;

/**
 * ChatAgent - The "Brain" of the chat agent
 *
 * This agent implements a simple but powerful decision loop:
 * 1. user_input → call_llm (with optional RAG/Search preprocessing)
 * 2. llm_result → check for tool_calls and intervention requirements
 *    - Tools not requiring intervention → call_tools_batch (execute immediately)
 *    - Tools requiring intervention → request_human_approve (wait for approval)
 *    - Mixed (both types) → [call_tools_batch, request_human_approve] (execute safe ones first, then request approval)
 *    - No tool_calls → finish
 * 3. tools_batch_result → call_llm (process tool results)
 *
 */
export class GeneralChatAgent implements Agent {
  private config: GeneralAgentConfig;

  constructor(config: GeneralAgentConfig) {
    this.config = config;
  }

  /**
   * Get intervention configuration for a specific tool call
   */
  private getToolInterventionConfig(
    toolCalling: ChatToolPayload,
    state: AgentState,
  ): ExtendedHumanInterventionConfig | undefined {
    const { identifier, apiName } = toolCalling;
    const manifest = state.toolManifestMap[identifier];

    if (!manifest) return undefined;

    // Find the specific API in the manifest
    const api = manifest.api?.find((a: any) => a.name === apiName);

    // API-level config takes precedence over tool-level config
    return api?.humanIntervention ?? manifest.humanIntervention;
  }

  private isDynamicInterventionConfig(
    config: ExtendedHumanInterventionConfig | undefined,
  ): config is {
    dynamic: { default?: HumanInterventionPolicy; policy?: HumanInterventionPolicy; type: string };
  } {
    return !!config && typeof config === 'object' && !Array.isArray(config) && 'dynamic' in config;
  }

  private matchesAlwaysPolicy(
    config: HumanInterventionConfig | undefined,
    toolArgs: Record<string, any>,
  ): boolean {
    if (!config) return false;
    if (config === 'always') return true;
    if (!Array.isArray(config)) return false;

    return config.some((rule) => {
      if (rule.policy !== 'always') return false;
      if (!rule.match) return true;

      return Object.entries(rule.match).every(([paramName, matcher]) => {
        const paramValue = toolArgs[paramName];
        if (paramValue === undefined) return false;

        if (typeof matcher === 'string') {
          return String(paramValue).includes(matcher) || matcher.includes('*');
        }

        return true;
      });
    });
  }

  private resolveDynamicPolicy(
    config: ExtendedHumanInterventionConfig | undefined,
    toolArgs: Record<string, any>,
    metadata?: Record<string, any>,
  ): Promise<HumanInterventionPolicy | undefined> {
    if (!this.isDynamicInterventionConfig(config)) {
      return Promise.resolve(undefined);
    }

    const { dynamic } = config;
    const resolver = this.config.dynamicInterventionAudits?.[dynamic.type];

    if (!resolver) return Promise.resolve(dynamic.default ?? 'never');

    return Promise.resolve(resolver(toolArgs, metadata)).then((shouldIntervene) =>
      shouldIntervene ? (dynamic.policy ?? 'always') : (dynamic.default ?? 'never'),
    );
  }

  /**
   * Check if tool calls need human intervention
   * Combines user's global config with tool's own config
   * Returns [toolsNeedingIntervention, toolsToExecute]
   */
  private async checkInterventionNeeded(
    toolsCalling: ChatToolPayload[],
    state: AgentState,
  ): Promise<[ChatToolPayload[], ChatToolPayload[]]> {
    const toolsNeedingIntervention: ChatToolPayload[] = [];
    const toolsToExecute: ChatToolPayload[] = [];

    // Get security blacklist for resolver metadata
    const securityBlacklist = state.securityBlacklist ?? DEFAULT_SECURITY_BLACKLIST;

    // Build resolver metadata: merge state.metadata with security blacklist
    const resolverMetadata = { ...state.metadata, securityBlacklist };

    // Get user config (default to 'manual' mode)
    const userConfig = state.userInterventionConfig || { approvalMode: 'manual' };
    const { approvalMode, allowList = [] } = userConfig;

    // Global audits: default to security blacklist audit if not provided
    const globalResolvers = this.config.globalInterventionAudits ?? createDefaultGlobalAudits();

    for (const toolCalling of toolsCalling) {
      const { identifier, apiName } = toolCalling;
      const toolKey = `${identifier}/${apiName}`;

      // Parse arguments for intervention checking
      let toolArgs: Record<string, any> = {};
      try {
        toolArgs = JSON.parse(toolCalling.arguments || '{}');
      } catch {
        // Invalid JSON, treat as empty args
      }

      // Phase 1: Run global resolvers (e.g., security blacklist)
      let globalBlocked = false;
      let globalPolicy: HumanInterventionPolicy = 'always';

      for (const globalResolver of globalResolvers) {
        if (await globalResolver.resolver(toolArgs, resolverMetadata)) {
          globalBlocked = true;
          globalPolicy = globalResolver.policy ?? 'always';
          break;
        }
      }

      // Phase 2: Headless mode - fully automated for async tasks
      if (approvalMode === 'headless') {
        if (globalBlocked && globalPolicy === 'always') {
          // Skip 'always' blocked tools entirely (don't execute, don't wait for approval)
          continue;
        }
        // All other tools execute directly (including overridable global blocks)
        toolsToExecute.push(toolCalling);
        continue;
      }

      // For non-headless modes: 'always' global block requires intervention unconditionally
      if (globalBlocked && globalPolicy === 'always') {
        toolsNeedingIntervention.push(toolCalling);
        continue;
      }

      // Phase 2.5: Get manifest for later use
      const manifest = state.toolManifestMap?.[identifier];

      // Phase 3: Per-tool dynamic resolver
      const config = this.getToolInterventionConfig(toolCalling, state);
      const isDynamicConfig = this.isDynamicInterventionConfig(config);
      const dynamicPolicy = await this.resolveDynamicPolicy(config, toolArgs, state.metadata);
      const staticConfig = isDynamicConfig
        ? undefined
        : (config as HumanInterventionConfig | undefined);

      if (dynamicPolicy !== undefined) {
        if (dynamicPolicy === 'never') {
          toolsToExecute.push(toolCalling);
        } else {
          toolsNeedingIntervention.push(toolCalling);
        }
        continue;
      }

      // Phase 3.5: Handle overridable global block (policy !== 'always')
      if (globalBlocked && globalPolicy !== 'always') {
        toolsNeedingIntervention.push(toolCalling);
        continue;
      }

      // Phase 4: Check 'always' policy - overrides auto-run mode
      if (this.matchesAlwaysPolicy(staticConfig, toolArgs)) {
        toolsNeedingIntervention.push(toolCalling);
        continue;
      }

      // Phase 5: User config is 'auto-run', all tools execute directly
      if (approvalMode === 'auto-run') {
        toolsToExecute.push(toolCalling);
        continue;
      }

      // Phase 5.5: Unknown tool guard — require intervention for tools not in manifest
      // Only applies to manual/allow-list modes; auto-run users accept the risk
      if (!manifest) {
        console.warn(
          `[InterventionGuard] Unknown tool "${identifier}/${apiName}" not found in toolManifestMap (keys: ${Object.keys(state.toolManifestMap ?? {}).join(', ')}), requiring intervention`,
        );
        toolsNeedingIntervention.push(toolCalling);
        continue;
      }

      // Phase 6: User config is 'allow-list', check if tool is in whitelist
      if (approvalMode === 'allow-list') {
        if (allowList.includes(toolKey)) {
          toolsToExecute.push(toolCalling);
        } else {
          toolsNeedingIntervention.push(toolCalling);
        }
        continue;
      }

      // Phase 7: User config is 'manual' (default), use tool's own config
      const policy = InterventionChecker.shouldIntervene({
        config: staticConfig,
        securityBlacklist,
        toolArgs,
      });

      if (policy === 'never') {
        toolsToExecute.push(toolCalling);
      } else {
        toolsNeedingIntervention.push(toolCalling);
      }
    }

    return [toolsNeedingIntervention, toolsToExecute];
  }

  /**
   * Extract abort information from current context and state
   * Returns the necessary data to handle abort scenario
   */
  private extractAbortInfo(context: AgentRuntimeContext, state: AgentState) {
    let hasToolsCalling = false;
    let toolsCalling: ChatToolPayload[] = [];
    let parentMessageId = '';

    // Extract abort info based on current phase
    switch (context.phase) {
      case 'llm_result': {
        const payload = context.payload as GeneralAgentCallLLMResultPayload;
        hasToolsCalling = payload.hasToolsCalling || false;
        toolsCalling = payload.toolsCalling || [];
        parentMessageId = payload.parentMessageId;
        break;
      }
      case 'human_abort': {
        // When user cancels during LLM streaming, we enter human_abort phase
        // The payload contains tool calls info if LLM had started returning them
        const payload = context.payload as any;
        hasToolsCalling = payload.hasToolsCalling || false;
        toolsCalling = payload.toolsCalling || [];
        parentMessageId = payload.parentMessageId;
        break;
      }
      case 'tool_result':
      case 'tools_batch_result': {
        const payload = context.payload as GeneralAgentCallToolResultPayload;
        parentMessageId = payload.parentMessageId;
        // Check if there are pending tool messages
        const pendingToolMessages = state.messages.filter(
          (m: any) => m.role === 'tool' && m.pluginIntervention?.status === 'pending',
        );
        if (pendingToolMessages.length > 0) {
          hasToolsCalling = true;
          toolsCalling = pendingToolMessages.map((m: any) => m.plugin).filter(Boolean);
        }
        break;
      }
    }

    return { hasToolsCalling, parentMessageId, toolsCalling };
  }

  /**
   * Find existing compression summary from messages
   * Looks for MessageGroup with type 'compression' and extracts its content
   */
  private findExistingSummary(messages: any[]): string | undefined {
    const compressedGroupSummaries = messages
      .filter(
        (message) =>
          (message.role === 'compressedGroup' || message.messageGroupType === 'compression') &&
          message.content,
      )
      .map((message) => message.content as string);

    if (compressedGroupSummaries.length > 0) return compressedGroupSummaries.join('\n\n');

    for (let index = messages.length - 1; index >= 0; index--) {
      const msg = messages[index];
      if (msg.role === 'system' && msg.metadata?.compressionSummary) {
        return msg.content;
      }
    }
    return undefined;
  }

  /**
   * Use hysteresis after the first compression. A freshly compressed context can
   * sit just below the ordinary threshold; applying the same threshold again
   * makes one small tool result trigger another compression before the model can
   * act on it. Keep the initial threshold conservative, then allow the compressed
   * context to grow to a higher watermark before compressing it again.
   */
  private getCompressionThresholdRatio(messages: any[]): number | undefined {
    const initialRatio = this.config.compressionConfig?.thresholdRatio;
    if (!this.findExistingSummary(messages)) return initialRatio;

    const configuredRecompressionRatio = this.config.compressionConfig?.recompressionThresholdRatio;
    if (configuredRecompressionRatio !== undefined) return configuredRecompressionRatio;

    return Math.max(initialRatio ?? 0, DEFAULT_RECOMPRESSION_THRESHOLD_RATIO);
  }

  private maybeCompress(
    messages: any[],
    state?: AgentState,
    options?: { midTurn?: boolean },
  ): AgentInstructionCompressContext | undefined {
    const compressionConfig = this.config.compressionConfig;
    const compressionEnabled = compressionConfig?.enabled ?? true;
    if (!compressionEnabled) return undefined;
    if (
      (state?.metadata?.compressionConsecutiveFailures ?? 0) >= MAX_CONSECUTIVE_COMPRESSION_FAILURES
    ) {
      return undefined;
    }
    // Require prior history before the active turn (or >= 2 legacy compressedGroups to consolidate)
    // so single-turn prompts and already-compressed active turns never loop on compress_context.
    if (!hasCompressibleHistory(messages)) return undefined;

    const useMidTurnEmergencyThreshold =
      options?.midTurn === true &&
      (compressionConfig?.midTurnWindowToken !== undefined ||
        compressionConfig?.physicalWindowToken !== undefined ||
        compressionConfig?.midTurnThresholdRatio !== undefined);

    const compressionCheck = shouldCompress(
      messages,
      useMidTurnEmergencyThreshold
        ? {
            maxWindowToken:
              compressionConfig?.midTurnWindowToken ??
              compressionConfig?.physicalWindowToken ??
              compressionConfig?.maxWindowToken,
            thresholdRatio:
              compressionConfig?.midTurnThresholdRatio ?? DEFAULT_MID_TURN_THRESHOLD_RATIO,
          }
        : {
            maxWindowToken: compressionConfig?.maxWindowToken,
            thresholdRatio: this.getCompressionThresholdRatio(messages),
          },
    );

    if (!compressionCheck.needsCompression) return undefined;

    // Guard against wasteful mid-turn compression on price-cliff models when we are still safely
    // below the real physical context window and only a small slice of history precedes the active
    // turn. Breaking warm prompt cache for a <25% / <20K reduction costs more in cache rebuild and
    // quality discontinuity than finishing the active turn and compressing cleanly at Step 0.
    if (
      options?.midTurn === true &&
      compressionConfig?.midTurnWindowToken !== undefined &&
      compressionConfig?.physicalWindowToken !== undefined &&
      compressionConfig.midTurnWindowToken < compressionConfig.physicalWindowToken &&
      compressionCheck.currentTokenCount <
        Math.floor(compressionConfig.physicalWindowToken * MID_TURN_PHYSICAL_SAFETY_RATIO)
    ) {
      const activeTurnStart = findActiveTurnStartIndex(messages);
      const priorHistory = activeTurnStart >= 0 ? messages.slice(0, activeTurnStart) : [];
      const priorCompressedGroups = priorHistory.filter((m) => m?.role === 'compressedGroup');
      if (priorCompressedGroups.length < 2) {
        const existingSummaryTokens = priorCompressedGroups.reduce(
          (sum, g) => sum + estimateTokens(g?.content),
          0,
        );
        const compressibleTokens = Math.max(
          0,
          calculateMessageTokens(priorHistory) - existingSummaryTokens,
        );
        const minTokens = Math.min(
          MID_TURN_MIN_COMPRESSIBLE_TOKENS,
          Math.floor(compressionConfig.midTurnWindowToken * 0.2),
        );
        const minShareTokens = Math.floor(
          compressionCheck.currentTokenCount * MID_TURN_MIN_COMPRESSIBLE_SHARE,
        );
        if (compressibleTokens < Math.max(minTokens, minShareTokens)) {
          return undefined;
        }
      }
    }

    return {
      payload: {
        currentTokenCount: compressionCheck.currentTokenCount,
        existingSummary: this.findExistingSummary(messages),
        messages,
      },
      type: 'compress_context',
    };
  }

  /**
   * Proceed to the next LLM call, inserting compression first when needed.
   */
  private toLLMCall(
    payload: GeneralAgentCallLLMInstructionPayload,
    state?: AgentState,
  ): AgentInstruction {
    const compress = this.maybeCompress(payload.messages, state, { midTurn: true });
    if (!compress) return { payload, type: 'call_llm' };

    // Compression must keep the tool-chain parent and any pre-allocated assistant placeholder.
    // Dropping parentMessageId made the next assistant message hang off the first tool-calling
    // turn, and the chat UI never painted the reply. Incident 2026-09-17.
    return {
      payload: {
        ...compress.payload,
        ...(payload.assistantMessageId !== undefined
          ? { assistantMessageId: payload.assistantMessageId }
          : {}),
        parentMessageId: payload.parentMessageId,
      },
      type: 'compress_context',
    };
  }

  /**
   * Handle abort scenario - unified abort handling logic
   */
  private handleAbort(
    context: AgentRuntimeContext,
    state: AgentState,
  ): AgentInstruction | AgentInstruction[] {
    const { hasToolsCalling, parentMessageId, toolsCalling } = this.extractAbortInfo(
      context,
      state,
    );

    // If there are pending tool calls, resolve them
    if (hasToolsCalling && toolsCalling.length > 0) {
      return {
        payload: { parentMessageId, toolsCalling },
        type: 'resolve_aborted_tools',
      };
    }

    // No tools to resolve, directly finish
    return {
      reason: 'user_requested',
      reasonDetail: 'Operation cancelled by user',
      type: 'finish',
    };
  }

  async runner(
    context: AgentRuntimeContext,
    state: AgentState,
  ): Promise<AgentInstruction | AgentInstruction[]> {
    // Unified abort check: if operation is interrupted, handle abort scenario
    // This check is placed before phase handling to ensure consistent abort behavior
    if (state.status === 'interrupted') {
      return this.handleAbort(context, state);
    }

    switch (context.phase) {
      case 'init':
      case 'user_input': {
        const incomingPayload = (context.payload ??
          {}) as Partial<GeneralAgentCallLLMInstructionPayload>;
        const compression = this.maybeCompress(state.messages, state);
        if (compression) {
          return {
            ...compression,
            payload: {
              ...compression.payload,
              ...(incomingPayload.assistantMessageId !== undefined
                ? { assistantMessageId: incomingPayload.assistantMessageId }
                : {}),
              ...(incomingPayload.parentMessageId !== undefined
                ? { parentMessageId: incomingPayload.parentMessageId }
                : {}),
            },
          };
        }

        // User input received, call LLM to generate response
        // At this point, messages may have been preprocessed with RAG/Search
        return {
          payload: {
            ...(context.payload as any),
            messages: state.messages,
          } as GeneralAgentCallLLMInstructionPayload,
          type: 'call_llm',
        };
      }

      case 'llm_result': {
        // Resolve the paid step before tool dispatch or artifact repair.
        const { finishReason } = context.payload as { finishReason?: string };
        if (
          finishReason === 'budget_limit' ||
          finishReason === 'budget_exhausted' ||
          finishReason === 'budget_pending'
        ) {
          return { reason: finishReason, type: 'finish' };
        }

        // LLM response received, check if it contains tool calls
        const {
          codeArtifactRepairError,
          hasToolsCalling,
          htmlArtifactSyntaxError,
          toolsCalling,
          parentMessageId,
        } = context.payload as GeneralAgentCallLLMResultPayload;

        const circuitBreakerTripped = isToolErrorCircuitBreakerTripped(
          state.toolErrorCircuitBreaker,
        );

        if (hasToolsCalling && toolsCalling && toolsCalling.length > 0 && !circuitBreakerTripped) {
          // Check which tools need human intervention
          const [toolsNeedingIntervention, toolsToExecute] = await this.checkInterventionNeeded(
            toolsCalling,
            state,
          );

          const instructions: AgentInstruction[] = [];

          // Execute tools that don't need intervention first
          // These will run immediately before any approval requests
          if (toolsToExecute.length > 0) {
            if (toolsToExecute.length > 1) {
              instructions.push({
                payload: {
                  parentMessageId,
                  toolsCalling: toolsToExecute,
                } as GeneralAgentCallToolsBatchInstructionPayload,
                type: 'call_tools_batch',
              });
            } else {
              instructions.push({
                payload: {
                  parentMessageId,
                  toolCalling: toolsToExecute[0],
                } as GeneralAgentCallingToolInstructionPayload,
                type: 'call_tool',
              });
            }
          }

          // Request approval for tools that need intervention
          // Runtime will execute this after safe tools and pause with status='waiting_for_human'
          if (toolsNeedingIntervention.length > 0) {
            instructions.push({
              pendingToolsCalling: toolsNeedingIntervention,
              reason: 'human_intervention_required',
              type: 'request_human_approve',
            });
          }

          return instructions;
        }

        if ((htmlArtifactSyntaxError || codeArtifactRepairError) && !state.forceFinish) {
          if (context.stepContext?.hasQueuedMessages) {
            return { reason: 'queued_message_interrupt', type: 'finish' };
          }
          return this.toLLMCall(
            {
              assistantMessageId: parentMessageId,
              messages: state.messages,
              model: this.config.modelRuntimeConfig?.model,
              parentMessageId,
              provider: this.config.modelRuntimeConfig?.provider,
              tools: state.tools,
            } as GeneralAgentCallLLMInstructionPayload,
            state,
          );
        }

        // No tool calls, conversation is complete
        return {
          reason: circuitBreakerTripped
            ? 'tool_error_limit'
            : state.forceFinish
              ? 'max_steps_completed'
              : 'completed',
          reasonDetail: circuitBreakerTripped
            ? `Force finish: tool "${state.toolErrorCircuitBreaker?.toolKey ?? 'unknown'}" failed ${state.toolErrorCircuitBreaker?.consecutiveErrors ?? 0} consecutive times`
            : state.forceFinish
              ? 'Force finish: LLM produced final text response after max steps'
              : 'LLM response completed without tool calls',
          type: 'finish',
        };
      }

      case 'tool_result': {
        const { data, parentMessageId, stop } =
          context.payload as GeneralAgentCallToolResultPayload;

        // Check if this is a GTD async task request (only execTask/execTasks are passed here with stop=true)
        if (stop && data?.state) {
          const stateType = data.state.type;

          // GTD async task (single)
          if (stateType === 'execTask') {
            const { parentMessageId: execParentId, task } = data.state as {
              parentMessageId: string;
              task: any;
            };
            return {
              payload: { parentMessageId: execParentId, task },
              type: 'exec_task',
            };
          }

          // GTD async tasks (multiple)
          if (stateType === 'execTasks') {
            const { parentMessageId: execParentId, tasks } = data.state as {
              parentMessageId: string;
              tasks: any[];
            };
            return {
              payload: { parentMessageId: execParentId, tasks },
              type: 'exec_tasks',
            };
          }

          // GTD client-side async task (single, desktop only)
          if (stateType === 'execClientTask') {
            const { parentMessageId: execParentId, task } = data.state as {
              parentMessageId: string;
              task: any;
            };
            return {
              payload: { parentMessageId: execParentId, task },
              type: 'exec_client_task',
            };
          }

          // GTD client-side async tasks (multiple, desktop only)
          if (stateType === 'execClientTasks') {
            const { parentMessageId: execParentId, tasks } = data.state as {
              parentMessageId: string;
              tasks: any[];
            };
            return {
              payload: { parentMessageId: execParentId, tasks },
              type: 'exec_client_tasks',
            };
          }
        }

        // Check if there are still pending tool messages waiting for approval
        const pendingToolMessages = state.messages.filter(
          (m: any) => m.role === 'tool' && m.pluginIntervention?.status === 'pending',
        );

        // If there are pending tools, wait for human approval
        if (pendingToolMessages.length > 0) {
          const pendingTools = pendingToolMessages.map((m: any) => m.plugin).filter(Boolean);

          return {
            pendingToolsCalling: pendingTools,
            reason: 'Some tools still pending approval',
            skipCreateToolMessage: true,
            type: 'request_human_approve',
          };
        }

        if (context.stepContext?.hasQueuedMessages) {
          return { reason: 'queued_message_interrupt', type: 'finish' };
        }

        // No pending tools, continue to call LLM with tool results.
        // Keep state.tools intact even on forceFinish to preserve provider prompt-cache prefix;
        // RuntimeExecutors suppresses any tool calls emitted on the forceFinish turn.
        return this.toLLMCall(
          {
            messages: state.messages,
            model: this.config.modelRuntimeConfig?.model,
            parentMessageId,
            provider: this.config.modelRuntimeConfig?.provider,
            tools: state.tools,
          } as GeneralAgentCallLLMInstructionPayload,
          state,
        );
      }

      case 'tools_batch_result': {
        const { parentMessageId } = context.payload as GeneralAgentCallToolResultPayload;

        // Check if there are still pending tool messages waiting for approval
        const pendingToolMessages = state.messages.filter(
          (m: any) => m.role === 'tool' && m.pluginIntervention?.status === 'pending',
        );

        // If there are pending tools, wait for human approval
        if (pendingToolMessages.length > 0) {
          const pendingTools = pendingToolMessages.map((m: any) => m.plugin).filter(Boolean);

          return {
            pendingToolsCalling: pendingTools,
            reason: 'Some tools still pending approval',
            skipCreateToolMessage: true,
            type: 'request_human_approve',
          };
        }

        // If there are queued user messages, finish early so the queue
        // can be processed as a new operation with full context
        if (context.stepContext?.hasQueuedMessages) {
          return { reason: 'queued_message_interrupt', type: 'finish' };
        }

        // No pending tools, continue to call LLM with tool results.
        // Keep state.tools intact even on forceFinish to preserve provider prompt-cache prefix;
        // RuntimeExecutors suppresses any tool calls emitted on the forceFinish turn.
        return this.toLLMCall(
          {
            messages: state.messages,
            model: this.config.modelRuntimeConfig?.model,
            parentMessageId,
            provider: this.config.modelRuntimeConfig?.provider,
            tools: state.tools,
          } as GeneralAgentCallLLMInstructionPayload,
          state,
        );
      }

      case 'task_result': {
        // Single async task completed, continue to call LLM with result
        const { parentMessageId } = context.payload as TaskResultPayload;

        // Continue to call LLM with updated messages (task message is already in state)
        return this.toLLMCall(
          {
            messages: state.messages,
            model: this.config.modelRuntimeConfig?.model,
            parentMessageId,
            provider: this.config.modelRuntimeConfig?.provider,
            tools: state.tools,
          } as GeneralAgentCallLLMInstructionPayload,
          state,
        );
      }

      case 'tasks_batch_result': {
        // Async tasks batch completed, continue to call LLM with results
        const { parentMessageId } = context.payload as TasksBatchResultPayload;

        if (context.stepContext?.hasQueuedMessages) {
          return { reason: 'queued_message_interrupt', type: 'finish' };
        }

        // Inject a virtual user message to force the model to summarize or continue
        // This fixes an issue where some models (e.g., Kimi K2) return empty content
        // when the last message is a task result, thinking the task is already done
        const messagesWithPrompt = [
          ...state.messages,
          {
            content:
              'All tasks above have been completed. Please summarize the results or continue with your response following user query language.',
            role: 'user' as const,
          },
        ];

        // Continue to call LLM with updated messages (task messages are already in state)
        return this.toLLMCall(
          {
            messages: messagesWithPrompt,
            model: this.config.modelRuntimeConfig?.model,
            parentMessageId,
            provider: this.config.modelRuntimeConfig?.provider,
            tools: state.tools,
          } as GeneralAgentCallLLMInstructionPayload,
          state,
        );
      }

      case 'compression_result': {
        // Context compression completed, continue to call LLM
        const compressionPayload = context.payload as GeneralAgentCompressionResultPayload;

        // Reuse the pre-allocated assistant placeholder when present (e.g. execAgent Step 0);
        // otherwise force a new assistant message creation (mid-turn tool compression or regenerate).
        return {
          payload: {
            ...(compressionPayload.assistantMessageId
              ? { assistantMessageId: compressionPayload.assistantMessageId }
              : { createAssistantMessage: true }),
            messages: compressionPayload.compressedMessages ?? state.messages,
            model: this.config.modelRuntimeConfig?.model,
            parentMessageId: compressionPayload.parentMessageId,
            provider: this.config.modelRuntimeConfig?.provider,
            tools: state.tools,
          } as GeneralAgentCallLLMInstructionPayload,
          type: 'call_llm',
        };
      }

      case 'human_abort': {
        // User aborted the operation
        const { hasToolsCalling, parentMessageId, toolsCalling, reason } =
          context.payload as HumanAbortPayload;

        // If there are pending tool calls, resolve them
        if (hasToolsCalling && toolsCalling && toolsCalling.length > 0) {
          return {
            payload: { parentMessageId, toolsCalling },
            type: 'resolve_aborted_tools',
          };
        }

        // No tools to resolve, directly finish
        return { reason: 'user_requested', reasonDetail: reason, type: 'finish' };
      }

      case 'error': {
        // Error occurred, finish execution
        const { error } = context.payload as { error: any };
        return {
          reason: 'error_recovery',
          reasonDetail: error?.message || 'Unknown error occurred',
          type: 'finish',
        };
      }

      default: {
        // Unknown phase, finish execution
        return {
          reason: 'agent_decision',
          reasonDetail: `Unknown phase: ${context.phase}`,
          type: 'finish',
        };
      }
    }
  }
}
