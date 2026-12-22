// @vitest-environment node
import { AgentRuntime } from '@lobechat/agent-runtime';
import { expect, it, vi } from 'vitest';

import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';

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

const createContext = (state: unknown): any => ({
  operationId: 'op',
  stepIndex: 0,
  userId: 'user',
  messageModel: {
    create: vi.fn(async () => ({ id: 'assistant' })),
    query: vi.fn(async () => []),
    update: vi.fn(),
  },
  streamManager: { publishStreamEvent: vi.fn(), publishStreamChunk: vi.fn() },
  toolExecutionService: { executeTool: vi.fn() },
  loadAgentState: vi.fn(async () => state),
});

const schemaNotice = 'Ответ не соответствует заданной схеме. Инструменты не запускались.';
const refusalNotice =
  'Claude отказался отвечать на этот запрос. Измените вопрос или выберите другую модель';

it.each([
  ['claude-opus-5-6', 'schema_enforcement_failed', schemaNotice],
  ['claude-sonnet-5-6', 'schema_enforcement_failed', schemaNotice],
  ['claude-opus-5-6', 'refusal', refusalNotice],
  ['claude-sonnet-5-6', 'refusal', refusalNotice],
])(
  '%s saves signed blocks and never executes tools after %s',
  async (model, stopReason, notice) => {
    const state = AgentRuntime.createInitialState({
      operationId: 'op',
      metadata: { agentId: 'a', topicId: 't' },
      status: 'running',
    });
    const call = { id: 'call-1', type: 'function', function: { name: 'search', arguments: '{}' } };
    const chat = vi.fn(async (_payload, options) => {
      await options.callback.onThinkingSignature('sig', false);
      await options.callback.onThinkingSignature('opaque', true);
      await options.callback.onText('Checking');
      await options.callback.onToolsCalling({ toolsCalling: [call] });
      await options.callback.onCompletion({ stopReason });
      return new Response('');
    });
    vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
    const ctx = createContext(state);
    const result: any = await createRuntimeExecutors(ctx).call_llm!(
      {
        type: 'call_llm',
        payload: { model, provider: 'anthropic', messages: [], tools: [] },
      } as any,
      state,
    );
    const message = result.newState.messages.at(-1);
    expect(message.role).toBe('assistant');

    expect(message.content).toBe(`Checking\n\n${notice}`);
    expect(ctx.streamManager.publishStreamChunk).toHaveBeenCalledWith('op', 0, {
      chunkType: 'text',
      content: `\n\n${notice}`,
    });
    expect(message.tool_calls).toBeUndefined();
    expect(message.reasoning.claudeHistory.blocks).toEqual([
      { signature: 'sig', thinking: '', type: 'thinking' },
      { data: 'opaque', type: 'redacted_thinking' },
    ]);
    expect(ctx.messageModel.update.mock.calls.at(-1)[1].reasoning).toEqual(message.reasoning);
    expect(ctx.messageModel.update.mock.calls.at(-1)[1].metadata?.finishReason).toBe(
      stopReason === 'refusal' ? 'refusal' : undefined,
    );
    expect(ctx.toolExecutionService.executeTool).not.toHaveBeenCalled();
  },
);

it.each(['claude-opus-5-5', 'claude-haiku-5-5', 'claude-opus-5-6'])(
  '%s shows the reason instead of an empty answer when it declines before any output',
  async (model) => {
    const state = AgentRuntime.createInitialState({
      operationId: 'op',
      metadata: { agentId: 'a', topicId: 't' },
      status: 'running',
    });
    const chat = vi.fn(async (_payload, options) => {
      await options.callback.onCompletion({ stopReason: 'refusal' });
      return new Response('');
    });
    vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
    const ctx = createContext(state);
    const result: any = await createRuntimeExecutors(ctx).call_llm!(
      {
        type: 'call_llm',
        payload: { model, provider: 'anthropic', messages: [], tools: [] },
      } as any,
      state,
    );

    expect(result.newState.messages.at(-1).content).toBe(refusalNotice);
    expect(ctx.messageModel.update.mock.calls.at(-1)[1].content).toBe(refusalNotice);
    expect(ctx.streamManager.publishStreamChunk).toHaveBeenCalledWith('op', 0, {
      chunkType: 'text',
      content: refusalNotice,
    });
    expect(ctx.messageModel.update.mock.calls.at(-1)[1].metadata.finishReason).toBe('refusal');
    expect(chat).toHaveBeenCalledTimes(1);
  },
);

it('sends the next question without the declined turn', async () => {
  const state = AgentRuntime.createInitialState({
    operationId: 'op',
    metadata: { agentId: 'a', topicId: 't' },
    status: 'running',
  });
  const chat = vi.fn(async (_payload: any, options: any) => {
    await options.callback.onText('Ответ');
    await options.callback.onCompletion({ stopReason: 'end_turn' });
    return new Response('');
  });
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const model = 'claude-opus-5-6';
  await createRuntimeExecutors(createContext(state)).call_llm!(
    {
      type: 'call_llm',
      payload: {
        messages: [
          { content: 'first', id: 'u1', role: 'user' },
          { content: 'answer', id: 'a1', model, role: 'assistant' },
          { content: 'declined question', id: 'u2', role: 'user' },
          {
            content: refusalNotice,
            id: 'a2',
            metadata: { finishReason: 'refusal' },
            model,
            role: 'assistant',
          },
          { content: 'next', id: 'u3', role: 'user' },
        ],
        model,
        provider: 'anthropic',
        tools: [],
      },
    } as any,
    state,
  );
  expect(chat.mock.calls[0][0].messages.map((m: any) => m.content)).toEqual([
    'first',
    'answer',
    'next',
  ]);
});

it.each([
  ['refusal', undefined],
  ['end_turn', expect.any(String)],
])('after %s a broken page asks for a repair: %s', async (stopReason, repair) => {
  const state = AgentRuntime.createInitialState({
    operationId: 'op',
    metadata: { agentId: 'a', topicId: 't' },
    status: 'running',
  });
  const page =
    '<lobeArtifact identifier="p" type="text/html" title="P"><!DOCTYPE html><html><body><script>const a = ;</script></body></html></lobeArtifact>';
  const chat = vi.fn(async (_payload: any, options: any) => {
    await options.callback.onText(page);
    await options.callback.onCompletion({ stopReason });
    return new Response('');
  });
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const result: any = await createRuntimeExecutors(createContext(state)).call_llm!(
    {
      type: 'call_llm',
      payload: { model: 'claude-opus-5-6', provider: 'anthropic', messages: [], tools: [] },
    } as any,
    state,
  );
  expect(result.nextContext.payload.htmlArtifactSyntaxError).toEqual(repair);
  if (stopReason === 'refusal')
    expect(result.newState.messages.at(-1).content.trim()).toBe(refusalNotice);
});

it.each([
  ['claude-opus-5-6', true],
  ['claude-opus-5-5', undefined],
])('%s marks streamed thinking as titles: %s', async (model, reasoningTitles) => {
  const state = AgentRuntime.createInitialState({
    operationId: 'op',
    metadata: { agentId: 'a', topicId: 't' },
    status: 'running',
  });
  const titles = 'Разбираю условие.\nСчитаю исходы.\n';
  const chat = vi.fn(async (_payload, options) => {
    await options.callback.onThinking('Разбираю условие.\n');
    await options.callback.onThinking('Считаю исходы.\n');
    await options.callback.onThinkingSignature('sig', false);
    await options.callback.onText('Ответ');
    await options.callback.onCompletion({ stopReason: 'end_turn' });
    return new Response('');
  });
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const ctx = createContext(state);
  const result: any = await createRuntimeExecutors(ctx).call_llm!(
    {
      type: 'call_llm',
      payload: { model, provider: 'anthropic', messages: [], tools: [] },
    } as any,
    state,
  );

  const published = ctx.streamManager.publishStreamChunk.mock.calls
    .map(([, , chunk]: any[]) => chunk)
    .filter((chunk: any) => chunk.chunkType === 'reasoning');
  expect(published.map((chunk: any) => chunk.reasoning).join('')).toBe(titles);
  expect(published.every((chunk: any) => chunk.reasoningTitles === reasoningTitles)).toBe(true);
  // The signed block goes back to Claude with the titles exactly as they came.
  if (reasoningTitles) {
    expect(result.newState.messages.at(-1).reasoning.claudeHistory.blocks).toEqual([
      { signature: 'sig', thinking: titles, type: 'thinking' },
    ]);
  }
});
