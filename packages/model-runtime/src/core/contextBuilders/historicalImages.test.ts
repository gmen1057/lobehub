// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';

import type { OpenAIChatMessage } from '../../types';
import { buildAnthropicMessages } from './anthropic';
import { buildGoogleMessages } from './google';
import { limitHistoricalImages } from './historicalImages';

const photo = (url: string) => ({ image_url: { url }, type: 'image_url' as const });

it('keeps the same omitted occurrences and serialized prefix between steps for 12 photo turns', async () => {
  const history: OpenAIChatMessage[] = [];
  const omittedCounts = [0, 0, 0, 0, 0, 0, 0, 4, 4, 4, 4, 8];
  let previousAnthropic: unknown[] = [];
  let previousGoogle: unknown[] = [];

  for (const [i, omitted] of omittedCounts.entries()) {
    history.push({
      content: [photo('data:image/jpeg;base64,' + Buffer.from('image-' + i).toString('base64'))],
      role: 'user',
    });
    const limited = limitHistoricalImages(history);
    const omittedIndices = limited.flatMap(({ content }, index) =>
      Array.isArray(content) && content[0]?.type === 'text' ? [index] : [],
    );
    expect(omittedIndices).toEqual(Array.from({ length: omitted }, (_, n) => 2 * n));
    const anthropic = await buildAnthropicMessages(history, { directAnthropic: true });
    const cached = await buildAnthropicMessages(history, {
      directAnthropic: true,
      enabledContextCaching: true,
    });
    expect(cached.at(-1)?.content).toMatchObject([{ cache_control: { type: 'ephemeral' } }]);
    const google = await buildGoogleMessages(history);
    if (omitted === omittedCounts[i - 1]) {
      expect(anthropic.slice(0, previousAnthropic.length)).toEqual(previousAnthropic);
      // After the breakpoint moves to the new tail, every old content block
      // still matches what was eligible for caching on the preceding request.
      expect(cached.slice(0, previousAnthropic.length)).toEqual(previousAnthropic);
      expect(google.slice(0, previousGoogle.length)).toEqual(previousGoogle);
    }
    previousAnthropic = anthropic;
    previousGoogle = google;
    history.push({ content: 'ok', role: 'assistant' });
  }
});

it('replaces historical tool images by occurrence and leaves the current tool continuation intact', () => {
  const reused = photo('https://example.test/same');
  const nativeTool = { content: [reused], tool_use_id: 'call', type: 'tool_result' };
  const history = [
    { content: [nativeTool], role: 'user' },
    { content: [reused, reused, reused, reused, reused, reused], role: 'tool' },
    { content: [reused], role: 'user' },
    { content: [nativeTool], role: 'user' },
  ] as unknown as OpenAIChatMessage[];
  const limited = limitHistoricalImages(history);
  expect(limited[0].content).toMatchObject([
    {
      content: [{ type: 'text', text: expect.stringContaining('Изображение') }],
      tool_use_id: 'call',
      type: 'tool_result',
    },
  ]);
  expect(limited[1].content).toMatchObject([
    ...Array.from({ length: 3 }, () => ({ type: 'text' })),
    reused,
    reused,
    reused,
  ]);
  expect(limited.slice(2)).toEqual(history.slice(2));
  expect(nativeTool.content).toEqual([reused]);
});

afterEach(() => vi.unstubAllGlobals());

it('Google downloads only the retained six of 106 old URLs and every current attachment', async () => {
  const fetch = vi.fn(
    async (_url: string) => new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } }),
  );
  vi.stubGlobal('window', {});
  vi.stubGlobal('fetch', fetch);
  const urls = Array.from({ length: 114 }, (_, i) => 'https://example.test/photo/' + i);
  const contents = await buildGoogleMessages([
    ...urls.slice(0, 106).map((url) => ({ content: [photo(url)], role: 'user' as const })),
    { content: urls.slice(106).map(photo), role: 'user' },
  ]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(urls.slice(100));
  for (const message of contents.slice(0, 100)) {
    expect(message.parts).toMatchObject([{ text: expect.stringContaining('Изображение') }]);
  }
  expect(contents.at(-1)?.parts).toHaveLength(8);
  expect(contents.at(-1)?.parts?.every((p) => p.inlineData?.mimeType === 'image/jpeg')).toBe(true);
});
