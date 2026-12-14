// @vitest-environment node
import { AgentRuntime, GeneralChatAgent } from '@lobechat/agent-runtime';
import { messages } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { ModelRuntime } from '@lobechat/model-runtime';
import { eq } from 'drizzle-orm';
import OpenAI from 'openai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageModel } from '@/database/models/message';
import {
  initModelRuntimeFromDB,
  type initModelRuntimeWithUserPayload,
} from '@/server/modules/ModelRuntime';
import {
  createTestTopic,
  createTestUser,
} from '@/server/routers/lambda/__tests__/integration/setup';

import { OpenAIStream } from '../../../../../packages/model-runtime/src/core/streams/openai/openai';
import { OpenAIResponsesStream } from '../../../../../packages/model-runtime/src/core/streams/openai/responsesStream';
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

let db: Awaited<ReturnType<typeof getTestDB>>;
let userId: string;
let topicId: string;
let parentId: string;
let assistantMessageId: string;
const read = async () =>
  (await db.select().from(messages).where(eq(messages.id, assistantMessageId)))[0];

async function execute(
  run: (callbacks: any) => Promise<Response>,
  status: string,
  history: unknown[] = [],
  options: { attempts?: number; bindingFailed?: boolean; signal?: AbortSignal } = {},
) {
  const state = AgentRuntime.createInitialState({
    operationId: 'op',
    metadata: { topicId },
    status: 'running',
  });
  const chat = vi.fn(async (_payload, options) => run(options.callback));
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const admitted = new Set<string>();
  const fetchStatus = vi.fn(async (url: URL) => {
    const runId = url.searchParams.get('run_id');
    expect(url.searchParams.get('assistant_message_id')).toBe(assistantMessageId);
    expect(url.searchParams.get('topic_id')).toBe(topicId);
    if (status === 'legacy') return new Response('', { status: 404 });
    if (runId && !admitted.has(runId)) {
      admitted.add(runId);
      return Response.json({ run_id: runId, status: 'untracked' });
    }
    if (status === 'lost') throw new Error('connection lost');
    return Response.json({
      last_seq: 3,
      run_id: runId,
      status: chat.mock.calls.length === 1 && options.attempts === 2 ? 'completed' : status,
    });
  });
  vi.stubGlobal('fetch', fetchStatus);
  const published: any[] = [];
  const ctx: any = {
    loadAgentState: vi.fn(async () => state),
    messageModel: new MessageModel(db, userId),
    operationId: 'op',
    serverDB: db,
    signal: options.signal,
    stepIndex: 0,
    streamManager: {
      publishStreamChunk: vi.fn(),
      publishStreamEvent: async (_op: string, event: any) => {
        if (event.type === 'stream_end' && event.data.finishReason?.startsWith('budget_'))
          expect((await read()).content).toBe(event.data.finalContent);
        published.push(event);
      },
    },
    toolExecutionService: { executeTool: vi.fn() },
    userId,
  };
  const result: any = await createRuntimeExecutors(ctx).call_llm!(
    {
      type: 'call_llm',
      payload: {
        assistantMessageId,
        messages: history,
        model: 'test',
        parentId,
        provider: 'openai',
        tools: [],
      },
    },
    state,
  );
  const attempts = options.attempts ?? 1;
  expect(chat).toHaveBeenCalledTimes(attempts);
  expect(ctx.toolExecutionService.executeTool).not.toHaveBeenCalled();
  const runIds = vi
    .mocked(initModelRuntimeFromDB)
    .mock.calls.slice(-attempts)
    .map((call) => call[3]?.budgetRunId);
  if (status !== 'legacy' && !options.bindingFailed) {
    expect(fetchStatus).toHaveBeenCalledTimes(2 * attempts);
    expect(runIds).toEqual([...admitted]);
    for (const [i, runId] of runIds.entries())
      expect(fetchStatus.mock.calls[2 * i + 1][0].searchParams.get('run_id')).toBe(runId);
  } else {
    expect(fetchStatus).toHaveBeenCalledOnce();
    expect(runIds).toEqual([undefined]);
  }
  return { chat, published, result, runIds, streamChunks: ctx.streamManager.publishStreamChunk };
}

describe('budget termination', () => {
  beforeEach(async () => {
    db = await getTestDB();
    userId = await createTestUser(db);
    topicId = await createTestTopic(db, userId);
    const [question] = await db
      .insert(messages)
      .values({ content: 'Q', role: 'user', topicId, userId })
      .returning();
    parentId = question.id;
    const [assistant] = await db
      .insert(messages)
      .values({ content: '...', parentId, role: 'assistant', topicId, userId })
      .returning();
    assistantMessageId = assistant.id;
    vi.stubEnv('LOBECHAT_BACKEND_KEY', 'test');
    vi.stubEnv('OPENAI_PROXY_URL', 'http://127.0.0.1:8202/api/billing-proxy/openai');
  }, 30000);
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('persists SDK deltas before stream_end and excludes the footer on the next turn', async () => {
    const transport = vi.fn(async () => {
      const chunks = [
        { choices: [{ delta: { content: 'Готово 🌍' }, index: 0 }], id: 'chat' },
        {
          arckep_budget: { reason: 'budget_exhausted' },
          choices: [{ delta: {}, finish_reason: 'length', index: 0 }],
          id: 'chat',
        },
      ];
      return new Response(
        chunks.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
        {
          headers: { 'Content-Type': 'text/event-stream' },
        },
      );
    });
    const sdk = new OpenAI({ apiKey: 'test', fetch: transport });
    const { result, published } = await execute(async (callbacks) => {
      const source = await sdk.chat.completions.create({
        messages: [],
        model: 'test',
        stream: true,
      });
      return new Response(OpenAIStream(source, { callbacks }));
    }, 'lost');
    expect(transport).toHaveBeenCalledOnce();
    const row = await read();
    expect(row.content).toBe(
      'Готово 🌍\n\n---\n\nНа продолжение не хватило средств. Сохранили готовую часть ответа.',
    );
    expect(row.error).toBeNull();
    expect(result.events.at(-1).result).toMatchObject({
      content: row.content,
      finishReason: 'budget_exhausted',
      tool_calls: [],
    });
    expect(published.at(-1).data).toMatchObject({ finalContent: row.content, toolsCalling: [] });
    const [next] = await db
      .insert(messages)
      .values({ content: '...', parentId, role: 'assistant', topicId, userId })
      .returning();
    assistantMessageId = next.id;
    const history = await new MessageModel(db, userId).query({ topicId });
    const { chat } = await execute(
      async (cb) => {
        await cb.onCompletion({ stopReason: 'budget_limit' });
        return new Response('');
      },
      'budget_limit',
      history,
    );
    expect(chat.mock.calls[0][0].messages).toContainEqual(
      expect.objectContaining({ content: 'Готово 🌍' }),
    );
  });

  it.each([
    ['', 'budget_limit'],
    ['', 'budget_exhausted'],
    ['<lobeArtifact type="text/html"><html><script>', 'budget_limit'],
  ] as const)(
    'reconciles an SDK failure with no retry, tool or repair (text=%s, reason=%s)',
    async (text, budgetReason) => {
      const { result } = await execute(async (cb) => {
        await cb.onUsage({ totalOutputTokens: 7, totalTokens: 7 });
        if (text) await cb.onText(text);
        await cb.onToolsCalling({
          toolsCalling: [
            { function: { arguments: '{"x":', name: 'broken' }, id: 't', type: 'function' },
          ],
        });
        throw new Error('ECONNRESET');
      }, budgetReason);
      const row = await read();
      expect(row).toMatchObject({
        error: null,
        metadata: { finishReason: budgetReason, totalTokens: 7 },
        tools: null,
      });
      if (text) {
        expect(row.content).toBe(text);
        expect(row.metadata).toMatchObject({ budgetNotice: expect.stringContaining('лимита') });
      } else if (budgetReason === 'budget_limit') {
        expect(row.content).toBe(
          'Модель исчерпала лимит расходов на этот запрос до начала ответа.',
        );
      } else {
        expect(row.content).toBe(
          'На балансе не хватило средств для этой задачи на выбранной модели. Пополните счёт или выберите модель полегче.',
        );
      }
      expect(result.nextContext.payload).toMatchObject({
        hasToolsCalling: false,
        result: { tool_calls: [] },
        toolsCalling: [],
      });
      Object.assign(result.nextContext.payload, {
        codeArtifactRepairError: 'broken',
        hasToolsCalling: true,
        htmlArtifactSyntaxError: 'broken',
        toolsCalling: [{}],
      });
      expect(
        await new GeneralChatAgent({} as any).runner(result.nextContext, result.newState),
      ).toEqual({ reason: budgetReason, type: 'finish' });
    },
  );

  it('keeps a Google terminal tail only when Studio confirms the budget outcome', async () => {
    const { result } = await execute(async (cb) => {
      await cb.onText('первый ');
      cb.onBudgetTail('последний');
      await cb.onCompletion({ stopReason: 'MAX_TOKENS' });
      return new Response('');
    }, 'budget_limit');
    expect(result.nextContext.payload.finishReason).toBe('budget_limit');
    expect((await read()).content).toContain('первый последний');
  });

  it('does not retry an empty transient failure with an unknown outcome', async () => {
    const { published, result } = await execute(async () => {
      throw new Error('ECONNRESET');
    }, 'lost');
    expect(published.map((event) => event.type)).not.toContain('stream_end');
    expect(result.nextContext.payload.finishReason).toBe('budget_pending');
    expect(result.newState.messages.at(-1).content).toBe('Сохраняем ответ.');
  });

  it('leaves concurrent edits intact and does not claim persistence on conflict', async () => {
    const { published, result } = await execute(async (cb) => {
      await cb.onText('часть');
      await db.update(messages).set({ content: 'edit' }).where(eq(messages.id, assistantMessageId));
      return new Response('');
    }, 'budget_limit');
    expect((await read()).content).toBe('edit');
    expect(published.at(-1).type).toBe('stream_chunk');
    expect(result.newState.messages.at(-1).content).toContain('Сохраняем ответ.');
  });

  it.each(['lost', 'pending'])('persists a full plain reply despite %s status', async (status) => {
    const { published } = await execute(async (cb) => {
      await cb.onText('Готовый ответ');
      await cb.onCompletion({ stopReason: 'stop' });
      return new Response('');
    }, status);
    expect(await read()).toMatchObject({ content: 'Готовый ответ', error: null });
    expect(published.at(-1)).toMatchObject({
      data: { finalContent: 'Готовый ответ' },
      type: 'stream_end',
    });
  });

  it.each([
    ['pending', false],
    ['lost', false],
    ['pending', true],
    ['lost', true],
  ] as const)(
    'persists completed Responses despite %s status (function_call=%s)',
    async (status, withTool) => {
      const text = 'Готовый ответ';
      const name = 'lobe-activator____activateTools____builtin';
      const events = [
        { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: text },
        ...(withTool
          ? [
              {
                type: 'response.output_item.added',
                item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name, arguments: '' },
              },
              { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{}' },
            ]
          : []),
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
          },
        },
      ];
      const sdk = new OpenAI({
        apiKey: 'test',
        fetch: async () =>
          new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
            headers: { 'Content-Type': 'text/event-stream' },
          }),
      });
      const { published, result } = await execute(async (callbacks) => {
        const source = await sdk.responses.create({
          input: 'Q',
          model: 'gpt-6.3-astra',
          stream: true,
        });
        return new Response(OpenAIResponsesStream(source, { callbacks }));
      }, status);
      const row = await read();
      expect(row).toMatchObject({ content: text, error: null });
      expect(published.at(-1)).toMatchObject({
        type: 'stream_end',
        data: { finalContent: text, toolsCalling: withTool ? [{ id: 'call_1' }] : [] },
      });
      if (withTool) {
        expect(row.tools).toMatchObject([{ id: 'call_1' }]);
        expect(result.newState.messages.at(-1).tool_calls).toMatchObject([
          { function: { arguments: '{}', name }, id: 'call_1', type: 'function' },
        ]);
      }
    },
  );

  it.each([
    ['stop', 'pending'],
    ['stop', 'lost'],
    ['end_turn', 'pending'],
    ['STOP', 'lost'],
    ['stop_sequence', 'pending'],
    ['stop_sequence', 'lost'],
    ['tool_calls', 'lost'],
    ['tool_use', 'pending'],
  ])('keeps normal %s and tools when status is %s', async (stopReason, status) => {
    const call = {
      function: { arguments: '{}', name: 'lobe-activator____activateTools____builtin' },
      id: 'tool-1',
      type: 'function',
    };
    const { published, result, streamChunks } = await execute(async (cb) => {
      await cb.onText('Полный ответ');
      await cb.onToolsCalling({ toolsCalling: [call] });
      await cb.onCompletion({ stopReason });
      return new Response('');
    }, status);
    expect(await read()).toMatchObject({ content: 'Полный ответ', tools: [{ id: call.id }] });
    expect(published.at(-1).type).toBe('stream_end');
    expect(streamChunks).toHaveBeenCalledWith(
      'op',
      0,
      expect.objectContaining({ chunkType: 'tools_calling' }),
    );
    expect(result.newState.messages.at(-1).tool_calls).toEqual([call]);
  });

  it.each(['length', 'max_tokens', 'MAX_TOKENS', 'incomplete', undefined, 'error', 'broken'])(
    'holds an ambiguous %s until delivery',
    async (end) => {
      const { published, result } = await execute(async (cb) => {
        await cb.onText('Часть');
        await cb.onCompletion({ stopReason: end === 'error' || end === 'broken' ? 'stop' : end });
        if (end === 'error') await cb.onError({ message: 'interrupted' });
        if (end === 'broken') throw new Error('ECONNRESET');
        return new Response('');
      }, 'pending');
      expect(result.nextContext.payload.finishReason).toBe('budget_pending');
      expect(published.map((event) => event.type)).not.toContain('stream_end');
      expect((await read()).content).toBe('...');
    },
  );

  it.each(['pending', 'lost', 'budget_limit', 'budget_exhausted'])(
    'preserves a user stop unless Studio confirms a budget terminal (%s)',
    async (status) => {
      const controller = new AbortController();
      const { result } = await execute(
        async (cb) => {
          await cb.onText('Частичный ответ до стопа');
          if (status === 'lost') await cb.onCompletion({ stopReason: 'budget_limit' });
          controller.abort();
          throw new Error('aborted');
        },
        status,
        [],
        { signal: controller.signal },
      );
      const row = await read();
      if (status.startsWith('budget_')) {
        expect(row.metadata).toMatchObject({ finishReason: status });
        expect(result.nextContext.payload.finishReason).toBe(status);
      } else {
        expect(row).toMatchObject({
          content: 'Частичный ответ до стопа',
          error: null,
          metadata: { finishReason: 'interrupted' },
        });
        expect(result.newState.interruption.reason).toBe('user_cancelled');
      }
    },
  );

  it.each(['conflict', 'database error'])(
    'falls back without budget headers on %s',
    async (error) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        if (error === 'conflict') {
          await db
            .update(messages)
            .set({ metadata: { usageReported: true } })
            .where(eq(messages.id, assistantMessageId));
        } else vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('db unavailable'));
        await execute(
          async (cb) => {
            await cb.onText('Обычный ответ');
            await cb.onCompletion({ stopReason: 'stop' });
            return new Response('');
          },
          'pending',
          [],
          { bindingFailed: true },
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('legacy'), error);
        expect((await read()).content).toBe('Обычный ответ');
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('binds a fresh run for a safe retry on the same assistant', async () => {
    let attempt = 0;
    const { runIds } = await execute(
      async (cb) => {
        if (++attempt === 1)
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        await cb.onText('Вторая попытка');
        await cb.onCompletion({ stopReason: 'length' });
        return new Response('');
      },
      'budget_limit',
      [],
      { attempts: 2 },
    );
    expect(runIds[1]).not.toBe(runIds[0]);
    expect(await read()).toMatchObject({
      content: expect.stringContaining('Вторая попытка'),
      metadata: { arckepBudget: { runId: runIds[1] }, finishReason: 'budget_limit' },
    });
  });

  it('keeps legacy length and untrusted model words ordinary', async () => {
    await execute(async (cb) => {
      await cb.onText('budget_limit');
      await cb.onCompletion({ stopReason: 'length' });
      return new Response('');
    }, 'legacy');
    expect((await read()).content).toBe('budget_limit');
  });
});

it('sends negotiated run and version alongside the message id only to the configured proxy', async () => {
  const actual = await vi.importActual<{
    initModelRuntimeWithUserPayload: typeof initModelRuntimeWithUserPayload;
  }>('@/server/modules/ModelRuntime');
  const spy = vi.spyOn(ModelRuntime, 'initializeWithProvider');
  const budgetRunId = crypto.randomUUID();
  const proxy = 'http://127.0.0.1:8202/api/billing-proxy/openai';
  vi.stubEnv('OPENAI_PROXY_URL', proxy);
  vi.stubEnv('LOBECHAT_BACKEND_KEY', 'test');
  try {
    const params = {
      assistantMessageId: 'msg_placeholder',
      budgetRunId,
      retryOwner: 'engine',
      topicId: 'topic',
      userId: 'user',
    };
    await actual.initModelRuntimeWithUserPayload('openai', { apiKey: 'test' }, params);
    const options = spy.mock.calls.at(-1)![1];
    expect(options.defaultHeaders).toMatchObject({
      'x-arckep-budget-run-id': budgetRunId,
      'x-arckep-budget-version': '1',
      'x-assistant-message-id': 'msg_placeholder',
    });
    expect(options.maxRetries).toBe(0);
    expect(options).not.toHaveProperty('budgetRunId');
    await actual.initModelRuntimeWithUserPayload(
      'openai',
      { apiKey: 'test' },
      { ...params, retryOwner: undefined },
    );
    expect(spy.mock.calls.at(-1)![1].defaultHeaders).not.toHaveProperty('x-arckep-budget-run-id');
  } finally {
    spy.mockRestore();
    vi.unstubAllEnvs();
  }
});
