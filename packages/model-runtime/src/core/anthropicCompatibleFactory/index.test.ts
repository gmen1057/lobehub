// @vitest-environment node
import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_LLM_REQUEST_TIMEOUT_MS } from '../../const/timeout';
import {
  buildDefaultAnthropicPayload,
  createAnthropicCompatibleParams,
  createAnthropicCompatibleRuntime,
  createDefaultAnthropicClient,
  resolveDefaultAnthropicPricingOptions,
} from './index';

vi.mock('@anthropic-ai/sdk', () => {
  const MockAnthropic = vi.fn();
  return { default: MockAnthropic };
});

vi.mock('@lobechat/const', () => ({
  CURRENT_VERSION: '1.0.0-test',
}));

const MockedAnthropic = vi.mocked(Anthropic);

describe('createDefaultAnthropicClient', () => {
  it('should include User-Agent header with current version', () => {
    MockedAnthropic.mockClear();

    createDefaultAnthropicClient({ apiKey: 'test-key' });

    expect(MockedAnthropic).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultHeaders: expect.objectContaining({
          'User-Agent': 'lobehub/1.0.0-test',
        }),
      }),
    );
  });

  it('should preserve caller-provided default headers alongside User-Agent', () => {
    MockedAnthropic.mockClear();

    createDefaultAnthropicClient({
      apiKey: 'test-key',
      defaultHeaders: { 'X-Custom': 'value' },
    });

    const passedOptions = MockedAnthropic.mock.calls[0][0] as any;

    expect(passedOptions.defaultHeaders).toMatchObject({
      'User-Agent': 'lobehub/1.0.0-test',
      'X-Custom': 'value',
    });
    expect(passedOptions.timeout).toBe(DEFAULT_LLM_REQUEST_TIMEOUT_MS);
  });

  it('should default timeout to 26m, disable SDK retries when engine owns retries, and respect explicit overrides', () => {
    MockedAnthropic.mockClear();
    createDefaultAnthropicClient({ apiKey: 'test-key', timeout: 10_000 });
    expect((MockedAnthropic.mock.calls[0][0] as any).timeout).toBe(10_000);
    expect((MockedAnthropic.mock.calls[0][0] as any).maxRetries).toBeUndefined();

    MockedAnthropic.mockClear();
    const Runtime = createAnthropicCompatibleRuntime(
      createAnthropicCompatibleParams({ provider: 'anthropic' as any }),
    );
    new Runtime({ apiKey: 'test-key' });
    expect((MockedAnthropic.mock.calls[0][0] as any).timeout).toBe(DEFAULT_LLM_REQUEST_TIMEOUT_MS);
    expect(DEFAULT_LLM_REQUEST_TIMEOUT_MS).toBe(1_560_000);

    MockedAnthropic.mockClear();
    new Runtime({
      apiKey: 'test-key',
      baseURL: 'http://proxy.test',
      defaultHeaders: {
        'X-Arckep-Token': 'internal-test',
        'x-arckep-retry-owner': 'engine',
      },
    });
    expect((MockedAnthropic.mock.calls[0][0] as any).maxRetries).toBe(0);

    MockedAnthropic.mockClear();
    new Runtime({ apiKey: 'test-key', timeout: 10_000 });
    expect((MockedAnthropic.mock.calls[0][0] as any).timeout).toBe(10_000);
  });
});

describe('Claude 5.x adaptive payloads and thinking.display', () => {
  it('requests summarized adaptive thinking, keeps default effort omitted, and drops obsolete budgets/sampling for Sonnet 5.5', async () => {
    const result = await buildDefaultAnthropicPayload({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'Hello' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      temperature: 0.7,
      top_p: 0.9,
      effort: 'high',
    });
    expect(result.thinking).toEqual({ display: 'summarized', type: 'adaptive' });
    expect(result.output_config).toEqual({ effort: 'high' });
    expect(result.temperature).toBeUndefined();
    expect(result.top_p).toBeUndefined();

    // When effort is not passed, output_config must remain omitted (keep Sonnet 5.5 default high)
    const defaultEffortResult = await buildDefaultAnthropicPayload({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(defaultEffortResult.thinking).toEqual({ display: 'summarized', type: 'adaptive' });
    expect(defaultEffortResult.output_config).toBeUndefined();
  });

  it.each([
    'claude-sonnet-5-6',
    'claude-opus-5-6',
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-fable-5-2',
    'claude-fable-5-1',
  ])(
    'shows adaptive thinking on %s (titles on Claude 5.6) and respects explicit display: "omitted"',
    async (model) => {
      const shown = await buildDefaultAnthropicPayload({
        model,
        messages: [{ role: 'user', content: 'Solve this' }],
        thinking: { budget_tokens: 0, type: 'adaptive' },
      });
      const display = model.endsWith('-5-6') ? 'titles' : 'summarized';
      expect(shown.thinking).toEqual({ display, type: 'adaptive' });

      const omitted = await buildDefaultAnthropicPayload({
        model,
        messages: [{ role: 'user', content: 'Solve this' }],
        thinking: { budget_tokens: 0, display: 'omitted', type: 'adaptive' },
      });
      expect(omitted.thinking).toEqual({ display: 'omitted', type: 'adaptive' });
    },
  );

  it('NEVER attaches display when thinking.type is between_tools (Anthropic rejects display on between_tools with HTTP 400)', async () => {
    const result = await buildDefaultAnthropicPayload({
      model: 'claude-sonnet-5-5',
      messages: [{ role: 'user', content: 'Run tools' }],
      thinking: { budget_tokens: 0, display: 'summarized', type: 'between_tools' },
    });
    expect(result.thinking).toEqual({ type: 'between_tools' });
    expect('display' in (result.thinking as unknown as Record<string, unknown>)).toBe(false);
  });

  it('requests summarized adaptive thinking, drops sampling, and strips trailing assistant prefill for Fable 5.2', async () => {
    const result = await buildDefaultAnthropicPayload({
      model: 'claude-fable-5-2',
      messages: [
        { role: 'user', content: 'Design the architecture' },
        { role: 'assistant', content: 'Sure, starting with:' },
      ],
      temperature: 0.5,
      top_p: 0.8,
      effort: 'xhigh' as any,
    });
    expect(result.thinking).toEqual({ display: 'summarized', type: 'adaptive' });
    expect(result.output_config).toEqual({ effort: 'xhigh' });
    expect(result.temperature).toBeUndefined();
    expect(result.top_p).toBeUndefined();
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe('user');
  });
});

describe('Anthropic 1h prompt cache TTL', () => {
  const sampleTools = [
    {
      function: {
        description: 'Read a file chunk from the knowledge base',
        name: 'readKnowledge',
        parameters: {
          properties: { fileId: { type: 'string' }, offset: { type: 'number' } },
          required: ['fileId'],
          type: 'object',
        },
      },
      type: 'function' as const,
    },
    {
      function: {
        description: 'Search the knowledge base',
        name: 'searchKnowledgeBase',
        parameters: {
          properties: { query: { type: 'string' } },
          required: ['query'],
          type: 'object',
        },
      },
      type: 'function' as const,
    },
  ];

  const collectAllCacheControls = (payload: Anthropic.MessageCreateParams) => {
    const controls: Array<{
      location: 'system' | 'tools' | 'messages';
      value: Anthropic.Messages.CacheControlEphemeral;
    }> = [];

    if (Array.isArray(payload.system)) {
      for (const block of payload.system) {
        if (block.cache_control) {
          controls.push({ location: 'system', value: block.cache_control });
        }
      }
    }

    if (Array.isArray(payload.tools)) {
      for (const tool of payload.tools) {
        if ('cache_control' in tool && tool.cache_control) {
          controls.push({ location: 'tools', value: tool.cache_control });
        }
      }
    }

    for (const message of payload.messages) {
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if ('cache_control' in block && block.cache_control) {
          controls.push({ location: 'messages', value: block.cache_control });
        }
      }
    }

    return controls;
  };

  it('keeps default { type: "ephemeral" } (no ttl property) below 30K tokens', async () => {
    const requestPayload = {
      messages: [
        { content: 'You are a concise assistant.', role: 'system' as const },
        { content: 'Hello, summarize this short note.', role: 'user' as const },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);
    const controls = collectAllCacheControls(result);

    expect(controls).toEqual([
      { location: 'system', value: { type: 'ephemeral' } },
      { location: 'tools', value: { type: 'ephemeral' } },
      { location: 'messages', value: { type: 'ephemeral' } },
    ]);
    for (const entry of controls) {
      expect(Object.keys(entry.value)).toEqual(['type']);
    }
    expect(resolveDefaultAnthropicPricingOptions(requestPayload, result)).toEqual({
      lookupParams: { ttl: '5m' },
    });
  });

  it('switches system, tools, and messages uniformly to ttl: "1h" at >= 30K tokens (no 5m before 1h)', async () => {
    const requestPayload = {
      enabledSearch: true,
      messages: [
        { content: 'System prompt for a long session.', role: 'system' as const },
        { content: 'Earlier question', role: 'user' as const },
        { content: 'Earlier answer', role: 'assistant' as const },
        { content: 'a'.repeat(120_000), role: 'user' as const },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);
    const controls = collectAllCacheControls(result);

    expect(controls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
    ]);
    expect(resolveDefaultAnthropicPricingOptions(requestPayload, result)).toEqual({
      lookupParams: { ttl: '1h' },
    });
  });

  it('keeps a 1h prefix and marks only the moving tool_result tail at 5m on tool-loop continuation', async () => {
    const requestPayload = {
      messages: [
        { content: 'Long system prompt', role: 'system' as const },
        { content: 'Earlier question', role: 'user' as const },
        { content: 'Earlier answer', role: 'assistant' as const },
        { content: 'Read the document', role: 'user' as const },
        {
          content: '',
          role: 'assistant' as const,
          tool_calls: [
            {
              function: { arguments: '{"fileId":"f1"}', name: 'readKnowledge' },
              id: 'toolu_read_1',
              type: 'function' as const,
            },
          ],
        },
        {
          content: 'б'.repeat(62_000),
          role: 'tool' as const,
          tool_call_id: 'toolu_read_1',
        },
      ],
      model: 'claude-haiku-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);
    const controls = collectAllCacheControls(result);

    expect(controls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { type: 'ephemeral' } },
    ]);

    // Anthropic requires monotonically non-increasing TTL: 1h may be followed by
    // 5m, but a 1h marker must never appear after a 5m marker.
    const ttlSequence = controls.map((entry) => entry.value.ttl ?? '5m');
    expect(ttlSequence).toEqual(['1h', '1h', '1h', '5m']);
    const firstFiveMinuteIndex = ttlSequence.indexOf('5m');
    expect(ttlSequence.slice(firstFiveMinuteIndex)).not.toContain('1h');

    expect(resolveDefaultAnthropicPricingOptions(requestPayload, result)).toEqual({
      lookupParams: { ttl: '1h' },
    });
  });

  it('keeps the 1h message breakpoint anchored on the turn-start user message across a multi-step tool loop', async () => {
    const systemMsg = { content: 'Long system prompt', role: 'system' as const };
    const turnStartUser = { content: 'Read the document', role: 'user' as const };
    const toolResult = (id: string, char: string) => ({
      content: char.repeat(130_000),
      role: 'tool' as const,
      tool_call_id: id,
    });
    const toolCall = (id: string) => ({
      content: '',
      role: 'assistant' as const,
      tool_calls: [
        {
          function: { arguments: '{"fileId":"f1}"}', name: 'readKnowledge' },
          id,
          type: 'function' as const,
        },
      ],
    });

    const step1Messages = [
      systemMsg,
      { content: 'Earlier question', role: 'user' as const },
      { content: 'Earlier answer', role: 'assistant' as const },
      turnStartUser,
      toolCall('toolu_step_1'),
      toolResult('toolu_step_1', 'a'),
    ];
    const step2Messages = [
      ...step1Messages,
      toolCall('toolu_step_2'),
      toolResult('toolu_step_2', 'b'),
    ];
    const step3Messages = [
      ...step2Messages,
      toolCall('toolu_step_3'),
      toolResult('toolu_step_3', 'c'),
    ];

    const messageTtlEntries = (payload: any) =>
      payload.messages.flatMap((message: any, index: number) => {
        if (!Array.isArray(message.content)) return [];
        return message.content
          .filter((block: any) => block?.cache_control)
          .map((block: any) => ({
            index,
            role: message.role,
            ttl: block.cache_control.ttl ?? '5m',
          }));
      });

    const results = [];
    for (const messages of [step1Messages, step2Messages, step3Messages]) {
      results.push(
        await buildDefaultAnthropicPayload({
          messages,
          model: 'claude-haiku-5-5',
          tools: sampleTools,
        }),
      );
    }

    const anchorIndices = results.map(
      (result) => messageTtlEntries(result).find((entry: any) => entry.ttl === '1h')?.index,
    );

    // The 1h message breakpoint stays on the turn-start user message (index 2),
    // never shifting forward onto intermediate tool_result messages.
    expect(anchorIndices).toEqual([2, 2, 2]);

    for (const result of results) {
      const entries = messageTtlEntries(result);
      expect(entries.filter((entry: any) => entry.ttl === '1h')).toHaveLength(1);
      expect(entries.at(-1)).toMatchObject({
        index: result.messages.length - 1,
        ttl: '5m',
      });

      const controls = collectAllCacheControls(result);
      expect(controls).toEqual([
        { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
        { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
        { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
        { location: 'messages', value: { type: 'ephemeral' } },
      ]);

      // No intermediate tool_result (steps 1..N-1) is re-written at 1h.
      const intermediateToolResults = result.messages
        .slice(0, -1)
        .filter(
          (message: any) =>
            message.role === 'user' &&
            Array.isArray(message.content) &&
            message.content.some((block: any) => block?.type === 'tool_result'),
        );
      for (const message of intermediateToolResults) {
        expect((message.content as any[]).some((block) => block?.cache_control?.ttl === '1h')).toBe(
          false,
        );
      }
    }
  });

  it('treats a tool result followed by synthetic tool-images user message as a 5m tool-loop continuation', async () => {
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const requestPayload = {
      messages: [
        { content: 'You are a helpful assistant.', role: 'system' as const },
        { content: 'Prior turn question', role: 'user' as const },
        { content: 'Prior turn answer', role: 'assistant' as const },
        { content: 'a'.repeat(160_000), role: 'user' as const },
        {
          content: '',
          role: 'assistant' as const,
          tool_calls: [
            {
              function: { arguments: '{"prompt":"cat"}', name: 'generate_image' },
              id: 'toolu_img_loop_1',
              type: 'function' as const,
            },
          ],
        },
        {
          content: 'Image generated',
          role: 'tool' as const,
          tool_call_id: 'toolu_img_loop_1',
        },
        {
          content: [
            { text: 'Images returned by tool generate_image:', type: 'text' as const },
            {
              image_url: { url: `data:image/png;base64,${tinyPngBase64}` },
              type: 'image_url' as const,
            },
          ],
          role: 'user' as const,
        },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);
    const controls = collectAllCacheControls(result);

    // system (1h) + tools (1h) + turn-start user (1h) + tool_result tail (5m)
    expect(controls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { type: 'ephemeral' } },
    ]);

    const lastMessageBlocks = result.messages.at(-1)?.content as any[];
    expect(lastMessageBlocks[0]).toMatchObject({
      cache_control: { type: 'ephemeral' },
      tool_use_id: 'toolu_img_loop_1',
      type: 'tool_result',
    });
    expect(lastMessageBlocks.at(-1)?.cache_control).toBeUndefined();
  });

  it('does not upgrade to 1h on a short chat carrying a large 2MB base64 image', async () => {
    const twoMbBase64 = 'A'.repeat(2_000_000);
    const requestPayload = {
      messages: [
        { content: 'You are a vision assistant.', role: 'system' as const },
        {
          content: [
            { text: 'What is shown on this image?', type: 'text' as const },
            {
              image_url: { url: `data:image/png;base64,${twoMbBase64}` },
              type: 'image_url' as const,
            },
          ],
          role: 'user' as const,
        },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);
    const controls = collectAllCacheControls(result);

    expect(controls).toEqual([
      { location: 'system', value: { type: 'ephemeral' } },
      { location: 'tools', value: { type: 'ephemeral' } },
      { location: 'messages', value: { type: 'ephemeral' } },
    ]);
    expect(resolveDefaultAnthropicPricingOptions(requestPayload, result)).toEqual({
      lookupParams: { ttl: '5m' },
    });
  });

  it('respects explicit cacheTTL overrides without breaking configured TTL', async () => {
    const forcedFiveMin = await buildDefaultAnthropicPayload({
      cacheTTL: '5m',
      messages: [
        { content: 'System prompt', role: 'system' },
        { content: 'a'.repeat(160_000), role: 'user' },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    });

    expect(collectAllCacheControls(forcedFiveMin)).toEqual([
      { location: 'system', value: { type: 'ephemeral' } },
      { location: 'tools', value: { type: 'ephemeral' } },
      { location: 'messages', value: { type: 'ephemeral' } },
    ]);

    const forcedOneHour = await buildDefaultAnthropicPayload({
      cacheTTL: '1h',
      messages: [
        { content: 'System prompt', role: 'system' },
        { content: 'Short message', role: 'user' },
      ],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    });

    expect(collectAllCacheControls(forcedOneHour)).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
    ]);
  });

  it('emits zero cache_control blocks when enabledContextCaching is false, even at 180K tokens', async () => {
    const requestPayload = {
      cacheTTL: '1h' as const,
      enabledContextCaching: false,
      messages: [
        { content: 'Compress this conversation.', role: 'system' as const },
        { content: 'a'.repeat(720_000), role: 'user' as const },
      ],
      model: 'claude-haiku-5-5',
      tools: sampleTools,
    };

    const result = await buildDefaultAnthropicPayload(requestPayload);

    expect(collectAllCacheControls(result)).toEqual([]);
    expect(resolveDefaultAnthropicPricingOptions(requestPayload, result)).toBeUndefined();
  });

  it('keeps monotonic 1h TTL when Claude 5.x pops trailing assistant prefill or last block is thinking', async () => {
    const prefillPayload = {
      messages: [
        { content: 'System prompt', role: 'system' as const },
        { content: 'Earlier question', role: 'user' as const },
        { content: 'Earlier answer', role: 'assistant' as const },
        { content: 'a'.repeat(120_000), role: 'user' as const },
        { content: 'Draft prefill:', role: 'assistant' as const },
      ],
      model: 'claude-fable-5-2',
      tools: sampleTools,
    };

    const prefillResult = await buildDefaultAnthropicPayload(prefillPayload);
    const prefillControls = collectAllCacheControls(prefillResult);
    expect(prefillControls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
    ]);
    expect(resolveDefaultAnthropicPricingOptions(prefillPayload, prefillResult)).toEqual({
      lookupParams: { ttl: '1h' },
    });

    const thinkingLastPayload = {
      messages: [
        { content: 'System prompt', role: 'system' as const },
        { content: 'Earlier question', role: 'user' as const },
        { content: 'Earlier answer', role: 'assistant' as const },
        { content: 'a'.repeat(120_000), role: 'user' as const },
        {
          content: [
            { text: 'Answer text', type: 'text' as const },
            { signature: 'sig_1', thinking: 'Internal reasoning', type: 'thinking' as const },
          ],
          role: 'assistant' as const,
        },
      ],
      model: 'claude-3-7-sonnet-20250219',
      tools: sampleTools,
    };

    const thinkingResult = await buildDefaultAnthropicPayload(thinkingLastPayload);
    const thinkingControls = collectAllCacheControls(thinkingResult);
    expect(thinkingControls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
    ]);
    expect(resolveDefaultAnthropicPricingOptions(thinkingLastPayload, thinkingResult)).toEqual({
      lookupParams: { ttl: '1h' },
    });
  });

  it('preserves byte-identical Anthropic cache prefix on forceFinish with preserved tools, unchanged system, and trailing user prompt after tool_result', async () => {
    const systemMsg = { content: 'System prompt for agent session.', role: 'system' as const };
    const priorHistory = [
      systemMsg,
      { content: 'Earlier question', role: 'user' as const },
      { content: 'Earlier answer', role: 'assistant' as const },
      { content: 'Analyze all project modules.', role: 'user' as const },
      {
        content: '',
        role: 'assistant' as const,
        tool_calls: [
          {
            function: { arguments: '{"fileId":"f1"}', name: 'readKnowledge' },
            id: 'toolu_step_1',
            type: 'function' as const,
          },
        ],
      },
      {
        content: 'Module 1 contents: ' + 'x'.repeat(130_000),
        role: 'tool' as const,
        tool_call_id: 'toolu_step_1',
      },
    ];

    const stepN = await buildDefaultAnthropicPayload({
      enabledSearch: true,
      messages: priorHistory,
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    });

    const nextStepMessages = [
      ...priorHistory,
      {
        content: '',
        role: 'assistant' as const,
        tool_calls: [
          {
            function: { arguments: '{"fileId":"f2"}', name: 'readKnowledge' },
            id: 'toolu_step_2',
            type: 'function' as const,
          },
        ],
      },
      {
        content: 'Module 2 contents: ' + 'y'.repeat(60_000),
        role: 'tool' as const,
        tool_call_id: 'toolu_step_2',
      },
    ];

    const forceFinishInstruction =
      'You have reached the maximum step limit for this turn. Summarize progress without calling tools.';

    const stepNPlus1Normal = await buildDefaultAnthropicPayload({
      enabledSearch: true,
      messages: nextStepMessages,
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    });

    const stepNPlus1ForceFinish = await buildDefaultAnthropicPayload({
      enabledSearch: true,
      messages: [...nextStepMessages, { content: forceFinishInstruction, role: 'user' as const }],
      model: 'claude-sonnet-5-5',
      tools: sampleTools,
    });

    // 1) system and tools (including web_search + cache_control breakpoints) are 100% byte-identical
    expect(stepNPlus1ForceFinish.system).toEqual(stepN.system);
    expect(stepNPlus1ForceFinish.tools).toEqual(stepN.tools);
    expect(stepNPlus1ForceFinish.system).toEqual(stepNPlus1Normal.system);
    expect(stepNPlus1ForceFinish.tools).toEqual(stepNPlus1Normal.tools);

    // 2) Every prior message prefix up to step N is byte-identical once step N's moving tail cache_control is ignored
    const stripCacheControl = (value: unknown) =>
      JSON.parse(JSON.stringify(value, (key, val) => (key === 'cache_control' ? undefined : val)));
    expect(
      stripCacheControl(stepNPlus1ForceFinish.messages.slice(0, stepN.messages.length)),
    ).toEqual(stripCacheControl(stepN.messages));

    // 3) Consecutive tool_result + trailing user forceFinish message merge into a single user message
    //    with tool_result strictly first and the forceFinish instruction text block trailing with cache_control
    expect(stepNPlus1ForceFinish.messages).toHaveLength(stepNPlus1Normal.messages.length);
    const mergedLastMessage = stepNPlus1ForceFinish.messages.at(-1)!;
    expect(mergedLastMessage.role).toBe('user');
    const lastBlocks = mergedLastMessage.content as unknown as Array<Record<string, unknown>>;
    expect(lastBlocks).toHaveLength(2);
    expect(lastBlocks[0]).toEqual(
      stripCacheControl((stepNPlus1Normal.messages.at(-1)!.content as Array<unknown>)[0]),
    );
    expect(lastBlocks[0].type).toBe('tool_result');
    expect(lastBlocks[1]).toEqual({
      cache_control: { ttl: '1h', type: 'ephemeral' },
      text: forceFinishInstruction,
      type: 'text',
    });

    // 4) Uniform cache TTL and <= 4 total cache_control blocks across system + tools + messages
    const controls = collectAllCacheControls(stepNPlus1ForceFinish);
    expect(controls).toEqual([
      { location: 'system', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'tools', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
      { location: 'messages', value: { ttl: '1h', type: 'ephemeral' } },
    ]);
  });
});

describe('direct Anthropic payload size', () => {
  it('returns a permanent local 413 before calling the SDK in either stream mode', async () => {
    const create = vi.fn();
    const Runtime = createAnthropicCompatibleRuntime(
      createAnthropicCompatibleParams({
        customClient: { createClient: () => ({ messages: { create } }) as unknown as Anthropic },
        provider: 'anthropic',
        requestLimitBytes: 800,
      }),
    );
    const runtime = new Runtime({ apiKey: 'test' });
    for (const stream of [false, true]) {
      await expect(
        runtime.chat(
          {
            messages: [{ role: 'user', content: 'hello' }],
            model: 'claude-sonnet-4-5',
            stream,
          },
          { user: 'ю'.repeat(800) },
        ),
      ).rejects.toMatchObject({
        error: { code: 'request_too_large', retrySafe: false, status: 413 },
        status: 413,
      });
    }
    await expect(
      runtime.generateObject({
        messages: [{ role: 'user', content: 'ю'.repeat(800) }],
        model: 'claude-sonnet-4-5',
        schema: { name: 'result', schema: { properties: {}, type: 'object' } },
      }),
    ).rejects.toMatchObject({ error: { retrySafe: false, status: 413 } });
    expect(create).not.toHaveBeenCalled();
  });
  it('enforces the serialized limit after history pruning while retaining every current attachment', async () => {
    const inline = {
      type: 'image_url' as const,
      image_url: { url: 'data:image/png;base64,' + 'AAAA'.repeat(64) },
    };
    const payload = {
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'user' as const, content: Array.from({ length: 10 }, () => inline) },
        { role: 'assistant' as const, content: 'ok' },
        { role: 'user' as const, content: Array.from({ length: 6 }, () => inline) },
      ],
    };
    const params = createAnthropicCompatibleParams({ provider: 'anthropic' });
    const wire = await params.chatCompletion!.handlePayload!(payload, {});
    expect(
      (wire.messages[0].content as Anthropic.ContentBlockParam[]).filter((p) => p.type === 'image'),
    ).toHaveLength(6);
    expect(wire.messages[2].content).toHaveLength(6);
    const create = vi.fn();
    const Runtime = createAnthropicCompatibleRuntime({
      ...params,
      customClient: { createClient: () => ({ messages: { create } }) as unknown as Anthropic },
      requestLimitBytes: Buffer.byteLength(JSON.stringify({ ...wire, stream: true })) - 1,
    });
    await expect(new Runtime({ apiKey: 'test' }).chat(payload)).rejects.toMatchObject({
      status: 413,
      error: { retrySafe: false },
    });
    expect(create).not.toHaveBeenCalled();
  });
});

describe.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('%s', (model) => {
  it('sends an edited history with signed thinking intact and no prefill or sampling', async () => {
    const signed = { signature: 'signed', thinking: '', type: 'thinking' as const };
    const result = await buildDefaultAnthropicPayload(
      {
        effort: 'medium',
        messages: [
          { content: 'Запомни слово маяк. Ответь ОК', role: 'user' },
          { content: [signed, { text: 'ОК', type: 'text' }], role: 'assistant' },
          { content: 'Какое слово?', role: 'user' },
          { content: 'prefill', role: 'assistant' },
        ],
        model,
        temperature: 0.5,
        thinking: { budget_tokens: 0, type: 'between_tools' },
      },
      {},
      undefined,
      true,
    );
    expect(result.messages).toHaveLength(3);
    expect(result.messages[1].content[0]).toEqual(signed);
    expect(result.thinking).toEqual({ display: 'titles', type: 'adaptive' });
    expect(result.output_config).toEqual({ effort: 'medium' });
    expect(result.temperature).toBeUndefined();
  });

  it('never calls a different provider or a user endpoint', async () => {
    const { ModelRuntime } = await import('../ModelRuntime');
    const chat = vi.fn();
    for (const [id, baseURL] of [
      ['openrouter', 'https://example.org'],
      ['anthropic', 'https://example.org'],
    ]) {
      const runtime = new ModelRuntime({ baseURL, chat, id } as any);
      await expect(runtime.chat({ messages: [], model })).rejects.toThrow('Studio Anthropic');
    }
    expect(chat).not.toHaveBeenCalled();
    const baseURL = 'http://127.0.0.1:8202/api/billing-proxy/anthropic';
    await new ModelRuntime({ baseURL, chat, id: 'anthropic' } as any).chat({ messages: [], model });
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
