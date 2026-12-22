import { parse } from '@lobechat/conversation-flow';
import { describe, expect, it } from 'vitest';

import { refusedTurnRows, withoutRefusedTurns } from '../refusedTurns';

const OPUS = 'claude-opus-5-6';
const SONNET = 'claude-sonnet-5-6';
const user = (id: string, extra = {}): any => ({ content: id, id, role: 'user', ...extra });
const answer = (id: string, model = OPUS, extra = {}): any => ({
  content: id,
  id,
  model,
  role: 'assistant',
  ...extra,
});
const refused = (id: string, model = OPUS, extra = {}) =>
  answer(id, model, { metadata: { finishReason: 'refusal' }, ...extra });
const ids = (messages: any[]) => messages.map((message) => message.id);
const forModel = (messages: any[], model = OPUS, provider = 'anthropic') =>
  ids(withoutRefusedTurns(messages, { model, provider }));

describe('withoutRefusedTurns', () => {
  it('drops the whole declined turn with its tool steps', () => {
    const messages = [
      user('u1'),
      answer('a1'),
      user('u2'),
      answer('a2', OPUS, { tools: [{ id: 'call' }] }),
      { content: 'page', id: 't2', role: 'tool', tool_call_id: 'call' },
      refused('a3'),
      user('u3'),
    ];
    expect(forModel(messages)).toEqual(['u1', 'a1', 'u3']);
  });

  it.each([
    ['another Claude model', SONNET, 'anthropic'],
    ['another provider', 'gpt-6', 'openai'],
  ])('keeps the question for %s', (_, model, provider) => {
    expect(forModel([user('u1'), refused('a1'), user('u2')], model, provider)).toEqual([
      'u1',
      'a1',
      'u2',
    ]);
  });

  it('drops earlier declined turns once the second model declines too', () => {
    const messages = [user('u1'), refused('a1'), user('u2'), refused('a2', SONNET), user('u3')];
    expect(forModel(messages, SONNET)).toEqual(['u3']);
    expect(forModel(messages, OPUS)).toEqual(['u2', 'a2', 'u3']);
  });

  it('never drops the current question', () => {
    const messages = [user('u1'), refused('a1')];
    expect(withoutRefusedTurns(messages, { model: OPUS, provider: 'anthropic' })).toBe(messages);
  });

  it('keeps the summary and project changes announced in the declined turn', () => {
    const kept: any[] = withoutRefusedTurns(
      [
        user('u1', { fileList: [{ id: 'f' }], metadata: { workspaceDelta: '+ a.md' } }),
        { content: 'summary', id: 'g', role: 'compressedGroup' },
        refused('a1'),
        user('u2'),
      ],
      { model: OPUS, provider: 'anthropic' },
    );
    expect(ids(kept)).toEqual(['u1', 'g', 'u2']);
    expect(kept[0]).toMatchObject({ content: '', metadata: { workspaceDelta: '+ a.md' } });
    expect(kept[0].fileList).toBeUndefined();
  });

  it('recognises a declined turn after its rows were folded into a group', () => {
    const { flatList } = parse([
      user('u1', { createdAt: 1 }),
      answer('a1', OPUS, {
        createdAt: 2,
        parentId: 'u1',
        tools: [{ apiName: 'x', arguments: '{}', id: 'call', identifier: 'x', type: 'builtin' }],
      }),
      { content: 'r', createdAt: 3, id: 't1', parentId: 'a1', role: 'tool', tool_call_id: 'call' },
      refused('a2', OPUS, { createdAt: 4, parentId: 't1' }),
      user('u2', { createdAt: 5, parentId: 'a2' }),
    ] as any);
    expect(flatList.map((message) => message.role)).toEqual(['user', 'assistantGroup', 'user']);
    expect(forModel(flatList)).toEqual(['u2']);
  });
});

it('refusedTurnRows lists declined turns of any model', () => {
  const messages = [user('u1'), answer('a1'), user('u2'), refused('a2', SONNET)];
  expect(ids([...refusedTurnRows(messages)])).toEqual(['u2', 'a2']);
});
