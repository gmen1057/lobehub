// @vitest-environment node
/**
 * #bug-104: Stop during auto-compression closes the still-empty answer placeholder as a user stop
 * (finishReason=interrupted) with a conditional UPDATE in the DB — on a real PGlite database, not a
 * message snapshot.
 */
import { AgentRuntime } from '@lobechat/agent-runtime';
import { LOADING_FLAT } from '@lobechat/const';
import { type LobeChatDatabase } from '@lobechat/database';
import { files, messages, messagesFiles } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageModel } from '@/database/models/message';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import {
  createTestTopic,
  createTestUser,
} from '@/server/routers/lambda/__tests__/integration/setup';
import { MessageService } from '@/server/services/message';
import { uuid } from '@/utils/uuid';

import { closeInterruptedCompressionStep } from '../closeInterruptedPlaceholder';
import { createRuntimeExecutors } from '../RuntimeExecutors';

vi.mock('@/server/modules/ModelRuntime', () => ({ initModelRuntimeFromDB: vi.fn() }));
vi.mock('@/server/modules/Mecha/ContextEngineering', () => ({ serverMessagesEngine: vi.fn() }));
vi.mock('@/server/services/message', () => ({ MessageService: vi.fn() }));
vi.mock('@/server/services/file', () => ({ FileService: vi.fn() }));
vi.mock('@/server/services/agentDocuments', () => ({ AgentDocumentsService: vi.fn() }));
vi.mock('../arckepSearch', () => ({ resolveServerEnabledSearch: vi.fn(async () => false) }));
vi.mock('../serverModelParams', () => ({ resolveServerModelParams: vi.fn(async () => ({})) }));
vi.mock('../llmTrace', () => ({
  createEngineTraceCallbacks: vi.fn(),
  withEngineTrace: (_: unknown, callbacks: unknown) => callbacks,
}));

interface Turn {
  answerId: string;
  history: { content: string; id: string; parentId?: string; role: string }[];
  userTurnId: string;
}

let db: LobeChatDatabase;
let userId: string;
let topicId: string;

const seedTurn = async (): Promise<Turn> => {
  const id = (name: string) => `msg_${name}_${uuid().slice(0, 8)}`;
  const u1 = id('u1');
  const a1 = id('a1');
  const u2 = id('u2');
  const answerId = id('answer');
  const history = [
    { content: 'Earlier user message', id: u1, role: 'user' },
    { content: 'Earlier assistant answer', id: a1, parentId: u1, role: 'assistant' },
    { content: 'New user question', id: u2, parentId: a1, role: 'user' },
  ];
  for (const row of history) await db.insert(messages).values({ ...row, topicId, userId });
  await db.insert(messages).values({
    content: LOADING_FLAT,
    id: answerId,
    metadata: { createdBy: 'execAgent' },
    parentId: u2,
    role: 'assistant',
    topicId,
    userId,
  });
  return { answerId, history, userTurnId: u2 };
};

/** A second still-loading answer of the same user turn (same user, topic and parent). */
const seedSiblingPlaceholder = async (turn: Turn): Promise<string> => {
  const siblingId = `msg_sibling_${uuid().slice(0, 8)}`;
  await db.insert(messages).values({
    content: LOADING_FLAT,
    id: siblingId,
    metadata: { createdBy: 'execAgent' },
    parentId: turn.userTurnId,
    role: 'assistant',
    topicId,
    userId,
  });
  return siblingId;
};

const readRow = async (messageId: string) =>
  (await db.select().from(messages).where(eq(messages.id, messageId)))[0];

const runCompression = async (params: {
  /** What the executor's (paged) history read returns. */
  snapshot: Record<string, unknown>[];
  summarizer: (controller: AbortController) => Promise<Response>;
  turn: Turn;
  upsert?: (controller: AbortController) => Promise<unknown>;
  withAssistantId?: boolean;
}) => {
  const controller = new AbortController();
  vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
    chat: vi.fn(async (_payload: unknown, options: any) => {
      const response = await params.summarizer(controller);
      await options.callback.onText('Rolling summary');
      return response;
    }),
  } as any);
  const upsertRollingCompressionGroup = vi.fn(async () =>
    params.upsert
      ? params.upsert(controller)
      : { messageGroupId: 'grp-unused', messages: params.snapshot },
  );
  vi.mocked(MessageService).mockImplementationOnce(function () {
    return { upsertRollingCompressionGroup } as unknown as MessageService;
  });

  const realModel = new MessageModel(db, userId);
  const messageModel = {
    create: vi.fn(),
    query: vi.fn(async () => params.snapshot),
    // Real DB write, so any snapshot-based overwrite would show up in the row.
    update: vi.fn((messageId: string, value: any) => realModel.update(messageId, value)),
  };
  const state = AgentRuntime.createInitialState({
    messages: params.turn.history as any,
    metadata: { agentId: 'agent-1', topicId },
    modelRuntimeConfig: { model: 'deepseek-flash', provider: 'deepseek' },
    operationId: 'op-bug-104',
    status: 'running',
  });
  const ctx: any = {
    messageModel,
    operationId: 'op-bug-104',
    serverDB: db,
    signal: controller.signal,
    stepIndex: 0,
    streamManager: { publishStreamChunk: vi.fn(), publishStreamEvent: vi.fn() },
    toolExecutionService: { executeTool: vi.fn() },
    userId,
  };

  const result = await createRuntimeExecutors(ctx).compress_context!(
    {
      payload: {
        ...(params.withAssistantId === false ? {} : { assistantMessageId: params.turn.answerId }),
        currentTokenCount: 190_000,
        messages: state.messages,
        parentMessageId: params.turn.userTurnId,
      },
      type: 'compress_context',
    } as any,
    state,
  );
  return { result, upsertRollingCompressionGroup };
};

const stopInsideSummarizer = async (controller: AbortController): Promise<Response> => {
  controller.abort();
  throw new DOMException('aborted', 'AbortError');
};

describe('#bug-104: Stop during compress_context closes the answer placeholder', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    db = await getTestDB();
    userId = await createTestUser(db);
    topicId = await createTestTopic(db, userId);
  });

  it('closes the LOADING_FLAT placeholder as interrupted and keeps its other metadata', async () => {
    const turn = await seedTurn();
    const snapshot = [
      ...turn.history,
      { content: LOADING_FLAT, id: turn.answerId, role: 'assistant' },
    ];

    const { result } = await runCompression({ snapshot, summarizer: stopInsideSummarizer, turn });

    expect(result.newState.status).toBe('interrupted');
    expect(result.newState.interruption).toMatchObject({ reason: 'user_cancelled' });
    expect(result.nextContext).toBeUndefined();
    const row = await readRow(turn.answerId);
    expect(row.content).toBe('');
    expect(row.error).toBeNull();
    expect(row.metadata).toMatchObject({
      createdBy: 'execAgent',
      finishReason: 'interrupted',
      usageReported: false,
    });
  });

  it('scenario 1: never erases a text saved concurrently after the history snapshot was read', async () => {
    const turn = await seedTurn();
    // The executor read the placeholder as still loading...
    const snapshot = [
      ...turn.history,
      { content: LOADING_FLAT, id: turn.answerId, role: 'assistant' },
    ];

    const { result } = await runCompression({
      snapshot,
      summarizer: async (controller) => {
        // ...then another writer saved the answer text before Stop arrived.
        await db
          .update(messages)
          .set({ content: 'Saved answer text' })
          .where(eq(messages.id, turn.answerId));
        return stopInsideSummarizer(controller);
      },
      turn,
    });

    expect(result.newState.status).toBe('interrupted');
    const row = await readRow(turn.answerId);
    expect(row.content).toBe('Saved answer text');
    expect((row.metadata as any)?.finishReason).toBeUndefined();
  });

  it('scenario 2: Stop while the summary is being saved keeps the summary and closes the placeholder', async () => {
    const turn = await seedTurn();
    const snapshot = [
      ...turn.history,
      { content: LOADING_FLAT, id: turn.answerId, role: 'assistant' },
    ];

    const { result, upsertRollingCompressionGroup } = await runCompression({
      snapshot,
      summarizer: async () => new Response(''),
      turn,
      upsert: async (controller) => {
        // Stop lands after the last signal check, during the summary write / history re-read.
        controller.abort();
        return {
          messageGroupId: 'grp-saved',
          messages: [
            { content: 'Rolling summary', id: 'grp-saved', role: 'compressedGroup' },
            turn.history[2],
          ],
        };
      },
    });

    expect(upsertRollingCompressionGroup).toHaveBeenCalledWith(
      topicId,
      [turn.history[0].id, turn.history[1].id],
      expect.any(Object),
      'Rolling summary',
    );
    expect(result.events).toContainEqual(
      expect.objectContaining({ groupId: 'grp-saved', type: 'compression_complete' }),
    );
    expect(result.newState.status).toBe('interrupted');
    expect(result.nextContext).toBeUndefined();
    const row = await readRow(turn.answerId);
    expect(row.content).toBe('');
    expect(row.metadata).toMatchObject({ finishReason: 'interrupted' });
  });

  it('scenario 3: closes the placeholder by its id even when it is outside the loaded history page', async () => {
    const turn = await seedTurn();
    // Long topic: the first page of the history read ends before the live placeholder.
    const snapshot = [...turn.history];

    const { result } = await runCompression({ snapshot, summarizer: stopInsideSummarizer, turn });

    expect(result.newState.status).toBe('interrupted');
    const row = await readRow(turn.answerId);
    expect(row.content).toBe('');
    expect(row.metadata).toMatchObject({ finishReason: 'interrupted' });
  });

  it('without assistantMessageId writes nothing: sibling placeholders of the same parent stay loading', async () => {
    const turn = await seedTurn();
    const siblingId = await seedSiblingPlaceholder(turn);

    const { result } = await runCompression({
      snapshot: [...turn.history],
      summarizer: stopInsideSummarizer,
      turn,
      withAssistantId: false,
    });

    expect(result.newState.status).toBe('interrupted');
    for (const messageId of [turn.answerId, siblingId]) {
      const row = await readRow(messageId);
      expect(row.content).toBe(LOADING_FLAT);
      expect((row.metadata as any)?.finishReason).toBeUndefined();
    }
  });

  it('with assistantMessageId closes only that placeholder, not a sibling of the same parent', async () => {
    const turn = await seedTurn();
    const siblingId = await seedSiblingPlaceholder(turn);

    await runCompression({ snapshot: [...turn.history], summarizer: stopInsideSummarizer, turn });

    expect((await readRow(turn.answerId)).metadata).toMatchObject({ finishReason: 'interrupted' });
    const sibling = await readRow(siblingId);
    expect(sibling.content).toBe(LOADING_FLAT);
    expect((sibling.metadata as any)?.finishReason).toBeUndefined();
  });

  it('never marks a LOADING_FLAT row with saved reasoning as interrupted', async () => {
    const turn = await seedTurn();
    await db
      .update(messages)
      .set({
        metadata: { createdBy: 'execAgent', finishReason: 'stop', usageReported: true },
        reasoning: { content: 'Thinking already saved' },
      })
      .where(eq(messages.id, turn.answerId));

    const { result } = await runCompression({
      snapshot: [...turn.history],
      summarizer: stopInsideSummarizer,
      turn,
    });

    expect(result.newState.status).toBe('interrupted');
    const row = await readRow(turn.answerId);
    expect(row.content).toBe(LOADING_FLAT);
    expect(row.reasoning).toEqual({ content: 'Thinking already saved' });
    expect(row.metadata).toEqual({
      createdBy: 'execAgent',
      finishReason: 'stop',
      usageReported: true,
    });
  });

  it('keeps every non-empty LOADING_FLAT row untouched (tools, reasoning text, finishReason, usage)', async () => {
    const variants: Record<string, unknown>[] = [
      { tools: [{ apiName: 'search', id: 'call_1', identifier: 'web', type: 'default' }] },
      { reasoning: 'Plain reasoning string' },
      { metadata: { finishReason: 'stop' } },
      { metadata: { usageReported: true } },
      { error: { type: 'ProviderBizError' } },
    ];
    for (const patch of variants) {
      const turn = await seedTurn();
      await db.update(messages).set(patch).where(eq(messages.id, turn.answerId));
      const closed = await closeInterruptedCompressionStep({
        db,
        nextContext: {
          payload: { assistantMessageId: turn.answerId },
          phase: 'compression_result',
        },
        userId,
      });
      expect(closed, JSON.stringify(patch)).toEqual([]);
      expect((await readRow(turn.answerId)).content).toBe(LOADING_FLAT);
    }
    // An attached image (e.g. a generated picture) is answer content too.
    const imageTurn = await seedTurn();
    const fileId = `file_${uuid().slice(0, 8)}`;
    await db.insert(files).values({
      fileType: 'image/png',
      id: fileId,
      name: 'image.png',
      size: 1,
      url: 'files/image.png',
      userId,
    });
    await db.insert(messagesFiles).values({ fileId, messageId: imageTurn.answerId, userId });
    expect(
      await closeInterruptedCompressionStep({
        db,
        nextContext: {
          payload: { assistantMessageId: imageTurn.answerId },
          phase: 'compression_result',
        },
        userId,
      }),
    ).toEqual([]);
    expect((await readRow(imageTurn.answerId)).content).toBe(LOADING_FLAT);

    // Empty reasoning / tools still count as an empty placeholder.
    const emptyTurn = await seedTurn();
    await db
      .update(messages)
      .set({ reasoning: { content: '  ' }, tools: [] })
      .where(eq(messages.id, emptyTurn.answerId));
    expect(
      await closeInterruptedCompressionStep({
        db,
        nextContext: {
          payload: { assistantMessageId: emptyTurn.answerId },
          phase: 'compression_result',
        },
        userId,
      }),
    ).toEqual([emptyTurn.answerId]);
  });

  it('closes a placeholder whose reasoning is only whitespace, like JS trim() (\\n\\t, NBSP)', async () => {
    for (const reasoning of [{ content: '\n\t' }, '  \r\n', { content: '　﻿' }]) {
      const turn = await seedTurn();
      await db.update(messages).set({ reasoning }).where(eq(messages.id, turn.answerId));

      const { result } = await runCompression({
        snapshot: [...turn.history],
        summarizer: stopInsideSummarizer,
        turn,
      });

      expect(result.newState.status).toBe('interrupted');
      const row = await readRow(turn.answerId);
      expect(row.content, JSON.stringify(reasoning)).toBe('');
      expect(row.metadata).toMatchObject({ finishReason: 'interrupted', usageReported: false });
    }
  });

  it('keeps a placeholder whose reasoning is U+0085: JS trim() keeps it, unlike ICU [:space:]', async () => {
    expect('\u0085'.trim()).toBe('\u0085');
    for (const reasoning of [{ content: '\u0085' }, '\u0085']) {
      const turn = await seedTurn();
      await db.update(messages).set({ reasoning }).where(eq(messages.id, turn.answerId));

      expect(
        await closeInterruptedCompressionStep({
          db,
          nextContext: {
            payload: { assistantMessageId: turn.answerId },
            phase: 'compression_result',
          },
          userId,
        }),
        JSON.stringify(reasoning),
      ).toEqual([]);
      expect((await readRow(turn.answerId)).content).toBe(LOADING_FLAT);
    }
  });

  it('step runner safety net closes the placeholder of a finished compression step interrupted afterwards', async () => {
    const turn = await seedTurn();

    expect(
      await closeInterruptedCompressionStep({
        db,
        nextContext: { payload: { assistantMessageId: turn.answerId }, phase: 'call_llm' },
        userId,
      }),
    ).toEqual([]);
    expect((await readRow(turn.answerId)).content).toBe(LOADING_FLAT);

    const closed = await closeInterruptedCompressionStep({
      db,
      nextContext: { payload: { assistantMessageId: turn.answerId }, phase: 'compression_result' },
      userId,
    });
    expect(closed).toEqual([turn.answerId]);
    expect((await readRow(turn.answerId)).metadata).toMatchObject({ finishReason: 'interrupted' });
    // Idempotent with the executor's own close.
    expect(
      await closeInterruptedCompressionStep({
        db,
        nextContext: {
          payload: { assistantMessageId: turn.answerId },
          phase: 'compression_result',
        },
        userId,
      }),
    ).toEqual([]);

    // Another user's placeholder is never touched.
    const otherTurn = await seedTurn();
    expect(
      await closeInterruptedCompressionStep({
        db,
        nextContext: {
          payload: { assistantMessageId: otherTurn.answerId },
          phase: 'compression_result',
        },
        userId: await createTestUser(db),
      }),
    ).toEqual([]);
    expect((await readRow(otherTurn.answerId)).content).toBe(LOADING_FLAT);
  });
});
