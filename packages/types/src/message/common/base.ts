import { z } from 'zod';

import type { ILobeAgentRuntimeErrorType } from '../../agentRuntime';
import type { ErrorType } from '../../fetch';
import type { IToolErrorType } from '../../tool/error';

/**
 * Chat message error object
 */
export interface ChatMessageError {
  body?: any;
  message?: string;
  type: ErrorType | IToolErrorType | ILobeAgentRuntimeErrorType;
}

export const ChatMessageErrorSchema = z.object({
  body: z.any().optional(),
  message: z.string().optional(),
  type: z.union([z.string(), z.number()]),
});

export interface ChatCitationItem {
  id?: string;
  onlyUrl?: boolean;
  title?: string;
  url: string;
}

/**
 * Message content part types for multimodal content support
 */
export interface MessageContentPartText {
  text: string;
  thoughtSignature?: string;
  type: 'text';
}

export interface MessageContentPartImage {
  image: string;
  thoughtSignature?: string;
  type: 'image';
}

export type MessageContentPart = MessageContentPartText | MessageContentPartImage;

const ClaudeHistory = z.object({
  blocks: z.array(
    z.union([
      z.object({ signature: z.string(), thinking: z.string(), type: z.literal('thinking') }),
      z.object({ data: z.string(), type: z.literal('redacted_thinking') }),
    ]),
  ),
  model: z.string(),
});

/**
 * arckep: output items of one OpenAI Responses step (reasoning, web_search_call, message) in their original order.
 * With `store: false` OpenAI finds the pages of an earlier search only through its `web_search_call` item.
 */
const OpenAIHistory = z.object({
  items: z.array(z.object({ type: z.string() }).passthrough()),
  model: z.string(),
});

export interface ModelReasoning {
  claudeHistory?: z.infer<typeof ClaudeHistory>;
  /**
   * Reasoning content, can be plain string or serialized JSON array of MessageContentPart[]
   */
  content?: string;
  duration?: number;
  /**
   * Opaque encrypted reasoning payload returned by Responses API providers (e.g. xAI Grok)
   */
  encrypted_content?: string;
  /**
   * Flag indicating if content is multimodal (serialized MessageContentPart[])
   */
  isMultimodal?: boolean;
  openaiHistory?: z.infer<typeof OpenAIHistory>;
  signature?: string;
  tempDisplayContent?: MessageContentPart[];
}

export const ModelReasoningSchema = z.object({
  claudeHistory: ClaudeHistory.optional(),
  content: z.string().optional(),
  duration: z.number().optional(),
  encrypted_content: z.string().optional(),
  isMultimodal: z.boolean().optional(),
  openaiHistory: OpenAIHistory.optional(),
  signature: z.string().optional(),
});
