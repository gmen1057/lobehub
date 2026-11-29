// @vitest-environment node
import { expect, it, vi } from 'vitest';

import type { ChatCompletionTool } from '../../types';
import { LobeGoogleAI } from './index';
import {
  assertGoogleRequestSize,
  GOOGLE_REQUEST_LIMIT_BYTES,
  GoogleRequestTooLarge,
} from './requestSize';

const model = 'gemini-2.5-flash';

it('allows the exact UTF-8 boundary and rejects the next byte', () => {
  const part = { inlineData: { data: '', mimeType: 'image/png' } };
  const request = {
    config: { systemInstruction: 'Привет 🦉' },
    contents: [{ parts: [part], role: 'user' }],
    model,
  };
  part.inlineData.data = 'A'.repeat(
    GOOGLE_REQUEST_LIMIT_BYTES - Buffer.byteLength(JSON.stringify(request)),
  );
  expect(() => assertGoogleRequestSize(request)).not.toThrow();
  part.inlineData.data += 'A';
  expect(() => assertGoogleRequestSize(request)).toThrow(GoogleRequestTooLarge);
});

it('counts system instructions with the photo before calling the streaming SDK', async () => {
  const instance = new LobeGoogleAI({ apiKey: 'test' });
  const stream = vi
    .spyOn(instance['client'].models, 'generateContentStream')
    .mockRejectedValue(new Error('unexpected call'));
  await expect(
    instance.chat({
      messages: [
        { content: 's'.repeat(GOOGLE_REQUEST_LIMIT_BYTES - 128), role: 'system' },
        {
          content: [{ image_url: { url: 'data:image/png;base64,YWJj' }, type: 'image_url' }],
          role: 'user',
        },
      ],
      model,
    }),
  ).rejects.toMatchObject({ error: { code: 'request_too_large', retrySafe: false }, status: 413 });
  expect(stream).not.toHaveBeenCalled();
});

it('checks transformed schemas and tool declarations before structured generation', async () => {
  const instance = new LobeGoogleAI({ apiKey: 'test' });
  const generate = vi
    .spyOn(instance['client'].models, 'generateContent')
    .mockRejectedValue(new Error('unexpected call'));
  const description = 's'.repeat(GOOGLE_REQUEST_LIMIT_BYTES);
  const messages = [{ content: 'hi', role: 'user' as const }];
  const tools: ChatCompletionTool[] = [
    {
      function: { description, name: 'tool', parameters: { properties: {}, type: 'object' } },
      type: 'function',
    },
  ];
  const schema = {
    name: 'schema',
    schema: { properties: { str: { description, type: 'string' } }, type: 'object' as const },
  };
  for (const format of [{ tools }, { schema }]) {
    await expect(instance.generateObject({ ...format, messages, model })).rejects.toMatchObject({
      code: 'request_too_large',
      retrySafe: false,
      status: 413,
    });
  }
  expect(generate).not.toHaveBeenCalled();
});
