import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';

import { convertAnthropicUsage } from './anthropic';

describe('convertAnthropicUsage', () => {
  it('should convert message_start usage with cache information', () => {
    const event = {
      type: 'message_start',
      message: {
        id: 'msg_1',
        usage: {
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 10,
          input_tokens: 100,
          output_tokens: 5,
        },
      },
    } as unknown as Anthropic.MessageStreamEvent;

    const usage = convertAnthropicUsage(event);

    expect(usage).toEqual({
      inputCacheMissTokens: 100,
      inputCachedTokens: 10,
      inputWriteCacheTokens: 20,
      totalInputTokens: 130,
      totalOutputTokens: 5,
      totalTokens: 135,
    });
  });

  it('should treat message_delta output_tokens as cumulative rather than adding to message_start', () => {
    const previousUsage = {
      inputCacheMissTokens: 100,
      inputCachedTokens: 10,
      inputWriteCacheTokens: 20,
      totalInputTokens: 130,
      totalOutputTokens: 5,
    };

    const deltaEvent = {
      type: 'message_delta',
      delta: {
        stop_reason: 'end_turn',
      },
      usage: {
        output_tokens: 8,
      },
    } as unknown as Anthropic.MessageStreamEvent;

    const usage = convertAnthropicUsage(deltaEvent, previousUsage);

    expect(usage).toEqual({
      inputCacheMissTokens: 100,
      inputCachedTokens: 10,
      inputWriteCacheTokens: 20,
      totalInputTokens: 130,
      totalOutputTokens: 8,
      totalTokens: 138,
    });
  });

  it('should take latest cumulative output_tokens across multiple message_delta events', () => {
    const startUsage = convertAnthropicUsage({
      type: 'message_start',
      message: {
        id: 'msg_multi',
        usage: {
          input_tokens: 200,
          output_tokens: 4,
        },
      },
    } as unknown as Anthropic.MessageStreamEvent);

    const delta1 = convertAnthropicUsage(
      {
        type: 'message_delta',
        delta: { stop_reason: null },
        usage: { output_tokens: 40 },
      } as unknown as Anthropic.MessageStreamEvent,
      startUsage,
    );
    const delta2 = convertAnthropicUsage(
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 120 },
      } as unknown as Anthropic.MessageStreamEvent,
      delta1,
    );

    expect(delta1).toEqual({
      inputCacheMissTokens: 200,
      inputCachedTokens: undefined,
      inputWriteCacheTokens: undefined,
      totalInputTokens: 200,
      totalOutputTokens: 40,
      totalTokens: 240,
    });
    expect(delta2).toEqual({
      inputCacheMissTokens: 200,
      inputCachedTokens: undefined,
      inputWriteCacheTokens: undefined,
      totalInputTokens: 200,
      totalOutputTokens: 120,
      totalTokens: 320,
    });
  });

  it('should keep previous usage when delta has no tokens', () => {
    const previousUsage = {
      totalInputTokens: 50,
      totalOutputTokens: 2,
    };

    const deltaEvent = {
      type: 'message_delta',
      delta: {
        stop_reason: 'end_turn',
      },
      usage: null,
    } as unknown as Anthropic.MessageStreamEvent;

    const usage = convertAnthropicUsage(deltaEvent, previousUsage);

    expect(usage).toEqual({
      totalInputTokens: 50,
      totalOutputTokens: 2,
      totalTokens: 52,
    });
  });

  it('should return undefined when delta has no usage and no context', () => {
    const deltaEvent = {
      type: 'message_delta',
      delta: {
        stop_reason: 'end_turn',
      },
      usage: null,
    } as unknown as Anthropic.MessageStreamEvent;

    const usage = convertAnthropicUsage(deltaEvent);

    expect(usage).toBeUndefined();
  });
});
