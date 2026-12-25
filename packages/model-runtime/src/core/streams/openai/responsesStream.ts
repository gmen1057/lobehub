import type { ChatCitationItem, ChatMessageError } from '@lobechat/types';
import type OpenAI from 'openai';
import type { Stream } from 'openai/streaming';

import { AgentRuntimeErrorType } from '../../../types/error';
import { convertOpenAIResponseUsage } from '../../usageConverters';
import type {
  ChatPayloadForTransformStream,
  StreamContext,
  StreamProtocolChunk,
  StreamProtocolToolCallChunk,
  StreamToolCallChunkData,
} from '../protocol';
import {
  convertIterableToStream,
  createCallbacksTransformer,
  createFirstErrorHandleTransformer,
  createSSEProtocolTransformer,
  createTokenSpeedCalculator,
  FIRST_CHUNK_ERROR_KEY,
} from '../protocol';
import { budgetReason, finishBudgetFrame, type OpenAIStreamOptions } from './openai';

// The SDK union may predate server video reads. Added items can omit execution.
const isVideoRead = (item: { type: string }) =>
  item?.type === 'video_read_call' || item?.type === 'video_read_call_output';

// arckep: with `store: false` OpenAI keeps nothing between steps. Unless these items come back in the next
// request, the model loses the pages it has found and its own notes, and searches again (#chat-review-1225).
const replayItem = (item: any, provider?: string): StreamProtocolChunk[] => {
  if (provider !== 'openai') return [];
  const keep =
    item?.type === 'web_search_call' ||
    item?.type === 'message' ||
    (item?.type === 'reasoning' && !!item.encrypted_content);
  return keep ? [{ data: item, id: item.id, type: 'response_item' }] : [];
};

const transformOpenAIStream = (
  chunk:
    | OpenAI.Responses.ResponseStreamEvent
    | {
        annotation: {
          end_index: number;
          start_index: number;
          title: string;
          type: 'url_citation';
          url: string;
        };
        item_id: string;
        type: 'response.output_text.annotation.added';
      },
  streamContext: StreamContext,
  payload?: ChatPayloadForTransformStream,
): StreamProtocolChunk | StreamProtocolChunk[] => {
  // Remove frames before any fallback, including diagnostics and no-usage terminals.
  if ('item' in chunk && chunk.item && isVideoRead(chunk.item)) return [];
  if (
    'response' in chunk &&
    Array.isArray(chunk.response?.output) &&
    chunk.response.output.some(isVideoRead)
  ) {
    chunk = {
      ...chunk,
      response: {
        ...chunk.response,
        output: chunk.response.output.filter((item) => !isVideoRead(item)),
      },
    };
  }

  // handle the first chunk error
  if (FIRST_CHUNK_ERROR_KEY in chunk) {
    delete chunk[FIRST_CHUNK_ERROR_KEY];
    // @ts-ignore
    delete chunk['name'];
    // @ts-ignore
    delete chunk['stack'];

    const rawChunk = chunk as Record<string, unknown>;
    const errorData = {
      body: chunk,
      message:
        'message' in chunk
          ? typeof chunk.message === 'string'
            ? chunk.message
            : JSON.stringify(chunk)
          : JSON.stringify(chunk),
      type:
        'errorType' in chunk
          ? (chunk.errorType as typeof AgentRuntimeErrorType.ProviderBizError)
          : AgentRuntimeErrorType.ProviderBizError,
    } satisfies ChatMessageError;
    return {
      data: {
        ...errorData,
        ...(rawChunk.code !== undefined ? { code: rawChunk.code } : {}),
        ...(rawChunk.details !== undefined ? { details: rawChunk.details } : {}),
        ...(rawChunk.retrySafe !== undefined ? { retrySafe: rawChunk.retrySafe } : {}),
        ...(rawChunk.status !== undefined ? { status: rawChunk.status } : {}),
      },
      id: 'first_chunk_error',
      type: 'error',
    };
  }

  try {
    switch (chunk.type) {
      case 'response.created': {
        streamContext.id = chunk.response.id;
        streamContext.returnedCitationArray = [];

        return { data: chunk.response.status, id: streamContext.id, type: 'data' };
      }

      case 'response.output_item.added': {
        switch (chunk.item.type) {
          case 'function_call': {
            streamContext.toolIndex =
              typeof streamContext.toolIndex === 'undefined' ? 0 : streamContext.toolIndex + 1;
            streamContext.tool = {
              id: chunk.item.call_id,
              index: streamContext.toolIndex,
              name: chunk.item.name,
            };

            return {
              data: [
                {
                  function: { arguments: chunk.item.arguments, name: chunk.item.name },
                  id: chunk.item.call_id,
                  index: streamContext.toolIndex!,
                  type: 'function',
                } satisfies StreamToolCallChunkData,
              ],
              id: streamContext.id,
              type: 'tool_calls',
            } satisfies StreamProtocolToolCallChunk;
          }
        }

        return { data: chunk.item, id: streamContext.id, type: 'data' };
      }

      case 'response.function_call_arguments.delta': {
        return {
          data: [
            {
              function: { arguments: chunk.delta, name: streamContext.tool?.name },
              id: streamContext.tool?.id,
              index: streamContext.toolIndex!,
              type: 'function',
            } satisfies StreamToolCallChunkData,
          ],
          id: streamContext.id,
          type: 'tool_calls',
        } satisfies StreamProtocolToolCallChunk;
      }
      case 'response.output_text.delta': {
        return { data: chunk.delta, id: chunk.item_id, type: 'text' };
      }

      case 'response.reasoning_summary_part.added': {
        if (!streamContext.startReasoning) {
          streamContext.startReasoning = true;
          return { data: '', id: chunk.item_id, type: 'reasoning' };
        } else {
          return { data: '\n', id: chunk.item_id, type: 'reasoning' };
        }
      }

      case 'response.reasoning_summary_text.delta': {
        return { data: chunk.delta, id: chunk.item_id, type: 'reasoning' };
      }

      case 'response.output_text.annotation.added': {
        const citations = chunk.annotation;

        if (streamContext.returnedCitationArray) {
          streamContext.returnedCitationArray.push({
            title: citations.title,
            url: citations.url || '',
          } as ChatCitationItem);
        }

        return { data: null, id: chunk.item_id, type: 'text' };
      }

      case 'response.output_item.done': {
        if (chunk.item?.type === 'reasoning') {
          const encryptedContent = (chunk.item as { encrypted_content?: unknown })
            .encrypted_content;
          if (typeof encryptedContent === 'string' && encryptedContent.length > 0) {
            return [
              { data: encryptedContent, id: chunk.item.id, type: 'reasoning_encrypted' },
              ...replayItem(chunk.item, payload?.provider),
            ];
          }
        }

        if (streamContext.returnedCitationArray?.length) {
          return [
            {
              data: { citations: streamContext.returnedCitationArray },
              id: chunk.item.id,
              type: 'grounding',
            },
            ...replayItem(chunk.item, payload?.provider),
          ];
        }

        const replay = replayItem(chunk.item, payload?.provider);
        return replay.length ? replay : { data: null, id: chunk.item.id, type: 'text' };
      }

      case 'response.incomplete':
      case 'response.completed': {
        const { id, incomplete_details, usage } = chunk.response;
        const terminal: StreamProtocolChunk[] = [];
        if (usage) {
          terminal.push({ data: convertOpenAIResponseUsage(usage, payload), id, type: 'usage' });
        }
        if (chunk.type === 'response.incomplete') {
          const reason = budgetReason(chunk.response) ?? budgetReason(chunk);
          terminal.push({ data: incomplete_details?.reason || 'incomplete', id, type: 'stop' });
          return finishBudgetFrame(streamContext, reason, id, terminal);
        }

        if (!usage) terminal.push({ data: chunk, id: streamContext.id, type: 'data' });
        terminal.push({ data: chunk.response.status ?? 'completed', id, type: 'stop' });
        return terminal;
      }

      default: {
        return { data: chunk, id: streamContext.id, type: 'data' };
      }
    }
  } catch (e) {
    const errorName = 'StreamChunkError';
    console.error(`[${errorName}]`, e);
    console.error(`[${errorName}] raw chunk:`, chunk);

    const err = e as Error;

    const errorData = {
      body: {
        message:
          'chat response streaming chunk parse error, please contact your API Provider to fix it.',
        context: { error: { message: err.message, name: err.name }, chunk },
      },
      type: errorName,
    } as ChatMessageError;

    return { data: errorData, id: streamContext.id, type: 'error' };
  }
};

export const OpenAIResponsesStream = (
  stream: Stream<OpenAI.Responses.ResponseStreamEvent> | ReadableStream,
  {
    callbacks,
    bizErrorTypeTransformer,
    inputStartAt,
    enableStreaming = true,
    payload,
  }: OpenAIStreamOptions = {},
) => {
  const streamStack: StreamContext = { id: '' };

  const readableStream =
    stream instanceof ReadableStream ? stream : convertIterableToStream(stream);

  // use closure to pass payload to transformOpenAIStream
  const transformWithPayload: typeof transformOpenAIStream = (chunk, streamContext) =>
    transformOpenAIStream(chunk, streamContext, payload);

  return (
    readableStream
      // 1. handle the first error if exist
      // provider like huggingface or minimax will return error in the stream,
      // so in the first Transformer, we need to handle the error
      .pipeThrough(createFirstErrorHandleTransformer(bizErrorTypeTransformer, payload?.provider))
      .pipeThrough(
        createTokenSpeedCalculator(transformWithPayload, {
          enableStreaming,
          inputStartAt,
          streamStack,
        }),
      )
      .pipeThrough(createSSEProtocolTransformer((c) => c, streamStack))
      .pipeThrough(createCallbacksTransformer(callbacks))
  );
};
