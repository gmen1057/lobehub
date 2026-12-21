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

it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
  '%s saves signed blocks and never executes invalid arguments',
  async (model) => {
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
      await options.callback.onCompletion({ stopReason: 'schema_enforcement_failed' });
      return new Response('');
    });
    vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat } as any);
    const ctx: any = {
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
    };
    const result: any = await createRuntimeExecutors(ctx).call_llm!(
      {
        type: 'call_llm',
        payload: { model, provider: 'anthropic', messages: [], tools: [] },
      } as any,
      state,
    );
    const message = result.newState.messages.at(-1);
    expect(message.role).toBe('assistant');

    expect(message.content).toBe(
      'Checking\n\nОтвет не соответствует заданной схеме. Инструменты не запускались.',
    );
    expect(ctx.streamManager.publishStreamChunk).toHaveBeenCalledWith('op', 0, {
      chunkType: 'text',
      content: '\n\nОтвет не соответствует заданной схеме. Инструменты не запускались.',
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
