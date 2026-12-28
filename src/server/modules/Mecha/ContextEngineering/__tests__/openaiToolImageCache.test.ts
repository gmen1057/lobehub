// @vitest-environment node
import { LobeOpenAI } from '@lobechat/model-runtime';
import type { UIChatMessage } from '@lobechat/types';
import { describe, expect, it, vi } from 'vitest';

import { serverMessagesEngine } from '../index';

/**
 * Форма реального хода GPT-6, снятая с отпечатков запросов: только длины элементов, без текста.
 * [длина function_call, длина function_call_output]: первый вызов без картинки, второй вернул PNG.
 * Расход, который вернул провайдер на этих шагах: чтение кэша стояло на 104535 токенах, запись росла
 * с 1907 до 30968, на двадцатом вызове чтение упало до 14287. Последние две пары добавлены к реальным,
 * чтобы ход вышел за окно поиска кэша.
 */
const STEPS = [
  [4775, 2852],
  [1058, 251],
  [7294, 2466],
  [7517, 2849],
  [7690, 2896],
  [238, 7511],
  [8668, 2869],
  [233, 1047],
  [563, 550],
  [758, 651],
  [1420, 2287],
  [233, 1074],
  [385, 186],
  [1339, 2191],
  [445, 408],
  [526, 1387],
  [1142, 3007],
  [601, 824],
  [380, 120],
  [1259, 2544],
  [640, 700],
  [640, 700],
] as const;

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

const isEnd = (input: any[], i: number) => {
  const item = input[i];
  if (item.type === 'function_call_output') return input[i + 1]?.type !== 'function_call_output';
  return item.role === 'user';
};
const hasMark = (item: any) =>
  [item.content, item.output].some(
    (parts) =>
      Array.isArray(parts) &&
      parts.some((p: any) => p.prompt_cache_breakpoint?.mode === 'explicit'),
  );
/**
 * Префикс до элемента i включительно. Метка в кэшируемое содержимое не входит, а строка и массив
 * считаются разным содержимым: их равенство документация не обещает.
 */
const prefix = (request: any, i: number) =>
  JSON.stringify([request.tools, request.input.slice(0, i + 1)], (key, value) =>
    key === 'prompt_cache_breakpoint' ? undefined : value,
  );

/**
 * Кэш по правилам OpenAI для GPT-5.6+ (guides/prompt-caching: «GPT-5.6 and later», «How prefix matching works»):
 * запись — конец последнего user/tool сообщения и до 3 последних явных меток;
 * поиск — явные метки (2 первые и 50 последних), конец последнего и до 20 более ранних таких сообщений.
 */
const createCache = () => {
  const stored = new Set<string>();
  return (request: any) => {
    const input: any[] = request.input;
    const ends = input.map((_, i) => i).filter((i) => isEnd(input, i));
    const marks = input.map((_, i) => i).filter((i) => hasMark(input[i]));
    const lookup = new Set([...marks.slice(0, 2), ...marks.slice(-50), ...ends.slice(-21)]);
    const read = Math.max(-1, ...[...lookup].filter((i) => stored.has(prefix(request, i))));
    for (const i of [ends.at(-1)!, ...marks.slice(-3)]) stored.add(prefix(request, i));
    return read;
  };
};

const imageState = (callId: string) => ({
  content: [
    { data: `https://x.test/f/${callId}`, fileId: callId, mimeType: 'image/png', type: 'image' },
  ],
});

const turn = (id: string, steps: number, imagesAt: number[]): any[] => [
  { content: 'task', id, role: 'user' },
  ...Array.from({ length: steps }, (_, i) => {
    const [args, output] = STEPS[i % STEPS.length];
    const callId = `call_${id}_${i}`;

    return [
      {
        content: '',
        id: `${id}_a${i}`,
        role: 'assistant',
        tools: [
          {
            apiName: 'run',
            arguments: JSON.stringify({ code: 'x'.repeat(args) }),
            id: callId,
            identifier: 'sandbox',
            type: 'default',
          },
        ],
      },
      {
        content: 'y'.repeat(output),
        id: `${id}_t${i}`,
        plugin: { apiName: 'run', arguments: '{}', identifier: 'sandbox', type: 'default' },
        pluginState: imagesAt.includes(i) ? imageState(callId) : undefined,
        role: 'tool',
        tool_call_id: callId,
      },
    ];
  }).flat(),
];
const answer = (id: string): any => ({ content: 'done', id, role: 'assistant' });

/** Верхний список инструментов: за ход не меняется, подключённые приходят отдельными группами. */
const TOP_TOOLS = [{ function: { name: 'activateTools' }, type: 'function' }];

const send = async (messages: UIChatMessage[], additionalTools: any[] = []) => {
  const model = 'gpt-6.1-terra';
  const runtime = new LobeOpenAI({ apiKey: 'test' });
  const create = vi
    .spyOn(runtime['client'].responses, 'create')
    .mockResolvedValue(new ReadableStream() as any);
  await runtime.chat({
    additionalTools,
    messages: (await serverMessagesEngine({
      capabilities: { isCanUseVision: () => true },
      messages,
      model,
      provider: 'openai',
      toolResultImages: { resolveImageUrl: async ({ fileId }) => `${PNG}#${fileId}` },
    })) as any,
    model,
    operationStartTools: TOP_TOOLS,
    tools: TOP_TOOLS,
  } as any);
  return create.mock.calls[0][0] as any;
};

const hasImage = (request: any) => JSON.stringify(request.input).includes('"input_image"');

describe('кэш GPT-6 после картинки от инструмента (#bug-363)', () => {
  it.each([
    ['одна картинка, больше 20 шагов', [1], 0],
    ['шесть картинок, старые вытесняются', [1, 2, 4, 6, 9, 12], 0],
    // Провайдер ищет запись среди 80 последних меток и не обещает принять больше.
    ['длинная тема, 120 групп до этого хода', [1], 120],
  ])('каждый шаг читает из кэша всё, что отправлено раньше: %s', async (_, imagesAt, before) => {
    const cache = createCache();
    const history = before ? [...turn('old', before, [1]), answer('old_end')] : [];
    let previousEnd: number | undefined;

    for (let steps = 1; steps <= STEPS.length; steps++) {
      const request = await send([...history, ...turn('new', steps, imagesAt)]);
      const read = cache(request);
      const image = request.input.at(-1);

      // Модель видит картинку на тех же шагах и там же, что и раньше.
      expect(
        image.role === 'user' && image.content.some((p: any) => p.type === 'input_image'),
      ).toBe(steps > 1);
      expect(request.input.filter(hasMark).length).toBeLessThanOrEqual(3);
      if (previousEnd !== undefined) expect([steps, read]).toEqual([steps, previousEnd]);
      previousEnd = request.input.findLastIndex((i: any) => i.type === 'function_call_output');
    }

    // Новый ход: картинки прошлого хода уходят, кэш читается до последнего результата инструмента.
    const next = await send([
      ...history,
      ...turn('new', STEPS.length, imagesAt),
      answer('new_end'),
      ...turn('next', 0, []),
    ]);
    expect(hasImage(next)).toBe(false);
    expect(cache(next)).toBe(previousEnd);
  });
});

/**
 * Форма реального хода GPT-6, где агент подключил инструменты: по группе вызовов на шаг, только длины
 * [function_call, function_call_output], длина описаний, которые подключил вызов, и вернул ли он картинку.
 * Расход, который вернул провайдер: шаг с описаниями — вход 72275, чтение 8670, запись 496, без кэша 63109;
 * следующий — вход 73988, чтение 9166, запись 64819.
 */
type Call = readonly [args: number, output: number, definitions?: number, image?: boolean];
const ACTIVATION: Call = [271, 1799, 255_730];
const IMAGE: Call = [...STEPS[1], 0, true];
const PARALLEL: Call[] = [
  [760, 1182],
  [705, 381],
  [248, 600],
];
const NEXT: Call[] = [
  [574, 357],
  [570, 1667],
];

const activationTurn = (groups: Call[][]) => {
  const additionalTools: any[] = [];
  const messages: any[] = [{ content: 'task', id: 'user', role: 'user' }];
  for (const [step, calls] of groups.entries()) {
    const ids = calls.map((_, i) => `call_${step}_${i}`);
    messages.push({
      content: '',
      id: `a${step}`,
      role: 'assistant',
      tools: calls.map(([args], i) => ({
        apiName: 'run',
        arguments: JSON.stringify({ code: 'x'.repeat(args) }),
        id: ids[i],
        identifier: 'sandbox',
        type: 'default',
      })),
    });
    for (const [i, [, output, definitions, image]] of calls.entries()) {
      messages.push({
        content: 'y'.repeat(output),
        id: `t${step}_${i}`,
        plugin: { apiName: 'run', arguments: '{}', identifier: 'sandbox', type: 'default' },
        pluginState: image ? imageState(ids[i]) : undefined,
        role: 'tool',
        tool_call_id: ids[i],
      });
      if (definitions)
        additionalTools.push({
          afterToolCallId: ids[i],
          tools: [
            {
              function: { description: 'd'.repeat(definitions), name: `tool_${step}_${i}` },
              type: 'function',
            },
          ],
        });
    }
  }
  return { additionalTools, messages };
};

describe('кэш GPT-6 после подключения инструментов (#bug-371)', () => {
  it.each([
    ['один вызов', [[ACTIVATION], PARALLEL, NEXT]],
    ['первый из параллельных', [[ACTIVATION, ...PARALLEL], NEXT, NEXT]],
    ['последний из параллельных', [[...PARALLEL, ACTIVATION], NEXT, NEXT]],
    ['два подключения за ход', [[ACTIVATION], PARALLEL, [ACTIVATION], NEXT]],
    ['после картинки инструмента', [[IMAGE], [ACTIVATION], PARALLEL, NEXT]],
  ])('описания записаны в кэш сразу, следующий шаг читает их: %s', async (_, groups) => {
    const cache = createCache();
    let previousEnd = -1;

    for (let steps = 1; steps <= groups.length; steps++) {
      const { additionalTools, messages } = activationTurn(groups.slice(0, steps));
      const request = await send(messages, additionalTools);
      const { input } = request;

      expect(input.filter((i: any) => i.type === 'additional_tools')).toHaveLength(
        additionalTools.length,
      );
      expect(input.filter(hasMark).length).toBeLessThanOrEqual(3);
      // Всё отправленное на прошлом шаге вместе с описаниями читается из кэша. Картинка переезжает в хвост.
      expect([steps, cache(request)]).toEqual([steps, previousEnd]);
      previousEnd = input.findLastIndex((i: any) => i.type);
    }
  });
});
