import type { ChatStreamPayload, UIChatMessage } from '@lobechat/types';

import {
  chatHistoryPrompts,
  compressContextSystemPrompt,
  compressContextUserPrompt,
  fileReferences,
} from '../prompts';

export interface CompressContextOptions {
  /**
   * Read-only excerpt of the active user message that triggered compression.
   * Not included in the summary; guides the summarizer on which historical details matter most next.
   */
  currentUserRequest?: string;
  existingSummary?: string;
  /** Prior compressedGroup nodes so fileReferences() preserves earlier fileIds */
  priorMessages?: UIChatMessage[];
}

export const formatCurrentUserRequestBlock = (currentUserRequest?: string): string => {
  const trimmed = currentUserRequest?.trim();
  if (!trimmed) return '';
  return `<current_user_request>\n${trimmed}\n</current_user_request>`;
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
  const priorMessages = normalizedOptions.priorMessages ?? [];
  const currentUserRequestBlock = formatCurrentUserRequestBlock(
    normalizedOptions.currentUserRequest,
  );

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
        content: `${existingSummaryBlock}${chatHistoryPrompts(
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
