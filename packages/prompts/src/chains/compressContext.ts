import type { ChatStreamPayload, TopicPinnedTaskRules, UIChatMessage } from '@lobechat/types';

import {
  chatHistoryPrompts,
  compressContextSystemPrompt,
  compressContextUserPrompt,
  fileReferences,
  formatExistingPinnedRulesForSummarizer,
} from '../prompts';

export interface CompressContextOptions {
  /**
   * Read-only excerpt of the active user message that triggered compression.
   * Not included in the summary; guides the summarizer on which historical details matter most next.
   */
  currentUserRequest?: string;
  /**
   * Existing pinned task & calculation rules ledger for the topic so durable formulas,
   * thresholds, and exclusions never erode across multi-hundred-message rolling compressions.
   */
  existingPinnedRules?: TopicPinnedTaskRules | string;
  existingSummary?: string;
  /** Prior compressedGroup nodes so fileReferences() preserves earlier fileIds */
  priorMessages?: UIChatMessage[];
}

export const formatCurrentUserRequestBlock = (currentUserRequest?: string): string => {
  const trimmed = currentUserRequest?.trim();
  if (!trimmed) return '';
  return `<current_user_request>\n${trimmed}\n</current_user_request>`;
};

export const formatExistingPinnedRulesBlock = (
  existingPinnedRules?: TopicPinnedTaskRules | string,
): string => {
  if (!existingPinnedRules) return '';
  if (typeof existingPinnedRules === 'string') {
    const trimmed = existingPinnedRules.trim();
    if (!trimmed) return '';
    return trimmed.startsWith('<existing_pinned_rules>')
      ? trimmed
      : `<existing_pinned_rules>\n${trimmed}\n</existing_pinned_rules>`;
  }
  return formatExistingPinnedRulesForSummarizer(existingPinnedRules);
};

/**
 * Chain for compressing conversation context into a summary
 * Used when conversation history exceeds token threshold
 */
export const chainCompressContext = (
  messages: UIChatMessage[],
  options?: string | CompressContextOptions,
): Partial<ChatStreamPayload> => {
  const normalizedOptions: CompressContextOptions =
    typeof options === 'string' ? { existingSummary: options } : (options ?? {});
  const existingSummary = normalizedOptions.existingSummary?.trim();
  const existingPinnedBlock = formatExistingPinnedRulesBlock(normalizedOptions.existingPinnedRules);
  const priorMessages = normalizedOptions.priorMessages ?? [];
  const currentUserRequestBlock = formatCurrentUserRequestBlock(
    normalizedOptions.currentUserRequest,
  );

  const existingPinnedPrefix = existingPinnedBlock ? `${existingPinnedBlock}\n\n` : '';
  const existingSummaryBlock = existingSummary
    ? `<existing_summary>\n${existingSummary}\n</existing_summary>\n\n`
    : '';
  const fileReferenceSources =
    priorMessages.length > 0 ? [...priorMessages, ...messages] : messages;
  const trailingBlocks = [
    fileReferences(fileReferenceSources).trim(),
    currentUserRequestBlock,
    compressContextUserPrompt,
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    messages: [
      {
        content: compressContextSystemPrompt,
        role: 'system',
      },
      {
        content: `${existingPinnedPrefix}${existingSummaryBlock}${chatHistoryPrompts(
          messages.map((message) => ({
            ...message,
            content:
              `[source_message_id: ${message.id}]\n${message.content || ''}` +
              (message.tools?.length ? `\nTool calls: ${JSON.stringify(message.tools)}` : ''),
          })),
        )}\n${trailingBlocks}`,
        role: 'user',
      },
    ],
  };
};
