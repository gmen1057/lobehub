import type Anthropic from '@anthropic-ai/sdk';

import type { AdditionalToolGroup } from '../../types/chat';
import { buildAnthropicTools } from '../contextBuilders/anthropic';
import { TOOL_RESULT_IMAGES_HEADER_PREFIX } from '../contextBuilders/historicalImages';

/**
 * arckep (06.12.2026): mid-conversation tool changes for Claude.
 *
 * Editing top-level `tools[]` changes the very front of the prompt and drops the whole
 * provider prefix cache. Tools activated mid-conversation (activateTools) are therefore
 * delivered as append-only `tool_addition` blocks in a `role: "system"` message placed right
 * after the activation tool result, while `tools[]` keeps the operation-start list.
 *
 * The beta is sent on every request of a supported model (not only when an addition exists):
 * the set of active `anthropic-beta` values is part of the cached prompt, so toggling it at
 * the activation step would itself break the cache.
 */
export const ANTHROPIC_INLINE_TOOLS_BETA = 'inline-tools-2026-09-15';

// Claude API models that accept `tool_addition` blocks (Claude Sonnet 5 does not):
// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
// A new chat model must be added here or named as unsupported in inlineTools.test.ts.
const INLINE_TOOLS_MODEL_RE =
  /^claude-(?:opus-5(?:-[56])?|opus-4-8|sonnet-5-[56]|haiku-5-5|fable-5(?:-[12])?|mythos-5(?:-[12])?)(?:-\d{8})?$/;

// Set once the API rejects the beta or the block shape; the process then stays on the legacy path.
let inlineToolsRejected = false;

/** Kill switch: `ARCKEP_ANTHROPIC_INLINE_TOOLS=0` restores the legacy top-level tools mutation. */
export const isAnthropicInlineToolsEnabled = (): boolean =>
  !inlineToolsRejected && process.env.ARCKEP_ANTHROPIC_INLINE_TOOLS !== '0';

/**
 * A 400 that names the beta header or the inline-tools blocks (the organization lacks the beta,
 * or the shape changed): switch this process to the legacy path so Claude chats keep working.
 */
export const isAnthropicInlineToolsRejection = (error: unknown): boolean => {
  const candidate = error as { error?: unknown; message?: unknown; status?: unknown } | null;
  if (candidate?.status !== 400) return false;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  let body = '';
  try {
    body = JSON.stringify(candidate.error ?? '');
  } catch {
    // unserialisable error body: the message alone decides
  }
  const text = `${message} ${body}`;
  // Only our beta or our blocks: a foreign beta from ANTHROPIC_BETA_HEADERS would fail the retry too.
  return /inline-tools-2026-09-15|tool_addition|tool_definition/i.test(text);
};

export const disableAnthropicInlineTools = (): void => {
  inlineToolsRejected = true;
};

/** Test helper. */
export const resetAnthropicInlineToolsRejection = (): void => {
  inlineToolsRejected = false;
};

export const supportsAnthropicInlineTools = (model?: string | null): boolean =>
  typeof model === 'string' &&
  isAnthropicInlineToolsEnabled() &&
  INLINE_TOOLS_MODEL_RE.test(model.trim().toLowerCase());

/** Merge a beta value into an existing comma-separated `anthropic-beta` header value. */
export const mergeAnthropicBetaHeader = (existing: unknown, beta: string): string => {
  const values =
    typeof existing === 'string'
      ? existing
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : [];
  if (!values.includes(beta)) values.push(beta);
  return values.join(',');
};

const getAnthropicBetaHeader = (headers: unknown): string | undefined => {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === 'anthropic-beta' && typeof value === 'string') return value;
  }
  return undefined;
};

/**
 * Per-request headers for a direct Claude API call: keeps the process-wide
 * `ANTHROPIC_BETA_HEADERS` value and any caller beta, and adds the inline-tools beta.
 */
export const buildAnthropicInlineToolsRequestHeaders = (
  requestHeaders: Record<string, any> | undefined,
): Record<string, any> => {
  const merged = [process.env.ANTHROPIC_BETA_HEADERS, getAnthropicBetaHeader(requestHeaders)]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join(',');
  const rest = Object.fromEntries(
    Object.entries(requestHeaders ?? {}).filter(([key]) => key.toLowerCase() !== 'anthropic-beta'),
  );
  return {
    ...rest,
    'anthropic-beta': mergeAnthropicBetaHeader(merged, ANTHROPIC_INLINE_TOOLS_BETA),
  };
};

export const excludeAdditionalAnthropicTools = <T extends { function: { name: string } }>(
  tools: T[] | undefined,
  additionalTools: AdditionalToolGroup[] | undefined,
): T[] | undefined => {
  if (!tools || !additionalTools?.length) return tools;
  const additionalNames = new Set(
    additionalTools.flatMap((group) => group.tools.map((tool) => tool.function.name)),
  );
  return tools.filter((tool) => !additionalNames.has(tool.function.name));
};

const hasToolResultFor = (message: Anthropic.MessageParam, toolCallId: string): boolean =>
  message.role === 'user' &&
  Array.isArray(message.content) &&
  message.content.some(
    (block: any) => block?.type === 'tool_result' && block.tool_use_id === toolCallId,
  );

/** Detach the last `cache_control` of a message (copy, input untouched). */
const takeLastCacheControl = (
  message: Anthropic.MessageParam,
): { cacheControl: unknown; message: Anthropic.MessageParam } | undefined => {
  if (!Array.isArray(message.content)) return undefined;
  const blocks = message.content as unknown as Array<Record<string, unknown>>;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (!block?.cache_control) continue;
    const { cache_control: cacheControl, ...rest } = block;
    const content = [...blocks];
    content[i] = rest;
    return {
      cacheControl,
      message: { ...message, content } as unknown as Anthropic.MessageParam,
    };
  }
  return undefined;
};

/**
 * True when a synthetic dynamic tool-images carrier (`Images returned by tool ...`) was merged
 * into `message.content` AFTER its `cache_control` breakpoint. In that case the breakpoint sits on
 * the last stable `tool_result` before the volatile images and must NOT be stolen past them onto
 * `tool_addition`.
 */
const hasSyntheticToolImagesAfterCacheControl = (message: Anthropic.MessageParam): boolean => {
  if (!Array.isArray(message.content)) return false;
  const blocks = message.content as unknown as Array<Record<string, unknown>>;
  let lastCacheControlIdx = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]?.cache_control) {
      lastCacheControlIdx = i;
      break;
    }
  }
  if (lastCacheControlIdx < 0) return false;
  for (let i = lastCacheControlIdx + 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (
      block?.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.startsWith(TOOL_RESULT_IMAGES_HEADER_PREFIX)
    ) {
      return true;
    }
  }
  return false;
};

export interface AnthropicToolAdditionResult {
  messages: Anthropic.MessageParam[];
  /** Tools whose anchor is missing or cannot host a system message: keep them top-level. */
  unplacedTools: AdditionalToolGroup['tools'];
}

/**
 * Insert one `role: "system"` message with `tool_addition` blocks after the user message that
 * carries the anchoring `tool_result`, or after the person's message that first needed the tools. A mid-conversation system message must follow a user
 * message and be either last or followed by an assistant turn; otherwise the group falls back
 * to top-level tools.
 *
 * When the inserted message ends the request (the activation step), the tail breakpoint moves from
 * the anchoring result to the last `tool_addition` block (same TTL, same breakpoint count). Each
 * `tool_addition` may count as its own lookback position, so activating a large toolset could
 * otherwise push the next step's breakpoint more than 20 positions away from the last cache write.
 * Moving (not adding) keeps the 1h-before-5m TTL order and the turn-start anchor intact.
 */
export const insertAnthropicToolAdditions = (
  messages: Anthropic.MessageParam[],
  groups: AdditionalToolGroup[] | undefined,
  excludeNames: Set<string> = new Set(),
  userMessages: Map<string, number> = new Map(),
): AnthropicToolAdditionResult => {
  if (!groups?.length) return { messages, unplacedTools: [] };

  const insertions = new Map<number, Anthropic.Tool[]>();
  const unplacedTools: AdditionalToolGroup['tools'] = [];
  const seenNames = new Set(excludeNames);

  for (const group of groups) {
    const tools = group.tools.filter((tool) => {
      const name = tool.function.name;
      if (seenNames.has(name)) return false;
      seenNames.add(name);
      return true;
    });
    if (tools.length === 0) continue;

    const index = group.afterToolCallId
      ? messages.findIndex((message) => hasToolResultFor(message, group.afterToolCallId!))
      : (userMessages.get(group.afterUserMessageId ?? '') ?? -1);
    const next = index >= 0 ? messages[index + 1] : undefined;
    if (index < 0 || (next && next.role !== 'assistant')) {
      unplacedTools.push(...tools);
      continue;
    }

    const definitions = (buildAnthropicTools(tools) ?? []).map(
      ({ cache_control: _cacheControl, ...definition }) => definition as Anthropic.Tool,
    );
    insertions.set(index, [...(insertions.get(index) ?? []), ...definitions]);
  }

  if (insertions.size === 0) return { messages, unplacedTools };

  const result: Anthropic.MessageParam[] = [];
  for (const [index, message] of messages.entries()) {
    const definitions = insertions.get(index);
    if (!definitions) {
      result.push(message);
      continue;
    }
    const moved =
      index === messages.length - 1 && !hasSyntheticToolImagesAfterCacheControl(message)
        ? takeLastCacheControl(message)
        : undefined;
    result.push(moved?.message ?? message);
    result.push({
      content: definitions.map((definition, blockIndex) => ({
        tool: { definition, type: 'tool_definition' },
        type: 'tool_addition',
        ...(moved && blockIndex === definitions.length - 1
          ? { cache_control: moved.cacheControl }
          : {}),
      })),
      role: 'system',
    } as unknown as Anthropic.MessageParam);
  }

  return { messages: result, unplacedTools };
};
