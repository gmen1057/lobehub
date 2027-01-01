import { describe, expect, it } from 'vitest';

import {
  mergePromptTurn,
  planOfferedTools,
  planTurnNotes,
  planTurnTools,
  rememberedToolIds,
} from '../promptTurn';

const user = (id: string, promptTurn?: object) => ({ id, metadata: { promptTurn }, role: 'user' });
const activated = (identifier: string) => ({
  plugin: { identifier: 'lobe-activator' },
  pluginState: { activatedTools: [{ identifier }] },
  role: 'tool',
});
const plan = (enabledToolIds: string[], history: any[], available = (_: string) => true) =>
  planTurnTools({ enabledToolIds, history, isAvailable: available });

describe('planTurnTools', () => {
  it('starts the prefix with the first message, or after the history was compressed', () => {
    const start = { head: ['a', 'b'], late: [], record: { head: ['a', 'b'] } };
    expect(plan(['a', 'b'], [])).toEqual(start);
    // Сжатие унесло сообщение с `head`: добавленное позже переходит в начало, его у провайдера уже нет.
    expect(plan(['a'], [{ role: 'compressedGroup' }, user('m5', { tools: ['b'] })])).toEqual(start);
    // После этого прежние места больше не действуют.
    const history = [user('m5', { tools: ['b'] }), user('m6', { head: ['a', 'b'] })];
    expect(plan(['a'], history)).toEqual({ head: ['a', 'b'], late: [] });
  });

  it('keeps a picked tool when its message was compressed', () => {
    const compressedMessages = [
      user('m1', { configured: ['b'], head: ['a', 'b'] }),
      user('m2', { notes: { code: 'one' }, tools: ['c'] }),
    ];
    const history = [{ compressedMessages, role: 'compressedGroup' }, user('m5')];
    // `b` пришёл из настроек помощника и там его больше нет.
    expect(plan(['a'], history)).toEqual({
      head: ['a', 'c'],
      late: [],
      record: { head: ['a', 'c'] },
    });
    // Подсказка ушла из запроса вместе со своим сообщением.
    expect(planTurnNotes(history, { code: 'one' })).toEqual({ code: 'one' });
  });

  it('keeps what was sent and puts a new tool on the current message', () => {
    const history = [user('m1', { head: ['a', 'b'] }), user('m2', { tools: ['c'] })];
    expect(plan(['d', 'a'], history)).toEqual({
      head: ['a', 'b'],
      late: [{ id: 'c', messageId: 'm2' }, { id: 'd' }],
      record: { tools: ['d'] },
    });
  });

  it('leaves a tool the model connected at its own call', () => {
    const history = [user('m1', { head: ['a'] }), activated('layout')];
    expect(plan(['a', 'layout'], history)).toEqual({ head: ['a'], late: [] });
  });

  it('drops a tool the person switched off', () => {
    const history = [user('m1', { head: ['a', 'b'] }), user('m2', { tools: ['c'] })];
    expect(plan(['a'], history, () => false)).toEqual({ head: ['a'], late: [] });
  });
});

it('a tool taken out of the assistant settings leaves, one picked for a message stays', () => {
  const first = planTurnTools({
    configuredToolIds: ['mcp'],
    enabledToolIds: ['mcp', 'picked'],
    history: [],
    isAvailable: () => true,
  });
  expect(first.record).toEqual({ configured: ['mcp'], head: ['mcp', 'picked'] });
  expect(plan(['a'], [user('m1', first.record)])).toMatchObject({
    head: ['picked'],
    late: [{ id: 'a' }],
  });
});

describe('planTurnNotes', () => {
  it('sends a note once and again only when its text changes', () => {
    const history = [
      user('m1', { notes: { code: 'one' } }),
      user('m2', { notes: { code: 'two' } }),
    ];
    expect(planTurnNotes(history, { code: 'two', link: undefined })).toBeUndefined();
    expect(planTurnNotes(history, { code: 'one' })).toEqual({ code: 'one' });
  });
});

describe('planOfferedTools', () => {
  const offer = (discoverableToolIds: string[], history: any[], placedToolIds: string[] = []) =>
    planOfferedTools({ discoverableToolIds, history, placedToolIds });

  it('fixes the list with the first message and names later tools at their own message', () => {
    const first = offer(['x', 'y'], []);
    expect(first).toEqual({ fresh: [], offered: ['x', 'y'], record: { offered: ['x', 'y'] } });

    const history = [user('m1', { head: ['a'], ...first.record })];
    // Другой порядок и уже поставленный в запрос инструмент список не меняют.
    expect(offer(['c', 'y', 'x'], history, ['c'])).toEqual({
      fresh: [],
      offered: ['x', 'y'],
      record: {},
    });
    const later = offer(['x', 'z', 'y'], history);
    expect(later).toMatchObject({ fresh: ['z'], record: { offeredLater: ['z'] } });
    expect(offer(['x', 'z', 'y'], [...history, user('m2', later.record)]).fresh).toEqual([]);
  });
});

it('a wrong shape written by an API client does not break the topic', () => {
  const history = [
    user('m1', { configured: 1, head: 'abc', notes: 'x', offered: {}, tools: {} }),
    user('m2', { head: [null, 'a', 5], notes: { code: 7 }, tools: 'b' }),
    { id: 'm3', metadata: { promptTurn: 'x' }, role: 'user' },
  ];
  expect(plan(['a'], history)).toEqual({ head: ['a'], late: [] });
  expect(rememberedToolIds(history)).toEqual(['a']);
  expect(planTurnNotes(history, { code: 'one' })).toEqual({ code: 'one' });
});

it('a resumed turn adds to what its message already has', () => {
  expect(
    mergePromptTurn(
      { head: ['a'], notes: { code: 'one' }, tools: ['b'] },
      { notes: { link: 'x' }, tools: ['b', 'c'] },
    ),
  ).toEqual({ head: ['a'], notes: { code: 'one', link: 'x' }, tools: ['b', 'c'] });
  // Второе продолжение на том же сообщении не стирает названное первым.
  const first = { head: ['a'], notes: { offeredTools: 'x' }, offeredLater: ['x'] };
  expect(
    mergePromptTurn(first, { notes: { offeredTools: 'y' }, offeredLater: ['y'] }),
  ).toMatchObject({ notes: { offeredTools: 'x\n\ny' }, offeredLater: ['x', 'y'] });
});
