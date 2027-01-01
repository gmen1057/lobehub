import { describe, expect, it } from 'vitest';

import type { PipelineContext } from '../../types';
import { conversationStartDate, PromptTurnProcessor } from '../PromptTurn';

const run = async (
  messages: any[],
  config: ConstructorParameters<typeof PromptTurnProcessor>[0] = {},
) => {
  const context = { initialState: {}, isAborted: false, messages, metadata: {} };
  const result = await new PromptTurnProcessor(config).process(
    context as unknown as PipelineContext,
  );
  return result.messages.map((message) => message.content);
};

const user = (content: unknown, createdAt?: string, promptTurn?: object) => ({
  content,
  ...(createdAt ? { createdAt: new Date(createdAt) } : {}),
  metadata: { promptTurn },
  role: 'user',
});

describe('PromptTurnProcessor', () => {
  it('replays notes and instructions of late tools next to their message', async () => {
    const turn = { notes: { savedCode: 'Saved code.' }, tools: ['layout', 'removed'] };
    expect(
      await run(
        [user('a', undefined, turn), user([{ text: 'b', type: 'text' }], undefined, turn)],
        {
          toolInstructions: { layout: 'Layout rules.' },
        },
      ),
    ).toEqual([
      'a\n\n<system_context>\nLayout rules.\n\nSaved code.\n</system_context>',
      [
        { text: 'b', type: 'text' },
        {
          text: '<system_context>\nLayout rules.\n\nSaved code.\n</system_context>',
          type: 'text',
        },
      ],
    ]);
  });

  it('names a new day once, in the time zone of the person', async () => {
    const messages = [
      user('evening', '2026-12-31T20:00:00Z'),
      user('after midnight in Moscow', '2026-12-31T21:30:00Z'),
      user('same day', '2027-01-01T10:00:00Z'),
    ];
    const [first, second, third] = await run(messages, { timezone: 'Europe/Moscow' });
    expect(first).toBe('evening');
    expect(second).toContain("Today's date: Friday, January 1, 2027");
    expect(third).toBe('same day');
  });

  it('names the day when the history was cut after the conversation started', async () => {
    const [content] = await run([user('now', '2027-01-01T10:00:00Z')], {
      startedAt: new Date('2026-12-25T10:00:00Z'),
    });
    expect(content).toContain("Today's date: Friday, January 1, 2027");
  });

  it('takes the start from the first message of the person', () => {
    const messages = [
      { role: 'system' },
      user('a', '2026-12-25T10:00:00Z'),
      user('b', '2027-01-01'),
    ];
    expect(conversationStartDate(messages)).toEqual(new Date('2026-12-25T10:00:00Z'));
  });
});
