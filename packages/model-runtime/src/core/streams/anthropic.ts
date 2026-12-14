import type Anthropic from '@anthropic-ai/sdk';
import type { Stream } from '@anthropic-ai/sdk/streaming';
import type { ChatCitationItem } from '@lobechat/types';

import type { ChatStreamCallbacks } from '../../types';
import { convertAnthropicUsage } from '../usageConverters';
import { budgetReason, finishBudgetFrame } from './openai/openai';
import type {
  ChatPayloadForTransformStream,
  StreamContext,
  StreamProtocolChunk,
  StreamProtocolToolCallChunk,
  StreamToolCallChunkData,
} from './protocol';
import {
  convertIterableToStream,
  createCallbacksTransformer,
  createFirstErrorHandleTransformer,
  createSSEProtocolTransformer,
  createTokenSpeedCalculator,
  FIRST_CHUNK_ERROR_KEY,
  transformFirstChunkError,
} from './protocol';

export const transformAnthropicStream = (
  chunk: Anthropic.MessageStreamEvent,
  context: StreamContext,
  payload?: ChatPayloadForTransformStream,
) => {
  const reason =
    chunk.type === 'message_delta' && chunk.delta.stop_reason === 'max_tokens'
      ? (budgetReason(chunk) ?? budgetReason(chunk.delta))
      : undefined;
  return finishBudgetFrame(
    context,
    reason,
    context.id,
    transformNativeAnthropic(chunk, context, payload),
  );
};

const getAnthropicState = (context: StreamContext) => {
  context.anthropic ??= {
    hasEmittedText: false,
    inServerToolBlock: false,
    needsTextBlockSeparator: false,
    serverToolBlockIndices: new Set<number>(),
    trailingNewlines: 0,
  };
  return context.anthropic;
};

const transformNativeAnthropic = (
  chunk: Anthropic.MessageStreamEvent,
  context: StreamContext,
  payload?: ChatPayloadForTransformStream,
): StreamProtocolChunk | StreamProtocolChunk[] => {
  if (chunk && typeof chunk === 'object' && FIRST_CHUNK_ERROR_KEY in chunk) {
    return transformFirstChunkError(chunk as unknown as Record<string, unknown>);
  }

  // maybe need another structure to add support for multiple choices
  switch (chunk.type) {
    case 'message_start': {
      context.id = chunk.message.id;
      context.returnedCitationArray = [];
      context.anthropic = {
        hasEmittedText: false,
        inServerToolBlock: false,
        needsTextBlockSeparator: false,
        serverToolBlockIndices: new Set<number>(),
        trailingNewlines: 0,
      };
      const usage = convertAnthropicUsage(chunk, undefined, payload);

      if (usage) {
        context.usage = usage;
      } else {
        delete context.usage;
      }

      return { data: chunk.message, id: chunk.message.id, type: 'data' };
    }
    case 'content_block_start': {
      const anthropicState = getAnthropicState(context);
      anthropicState.inServerToolBlock = false;
      if (chunk.content_block.type !== 'text' && anthropicState.hasEmittedText) {
        anthropicState.needsTextBlockSeparator = true;
      }

      switch (chunk.content_block.type) {
        case 'redacted_thinking': {
          return {
            data: chunk.content_block.data,
            id: context.id,
            type: 'flagged_reasoning_signature',
          };
        }

        case 'text': {
          return { data: chunk.content_block.text, id: context.id, type: 'data' };
        }

        case 'server_tool_use': {
          // Anthropic server-side tools (e.g. built-in web_search) execute within the same
          // upstream response and must never be emitted as executable client/MCP tool_calls.
          if (typeof chunk.index === 'number') {
            anthropicState.serverToolBlockIndices.add(chunk.index);
          } else {
            anthropicState.inServerToolBlock = true;
          }
          return { data: chunk.content_block, id: context.id, type: 'data' };
        }

        case 'tool_use': {
          const toolChunk = chunk.content_block;

          // if toolIndex is not defined, set it to 0
          if (typeof context.toolIndex === 'undefined') {
            context.toolIndex = 0;
          }
          // if toolIndex is defined, increment it
          else {
            context.toolIndex += 1;
          }

          const toolCall: StreamToolCallChunkData = {
            function: {
              arguments: '',
              name: toolChunk.name,
            },
            id: toolChunk.id,
            index: context.toolIndex,
            type: 'function',
          };

          context.tool = { id: toolChunk.id, index: context.toolIndex, name: toolChunk.name };

          return { data: [toolCall], id: context.id, type: 'tool_calls' };
        }

        /*
        case 'web_search_tool_result': {
          const citations = chunk.content_block.content;

          return [
            {
              data: {
                citations: (citations as any[]).map(
                  (item) =>
                    ({
                      title: item.title,
                      url: item.url,
                    }) as CitationItem,
                ),
              },
              id: context.id,
              type: 'grounding',
            },
          ];
        }
        */

        case 'thinking': {
          const thinkingChunk = chunk.content_block;

          // if there is signature in the thinking block, return both thinking and signature
          if (!!thinkingChunk.signature) {
            return [
              { data: thinkingChunk.thinking, id: context.id, type: 'reasoning' },
              { data: thinkingChunk.signature, id: context.id, type: 'reasoning_signature' },
            ];
          }

          if (typeof thinkingChunk.thinking === 'string')
            return { data: thinkingChunk.thinking, id: context.id, type: 'reasoning' };

          return { data: thinkingChunk, id: context.id, type: 'data' };
        }

        default: {
          break;
        }
      }

      return { data: chunk, id: context.id, type: 'data' };
    }

    case 'content_block_delta': {
      switch (chunk.delta.type) {
        case 'text_delta': {
          let text = chunk.delta.text;
          if (text) {
            const anthropicState = getAnthropicState(context);
            if (anthropicState.needsTextBlockSeparator && anthropicState.hasEmittedText) {
              anthropicState.needsTextBlockSeparator = false;
              let leadingNewlines = 0;
              while (leadingNewlines < 2 && text[leadingNewlines] === '\n') {
                leadingNewlines += 1;
              }
              const missingNewlines = Math.max(
                0,
                2 - (anthropicState.trailingNewlines + leadingNewlines),
              );
              if (missingNewlines > 0) {
                text = '\n'.repeat(missingNewlines) + text;
              }
            }
            anthropicState.hasEmittedText = true;
            if (text.endsWith('\n\n')) {
              anthropicState.trailingNewlines = 2;
            } else if (text.endsWith('\n')) {
              anthropicState.trailingNewlines =
                text.length === 1 ? Math.min(2, anthropicState.trailingNewlines + 1) : 1;
            } else {
              anthropicState.trailingNewlines = 0;
            }
          }
          return { data: text, id: context.id, type: 'text' };
        }

        case 'input_json_delta': {
          const anthropicState = getAnthropicState(context);
          const isServerToolDelta =
            typeof chunk.index === 'number'
              ? anthropicState.serverToolBlockIndices.has(chunk.index)
              : Boolean(anthropicState.inServerToolBlock);
          if (isServerToolDelta) {
            return { data: chunk, id: context.id, type: 'data' };
          }

          const delta = chunk.delta.partial_json;

          const toolCall: StreamToolCallChunkData = {
            function: { arguments: delta },
            index: context.toolIndex || 0,
            type: 'function',
          };

          return {
            data: [toolCall],
            id: context.id,
            type: 'tool_calls',
          } as StreamProtocolToolCallChunk;
        }

        case 'signature_delta': {
          return {
            data: chunk.delta.signature,
            id: context.id,
            type: 'reasoning_signature',
          };
        }

        case 'thinking_delta': {
          return {
            data: chunk.delta.thinking,
            id: context.id,
            type: 'reasoning',
          };
        }

        case 'citations_delta': {
          const citations = (chunk as any).delta.citation;

          if (context.returnedCitationArray) {
            context.returnedCitationArray.push({
              title: citations.title,
              url: citations.url || '',
            } as ChatCitationItem);
          }

          return { data: null, id: context.id, type: 'text' };
        }

        default: {
          break;
        }
      }
      return { data: chunk, id: context.id, type: 'data' };
    }

    case 'message_delta': {
      const aggregatedUsage = convertAnthropicUsage(chunk, context.usage, payload);

      if (aggregatedUsage) {
        context.usage = aggregatedUsage;
      }

      if (aggregatedUsage && (aggregatedUsage.totalTokens ?? 0) > 0) {
        return [
          { data: chunk.delta.stop_reason, id: context.id, type: 'stop' },
          { data: aggregatedUsage, id: context.id, type: 'usage' },
        ];
      }

      return { data: chunk.delta.stop_reason, id: context.id, type: 'stop' };
    }

    case 'message_stop': {
      return [
        ...(context.returnedCitationArray?.length
          ? [
              {
                data: { citations: context.returnedCitationArray },
                id: context.id,
                type: 'grounding',
              },
            ]
          : []),
        { data: 'message_stop', id: context.id, type: 'stop' },
      ] as any;
    }

    case 'content_block_stop': {
      if (context.anthropic) {
        context.anthropic.inServerToolBlock = false;
      }
      return { data: chunk, id: context.id, type: 'data' };
    }

    default: {
      return { data: chunk, id: context.id, type: 'data' };
    }
  }
};

export interface AnthropicStreamOptions {
  callbacks?: ChatStreamCallbacks;
  enableStreaming?: boolean; // Select TPS calculation method (pass false for non-streaming)
  inputStartAt?: number;
  payload?: ChatPayloadForTransformStream;
}

export const AnthropicStream = (
  stream: Stream<Anthropic.MessageStreamEvent> | ReadableStream,
  { callbacks, inputStartAt, enableStreaming = true, payload }: AnthropicStreamOptions = {},
) => {
  const streamStack: StreamContext = { id: '' };

  const readableStream =
    stream instanceof ReadableStream ? stream : convertIterableToStream(stream);

  const transformWithPayload: typeof transformAnthropicStream = (chunk, ctx) =>
    transformAnthropicStream(chunk, ctx, payload);

  return readableStream
    .pipeThrough(createFirstErrorHandleTransformer(undefined, payload?.provider))
    .pipeThrough(
      createTokenSpeedCalculator(transformWithPayload, {
        enableStreaming,
        inputStartAt,
        streamStack,
      }),
    )
    .pipeThrough(createSSEProtocolTransformer((c) => c, streamStack))
    .pipeThrough(createCallbacksTransformer(callbacks));
};
