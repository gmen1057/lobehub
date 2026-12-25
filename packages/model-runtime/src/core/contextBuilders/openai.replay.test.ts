// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { OpenAIResponsesStream } from '../streams/openai/responsesStream';
import { convertOpenAIResponseInputs } from './openai';

// Обезличенная форма живого ответа gpt-6.2-sol (25.12.2026, store: false).
const reasoning = { encrypted_content: 'enc', id: 'rs_1', summary: [], type: 'reasoning' };
const search = {
  action: { queries: ['q'], query: 'q', type: 'search' },
  id: 'ws_1',
  status: 'completed',
  type: 'web_search_call',
};
const said = {
  content: [{ annotations: [], text: 'Нашёл обе высоты.', type: 'output_text' }],
  id: 'msg_1',
  phase: 'commentary',
  role: 'assistant',
  type: 'message',
};
const call = {
  function: { arguments: '{"expression":"1+1"}', name: 'calculate' },
  id: 'call_1',
  type: 'function' as const,
};
const step = (patch: object = {}): any => ({
  content: 'Нашёл обе высоты.',
  reasoning: {
    content: 'сводка',
    encrypted_content: 'enc',
    openaiHistory: { items: [reasoning, search, said], model: 'gpt-6.2-sol' },
  },
  role: 'assistant',
  tool_calls: [call],
  ...patch,
});
const result: any = { content: '2', role: 'tool', tool_call_id: 'call_1' };
const build = (messages: any[], replayModel?: string) =>
  convertOpenAIResponseInputs(messages, { replayModel, strictToolPairing: true });

describe('OpenAI step replay (store: false)', () => {
  it('sends the search, the reasoning and the interim text back in order before the call', async () => {
    const input: any[] = await build([step(), result], 'gpt-6.2-sol');
    expect(input.slice(0, 3)).toEqual([reasoning, search, said]);
    expect(input.slice(3).map((item) => item.type)).toEqual([
      'function_call',
      'function_call_output',
    ]);
  });

  it.each([
    ['another model', 'gpt-6.3-astra'],
    ['another provider', undefined],
  ])('does not replay the items for %s', async (_, replayModel) => {
    const input: any[] = await build([step(), result], replayModel);
    expect(input.map((item) => item.type)).toEqual([
      'reasoning',
      'function_call',
      'function_call_output',
    ]);
  });

  it('sends the edited text instead of the original one', async () => {
    const input: any[] = await build(
      [step({ content: 'Исправлено', tool_calls: undefined })],
      'gpt-6.2-sol',
    );
    expect(JSON.stringify(input)).toContain('Исправлено');
    expect(JSON.stringify(input)).not.toContain('Нашёл обе высоты.');
  });

  it('never leaves a reasoning item last when its call has no result', async () => {
    const interrupted = step({
      content: '',
      reasoning: { openaiHistory: { items: [search, reasoning], model: 'gpt-6.2-sol' } },
    });
    const input: any[] = await build([interrupted], 'gpt-6.2-sol');
    expect(input.filter((item) => item.type)).toEqual([search]);
  });

  it.each([
    ['openai', [reasoning, search, said]],
    ['xai', []],
  ])('collects finished items from the %s stream', async (provider, expected) => {
    const onResponseItem = vi.fn();
    const events = [
      { response: { id: 'r', status: 'in_progress' }, type: 'response.created' },
      ...[reasoning, search, said].map((item, output_index) => ({
        item,
        output_index,
        type: 'response.output_item.done',
      })),
      { response: { id: 'r', status: 'completed' }, type: 'response.completed' },
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(event);
        controller.close();
      },
    });
    const reader = OpenAIResponsesStream(stream as any, {
      callbacks: { onResponseItem },
      payload: { model: 'gpt-6.2-sol', provider },
    }).getReader();
    while (!(await reader.read()).done);
    expect(onResponseItem.mock.calls.map(([item]) => item)).toEqual(expected);
  });
});
