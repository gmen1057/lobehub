import { describe, expect, it } from 'vitest';

import { mergePromptTurn, planTurnNotes, planTurnTools } from '../promptTurn';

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
    const history = [user('m1', { notes: { code: 'one' } }), user('m2', { notes: { code: 'two' } })];
    expect(planTurnNotes(history, { code: 'two', link: undefined })).toBeUndefined();
    expect(planTurnNotes(history, { code: 'one' })).toEqual({ code: 'one' });
  });
});

it('a resumed turn adds to what its message already has', () => {
  expect(
    mergePromptTurn(
      { head: ['a'], notes: { code: 'one' }, tools: ['b'] },
      { notes: { link: 'x' }, tools: ['b', 'c'] },
    ),
  ).toEqual({ head: ['a'], notes: { code: 'one', link: 'x' }, tools: ['b', 'c'] });
});
