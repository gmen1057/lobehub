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
) {
  const state = AgentRuntime.createInitialState({
    operationId: 'op',
    metadata: { topicId },
    status: 'running',
  });
  const chat = vi.fn(async (_payload, options) => run(options.callback));
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const fetchStatus = vi.fn(async (url: URL) => {
    const runId = url.searchParams.get('run_id');
    expect(url.searchParams.get('assistant_message_id')).toBe(assistantMessageId);
    expect(url.searchParams.get('topic_id')).toBe(topicId);
    if (status === 'legacy') return new Response('', { status: 404 });
    if (chat.mock.calls.length && status === 'lost') throw new Error('connection lost');
    return Response.json({
      last_seq: 3,
      run_id: runId,
      status: chat.mock.calls.length ? status : 'untracked',
    });
  });
  vi.stubGlobal('fetch', fetchStatus);
  const published: any[] = [];
  const ctx: any = {
    loadAgentState: vi.fn(async () => state),
    messageModel: new MessageModel(db, userId),
    operationId: 'op',
    serverDB: db,
    stepIndex: 0,
    streamManager: {
      publishStreamChunk: vi.fn(),
      publishStreamEvent: async (_op: string, event: any) => {
        if (event.type === 'stream_end' && status !== 'legacy')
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
  expect(chat).toHaveBeenCalledOnce();
  expect(ctx.toolExecutionService.executeTool).not.toHaveBeenCalled();
  const options = vi.mocked(initModelRuntimeFromDB).mock.calls.at(-1)![3];
  if (status !== 'legacy') {
    expect(fetchStatus).toHaveBeenCalledTimes(2);
    expect(options?.budgetRunId).toBe(fetchStatus.mock.calls[1][0].searchParams.get('run_id'));
  } else expect(options?.budgetRunId).toBeUndefined();
  return { chat, published, result };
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

  it.each(['', '<lobeArtifact type="text/html"><html><script>'])(
    'reconciles an SDK failure with no retry, tool or repair (%s)',
    async (text) => {
      const { result } = await execute(async (cb) => {
        await cb.onUsage({ totalOutputTokens: 7, totalTokens: 7 });
        if (text) await cb.onText(text);
        await cb.onToolsCalling({
          toolsCalling: [
            { function: { arguments: '{"x":', name: 'broken' }, id: 't', type: 'function' },
          ],
        });
        throw new Error('ECONNRESET');
      }, 'budget_limit');
      const row = await read();
      expect(row).toMatchObject({
        error: null,
        metadata: { finishReason: 'budget_limit', totalTokens: 7 },
        tools: null,
      });
      if (text) {
        expect(row.content).toContain('&lt;lobeArtifact');
        expect(row.content).not.toContain('<script>');
      } else expect(row.content).toBe('Модель исчерпала лимит расходов до начала ответа.');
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
      ).toEqual({ reason: 'budget_limit', type: 'finish' });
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
