// @vitest-environment node
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { describe, expect, it, vi } from 'vitest';

import { AnthropicStream } from './anthropic';
import { GoogleGenerativeAIStream } from './google';
import { OpenAIStream } from './openai/openai';
import { OpenAIResponsesStream } from './openai/responsesStream';
import { QwenAIStream } from './qwen';
import { createReadableStream, readStreamChunk } from './utils';

const usage = { completion_tokens: 3, prompt_tokens: 5, total_tokens: 8 };
const chat = {
  choices: [{ delta: { content: 'хвост' }, finish_reason: 'length', index: 0 }],
  citations: ['https://example.org/'],
  id: 'chat',
  usage,
};

const fixtures = [
  {
    name: 'Responses',
    convert: OpenAIResponsesStream,
    frames: (arckep_budget: unknown) => [
      {
        type: 'response.incomplete',
        response: {
          arckep_budget,
          id: 'resp',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [],
          status: 'incomplete',
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
        },
      },
    ],
    text: '',
  },
  ...[OpenAIStream, QwenAIStream].map((convert) => ({
    convert,
    frames: (arckep_budget: unknown) => [{ ...chat, arckep_budget }],
    name: convert.name,
    text: 'хвост',
  })),
  {
    name: 'Anthropic',
    convert: AnthropicStream,
    frames: (arckep_budget: unknown) => [
      {
        type: 'message_delta',
        arckep_budget,
        delta: { stop_reason: 'max_tokens' },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ],
    text: '',
  },
  {
    name: 'Google',
    convert: GoogleGenerativeAIStream,
    frames: (arckep_budget: unknown) => [
      { arckep_budget, candidates: [{ finishReason: 'MAX_TOKENS' }] },
    ],
    text: '',
  },
];

describe.each(fixtures)('$name', ({ convert, frames, text }) => {
  it.each(['budget_exhausted', 'budget_limit'] as const)(
    'emits one %s after native chunks',
    async (reason) => {
      const onCompletion = vi.fn();
      const wire = (
        await readStreamChunk(
          convert(createReadableStream<unknown>(frames({ reason })), {
            callbacks: { onCompletion },
          }),
        )
      ).join('');
      expect(wire).not.toContain('event: error');
      expect(wire.match(/event: stop/g)).toHaveLength(1);
      expect(wire.indexOf('event: stop')).toBeGreaterThan(wire.indexOf('event: usage'));
      expect(onCompletion).toHaveBeenCalledTimes(1);
      const [result] = onCompletion.mock.calls[0];
      expect(result).toMatchObject({ stopReason: reason, text });
      if (convert !== GoogleGenerativeAIStream) expect(result.usage.totalOutputTokens).toBe(3);
      if (convert === OpenAIStream)
        expect(result.grounding.citations[0].url).toBe(chat.citations[0]);
    },
  );

  it('does not infer budget from a native limit or an unknown marker', async () => {
    const onCompletion = vi.fn();
    await readStreamChunk(
      convert(createReadableStream<unknown>(frames({ reason: 'other' })), {
        callbacks: { onCompletion },
      }),
    );
    expect(onCompletion.mock.calls[0][0].stopReason ?? '').not.toMatch(/^budget/);
  });
});

it('retains the extension through the real OpenAI SDK and a trailing usage-only chunk', async () => {
  const frames = [
    { ...chat, arckep_budget: { reason: 'budget_limit' }, usage: undefined },
    { choices: [], id: 'chat', usage },
  ];
  const transport = vi.fn(
    async () =>
      new Response(
        frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const sdk = new OpenAI({ apiKey: 'test', fetch: transport });
  const source = await sdk.chat.completions.create({ messages: [], model: 'test', stream: true });
  const onCompletion = vi.fn();
  await readStreamChunk(OpenAIStream(source, { callbacks: { onCompletion } }));
  expect(transport).toHaveBeenCalledTimes(1);
  expect(onCompletion.mock.calls[0][0]).toMatchObject({
    stopReason: 'budget_limit',
    text: 'хвост',
    usage: { totalTokens: 8 },
  });
});

it('retains a terminal with empty output through the OpenAI Responses SDK', async () => {
  const frame = {
    response: {
      arckep_budget: { reason: 'budget_limit' },
      id: 'resp',
      output: [],
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    },
    sequence_number: 1,
    type: 'response.incomplete',
  };
  const fetch = vi.fn(
    async () =>
      new Response('event: response.incomplete\ndata: ' + JSON.stringify(frame) + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  );
  const sdk = new OpenAI({ apiKey: 'test', fetch });
  const stream = await sdk.responses.create({ input: 'test', model: 'test', stream: true });
  const onCompletion = vi.fn();
  await readStreamChunk(OpenAIResponsesStream(stream, { callbacks: { onCompletion } }));
  expect(fetch).toHaveBeenCalledOnce();
  expect(onCompletion.mock.calls[0][0]).toMatchObject({ stopReason: 'budget_limit', text: '' });
});

it('keeps DeepSeek accounting and one budget stop across duplicate terminal frames', async () => {
  const frame = {
    ...chat,
    arckep_budget: { reason: 'budget_limit' },
    choices: [{ delta: {}, finish_reason: 'length', index: 0 }],
  };
  const onCompletion = vi.fn();
  const wire = (
    await readStreamChunk(
      OpenAIStream(createReadableStream([frame, frame]), {
        callbacks: { onCompletion },
        payload: { model: 'deepseek-flash', provider: 'deepseek' },
      }),
    )
  ).join('');
  expect(wire.match(/event: stop/g)).toHaveLength(1);
  expect(onCompletion.mock.calls[0][0]).toMatchObject({
    stopReason: 'budget_limit',
    usage: { totalTokens: 8 },
  });
});

it('passes a native max_tokens delta through the Anthropic SDK', async () => {
  const frames = [
    {
      type: 'message_delta',
      delta: { stop_reason: 'max_tokens' },
      arckep_budget: { reason: 'budget_limit' },
      usage: { output_tokens: 3 },
    },
    { type: 'message_stop' },
  ];
  const fetch = vi.fn(
    async () =>
      new Response(
        frames
          .map((frame) => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
          .join(''),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const sdk = new Anthropic({ apiKey: 'test', fetch });
  const stream = await sdk.messages.create({
    max_tokens: 3,
    messages: [],
    model: 'test',
    stream: true,
  });
  const onCompletion = vi.fn();
  await readStreamChunk(AnthropicStream(stream, { callbacks: { onCompletion } }));
  expect(fetch).toHaveBeenCalledOnce();
  expect(onCompletion.mock.calls[0][0].stopReason).toBe('budget_limit');
});

it('checks the Google SDK projection of the native limit frame', async () => {
  const response = {
    arckep_budget: { reason: 'budget_exhausted' },
    candidates: [{ content: { parts: [{ text: 'часть' }] }, finishReason: 'MAX_TOKENS' }],
  };
  const fetch = vi.fn(
    async () =>
      new Response('data: ' + JSON.stringify(response) + '\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
  );
  vi.stubGlobal('fetch', fetch);
  try {
    const sdk = new GoogleGenAI({
      apiKey: 'test',
      httpOptions: { baseUrl: 'http://localhost.invalid' },
    });
    const stream = await sdk.models.generateContentStream({ contents: 'test', model: 'test' });
    const frames = [];
    for await (const frame of stream) frames.push(frame);
    expect(fetch).toHaveBeenCalledOnce();
    const onCompletion = vi.fn();
    const onBudgetTail = vi.fn();
    await readStreamChunk(
      GoogleGenerativeAIStream(createReadableStream(frames), {
        callbacks: { onBudgetTail, onCompletion },
      }),
    );
    expect(frames[0]).not.toHaveProperty('arckep_budget');
    expect(onCompletion.mock.calls[0][0].stopReason).toBe('MAX_TOKENS');
    expect(onBudgetTail).toHaveBeenCalledWith('часть');
  } finally {
    vi.unstubAllGlobals();
  }
});
