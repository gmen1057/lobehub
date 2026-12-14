import {
  extractHeuristicTaskRulesFromUserMessages,
  formatPinnedTaskRulesForLLM,
  type HeuristicRuleMessageInput,
  MAX_CHECKPOINT_RULES_CHARS,
  normalizeRuleFingerprint,
  seedPinnedRulesFromSummary,
} from '@lobechat/prompts';
import type { PinnedTaskRuleItem, TopicPinnedTaskRules, UIChatMessage } from '@lobechat/types';
import debug from 'debug';

import { BaseProcessor } from '../base/BaseProcessor';
import type { Message, PipelineContext, ProcessorOptions } from '../types';
import { rewriteSavedCodeArtifactTagsForLLM } from '../utils/codeArtifactTags';

export const DEEP_THREAD_PINNED_RULES_STRIDE = 100;

const PINNED_BLOCK_RE = /<pinned_task_rules>[\s\S]*?<\/pinned_task_rules>\n*/;
const WORKSPACE_SENSITIVE_XML_RE =
  /<(?:updated_project_rules|project_rules|workspace_updates|project_workspace_index)\b[\s\S]*?<\/(?:updated_project_rules|project_rules|workspace_updates|project_workspace_index)>/gi;

declare module '../types' {
  interface PipelineContextMetadataOverrides {
    topicPinnedRulesCheckpointsInjected?: number;
  }
}

const log = debug('context-engine:processor:TopicPinnedRulesProcessor');

export interface TopicPinnedRulesConfig {
  blockUnmaskedWorkspace?: boolean;
  enableHistoryCount?: boolean;
  initialMessages?: UIChatMessage[];
  strideMessages?: number;
  topicPinnedRules?: TopicPinnedTaskRules;
}

const sanitizeMessageForRuleScan = (
  msg: HeuristicRuleMessageInput,
  blockUnmaskedWorkspace: boolean,
): HeuristicRuleMessageInput => {
  if (typeof msg.content !== 'string') return msg;
  let cleaned = rewriteSavedCodeArtifactTagsForLLM(msg.content);
  if (blockUnmaskedWorkspace) {
    cleaned = cleaned.replaceAll(WORKSPACE_SENSITIVE_XML_RE, '');
  }
  return cleaned === msg.content ? msg : { ...msg, content: cleaned };
};

const mergeUniqueRuleItems = (
  primary: readonly PinnedTaskRuleItem[],
  supplement: readonly PinnedTaskRuleItem[],
): PinnedTaskRuleItem[] => {
  const result: PinnedTaskRuleItem[] = [];
  const seen = new Set<string>();

  for (const item of [...primary, ...supplement]) {
    const fp = normalizeRuleFingerprint(item.text);
    if (!fp || seen.has(fp)) continue;
    seen.add(fp);
    result.push(item);
  }
  return result;
};

const prependBlockToUserMessage = (message: Message, block: string): Message => {
  if (!block) return message;
  if (typeof message.content === 'string') {
    if (message.content.includes('<pinned_task_rules>')) return message;
    return {
      ...message,
      content: `${block}\n\n${message.content}`,
    };
  }
  if (Array.isArray(message.content)) {
    const alreadyHas = message.content.some(
      (part: any) => typeof part?.text === 'string' && part.text.includes('<pinned_task_rules>'),
    );
    if (alreadyHas) return message;

    const firstTextIdx = message.content.findIndex((part: any) => part?.type === 'text');
    if (firstTextIdx !== -1) {
      const nextParts = [...message.content];
      nextParts[firstTextIdx] = {
        ...nextParts[firstTextIdx],
        text: `${block}\n\n${nextParts[firstTextIdx].text ?? ''}`,
      };
      return { ...message, content: nextParts };
    }
    return {
      ...message,
      content: [{ text: block, type: 'text' }, ...message.content],
    };
  }
  return message;
};

const resolveBasePinnedItems = (
  initialMessages: readonly UIChatMessage[],
  topicPinnedRules?: TopicPinnedTaskRules,
): PinnedTaskRuleItem[] => {
  if (topicPinnedRules?.items && topicPinnedRules.items.length > 0) {
    return topicPinnedRules.items;
  }
  for (const msg of initialMessages) {
    if (msg?.role !== 'compressedGroup') continue;
    const metaRules = (msg.metadata as { pinnedTaskRules?: TopicPinnedTaskRules } | undefined)
      ?.pinnedTaskRules;
    if (metaRules?.items && metaRules.items.length > 0) {
      return metaRules.items;
    }
    if (typeof msg.content === 'string' && msg.content) {
      const seeded = seedPinnedRulesFromSummary(rewriteSavedCodeArtifactTagsForLLM(msg.content));
      if (seeded.length > 0) return seeded;
    }
  }
  return [];
};

/**
 * Ensures pinned task & calculation rules never wash out of active model attention:
 * 1. When `enableHistoryCount` slices a short tail window, rescues explicit task/calculation rules
 *    from evicted pre-window user messages and pins them right at the head of the active window.
 * 2. When `topicPinnedRules` exists before any `compressedGroup`, injects `<pinned_task_rules>`
 *    at the head of the first real user message.
 * 3. In deep full-window analytical threads (`!enableHistoryCount`, >= 100 uncompressed messages
 *    between compressions), attaches deterministic stride checkpoints on real `user` turns so
 *    calculation rules stay within <100 messages of the tail while keeping 100% `prefix_intact`
 *    KV-cache hits on every step and follow-up turn.
 */
export class TopicPinnedRulesProcessor extends BaseProcessor {
  readonly name = 'TopicPinnedRulesProcessor';

  constructor(
    private config: TopicPinnedRulesConfig = {},
    options: ProcessorOptions = {},
  ) {
    super(options);
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    const initialMessages = this.config.initialMessages ?? [];
    const blockUnmasked = Boolean(this.config.blockUnmaskedWorkspace);
    const stride = Math.max(20, this.config.strideMessages ?? DEEP_THREAD_PINNED_RULES_STRIDE);

    const baseItems = resolveBasePinnedItems(initialMessages, this.config.topicPinnedRules);

    // 1. Check for evicted pre-window user messages when HistoryTruncateProcessor is active
    let evictedItems: PinnedTaskRuleItem[] = [];
    if (this.config.enableHistoryCount && initialMessages.length > 0) {
      const retainedIds = new Set(
        context.messages.map((m) => m.id).filter((id): id is string => typeof id === 'string'),
      );
      const evictedUsers = initialMessages
        .filter((m) => m?.role === 'user' && (!m.id || !retainedIds.has(m.id)))
        .map((m) => sanitizeMessageForRuleScan(m, blockUnmasked));
      if (evictedUsers.length > 0) {
        evictedItems = extractHeuristicTaskRulesFromUserMessages(evictedUsers);
      }
    }

    const headItems = mergeUniqueRuleItems(baseItems, evictedItems);
    const clonedContext = this.cloneContext(context);

    // Ensure head anchor carries the full merged rules
    if (headItems.length > 0) {
      const headBlock = formatPinnedTaskRulesForLLM(headItems);
      if (headBlock) {
        if (clonedContext.metadata.topicPinnedRulesHeadInjected) {
          // If evicted pre-window items expanded headItems beyond what CompressedGroupRoleTransform had, refresh head block
          if (evictedItems.length > 0) {
            const cgIdx = clonedContext.messages.findIndex((m) => m.meta?.compressedGroup === true);
            if (cgIdx !== -1 && typeof clonedContext.messages[cgIdx].content === 'string') {
              const current = clonedContext.messages[cgIdx].content as string;
              clonedContext.messages[cgIdx] = {
                ...clonedContext.messages[cgIdx],
                content: PINNED_BLOCK_RE.test(current)
                  ? current.replace(PINNED_BLOCK_RE, `${headBlock}\n`)
                  : `${headBlock}\n${current}`,
              };
            }
          }
        } else {
          const firstRealUserIdx = clonedContext.messages.findIndex(
            (m) => m.role === 'user' && !m.meta?.systemInjection && !m.meta?.compressedGroup,
          );
          if (firstRealUserIdx !== -1) {
            clonedContext.messages[firstRealUserIdx] = prependBlockToUserMessage(
              clonedContext.messages[firstRealUserIdx],
              headBlock,
            );
            clonedContext.metadata.topicPinnedRulesHeadInjected = true;
          }
        }
      }
    }

    // 2. Deep-thread cache-intact stride checkpoints (only in non-sliding full-window mode)
    let checkpointsInjected = 0;
    if (!this.config.enableHistoryCount) {
      // Collect indices of real conversation messages strictly after any compressedGroup nodes
      const realMessageIndices: number[] = [];
      let seenNonCompressed = false;
      for (let i = 0; i < clonedContext.messages.length; i++) {
        const m = clonedContext.messages[i];
        if (m.meta?.systemInjection === true) continue;
        if (m.meta?.compressedGroup === true && !seenNonCompressed) continue;
        seenNonCompressed = true;
        if (m.role === 'system') continue;
        realMessageIndices.push(i);
      }

      if (realMessageIndices.length > stride) {
        let lastAnchorOffset = 0;
        for (let offset = 0; offset < realMessageIndices.length; offset++) {
          if (offset - lastAnchorOffset < stride) continue;
          const msgIdx = realMessageIndices[offset];
          const targetMsg = clonedContext.messages[msgIdx];
          if (targetMsg.role !== 'user') continue;

          // Build deterministic rules strictly from baseItems + prior real user messages [0 .. offset - 1]
          const priorUsersForScan: HeuristicRuleMessageInput[] = [];
          for (let j = 0; j < offset; j++) {
            const candidate = clonedContext.messages[realMessageIndices[j]];
            if (candidate.role === 'user') {
              priorUsersForScan.push(
                sanitizeMessageForRuleScan(
                  {
                    content: candidate.content,
                    id: candidate.id,
                    role: 'user',
                  },
                  blockUnmasked,
                ),
              );
            }
          }

          const priorHeuristic = extractHeuristicTaskRulesFromUserMessages(priorUsersForScan);
          // Newer user rules in priorHeuristic precede older baseItems so recent refinements appear first
          const checkpointItems = mergeUniqueRuleItems(priorHeuristic, baseItems);
          lastAnchorOffset = offset;

          if (checkpointItems.length === 0) continue;
          const checkpointBlock = formatPinnedTaskRulesForLLM(checkpointItems, {
            checkpoint: true,
            maxChars: MAX_CHECKPOINT_RULES_CHARS,
          });
          if (!checkpointBlock) continue;

          const updated = prependBlockToUserMessage(targetMsg, checkpointBlock);
          if (updated !== targetMsg) {
            clonedContext.messages[msgIdx] = updated;
            checkpointsInjected += 1;
          }
        }
      }
    }

    if (checkpointsInjected > 0) {
      clonedContext.metadata.topicPinnedRulesCheckpointsInjected = checkpointsInjected;
      log(`Injected %d deep-thread pinned task rule checkpoints`, checkpointsInjected);
    }

    return this.markAsExecuted(clonedContext);
  }
}
