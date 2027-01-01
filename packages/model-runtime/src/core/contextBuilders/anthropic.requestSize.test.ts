// @vitest-environment node
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OpenAIChatMessage } from '../../types';
import {
  AnthropicRequestTooLarge,
  assertAnthropicRequestSize,
  buildAnthropicMessages,
} from './anthropic';

const image = (n: number) => ({
  image_url: { url: `https://example.test/photo/${n}` },
  type: 'image_url' as const,
});
const placeholder =
  '[Изображение убрано из контекста: лимит провайдера на размер картинок в длинном чате. Нужный референс прикрепите заново в новом сообщении или начните новый чат.]';

describe('direct Anthropic history before media loading', () => {
  const fetchImage = vi.fn(
    async (_url: string) => new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } }),
  );

  beforeEach(() => {
    fetchImage.mockClear();
    // Exercise the actual imageUrlToBase64 fetch path with a deterministic response.
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', fetchImage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [106, 1, 10],
    [12, 0, 12],
    [14, 0, 6],
    [13, 6, 5],
  ])(
    'budgets %i historical and %i current images, retaining %i historical',
    async (old, current, kept) => {
      const history: OpenAIChatMessage[] = Array.from({ length: old }, (_, i) => ({
        content: [image(i)],
        role: 'user',
      }));
      const result = await buildAnthropicMessages(
        [
          ...history,
          { role: 'assistant', content: 'ok' },
          {
            role: 'user',
            content: current
              ? Array.from({ length: current }, (_, i) => image(old + i))
              : 'continue',
          },
        ],
        { directAnthropic: true },
      );
      expect(fetchImage.mock.calls.map(([url]) => url)).toEqual(
        Array.from({ length: kept + current }, (_, i) => image(old - kept + i).image_url.url),
      );
      const blocks = result[0].content as Anthropic.ContentBlockParam[];
      expect(blocks.slice(0, -kept)).toEqual(
        Array.from({ length: old - kept }, () => ({ text: placeholder, type: 'text' })),
      );
      expect(
        blocks
          .slice(-kept)
          .every((block) => block.type === 'image' && block.source.type === 'base64'),
      ).toBe(true);
      expect(Array.isArray(result[2].content) ? result[2].content.length : 0).toBe(current);
      expect(history[0].content).toEqual([image(0)]);
    },
  );

  it('keeps paired tool outputs in the current turn, signed thinking, order, and the tail TTL', async () => {
    const thinking = { signature: 'signed', thinking: 'thought', type: 'thinking' };
    const cache = { ttl: '1h', type: 'ephemeral' };
    const result = await buildAnthropicMessages(
      [
        {
          role: 'user',
          content: [
            { ...image(0), cache_control: cache },
            ...[10, 11, 12, 13, 14, 15, 16, 17, 1, 2, 3, 4].map(image),
          ],
        },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [image(0)] },
        {
          role: 'assistant',
          content: [thinking],
          tool_calls: [{ id: 'id', function: { name: 'inspect', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'id', content: [0, 5, 6, 7, 8, 9].map(image) },
      ] as OpenAIChatMessage[],
      { cacheTTL: '1h', directAnthropic: true, enabledContextCaching: true },
    );
    expect(new Set(fetchImage.mock.calls.map(([url]) => url)).size).toBe(11);
    expect(fetchImage).toHaveBeenCalledTimes(11);
    expect((result[0].content as Anthropic.ContentBlockParam[])[0]).toEqual({
      cache_control: cache,
      text: placeholder,
      type: 'text',
    });
    expect(result[3].content).toEqual([
      thinking,
      { id: 'id', input: {}, name: 'inspect', type: 'tool_use' },
    ]);
    expect(result[4]).toMatchObject({
      role: 'user',
      content: [{ cache_control: cache, tool_use_id: 'id', type: 'tool_result' }],
    });
    const tool = (result[4].content as Anthropic.ToolResultBlockParam[])[0];
    expect(tool.content).toHaveLength(6);
  });

  it('handles native tool-result continuations, images, PDF documents and inline data', async () => {
    const native = {
      source: { data: 'YWJj', media_type: 'image/png', type: 'base64' },
      type: 'image',
    };
    const url = { source: { type: 'url', url: 'https://example.test/native' }, type: 'image' };
    const pdf = {
      source: { data: 'YWJj', media_type: 'application/pdf', type: 'base64' },
      type: 'document',
    };
    const inline = { image_url: { url: 'data:image/jpeg;base64,YWJj' }, type: 'image_url' };
    const result = await buildAnthropicMessages(
      [
        {
          role: 'user',
          content: [
            native,
            url,
            native,
            url,
            native,
            url,
            native,
            url,
            native,
            inline,
            image(1),
            image(2),
            image(3),
          ],
        },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [native, url, pdf, inline, image(4), image(5)] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'id', input: {}, name: 'tool' }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'id', content: [pdf, url, native, image(4)] },
          ],
        },
      ] as unknown as OpenAIChatMessage[],
      { directAnthropic: true },
    );
    expect(fetchImage).toHaveBeenCalledTimes(5);
    expect(result[0].content).toMatchObject([
      ...Array.from({ length: 8 }).fill({ text: placeholder }),
      ...Array.from({ length: 5 }).fill({ type: 'image' }),
    ]);
    expect(result[2].content).toMatchObject([
      native,
      url,
      pdf,
      ...Array.from({ length: 3 }).fill({ type: 'image' }),
    ]);
    expect(result[4].content).toMatchObject([
      { type: 'tool_result', content: [pdf, url, native, { type: 'image' }] },
    ]);
  });
});

it('counts the SDK JSON wire bytes including escaping, UTF-8, nullable arrays and documents', () => {
  const payload = {
    system: '中🦉"\\\n\u0000\uDFFF',
    tools: [{ ключ: [undefined, null, true, 1.5] }],
    unset: undefined,
    messages: [
      { content: [{ type: 'document', source: { data: 'A'.repeat(9000), type: 'base64' } }] },
    ],
    metadata: { user_id: 'x'.repeat(8191) + '🦉' },
    max_tokens: 20,
  };
  const bytes = Buffer.byteLength(JSON.stringify(payload));
  expect(() => assertAnthropicRequestSize(payload, bytes)).not.toThrow();
  expect(() => assertAnthropicRequestSize(payload, bytes - 1)).toThrow(AnthropicRequestTooLarge);
});
