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
    expect(chat).toHaveBeenCalledTimes(1);
  },
);
