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

const search = { id: 'ws_1', status: 'completed', type: 'web_search_call' };

const claudeHistory = (model: string) => ({
  claudeHistory: { blocks: [{ signature: 'sig', thinking: '', type: 'thinking' }], model },
});

const cases: { kept?: object; model: string; provider: string }[] = [
  {
    kept: { openaiHistory: { items: [search], model: 'gpt-6.3-astra' } },
    model: 'gpt-6.3-astra',
    provider: 'openai',
  },
  { model: 'grok-4.3', provider: 'xai' },
  ...[
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    'claude-haiku-5-5',
    'claude-fable-5-2',
    'claude-opus-5-6',
  ].map((model) => ({ kept: claudeHistory(model), model, provider: 'anthropic' })),
  { model: 'claude-sonnet-5', provider: 'anthropic' },
];

// What the next step gets back, in the running state and in the saved message.
it.each(cases)('$provider $model keeps its own step', async ({ kept, model, provider }) => {
  const state = AgentRuntime.createInitialState({
    metadata: { agentId: 'a', topicId: 't' },
    operationId: 'op',
    status: 'running',
  });
  const chat = vi.fn(async (_payload, options) => {
    await options.callback.onThinkingSignature('sig', false);
    await options.callback.onResponseItem(search);
    await options.callback.onText('Ищу');
    await options.callback.onCompletion({});
    return new Response('');
  });
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
  const update = vi.fn();
  const ctx: any = {
    loadAgentState: vi.fn(async () => state),
    messageModel: {
      create: vi.fn(async () => ({ id: 'm' })),
      query: vi.fn(async () => []),
      update,
    },
    operationId: 'op',
    stepIndex: 0,
    streamManager: { publishStreamChunk: vi.fn(), publishStreamEvent: vi.fn() },
    toolExecutionService: { executeTool: vi.fn() },
    userId: 'user',
  };
  const { newState }: any = await createRuntimeExecutors(ctx).call_llm!(
    { payload: { messages: [], model, provider, tools: [] }, type: 'call_llm' } as any,
    state,
  );
  const saved = update.mock.calls.map(([, value]) => value?.reasoning).find(Boolean);
  if (kept) {
    expect(newState.messages.at(-1).reasoning).toMatchObject(kept);
    expect(saved).toMatchObject(kept);
  } else {
    expect(newState.messages.at(-1).reasoning).toBeUndefined();
  }
});
