import type { ModelPerformance, ModelTokensUsage, ModelUsage } from '@lobechat/types';

import type { MessageToolCall, MessageToolCallChunk } from './toolsCalling';

export type LLMRoleType = 'user' | 'system' | 'assistant' | 'function' | 'tool';

export type ChatResponseFormat =
  | { type: 'json_object' }
  | {
      json_schema: {
        name: string;
        schema: Record<string, any>;
        strict?: boolean;
      };
      type: 'json_schema';
    };

interface UserMessageContentPartThinking {
  signature: string;
  thinking: string;
  type: 'thinking';
}
interface UserMessageContentPartText {
  cache_control?: {
    ttl?: '5m' | '1h';
    type: 'ephemeral';
  };
  text: string;
  type: 'text';
}

interface UserMessageContentPartImage {
  image_url: {
    detail?: 'auto' | 'low' | 'high';
    url: string;
  };
  type: 'image_url';
}

interface UserMessageContentPartAudio {
  audio_url: string;
  mimeType: string;
  type: 'input_audio';
}

interface UserMessageContentPartVideo {
  type: 'video_url';
  video_url: { mimeType?: string; url: string };
}

interface UserMessageContentPartOffice {
  data: string;
  mimeType: string;
  type: 'input_office';
}

export type UserMessageContentPart =
  | UserMessageContentPartOffice
  | UserMessageContentPartText
  | UserMessageContentPartImage
  | UserMessageContentPartAudio
  | UserMessageContentPartVideo
  | UserMessageContentPartThinking;

export interface OpenAIChatMessage {
  content: string | UserMessageContentPart[];
  name?: string;
  reasoning?: {
    content?: string;
    duration?: number;
    encrypted_content?: string;
    openaiHistory?: { items: { [key: string]: unknown; type: string }[]; model: string };
  };
  role: LLMRoleType;
  tool_call_id?: string;
  tool_calls?: MessageToolCall[];
  /** Internal: lets `additionalTools` find this user message. Never sent to a provider. */
  toolAnchor?: string;
}

/**
 * A group of tools activated at a specific point in the conversation.
 * Used by OpenAI Responses `additional_tools` input items so the top-level
 * `tools[]` array stays byte-identical for prompt-cache reuse.
 */
export interface AdditionalToolGroup {
  /** call_id of the activation this group is replayed next to (OpenAI: before its result, Anthropic: after). */
  afterToolCallId?: string;
  /** `toolAnchor` of the user message that first needed the group (OpenAI: before it, Anthropic: after). */
  afterUserMessageId?: string;
  tools: ChatCompletionTool[];
}

/**
 * @title Chat Stream Payload
 */
export interface ChatStreamPayload {
  /**
   * Tools activated during the conversation, replayed as append-only
   * `additional_tools` input items by providers that support them.
   */
  additionalTools?: AdditionalToolGroup[];
  apiMode?: 'chatCompletion' | 'responses';
  /**
   * Pre-computed Anthropic input-token estimate from aiAgent. Keeps
   * `topicCacheTtlMs` and the TTL sent to the provider on the same input.
   */
  cacheTTLEstimatedInputTokens?: number;
  /** Real user turns, excluding synthetic repair/force-finish prompts. */
  cacheTTLUserTurnCount?: number;
  effort?: 'low' | 'medium' | 'high' | 'max';
  /**
   * Enable context caching
   */
  enabledContextCaching?: boolean;
  /**
   * Whether to enable search
   */
  enabledSearch?: boolean;
  /**
   * @title Penalty coefficient for reducing repetitiveness in generated text
   * @default 0
   */
  frequency_penalty?: number;
  geminiServiceTier?: 'flex' | 'priority';
  /**
   * @title Image aspect ratio for image generation
   */
  imageAspectRatio?: string;
  /**
   * @title Image resolution for image generation (e.g., '512px', '1K', '2K', '4K')
   */
  imageResolution?: '512px' | '1K' | '2K' | '4K';
  logprobs?: boolean;
  /**
   * @title Maximum length of generated text
   */
  max_tokens?: number;
  /**
   * @title List of chat messages
   */
  messages: OpenAIChatMessage[];
  /**
   * @title Custom text chunks for mock response
   */
  mockChunks?: string[];
  /**
   * @title Delay in milliseconds between mock chunks
   * @default 50
   */
  mockDelayMs?: number;
  /**
   * @title Enable mock response for benchmark testing
   * @description When true, returns a simulated SSE stream without calling real LLM API
   */
  mockResponse?: boolean;
  /**
   * @title Model name
   */
  model: string;
  /**
   * @title Number of text responses to return
   */
  n?: number;
  /**
   * @title OpenAI image generation quality for chat image models
   */
  openaiImageQuality?: 'auto' | 'low' | 'medium' | 'high';
  /**
   * @title OpenAI image generation size for chat image models
   */
  openaiImageSize?: 'auto' | '1024x1024' | '1024x1536' | '1536x1024';
  /**
   * Operation-start top-level tools. Providers with append-only tool support
   * use this instead of the full `tools` list to keep the prefix stable.
   */
  operationStartTools?: ChatCompletionTool[];
  /**
   * @title Penalty coefficient for reducing topic variation in generated text
   * @default 0
   */
  presence_penalty?: number;
  provider?: string;
  read_url?: boolean;
  reasoning?: {
    effort?: string;
    summary?: string;
  };
  reasoning_effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  response_format?: ChatResponseFormat;
  responseMode?: 'stream' | 'json';
  safety_check?: boolean;
  /**
   * @title Whether to enable streaming requests
   * @default true
   */
  stream?: boolean;
  /**
   * @title Randomness measure for generated text, controls creativity and diversity
   * @default 1
   */
  temperature?: number;
  text?: {
    verbosity?: 'low' | 'medium' | 'high';
  };
  /**
   * use for Claude and Gemini
   */
  thinking?: {
    budget_tokens: number;
    display?: 'summarized' | 'omitted';
    type?: 'enabled' | 'disabled' | 'adaptive' | 'between_tools';
  };
  thinkingBudget?: number;
  /**
   * Thinking level for Gemini models (e.g., gemini-3.0-pro)
   */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  tool_choice?: string;
  tools?: ChatCompletionTool[];
  /**
   * @title Controls the highest probability single token in generated text
   * @default 1
   */
  top_logprobs?: number;
  top_p?: number;
  truncation?: 'auto' | 'disabled';
  /**
   * @title Gemini URL context fetching tool toggle
   */
  urlContext?: boolean;
  verbosity?: 'low' | 'medium' | 'high';
}

export interface ChatMethodOptions {
  callback?: ChatStreamCallbacks;
  /** Request-local files, kept out of chat messages, history and tracing. */
  googleToolFiles?: (callId: string) => { data: string; mimeType: string }[];
  /**
   * response headers
   */
  headers?: Record<string, any>;
  /** Metadata passed to hooks (billing, tracing, etc.) */
  metadata?: Record<string, unknown>;
  /**
   * send the request to the ai api endpoint
   */
  requestHeaders?: Record<string, any>;
  signal?: AbortSignal;
  /**
   * userId for the chat completion
   */
  user?: string;
}

export interface ChatCompletionFunctions {
  /**
   * The description of what the function does.
   * @type {string}
   * @memberof ChatCompletionFunctions
   */
  description?: string;
  /**
   * The name of the function to be called. Must be a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 64.
   * @type {string}
   * @memberof ChatCompletionFunctions
   */
  name: string;
  /**
   * The parameters the functions accepts, described as a JSON Schema object. See the [guide](/docs/guides/gpt/function-calling) for examples, and the [JSON Schema reference](https://json-schema.org/understanding-json-schema/) for documentation about the format.
   * @type {{ [key: string]: any }}
   * @memberof ChatCompletionFunctions
   */
  parameters?: {
    [key: string]: any;
  };
  /**
   * Whether to enable strict schema adherence when generating the function call.
   * For OpenAI Responses API function tools, omitting this defaults to `false` in the runtime
   * because OpenAI's Responses API otherwise defaults `strict` to `true` and rejects arbitrary
   * MCP/JSON schemas with optional properties.
   */
  strict?: boolean;
}

export interface ChatCompletionTool {
  function: ChatCompletionFunctions;

  /**
   * The type of the tool. Currently, only `function` is supported.
   */
  type: 'function';
}

export interface OnFinishData {
  error?: any;
  grounding?: any;
  speed?: ModelPerformance;
  stopReason?: string;
  text: string;
  thinking?: string;
  toolsCalling?: MessageToolCall[];
  usage?: ModelUsage;
}

/**
 * Base64 image data from model output
 */
export interface Base64ImageData {
  /** Base64 encoded image data (with or without data URI prefix) */
  data: string;
  /** Unique identifier for the image */
  id: string;
}

/**
 * Content part data for multimodal output
 */
export interface ContentPartData {
  /** Text content or base64 image data */
  content: string;
  /** Image MIME type (for image parts) */
  mimeType?: string;
  /** Part type: text or image */
  partType: 'text' | 'image';
  /** Optional signature for reasoning verification (Google Gemini feature) */
  thoughtSignature?: string;
}

export interface ChatStreamCallbacks {
  /**
   * `onBase64Image`: Called when a base64 image is received from the model.
   * Used for models that generate images (e.g., GPT-4 with DALL-E, Gemini with image output)
   */
  onBase64Image?: (data: {
    /** The newly received image */
    image: Base64ImageData;
    /** All images received so far */
    images: Base64ImageData[];
  }) => Promise<void> | void;
  onCompletion?: (data: OnFinishData) => Promise<void> | void;
  /**
   * `onContentPart`: Called for each content part in multimodal output.
   * Used for models that return structured content with mixed text and images.
   */
  onContentPart?: (data: ContentPartData) => Promise<void> | void;
  /** `onError`: Called when a stream error event is received from the provider. */
  onError?: (error: any) => Promise<void> | void;
  /**
   * `onFinal`: Called once when the stream is closed with the final completion message.
   **/
  onFinal?: (data: OnFinishData) => Promise<void> | void;
  onGrounding?: (grounding: any) => Promise<void> | void;
  /**
   * `onReasoningEncrypted`: Called when the provider returns an opaque encrypted
   * reasoning payload (e.g., OpenAI/xAI Responses API `reasoning.encrypted_content`).
   */
  onReasoningEncrypted?: (encryptedContent: string) => Promise<void> | void;
  /**
   * `onReasoningPart`: Called for each reasoning/thinking part in multimodal output.
   * Used for models that return structured reasoning with mixed text and images.
   */
  onReasoningPart?: (data: ContentPartData) => Promise<void> | void;
  /**
   * arckep `onResponseItem`: a finished OpenAI Responses output item (reasoning, web_search_call, message)
   * that the next step has to send back unchanged.
   */
  onResponseItem?: (item: { [key: string]: unknown; type: string }) => Promise<void> | void;
  /** `onStart`: Called once when the stream is initialized. */
  onStart?: () => Promise<void> | void;
  /** `onText`: Called for each text chunk. */
  onText?: (content: string) => Promise<void> | void;
  onThinking?: (content: string) => Promise<void> | void;
  onThinkingSignature?: (signature: string, redacted: boolean) => Promise<void> | void;
  onToolsCalling?: (data: {
    chunk: MessageToolCallChunk[];
    /**
     * full tools calling array
     */
    toolsCalling: MessageToolCall[];
  }) => Promise<void> | void;
  onUsage?: (usage: ModelTokensUsage) => Promise<void> | void;
}
