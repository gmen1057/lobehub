import { AgentRuntime } from '@lobechat/agent-runtime';
import { LOADING_FLAT } from '@lobechat/const';
import { type LobeChatDatabase } from '@lobechat/database';
import { messages } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { asc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { inMemoryAgentStateManager } from '@/server/modules/AgentRuntime/InMemoryAgentStateManager';
import {
  createTestTopic,
  createTestUser,
} from '@/server/routers/lambda/__tests__/integration/setup';
import { AgentRuntimeService } from '@/server/services/agentRuntime';
import { createAbortError } from '@/server/services/agentRuntime/abort';
import {
  clearLocalOperationAbortControllersForTests,
  hasLocalOperationAbortController,
} from '@/server/services/agentRuntime/operationInterruption';
import { uuid } from '@/utils/uuid';

import { consumeStreamUntilDone } from '../../../../model-runtime/src/utils/consumeStream';
import { resetEngineSlotActivityForTests } from '../engineSlotActivity';
import { ResponsesService } from '../responses.service';
import { responsesStreamHub } from '../responsesStreamHub';

const { mockExecAgent } = vi.hoisted(() => ({
  mockExecAgent: vi.fn(),
}));

vi.mock('@/server/modules/AgentRuntime/factory', async () => {
  const { inMemoryAgentStateManager: stateManager } =
    await import('@/server/modules/AgentRuntime/InMemoryAgentStateManager');
  const { inMemoryStreamEventManager: streamEventManager } =
    await import('@/server/modules/AgentRuntime/InMemoryStreamEventManager');
  return {
    createAgentStateManager: () => stateManager,
    createStreamEventManager: () => streamEventManager,
    isRedisAvailable: () => false,
  };
});
vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: class {
    execAgent = mockExecAgent;
  },
}));
vi.mock('@/database/models/file', () => ({ FileModel: class {} }));
vi.mock('@/server/services/file', () => ({ FileService: class {} }));
vi.mock('../../common/base.service', () => ({
  BaseService: class {
    db: any;
    userId: string;
    constructor(db: any, userId: string) {
      this.db = db;
      this.userId = userId;
    }
    log() {}
  },
}));

const OP_ID = 'op_1795428873158_agt_1_tpc_abort_e2e_npIsai7B';
const TOPIC_ID = 'tpc_abort_e2e';
const USER_ID = 'user_856';

const drain = async <T>(gen: AsyncGenerator<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
};

describe('ResponsesService Stop/Abort end-to-end (real AgentRuntimeService + consumeStreamUntilDone)', () => {
  beforeEach(() => {
    responsesStreamHub.clear();
    inMemoryAgentStateManager.clear();
    resetEngineSlotActivityForTests();
    clearLocalOperationAbortControllersForTests();
    mockExecAgent.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    responsesStreamHub.clear();
    inMemoryAgentStateManager.clear();
    resetEngineSlotActivityForTests();
    clearLocalOperationAbortControllersForTests();
  });

  it('aborts a hung in-flight LLM stream immediately on cancelResponse, emits incomplete (no 500), unblocks 409, and cleans up AbortController', async () => {
    let streamStarted!: () => void;
    const llmStreamEntered = new Promise<void>((resolve) => {
      streamStarted = resolve;
    });
    let llmSignalAborted = false;
    let streamCancelledByAbort = false;

    mockExecAgent.mockImplementation(async () => {
      await inMemoryAgentStateManager.createOperationMetadata(OP_ID, { userId: USER_ID });
      await inMemoryAgentStateManager.saveAgentState(
        OP_ID,
        AgentRuntime.createInitialState({
          messages: [{ content: 'Изучи доставку озон', role: 'user' }],
          metadata: { agentId: 'agt_1', topicId: TOPIC_ID, userId: USER_ID },
          operationId: OP_ID,
          status: 'running',
          stepCount: 0,
        }),
      );
      return { operationId: OP_ID, success: true, topicId: TOPIC_ID };
    });

    vi.spyOn(AgentRuntimeService.prototype as any, 'createAgentRuntime').mockImplementation(
      async ({ signal }: any) => ({
        runtime: new AgentRuntime(
          {
            runner: async () => ({ payload: {}, type: 'call_llm' }),
          } as any,
          {
            executors: {
              call_llm: async (_instruction, state) => {
                await responsesStreamHub.publishStreamChunk(OP_ID, 0, {
                  chunkType: 'text',
                  content: 'Ответ полностью достримился.',
                });

                // Simulate a hung SSE stream (e.g. billing_proxy holding stream open after last chunk)
                const hungBody = new ReadableStream<Uint8Array>({
                  cancel() {
                    streamCancelledByAbort = true;
                  },
                  start() {
                    streamStarted();
                  },
                });
                signal?.addEventListener(
                  'abort',
                  () => {
                    llmSignalAborted = true;
                  },
                  { once: true },
                );

                try {
                  await consumeStreamUntilDone(new Response(hungBody), signal);
                } catch (err) {
                  if (signal?.aborted) {
                    const nextState = structuredClone(state);
                    nextState.status = 'interrupted';
                    nextState.interruption = {
                      canResume: false,
                      interruptedAt: new Date().toISOString(),
                      reason: 'user_cancelled',
                    };
                    nextState.messages.push({
                      content: 'Ответ полностью достримился.',
                      role: 'assistant',
                    });
                    return { events: [], newState: nextState };
                  }
                  throw err;
                }
                return { events: [], newState: state };
              },
            },
          },
        ),
      }),
    );

    const service = new ResponsesService({} as any, USER_ID);
    const streamPromise = drain(
      service.createStreamingResponse({
        input: 'Изучи доставку озон',
        model: 'agt_1',
        stream: true,
      } as any),
    );

    await llmStreamEntered;

    // While hung: status is in_progress, AbortController registered, new message blocked with 409
    expect(hasLocalOperationAbortController(OP_ID)).toBe(true);
    expect(service.getResponseStatus(TOPIC_ID)).toMatchObject({ status: 'in_progress' });
    expect(() =>
      service.assertPreviousTopicIdle({
        input: 'Так зачастую же часов в 18 еще довозят',
        model: 'agt_1',
        previous_response_id: TOPIC_ID,
      } as any),
    ).toThrowError(/already in progress/);

    // User clicks Stop
    const cancelResult = await service.cancelResponse(TOPIC_ID);
    expect(cancelResult).toEqual({ cancelled: 1, id: TOPIC_ID });

    // Immediately unblocked — no 409 and no in_progress
    expect(llmSignalAborted).toBe(true);
    expect(service.getResponseStatus(TOPIC_ID)).toMatchObject({ status: 'incomplete' });
    expect(service.listRunningTopics()).toEqual([]);
    expect(() =>
      service.assertPreviousTopicIdle({
        input: 'Так зачастую же часов в 18 еще довозят',
        model: 'agt_1',
        previous_response_id: TOPIC_ID,
      } as any),
    ).not.toThrow();

    // Stream settles cleanly as response.incomplete (NOT failed / 500)
    const events = await streamPromise;
    expect(streamCancelledByAbort).toBe(true);
    const terminal = events.at(-1) as any;
    expect(terminal.type).toBe('response.incomplete');
    expect(terminal.response.status).toBe('incomplete');
    expect(terminal.response.incomplete_details).toEqual({ reason: 'user_cancelled' });
    expect(terminal.response.output_text).toBe('Ответ полностью достримился.');
    expect(terminal.response.error).toBeNull();

    // AbortController registry cleaned up (zero memory leaks)
    await vi.waitFor(() => expect(hasLocalOperationAbortController(OP_ID)).toBe(false));
    expect(responsesStreamHub.get(OP_ID)?.done).toBe(true);
  });

  it('does not swallow an unrelated upstream AbortError as user_cancelled when cancel was not requested', async () => {
    mockExecAgent.mockResolvedValueOnce({
      operationId: OP_ID,
      success: true,
      topicId: TOPIC_ID,
    });

    vi.spyOn(AgentRuntimeService.prototype, 'executeSync').mockRejectedValueOnce(
      createAbortError('Upstream request timed out'),
    );

    const service = new ResponsesService({} as any, USER_ID);
    const logSpy = vi.spyOn(service as any, 'log');

    const events = await drain(
      service.createStreamingResponse({
        input: 'Тест стороннего AbortError',
        model: 'agt_1',
        stream: true,
      } as any),
    );

    const terminal = events.at(-1) as any;
    expect(terminal.type).toBe('response.completed');
    expect(terminal.response.status).toBe('failed');
    expect(terminal.response.incomplete_details).toBeNull();
    expect(responsesStreamHub.get(OP_ID)?.finalState?.status).toBe('error');
    expect(logSpy).toHaveBeenCalledWith(
      'error',
      'Streaming execution failed',
      expect.objectContaining({
        error: expect.objectContaining({
          message: 'Upstream request timed out',
          name: 'AbortError',
        }),
      }),
    );
  });
});

/** #bug-274: «Стоп» сразу после отправки — настоящий AgentRuntimeService и строки в PGlite. */
describe('ResponsesService: «Стоп» до первого шага модели', () => {
  let db: LobeChatDatabase;
  let userId: string;
  let topicId: string;
  let service: ResponsesService;
  let modelCalls: string[];

  /** Ход, у которого подготовка (`execAgent`) стоит до `release()`: так переносились вложения. */
  const holdPreparation = (name: string) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    mockExecAgent.mockImplementationOnce(async () => {
      enter();
      await gate;
      const answerId = `msg_a_${name}_${uuid().slice(0, 8)}`;
      const question = { content: name, id: `msg_q_${name}_${uuid().slice(0, 8)}`, role: 'user' };
      await db.insert(messages).values({ ...question, topicId, userId });
      await db.insert(messages).values({
        content: LOADING_FLAT,
        id: answerId,
        parentId: question.id,
        role: 'assistant',
        topicId,
        userId,
      });
      const operationId = `op_1_agt_1_${topicId}_${name}`;
      await inMemoryAgentStateManager.createOperationMetadata(operationId, { userId });
      await inMemoryAgentStateManager.saveAgentState(
        operationId,
        AgentRuntime.createInitialState({
          messages: [question],
          metadata: { agentId: 'agt_1', answerId, name, topicId, userId },
          operationId,
          status: 'running',
          stepCount: 0,
        }),
      );
      return { assistantMessageId: answerId, operationId, success: true, topicId };
    });
    return { entered, release };
  };

  const send = (input: string, signal?: AbortSignal) =>
    drain(
      service.createStreamingResponse(
        { input, model: 'agt_1', previous_response_id: topicId, stream: true } as any,
        signal,
      ),
    );

  const rows = async () =>
    (
      await db
        .select()
        .from(messages)
        .where(eq(messages.topicId, topicId))
        .orderBy(asc(messages.createdAt))
    ).map(({ content, error, metadata, role }) => ({
      content,
      error,
      finishReason: (metadata as any)?.finishReason,
      role,
    }));
  const question = (content: string) => ({
    content,
    error: null,
    finishReason: undefined,
    role: 'user',
  });
  const answer = (content: string, finishReason?: string) => ({
    content,
    error: null,
    finishReason,
    role: 'assistant',
  });

  /** Модель пишет ответ в строку хода; `beforeStep` — последний момент перед первым шагом. */
  const mockModel = (beforeStep?: () => Promise<unknown>) =>
    vi
      .spyOn(AgentRuntimeService.prototype as any, 'createAgentRuntime')
      .mockImplementation(async () => {
        await beforeStep?.();
        return {
          runtime: new AgentRuntime(
            { runner: async () => ({ payload: {}, type: 'call_llm' }) } as any,
            {
              executors: {
                call_llm: async (_instruction, state) => {
                  const { answerId, name } = state.metadata as any;
                  modelCalls.push(name);
                  await db
                    .update(messages)
                    .set({ content: `ответ: ${name}` })
                    .where(eq(messages.id, answerId));
                  return { events: [], newState: { ...structuredClone(state), status: 'done' } };
                },
              },
            },
          ),
        };
      });

  beforeEach(async () => {
    db = await getTestDB();
    userId = await createTestUser(db);
    topicId = await createTestTopic(db, userId, `tpc_${uuid().slice(0, 12)}`);
    service = new ResponsesService(db as any, userId);
    modelCalls = [];
    responsesStreamHub.clear();
    inMemoryAgentStateManager.clear();
    resetEngineSlotActivityForTests();
    clearLocalOperationAbortControllersForTests();
    mockExecAgent.mockReset();
    mockModel();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    responsesStreamHub.clear();
    inMemoryAgentStateManager.clear();
    resetEngineSlotActivityForTests();
    clearLocalOperationAbortControllersForTests();
  });

  it('во время подготовки: модель не вызвана, ответ остановлен, следующий ход отвечает после него', async () => {
    const first = holdPreparation('первый');
    const second = holdPreparation('второй');
    second.release();

    const stopped = send('первый');
    await first.entered;
    expect(await service.cancelResponse(topicId)).toEqual({ cancelled: 1, id: topicId });

    const next = send('второй');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockExecAgent).toHaveBeenCalledTimes(1);
    first.release();

    expect((await stopped).at(-1)).toMatchObject({
      response: { incomplete_details: { reason: 'user_cancelled' }, status: 'incomplete' },
      type: 'response.incomplete',
    });
    expect((await next).at(-1)).toMatchObject({ type: 'response.completed' });
    expect(modelCalls).toEqual(['второй']);
    expect(await rows()).toEqual([
      question('первый'),
      answer('', 'interrupted'),
      question('второй'),
      answer('ответ: второй'),
    ]);
  });

  it('ход, который ждёт отменённую подготовку, сам останавливается', async () => {
    const first = holdPreparation('первый');
    const second = holdPreparation('второй');
    second.release();

    const stopped = send('первый');
    await first.entered;
    await service.cancelResponse(topicId);
    const waiting = send('второй');
    expect(await service.cancelResponse(topicId)).toEqual({ cancelled: 1, id: topicId });
    first.release();
    await Promise.all([stopped, waiting]);

    expect(modelCalls).toEqual([]);
    expect(await rows()).toEqual([
      question('первый'),
      answer('', 'interrupted'),
      question('второй'),
      answer('', 'interrupted'),
    ]);
  });

  it('операция уже есть, первый шаг не начат (23.12.2026): пустая заготовка закрыта', async () => {
    holdPreparation('первый').release();
    mockModel(() => service.cancelResponse(topicId));

    expect((await send('первый')).at(-1)).toMatchObject({ type: 'response.incomplete' });
    expect(modelCalls).toEqual([]);
    expect(await rows()).toEqual([question('первый'), answer('', 'interrupted')]);
  });

  it('ход завершился ошибкой user_cancelled: пустая заготовка закрыта', async () => {
    holdPreparation('первый').release();
    vi.spyOn(AgentRuntimeService.prototype, 'executeSync').mockRejectedValueOnce(
      createAbortError('user_cancelled'),
    );

    expect((await send('первый')).at(-1)).toMatchObject({ type: 'response.incomplete' });
    expect(await rows()).toEqual([question('первый'), answer('', 'interrupted')]);
  });

  it('обрыв чтения без «Стоп» ход не останавливает: ответ дописан', async () => {
    const first = holdPreparation('первый');
    const connection = new AbortController();
    const reading = send('первый', connection.signal);
    await first.entered;
    connection.abort();
    first.release();
    await reading;

    await vi.waitFor(async () =>
      expect(await rows()).toEqual([question('первый'), answer('ответ: первый')]),
    );
    expect(modelCalls).toEqual(['первый']);
  });
});
