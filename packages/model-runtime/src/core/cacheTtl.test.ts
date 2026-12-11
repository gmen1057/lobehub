import { describe, expect, it } from 'vitest';

import { resolveTopicCacheTtlMs, TOPIC_CACHE_TTL_MS } from './cacheTtl';

const longMultiTurnMessages = [
  { content: 'Earlier question', role: 'user' as const },
  { content: 'Earlier answer', role: 'assistant' as const },
  { content: 'a'.repeat(120_000), role: 'user' as const },
];

describe('resolveTopicCacheTtlMs', () => {
  it('uses the Anthropic multi-turn gate and explicit overrides', () => {
    // Cold one-off long prompt: 5m, not 1h.
    expect(
      resolveTopicCacheTtlMs({
        messages: [{ content: 'a'.repeat(120_000), role: 'user' }],
        model: 'claude-sonnet-5-5',
        provider: 'anthropic',
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['5m']);

    // Same payload with a real prior user turn: 1h.
    expect(
      resolveTopicCacheTtlMs({
        messages: longMultiTurnMessages,
        model: 'claude-sonnet-5-5',
        provider: 'anthropic',
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['1h']);

    // Explicit caller override wins even for a single turn.
    expect(
      resolveTopicCacheTtlMs({
        cacheTTL: '1h',
        messages: [{ content: 'short', role: 'user' }],
        model: 'claude-sonnet-5-5',
        provider: 'anthropic',
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['1h']);
  });

  it('uses pre-computed token/turn counts from aiAgent', () => {
    expect(
      resolveTopicCacheTtlMs({
        estimatedInputTokens: 30_000,
        messages: [{ content: 'short', role: 'user' }],
        model: 'claude-opus-5-5',
        provider: 'anthropic',
        userTurnCount: 2,
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['1h']);

    expect(
      resolveTopicCacheTtlMs({
        estimatedInputTokens: 30_000,
        messages: longMultiTurnMessages,
        model: 'claude-opus-5-5',
        provider: 'anthropic',
        userTurnCount: 1,
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['5m']);
  });

  it('treats Claude via OpenRouter as Anthropic', () => {
    expect(
      resolveTopicCacheTtlMs({
        messages: longMultiTurnMessages,
        model: 'anthropic/claude-sonnet-5-5',
        provider: 'openrouter',
      }),
    ).toBe(TOPIC_CACHE_TTL_MS['1h']);
  });

  it('maps OpenAI GPT-5.6+/GPT-6 to 30m and GPT-5.4/5.5 to 10m', () => {
    for (const model of [
      'gpt-5.6',
      'gpt-6-luna',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.3-astra',
      'openai/gpt-6.2-sol',
    ]) {
      expect(resolveTopicCacheTtlMs({ model, provider: 'openai' })).toBe(TOPIC_CACHE_TTL_MS['30m']);
    }

    for (const model of ['gpt-5.4', 'gpt-5.5']) {
      expect(resolveTopicCacheTtlMs({ model, provider: 'openai' })).toBe(TOPIC_CACHE_TTL_MS['10m']);
    }

    expect(resolveTopicCacheTtlMs({ model: 'gpt-4o', provider: 'openai' })).toBe(
      TOPIC_CACHE_TTL_MS['5m'],
    );
  });

  it('maps DeepSeek, xAI, Google, Qwen and other providers', () => {
    expect(resolveTopicCacheTtlMs({ model: 'deepseek-chat', provider: 'deepseek' })).toBe(
      TOPIC_CACHE_TTL_MS['1h'],
    );
    expect(resolveTopicCacheTtlMs({ model: 'grok-4', provider: 'xai' })).toBe(
      TOPIC_CACHE_TTL_MS['15m'],
    );
    expect(resolveTopicCacheTtlMs({ model: 'gemini-4-flash', provider: 'google' })).toBe(
      TOPIC_CACHE_TTL_MS['10m'],
    );
    expect(resolveTopicCacheTtlMs({ model: 'gemini-3-pro', provider: 'google' })).toBe(
      TOPIC_CACHE_TTL_MS['5m'],
    );
    expect(resolveTopicCacheTtlMs({ model: 'qwen3-max', provider: 'qwen' })).toBe(
      TOPIC_CACHE_TTL_MS['5m'],
    );
    expect(resolveTopicCacheTtlMs({ model: 'openai/gpt-6.2-sol', provider: 'openrouter' })).toBe(
      TOPIC_CACHE_TTL_MS['5m'],
    );
  });
});
