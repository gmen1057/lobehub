import {
  type AgentState,
  TOOL_CALL_REPEAT_STOP_MESSAGE,
  TOOL_ERROR_CIRCUIT_BREAKER_FALLBACK_MESSAGE,
} from '@lobechat/agent-runtime';
import { ToolCallProcessor, ToolNameResolver } from '@lobechat/context-engine';
import { consumeStreamUntilDone } from '@lobechat/model-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as ContextEngineering from '@/server/modules/Mecha/ContextEngineering';
import { createTraceOptions, initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { releaseFixture } from '@/server/services/__tests__/releaseFixture';

import {
  createRuntimeExecutors,
  resolveServerEnabledSearch,
  type RuntimeExecutorContext,
} from '../RuntimeExecutors';

const mockCreateCompressionGroup = vi.fn();
const mockUpsertRollingCompressionGroup = vi.fn();
const mockFinalizeCompression = vi.fn();

// Mock dependencies
vi.mock('@/server/modules/ModelRuntime', () => ({
  createTraceOptions: vi.fn(),
  initModelRuntimeFromDB: vi.fn().mockResolvedValue({
    chat: vi.fn().mockResolvedValue(new Response('done')),
  }),
}));

vi.mock('@/server/services/message', () => ({
  MessageService: vi.fn().mockImplementation(() => ({
    createCompressionGroup: mockCreateCompressionGroup,
    finalizeCompression: mockFinalizeCompression,
    upsertRollingCompressionGroup: mockUpsertRollingCompressionGroup,
  })),
}));

const mockUploadBase64 = vi.fn();
const mockGetFullFileUrl = vi.fn(async (path: string | null) =>
  path ? `https://s3.example/presigned/${path}` : '',
);

vi.mock('@/server/services/file', () => ({
  FileService: vi.fn().mockImplementation(() => ({
    getFullFileUrl: mockGetFullFileUrl,
    uploadBase64: mockUploadBase64,
  })),
}));

// arckep (19.10.2026): подписанная ссылка на картинку результата инструмента (см. toolResultImageUrl.test.ts)
const mockResolveToolImage = vi.fn(
  async ({ fileId }: { fileId?: string }) => fileId && `https://s3.example/signed/${fileId}?sig=1`,
);

vi.mock('@/server/modules/Mecha/ContextEngineering/toolResultImageUrl', () => ({
  createToolImageUrlResolver: vi.fn(() => mockResolveToolImage),
}));

vi.mock('@/envs/file', () => ({
  fileEnv: {
    NEXT_PUBLIC_S3_FILE_PATH: 'files',
  },
}));

// @lobechat/model-runtime resolves to @cloud/business-model-runtime which has
// cloud-specific dependencies that are unavailable in the test environment
vi.mock('@lobechat/model-runtime', async () => ({
  consumeStreamUntilDone: vi.fn().mockResolvedValue(undefined),
  countAnthropicUserTurns: (
    await import('../../../../../packages/model-runtime/src/core/anthropicCompatibleFactory/resolveCacheTTL')
  ).countAnthropicUserTurns,
  supportsAnthropicInlineTools: (
    await import('../../../../../packages/model-runtime/src/core/anthropicCompatibleFactory/inlineTools')
  ).supportsAnthropicInlineTools,
  supportsOpenAIAdditionalTools: (model: string) => model.startsWith('gpt-6'),
}));

// model-bank is a TypeScript source file that cannot be dynamically imported in vitest
// The real model-bank index does NOT export DEFAULT_MODEL_PROVIDER_LIST (19.10.2026: a mock that had it hid a
// bug that left search off for 27 of 48 chat models), so the mock must not either.
vi.mock('model-bank', () => ({
  LOBE_DEFAULT_MODEL_LIST: [
    // Even a stale card advertising the native tool must not enable a paid page turn.
    { id: 'gemini-helium', providerId: 'google', settings: { extendParams: ['urlContext'] } },
    {
      abilities: { functionCall: true, search: true },
      id: 'searchy-model',
      providerId: 'test-provider',
    },
    {
      abilities: { functionCall: true, search: true, vision: true },
      id: 'gemini-3.6-flash',
      providerId: 'google',
    },
    {
      abilities: { functionCall: true, video: false, vision: true },
      id: 'gpt-4',
      providerId: 'openai',
    },
    {
      abilities: { functionCall: false, video: false, vision: false },
      id: 'no-tools-model',
      providerId: 'test-provider',
    },
  ],
}));

describe('RuntimeExecutors', () => {
  let mockMessageModel: any;
  let mockStreamManager: any;
  let mockToolExecutionService: any;
  let ctx: RuntimeExecutorContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateCompressionGroup.mockResolvedValue({
      messageGroupId: 'group-123',
      messagesToSummarize: [],
      success: true,
    });
    mockUpsertRollingCompressionGroup.mockResolvedValue({
      messageGroupId: 'group-123',
      messages: [],
    });
    mockFinalizeCompression.mockResolvedValue({ success: true });

    mockMessageModel = {
      create: vi.fn().mockResolvedValue({ id: 'msg-123' }),
      query: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({}),
    };

    mockStreamManager = {
      publishStreamChunk: vi.fn().mockResolvedValue('event-1'),
      publishStreamEvent: vi.fn().mockResolvedValue('event-2'),
    };

    mockToolExecutionService = {
      executeTool: vi.fn().mockResolvedValue({
        content: 'Tool result',
        error: null,
        executionTime: 100,
        state: {},
        success: true,
      }),
    };

    ctx = {
      loadAgentState: vi.fn().mockResolvedValue(null),
      messageModel: mockMessageModel,
      operationId: 'op-123',
      serverDB: {} as any, // Mock serverDB
      stepIndex: 0,
      streamManager: mockStreamManager,
      toolExecutionService: mockToolExecutionService,
      userId: 'user-123',
    };
  });

  // Helper to create a valid mock usage object
  const createMockUsage = () => ({
    humanInteraction: {
      approvalRequests: 0,
      promptRequests: 0,
      selectRequests: 0,
      totalWaitingTimeMs: 0,
    },
    llm: {
      apiCalls: 0,
      processingTimeMs: 0,
      tokens: { input: 0, output: 0, total: 0 },
    },
    tools: {
      byTool: [],
      totalCalls: 0,
      totalTimeMs: 0,
    },
  });

  // Helper to create a valid mock cost object
  const createMockCost = () => ({
    calculatedAt: new Date().toISOString(),
    currency: 'USD',
    llm: {
      byModel: [],
      currency: 'USD',
      total: 0,
    },
    tools: {
      byTool: [],
      currency: 'USD',
      total: 0,
    },
    total: 0,
  });

  const createCompressContextInstruction = (messages: any[]) => ({
    payload: {
      currentTokenCount: 1000,
      messages,
    },
    type: 'compress_context' as const,
  });

  describe('call_llm executor', () => {
    const createMockState = (overrides?: Partial<AgentState>): AgentState => ({
      cost: createMockCost(),
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 100,
      messages: [],
      metadata: {
        agentId: 'agent-123',
        threadId: 'thread-123',
        topicId: 'topic-123',
      },
      modelRuntimeConfig: {
        model: 'gpt-4',
        provider: 'openai',
      },
      operationId: 'op-123',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: createMockUsage(),
      ...overrides,
    });

    it('should pass parentId from payload.parentId to messageModel.create', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await executors.call_llm!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: 'parent-msg-123',
        }),
      );
    });

    it('should pass parentId from payload.parentMessageId to messageModel.create', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-456',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await executors.call_llm!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: 'parent-msg-456',
        }),
      );
    });

    it('should prefer parentId over parentMessageId when both are provided', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentId: 'parent-id-preferred',
          parentMessageId: 'parent-message-id-fallback',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await executors.call_llm!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: 'parent-id-preferred',
        }),
      );
    });

    it('should pass undefined parentId when neither parentId nor parentMessageId is provided', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await executors.call_llm!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: undefined,
        }),
      );
    });

    it('should use model and provider from state.modelRuntimeConfig as fallback', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        modelRuntimeConfig: {
          model: 'gpt-3.5-turbo',
          provider: 'openai',
        },
      });

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          parentId: 'parent-123',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await executors.call_llm!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'gpt-3.5-turbo',
          provider: 'openai',
        }),
      );
    });

    it('should persist reasoning.encrypted_content from OpenAIResponsesStream even when reasoning summary is empty', async () => {
      const { consumeStreamUntilDone: realConsume } =
        await import('../../../../../packages/model-runtime/src/utils/consumeStream');
      const { OpenAIResponsesStream } =
        await import('../../../../../packages/model-runtime/src/core/streams/openai/responsesStream');
      const { createReadableStream } =
        await import('../../../../../packages/model-runtime/src/core/streams/utils');

      vi.mocked(consumeStreamUntilDone).mockImplementationOnce(realConsume);

      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        const rawStream = createReadableStream([
          {
            response: { id: 'resp_grok_1', status: 'in_progress' },
            type: 'response.created',
          },
          {
            item: {
              encrypted_content: 'enc_xyz',
              id: 'rs_grok_1',
              summary: [],
              type: 'reasoning',
            },
            output_index: 0,
            type: 'response.output_item.done',
          },
          {
            delta: 'Done',
            item_id: 'msg_grok_1',
            type: 'response.output_text.delta',
          },
          {
            response: { id: 'resp_grok_1', status: 'completed' },
            type: 'response.completed',
          },
        ]);
        const protocolStream = OpenAIResponsesStream(rawStream as any, {
          callbacks: options?.callback,
          payload: { provider: 'xai' },
        });
        return new Response(protocolStream);
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        modelRuntimeConfig: {
          model: 'grok-4.7',
          provider: 'xai',
        },
      });

      const result = await executors.call_llm!(
        {
          payload: {
            messages: [{ content: 'Hi', role: 'user' }],
            model: 'grok-4.7',
            provider: 'xai',
            tools: [],
          },
          type: 'call_llm' as const,
        },
        state,
      );

      expect(mockMessageModel.update).toHaveBeenCalledWith(
        'msg-123',
        expect.objectContaining({
          content: 'Done',
          reasoning: {
            content: '',
            encrypted_content: 'enc_xyz',
          },
        }),
      );
      expect(result.newState.messages.at(-1)).toEqual(
        expect.objectContaining({
          content: 'Done',
          reasoning: {
            content: '',
            encrypted_content: 'enc_xyz',
          },
          role: 'assistant',
        }),
      );
    });

    it('should execute compress_context and return compression_result', async () => {
      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
        await options?.callback?.onText?.('summary');
        await options?.callback?.onCompletion?.({
          usage: {
            completionTokens: 5,
            promptTokens: 10,
            totalTokens: 15,
          },
        });
        return new Response('done');
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      const currentUser = { content: 'follow-up', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        currentUser,
      ]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [{ content: 'summary', id: 'group-123', role: 'compressedGroup' }, currentUser],
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'x '.repeat(70000), id: 'msg-history', role: 'user' }, currentUser],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).toHaveBeenCalledTimes(1);
      expect(mockCreateCompressionGroup).not.toHaveBeenCalled();
      expect(mockFinalizeCompression).not.toHaveBeenCalled();
      expect(mockChat).toHaveBeenCalledTimes(1);
      expect(result.nextContext?.phase).toBe('compression_result');
      expect((result.nextContext?.payload as any).compressedMessages[0]).toEqual({
        content: 'summary',
        id: 'group-123',
        role: 'compressedGroup',
      });
      expect((result.nextContext?.payload as any).parentMessageId).toBe('assistant-existing');
      expect(result.events).toContainEqual({
        groupId: 'group-123',
        parentMessageId: 'assistant-existing',
        type: 'compression_complete',
      });
      expect(result.newState.usage.llm.tokens.total).toBe(15);
    });

    it('should preserve multipart summary text and attribute its model call to the conversation', async () => {
      const { consumeStreamUntilDone: realConsume } =
        await import('../../../../../packages/model-runtime/src/utils/consumeStream');
      const { createCallbacksTransformer } =
        await import('../../../../../packages/model-runtime/src/core/streams/protocol');
      vi.mocked(consumeStreamUntilDone).mockImplementationOnce(realConsume);
      const mockChat = vi.fn(async (_payload, options) => {
        const chunks = [
          ['reasoning_part', { content: 'private reasoning', partType: 'text' }],
          ['content_part', { content: 'First ', partType: 'text' }],
          ['content_part', { content: 'image bytes', partType: 'image' }],
          ['content_part', { content: 'summary.', partType: 'text' }],
        ];
        const source = new ReadableStream<string>({
          start(controller) {
            for (const [event, data] of chunks) {
              controller.enqueue(`event: ${event}\n`);
              controller.enqueue(`data: ${JSON.stringify(data)}\n\n`);
            }
            controller.close();
          },
        });
        return new Response(source.pipeThrough(createCallbacksTransformer(options.callback)));
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);
      const history = { content: 'history', id: 'msg-history', role: 'user' };
      const currentUser = { content: 'next', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([history, currentUser]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [
          { content: 'First summary.', id: 'group-123', role: 'compressedGroup' },
          currentUser,
        ],
      });
      const state = createMockState({
        messages: [history, currentUser],
        metadata: { agentId: 'agent-123', sessionId: 'session-123', topicId: 'topic-123' },
        modelRuntimeConfig: { model: 'gemini-3.8-pro', provider: 'google' },
      });

      const result = await createRuntimeExecutors(ctx).compress_context!(
        createCompressContextInstruction(state.messages),
        state,
      );

      expect(mockUpsertRollingCompressionGroup).toHaveBeenCalledWith(
        'topic-123',
        ['msg-history'],
        expect.any(Object),
        'First summary.',
      );
      expect(result.newState.messages[0].content).toBe('First summary.');
      expect(initModelRuntimeFromDB).toHaveBeenCalledWith(ctx.serverDB, ctx.userId, 'google', {
        sessionId: 'session-123',
        topicId: 'topic-123',
      });
    });

    it.each(['', ' \n\t '])(
      'should leave original history intact for an empty summary (%j)',
      async (summary) => {
        const history = { content: 'history', id: 'msg-history', role: 'user' };
        const currentUser = { content: 'next', id: 'msg-current', role: 'user' };
        mockMessageModel.query.mockResolvedValue([history, currentUser]);
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
          chat: vi.fn(async (_payload, options) => {
            await options.callback.onText?.(summary);
            return new Response('done');
          }),
        } as any);
        const state = createMockState({ messages: [history, currentUser] });

        const result = await createRuntimeExecutors(ctx).compress_context!(
          createCompressContextInstruction(state.messages),
          state,
        );

        expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
        expect(mockCreateCompressionGroup).not.toHaveBeenCalled();
        expect(mockFinalizeCompression).not.toHaveBeenCalled();
        expect(result.newState.messages).toEqual([history, currentUser]);
        expect(result.nextContext?.payload).toMatchObject({ skipped: true });
        expect(result.events).toContainEqual(
          expect.objectContaining({ type: 'compression_error' }),
        );
      },
    );

    it('should not compress messages received while the summary is being generated', async () => {
      const history = { content: 'history', id: 'msg-history', role: 'user' };
      const currentUser = { content: 'current question', id: 'msg-current', role: 'user' };
      const concurrent = { content: 'new instruction', id: 'msg-new', role: 'user' };
      const dbMessages = [history, currentUser];
      mockMessageModel.query.mockResolvedValue(dbMessages);
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
        chat: vi.fn(async (_payload, options) => {
          dbMessages.push(concurrent);
          await options.callback.onText?.('summary');
          return new Response('done');
        }),
      } as any);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [
          { content: 'summary', id: 'group-123', role: 'compressedGroup' },
          currentUser,
          concurrent,
        ],
      });
      const state = createMockState({ messages: [history, currentUser] });

      const result = await createRuntimeExecutors(ctx).compress_context!(
        createCompressContextInstruction(state.messages),
        state,
      );

      expect(mockUpsertRollingCompressionGroup).toHaveBeenCalledWith(
        'topic-123',
        ['msg-history'],
        expect.any(Object),
        'summary',
      );
      expect(result.newState.messages.at(-1)).toEqual(concurrent);
    });

    it.each([false, true])(
      'does not publish an aborted summary and preserves reported usage=%s',
      async (hasUsage) => {
        const controller = new AbortController();
        const history = { content: 'history', id: 'msg-history', role: 'user' };
        const currentUser = { content: 'next', id: 'msg-current', role: 'user' };
        mockMessageModel.query.mockResolvedValue([history, currentUser]);
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
          chat: vi.fn(async (_payload, options) => {
            expect(options.signal).toBe(controller.signal);
            await options.callback.onText?.('partial summary');
            if (hasUsage)
              await options.callback.onCompletion?.({
                usage: { totalInputTokens: 10, totalOutputTokens: 3, totalTokens: 13 },
              });
            controller.abort();
            return new Response('done');
          }),
        } as any);
        const state = createMockState({ messages: [history, currentUser] });

        const result = await createRuntimeExecutors({ ...ctx, signal: controller.signal })
          .compress_context!(createCompressContextInstruction(state.messages), state);

        expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
        expect(mockCreateCompressionGroup).not.toHaveBeenCalled();
        expect(result.newState.messages).toEqual([history, currentUser]);
        expect(result.newState.status).toBe('interrupted');
        expect(result.nextContext).toBeUndefined();
        if (hasUsage) expect(result.newState.usage?.llm.tokens.total).toBe(13);
        else expect(result.newState.usage).toEqual(state.usage);
      },
    );

    it('should skip compress_context when topic metadata is missing', async () => {
      const executors = createRuntimeExecutors({
        ...ctx,
      });
      const state = createMockState({
        messages: [{ content: 'history', role: 'user' }],
        metadata: {
          agentId: 'agent-123',
        },
      });

      const instruction = createCompressContextInstruction([{ content: 'history', role: 'user' }]);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
      expect((result.nextContext?.payload as any).skipped).toBe(true);
    });

    it('should skip compress_context when userId is missing', async () => {
      const executors = createRuntimeExecutors({
        ...ctx,
        userId: undefined,
      });
      const state = createMockState({
        messages: [{ content: 'history', role: 'user' }],
      });

      const instruction = createCompressContextInstruction([{ content: 'history', role: 'user' }]);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
      expect((result.nextContext?.payload as any).skipped).toBe(true);
    });

    it('should skip compress_context when there are no compressible messages after preserving the trailing user message', async () => {
      mockMessageModel.query.mockResolvedValue([]);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'continue with this exact instruction', role: 'user' }],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
      expect(result.nextContext?.payload as any).toMatchObject({
        compressedMessages: state.messages,
        groupId: '',
        parentMessageId: undefined,
        skipped: true,
      });
    });

    it('should skip compress_context when compression model config is missing', async () => {
      const currentUser = { content: 'follow-up', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        currentUser,
      ]);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'history', id: 'msg-history', role: 'user' }, currentUser],
        modelRuntimeConfig: undefined,
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
      expect(mockFinalizeCompression).not.toHaveBeenCalled();
      expect(result.nextContext?.payload as any).toMatchObject({
        compressedMessages: state.messages,
        parentMessageId: 'assistant-existing',
        skipped: true,
      });
    });

    it('should continue when compress_context fails', async () => {
      mockUpsertRollingCompressionGroup.mockRejectedValueOnce(new Error('compression failed'));
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
        chat: vi.fn(async (_payload, options) => {
          await options.callback.onText?.('summary');
          return new Response('done');
        }),
      } as any);

      const currentUser = { content: 'follow-up', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        currentUser,
      ]);
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'history', id: 'msg-history', role: 'user' }, currentUser],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(result.nextContext?.phase).toBe('compression_result');
      expect((result.nextContext?.payload as any).skipped).toBe(true);
      expect(mockFinalizeCompression).not.toHaveBeenCalled();
      expect(result.events).toHaveLength(1);
      expect(result.events[0]).toMatchObject({ type: 'compression_error' });
    });

    it('should preserve the trailing user message outside compression', async () => {
      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        await options?.callback?.onText?.('summary');
        return new Response('done');
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        { content: 'continue with this exact instruction', id: 'msg-follow-up', role: 'user' },
      ]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [{ content: 'summary', id: 'group-123', role: 'compressedGroup' }],
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [
          { content: 'history', id: 'msg-history', role: 'user' },
          { content: 'continue with this exact instruction', role: 'user' },
        ],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(mockUpsertRollingCompressionGroup).toHaveBeenCalledWith(
        'topic-123',
        ['msg-history', 'assistant-existing'],
        expect.any(Object),
        'summary',
      );
      expect((result.nextContext?.payload as any).compressedMessages).toEqual([
        { content: 'summary', id: 'group-123', role: 'compressedGroup' },
        { content: 'continue with this exact instruction', role: 'user' },
      ]);
    });

    it('should fallback to the captured source snapshot when the save does not return messages', async () => {
      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        await options?.callback?.onText?.('summary');
        return new Response('done');
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      const currentUser = { content: 'follow-up', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        currentUser,
      ]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: undefined,
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'history', id: 'msg-history', role: 'user' }, currentUser],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect((result.nextContext?.payload as any).compressedMessages).toEqual([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        currentUser,
      ]);
    });

    it('should not duplicate the preserved trailing user message when it is already present in finalized messages', async () => {
      const preservedMessage = {
        content: 'continue with this exact instruction',
        id: 'msg-follow-up',
        role: 'user',
      };

      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        await options?.callback?.onText?.('summary');
        return new Response('done');
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        preservedMessage,
      ]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [
          { content: 'summary', id: 'group-123', role: 'compressedGroup' },
          preservedMessage,
        ],
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'history', id: 'msg-history', role: 'user' }, preservedMessage],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect((result.nextContext?.payload as any).compressedMessages).toEqual([
        { content: 'summary', id: 'group-123', role: 'compressedGroup' },
        preservedMessage,
      ]);
    });

    it('should continue with skipped compression when the compression model reports a summary error', async () => {
      const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
        await options?.callback?.onText?.('incomplete summary');
        await options?.callback?.onError?.({ message: 'summary failed' });
        return new Response('done');
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

      const currentUser = { content: 'follow-up', id: 'msg-current', role: 'user' };
      mockMessageModel.query.mockResolvedValue([
        { content: 'history', id: 'msg-history', role: 'user' },
        { content: 'loading', id: 'assistant-existing', role: 'assistant' },
        currentUser,
      ]);
      mockUpsertRollingCompressionGroup.mockResolvedValue({
        messageGroupId: 'group-123',
        messages: [],
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'history', id: 'msg-history', role: 'user' }, currentUser],
      });

      const instruction = createCompressContextInstruction(state.messages);

      const result = await executors.compress_context!(instruction, state);

      expect(mockFinalizeCompression).not.toHaveBeenCalled();
      expect(mockUpsertRollingCompressionGroup).not.toHaveBeenCalled();
      expect((result.nextContext?.payload as any).skipped).toBe(true);
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: 'compression_error',
        }),
      );
    });

    describe('assistantMessageId reuse', () => {
      it('should reuse existing assistant message when assistantMessageId is provided', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const existingAssistantId = 'existing-assistant-msg-123';
        const instruction = {
          payload: {
            assistantMessageId: existingAssistantId,
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            parentMessageId: 'parent-msg-123',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Should NOT create a new assistant message
        expect(mockMessageModel.create).not.toHaveBeenCalled();

        // Should publish stream_start event with existing assistant message ID
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            data: expect.objectContaining({
              assistantMessage: { id: existingAssistantId },
            }),
            type: 'stream_start',
          }),
        );
      });

      it('should create new assistant message when assistantMessageId is not provided', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            parentMessageId: 'parent-msg-123',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Should create a new assistant message
        expect(mockMessageModel.create).toHaveBeenCalledWith(
          expect.objectContaining({
            agentId: 'agent-123',
            content: '',
            model: 'gpt-4',
            parentId: 'parent-msg-123',
            provider: 'openai',
            role: 'assistant',
          }),
        );

        // Should publish stream_start event with newly created message ID
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            data: expect.objectContaining({
              assistantMessage: { id: 'msg-123' },
            }),
            type: 'stream_start',
          }),
        );
      });

      it('should use existing assistantMessageId even when parentMessageId is also provided', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const existingAssistantId = 'pre-created-assistant-456';
        const instruction = {
          payload: {
            assistantMessageId: existingAssistantId,
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            parentId: 'parent-id-789',
            parentMessageId: 'parent-msg-789',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Should NOT create a new message
        expect(mockMessageModel.create).not.toHaveBeenCalled();

        // Stream event should reference the existing message
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            data: expect.objectContaining({
              assistantMessage: { id: existingAssistantId },
            }),
            type: 'stream_start',
          }),
        );
      });

      it('should create new message when assistantMessageId is undefined', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const instruction = {
          payload: {
            assistantMessageId: undefined,
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Should create a new assistant message
        expect(mockMessageModel.create).toHaveBeenCalledTimes(1);
      });

      it('should create new message when assistantMessageId is empty string', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const instruction = {
          payload: {
            assistantMessageId: '',
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Empty string is falsy, so should create new message
        expect(mockMessageModel.create).toHaveBeenCalledTimes(1);
      });
    });

    describe('forceFinish behavior', () => {
      let mockChat: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        mockChat = vi.fn().mockResolvedValue(new Response('done'));
        vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
      });

      it('should preserve operation/state tools when state.forceFinish is true (prompt cache preservation)', async () => {
        const executors = createRuntimeExecutors(ctx);
        const stateTools = [
          {
            function: { description: 'Search the web', name: 'search' },
            type: 'function' as const,
          },
        ];
        const state = createMockState({ forceFinish: true, tools: stateTools as any });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
            tools: stateTools,
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({ tools: stateTools }),
          expect.anything(),
        );
      });

      it('should pass tools normally when state.forceFinish is not set', async () => {
        const executors = createRuntimeExecutors(ctx);
        const tools = [
          {
            function: { description: 'Search the web', name: 'search' },
            type: 'function' as const,
          },
        ];
        const state = createMockState({ tools: tools as any });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({ tools }),
          expect.anything(),
        );
      });

      it('should fallback to state.tools when payload.tools is not provided', async () => {
        const executors = createRuntimeExecutors(ctx);
        const stateTools = [
          {
            function: { description: 'State tool', name: 'state-tool' },
            type: 'function' as const,
          },
        ];
        const state = createMockState({ tools: stateTools as any });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({ tools: stateTools }),
          expect.anything(),
        );
      });

      it('should preserve state.tools too when forceFinish is true', async () => {
        const executors = createRuntimeExecutors(ctx);
        const stateTools = [
          {
            function: { description: 'State tool', name: 'state-tool' },
            type: 'function' as const,
          },
        ];
        const state = createMockState({
          forceFinish: true,
          tools: stateTools as any,
        });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({ tools: stateTools }),
          expect.anything(),
        );
      });
    });

    describe('serverMessagesEngine integration', () => {
      let mockChat: ReturnType<typeof vi.fn>;

      let engineSpy: any;

      beforeEach(() => {
        mockChat = vi.fn().mockResolvedValue(new Response('done'));
        vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
        engineSpy = vi.spyOn(ContextEngineering, 'serverMessagesEngine');
      });

      afterEach(() => {
        engineSpy.mockRestore();
      });

      it('should process messages through serverMessagesEngine when agentConfig is set', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: {
            plugins: [],
            systemRole: 'You are a helpful assistant',
          },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // Real serverMessagesEngine should have been called
        expect(engineSpy).toHaveBeenCalledTimes(1);

        // Verify the engine actually processed messages:
        // system role should be injected as the first message
        const chatMessages = mockChat.mock.calls[0][0].messages;
        expect(chatMessages[0]).toEqual(
          expect.objectContaining({
            content: expect.stringContaining('You are a helpful assistant'),
            role: 'system',
          }),
        );
        // Original user message should be preserved
        expect(chatMessages.at(-1)).toEqual(
          expect.objectContaining({ content: 'Hello', role: 'user' }),
        );
      });

      it('should not call serverMessagesEngine when agentConfig is not set', async () => {
        const executors = createRuntimeExecutors(ctx); // ctx without agentConfig
        const state = createMockState();

        const rawMessages = [{ content: 'Hello', role: 'user' }];
        const instruction = {
          payload: {
            messages: rawMessages,
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(engineSpy).not.toHaveBeenCalled();

        // Raw messages should be passed directly to chat
        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({ messages: rawMessages }),
          expect.anything(),
        );
      });

      it('should pass forceFinish flag to serverMessagesEngine and append trailing user summary prompt without mutating system', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState({ forceFinish: true });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        // forceFinish should be passed to the engine
        expect(engineSpy).toHaveBeenCalledWith(expect.objectContaining({ forceFinish: true }));

        // The engine's ForceFinishSummaryInjector should append a trailing user message
        // while keeping the leading system message free of force-finish instructions
        const chatMessages = mockChat.mock.calls[0][0].messages;
        const systemMessage = chatMessages.find((m: any) => m.role === 'system');
        expect(systemMessage?.content).not.toContain('maximum step limit');
        expect(chatMessages.at(-1)).toEqual(
          expect.objectContaining({
            content: expect.stringContaining('maximum step limit'),
            role: 'user',
          }),
        );
        expect(chatMessages.at(-1).content).toContain('Do not attempt to use any tools');
      });

      it('should append tool-error circuit breaker prompt as trailing user message and preserve tools when breaker tripped', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const breakerTools = [
          {
            function: { description: 'Create 3D', name: 'mcp-arckep-studio-3d____create_3d' },
            type: 'function' as const,
          },
        ];
        const state = createMockState({
          forceFinish: true,
          toolErrorCircuitBreaker: {
            consecutiveErrors: 4,
            toolKey: 'mcp-arckep-studio-3d::create_3d',
            tripped: true,
          },
          tools: breakerTools as any,
        });

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-6.2-sol',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        const result = await executors.call_llm!(instruction, state);

        expect(engineSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            forceFinish: true,
            forceFinishPrompt: expect.stringContaining('mcp-arckep-studio-3d::create_3d'),
          }),
        );
        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({
            tools: breakerTools,
          }),
          expect.anything(),
        );

        const chatMessages = mockChat.mock.calls[0][0].messages;
        const systemMessage = chatMessages.find((m: any) => m.role === 'system');
        expect(systemMessage?.content).not.toContain('mcp-arckep-studio-3d::create_3d');
        expect(chatMessages.at(-1)).toEqual(
          expect.objectContaining({
            content: expect.stringContaining('mcp-arckep-studio-3d::create_3d'),
            role: 'user',
          }),
        );
        expect(chatMessages.at(-1).content).toContain('4 times in a row');
        expect(chatMessages.at(-1).content).toContain('Do not attempt to call any tools');
        expect(
          chatMessages.some(
            (m: any) => typeof m.content === 'string' && m.content.includes('maximum step limit'),
          ),
        ).toBe(false);

        // Empty model output on a tripped turn falls back to a clear Russian message (no empty bubble)
        expect(result.nextContext?.payload).toMatchObject({
          hasToolsCalling: false,
          result: { content: TOOL_ERROR_CIRCUIT_BREAKER_FALLBACK_MESSAGE, tool_calls: [] },
          toolsCalling: [],
        });
        expect(result.events).toContainEqual(
          expect.objectContaining({
            result: expect.objectContaining({ finishReason: 'tool_error_limit' }),
            type: 'llm_result',
          }),
        );
      });

      it('should drop hallucinated tool calls and preserve normal assistant explanation on tripped breaker turn', async () => {
        mockChat.mockImplementationOnce(async (_payload: any, options: any) => {
          await options?.callback?.onText?.('Сервис 3D отклонил параметры запроса (HTTP 422).');
          await options?.callback?.onToolsCalling?.({
            toolsCalling: [
              {
                function: { arguments: '{}', name: 'mcp-arckep-studio-3d____create_3d____mcp' },
                id: 'hallucinated-5',
                type: 'function',
              },
            ],
          });
          return new Response('done');
        });

        const executors = createRuntimeExecutors(ctx);
        const state = createMockState({
          forceFinish: true,
          toolErrorCircuitBreaker: {
            consecutiveErrors: 4,
            toolKey: 'mcp-arckep-studio-3d::create_3d',
            tripped: true,
          },
        });

        const result = await executors.call_llm!(
          {
            payload: {
              messages: [{ content: 'Hello', role: 'user' }],
              model: 'gpt-6.2-sol',
              provider: 'openai',
            },
            type: 'call_llm',
          },
          state,
        );

        expect(result.nextContext?.payload).toMatchObject({
          hasToolsCalling: false,
          result: {
            content: 'Сервис 3D отклонил параметры запроса (HTTP 422).',
            tool_calls: [],
          },
          toolsCalling: [],
        });
        expect(ctx.streamManager.publishStreamChunk).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ chunkType: 'tools_calling' }),
        );
        expect(mockMessageModel.update).toHaveBeenCalledWith(
          'msg-123',
          expect.objectContaining({
            content: 'Сервис 3D отклонил параметры запроса (HTTP 422).',
            tools: undefined,
          }),
        );
      });

      it('ignores saved URL context on an ordinary Helium turn after a model change', async () => {
        const executors = createRuntimeExecutors({
          ...ctx,
          agentConfig: {
            chatConfig: { urlContext: true },
            model: 'gemini-4-neon',
            plugins: [],
            systemRole: 'test',
          },
        });
        await executors.call_llm!(
          {
            payload: {
              messages: [{ content: 'Read https://www.iana.org', role: 'user' }],
              model: 'gemini-helium',
              provider: 'google',
            },
            type: 'call_llm',
          },
          createMockState({ metadata: { studioWebChat: true } }),
        );
        expect(mockChat).toHaveBeenCalledOnce();
        expect(mockChat.mock.calls[0][0].urlContext).toBeUndefined();
        expect(
          vi.mocked(initModelRuntimeFromDB).mock.calls.at(-1)?.[3]?.studioUrlContext,
        ).toBeUndefined();
      });

      it('sends only this URL turn, even with previous links and project tools', async () => {
        const prompt = 'Read https://www.iana.org/help/example-domains';
        const state = createMockState({
          metadata: { studioUrlPrompt: prompt, studioWebChat: true },
        });
        const executors = createRuntimeExecutors(ctx);
        await executors.call_llm!(
          {
            payload: {
              messages: [
                {
                  content: 'https://old.example',
                  metadata: { officeFileIds: ['file-old'] },
                  role: 'user',
                },
              ],
              model: 'gemini-helium',
              provider: 'google',
            },
            type: 'call_llm',
          },
          state,
        );
        expect(vi.mocked(initModelRuntimeFromDB).mock.calls.at(-1)?.[3]?.studioUrlContext).toBe(
          true,
        );
        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({
            enabledSearch: false,
            messages: [{ content: prompt, role: 'user' }],
            tools: undefined,
            urlContext: true,
          }),
          expect.anything(),
        );
      });

      it('never retries a refused URL turn', async () => {
        mockChat.mockRejectedValueOnce(new Error('503 Service Unavailable'));
        const state = createMockState({
          metadata: { studioUrlPrompt: 'Read https://www.iana.org', studioWebChat: true },
        });
        const executors = createRuntimeExecutors(ctx);
        await expect(
          executors.call_llm!(
            {
              payload: { messages: [], model: 'gemini-helium', provider: 'google' },
              type: 'call_llm',
            },
            state,
          ),
        ).rejects.toThrow();
        expect(mockChat).toHaveBeenCalledTimes(1);
      });

      it('should disable DeepSeek read_url when state.forceFinish is true', async () => {
        const ctxWithDeepSeek: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: {
            chatConfig: { deepseekReadUrl: true, deepseekSafetyCheck: true },
            plugins: [],
            systemRole: 'test',
          },
        };
        const executors = createRuntimeExecutors(ctxWithDeepSeek);
        const state = createMockState({ forceFinish: true });

        await executors.call_llm!(
          {
            payload: {
              messages: [{ content: 'Hello', role: 'user' }],
              model: 'deepseek-flash',
              provider: 'deepseek',
            },
            type: 'call_llm',
          },
          state,
        );

        expect(mockChat).toHaveBeenCalledWith(
          expect.objectContaining({
            read_url: false,
            safety_check: true,
            tools: undefined,
          }),
          expect.anything(),
        );
      });

      describe('картинки из результатов инструментов (arckep, 19.10.2026)', () => {
        const toolTurn = (extraTool: Record<string, unknown> = {}) => [
          { content: 'Покажи кадр', role: 'user' },
          {
            content: '',
            role: 'assistant',
            tool_calls: [
              {
                function: { arguments: '{}', name: 'mcp-figma____get_screenshot____mcp' },
                id: 'call-1',
                type: 'function',
              },
            ],
          },
          {
            content: 'Frame 1:2\n\n![](https://arckep.ru/chat/f/file-1)',
            pluginState: {
              content: [
                {
                  data: 'https://arckep.ru/chat/f/file-1',
                  fileId: 'file-1',
                  mimeType: 'image/png',
                  type: 'image',
                },
              ],
            },
            role: 'tool',
            tool_call_id: 'call-1',
            ...extraTool,
          },
        ];

        const run = async (model: string, provider: string, context = ctx) => {
          const executors = createRuntimeExecutors({
            ...context,
            agentConfig: { plugins: [], systemRole: 'test' },
          });
          await executors.call_llm!(
            {
              payload: { messages: toolTurn(), model, provider },
              type: 'call_llm' as const,
            },
            createMockState(),
          );
          return mockChat.mock.calls.at(-1)![0].messages as any[];
        };

        it('модель со зрением: после tool-сообщения идёт user-сообщение с подписанной ссылкой на картинку', async () => {
          const messages = await run('gpt-4', 'openai');

          expect(messages.slice(-3).map((m) => m.role)).toEqual(['assistant', 'tool', 'user']);
          expect(messages.at(-2).content).toContain('![](https://arckep.ru/chat/f/file-1)');
          expect(messages.at(-1).content.at(-1)).toEqual({
            image_url: { detail: 'auto', url: 'https://s3.example/signed/file-1?sig=1' },
            type: 'image_url',
          });
          expect(mockResolveToolImage).toHaveBeenCalledWith(
            expect.objectContaining({ fileId: 'file-1' }),
          );
        });

        it('модель без зрения: ничего не добавляется', async () => {
          // no-tools-model: vision=false, functionCall=false — tool-сообщение станет user-сообщением,
          // картинок среди частей быть не должно
          const messages = await run('no-tools-model', 'test-provider');

          expect(JSON.stringify(messages)).not.toContain('image_url');
          expect(mockResolveToolImage).not.toHaveBeenCalled();
        });

        it('без пользователя или базы картинки не передаются', async () => {
          const messages = await run('gpt-4', 'openai', { ...ctx, userId: undefined });

          expect(messages.at(-1).role).toBe('tool');
          expect(mockResolveToolImage).not.toHaveBeenCalled();
        });
      });

      it('should pass evalContext to serverMessagesEngine', async () => {
        const evalContext = { expectedOutput: 'test answer', evalMode: true };
        const ctxWithEval: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
          evalContext: evalContext as any,
        };
        const executors = createRuntimeExecutors(ctxWithEval);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(engineSpy).toHaveBeenCalledWith(expect.objectContaining({ evalContext }));
      });

      it('should build capabilities from LOBE_DEFAULT_MODEL_LIST', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        const callArgs = engineSpy.mock.calls[0][0];

        // gpt-4/openai is in mock list with functionCall: true, vision: true, video: false
        expect(callArgs.capabilities.isCanUseFC('gpt-4', 'openai')).toBe(true);
        expect(callArgs.capabilities.isCanUseVision('gpt-4', 'openai')).toBe(true);
        expect(callArgs.capabilities.isCanUseVideo('gpt-4', 'openai')).toBe(false);

        // no-tools-model has all abilities set to false
        expect(callArgs.capabilities.isCanUseFC('no-tools-model', 'test-provider')).toBe(false);
        expect(callArgs.capabilities.isCanUseVision('no-tools-model', 'test-provider')).toBe(false);
        expect(callArgs.capabilities.isCanUseVideo('no-tools-model', 'test-provider')).toBe(false);

        // Unknown model defaults: functionCall=true, vision=true, video=false
        expect(callArgs.capabilities.isCanUseFC('unknown', 'unknown')).toBe(true);
        expect(callArgs.capabilities.isCanUseVision('unknown', 'unknown')).toBe(true);
        expect(callArgs.capabilities.isCanUseVideo('unknown', 'unknown')).toBe(false);
      });

      it('should filter disabled files and knowledgeBases from agentConfig', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: {
            files: [
              { content: 'yes', enabled: true, id: 'f1', name: 'enabled.pdf' },
              { content: 'no', enabled: false, id: 'f2', name: 'disabled.pdf' },
              { content: 'maybe', enabled: null, id: 'f3', name: 'null.pdf' },
            ],
            knowledgeBases: [
              { enabled: true, id: 'kb1', name: 'Enabled KB' },
              { enabled: false, id: 'kb2', name: 'Disabled KB' },
            ],
            plugins: [],
            systemRole: 'test',
          },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        const callArgs = engineSpy.mock.calls[0][0];

        // Only enabled files should be included (enabled === true)
        expect(callArgs.knowledge.fileContents).toHaveLength(1);
        expect(callArgs.knowledge.fileContents[0]).toEqual({
          content: 'yes',
          fileId: 'f1',
          filename: 'enabled.pdf',
        });

        // Only enabled knowledge bases
        expect(callArgs.knowledge.knowledgeBases).toHaveLength(1);
        expect(callArgs.knowledge.knowledgeBases[0]).toEqual({
          id: 'kb1',
          name: 'Enabled KB',
        });
      });

      it('should skip topic reference resolution when messages already contain topic_reference_context', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [
              {
                content:
                  '<refer_topic name="Old topic" id="topic-abc" />\nHello\n<system_context>\n<context type="topic_reference_context">\n<referred_topics>...</referred_topics>\n</context>\n</system_context>',
                role: 'user',
              },
            ],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(engineSpy).toHaveBeenCalledTimes(1);
        const callArgs = engineSpy.mock.calls[0][0];
        expect(callArgs).not.toHaveProperty('topicReferences');
      });

      it('should resolve topic references when messages do not contain topic_reference_context', async () => {
        const ctxWithConfig: RuntimeExecutorContext = {
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        };
        const executors = createRuntimeExecutors(ctxWithConfig);
        const state = createMockState();

        const instruction = {
          payload: {
            messages: [{ content: 'Just a normal message without any topic refs', role: 'user' }],
            model: 'gpt-4',
            provider: 'openai',
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(engineSpy).toHaveBeenCalledTimes(1);
        // resolveTopicReferences ran but found no <refer_topic> tags → topicReferences is undefined
        const callArgs = engineSpy.mock.calls[0][0];
        expect(callArgs).not.toHaveProperty('topicReferences');
      });
    });

    // arckep (19.10.2026): подключённое активатором остаётся подключённым в пределах темы —
    // восстановленные из истории записи activatedStepTools дают функции с первого шага и пропадают
    // из <available_tools>; вызов такого инструмента исполняется по манифесту набора операции.
    describe('инструменты, подключённые активатором в прошлых сообщениях темы', () => {
      let mockChat: ReturnType<typeof vi.fn>;
      let engineSpy: any;

      const manifestOf = (identifier: string, type: 'builtin' | 'mcp' = 'mcp') =>
        ({
          api: [
            {
              description: `${identifier} run`,
              name: 'run',
              parameters: { properties: {}, type: 'object' },
            },
          ],
          identifier,
          mcpParams: type === 'mcp' ? { type: 'http', url: 'http://127.0.0.1:1/mcp' } : undefined,
          meta: { description: `${identifier} description`, title: identifier },
          type,
        }) as any;

      const studioImages = manifestOf('mcp-arckep-studio-images');
      const operationToolSet = {
        enabledToolIds: ['lobe-activator'],
        manifestMap: {
          'lobe-activator': manifestOf('lobe-activator', 'builtin'),
          'mcp-arckep-studio-images': studioImages,
        },
        sourceMap: {},
        tools: [],
      };
      const seeded = [
        {
          activatedAtStep: 0,
          id: 'mcp-arckep-studio-images',
          manifest: studioImages,
          seededFromHistory: true,
          source: 'discovery' as const,
        },
      ];

      const callLlm = (
        overrides?: Partial<AgentState>,
        payloadOverrides?: Record<string, unknown>,
      ) =>
        createRuntimeExecutors({
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        }).call_llm!(
          {
            payload: {
              messages: overrides?.messages ?? [{ content: 'Теперь собаку', role: 'user' }],
              model: 'gpt-4',
              provider: 'openai',
              ...payloadOverrides,
            },
            type: 'call_llm' as const,
          },
          createMockState({ operationToolSet: operationToolSet as any, ...overrides }),
        );

      const functionNames = () =>
        ((mockChat.mock.calls[0][0].tools ?? []) as Array<{ function: { name: string } }>).map(
          (tool) => tool.function.name,
        );

      beforeEach(() => {
        mockChat = vi.fn().mockResolvedValue(new Response('done'));
        vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
        engineSpy = vi.spyOn(ContextEngineering, 'serverMessagesEngine');
      });

      afterEach(() => {
        engineSpy.mockRestore();
      });

      it('без восстановления: функций подключения в первом шаге нет, оно перечислено в <available_tools>', async () => {
        await callLlm();

        expect(functionNames().some((name) => name.includes('mcp-arckep-studio-images'))).toBe(
          false,
        );
        expect(engineSpy.mock.calls[0][0].toolDiscoveryConfig.availableTools).toEqual([
          expect.objectContaining({ identifier: 'mcp-arckep-studio-images' }),
        ]);
      });

      it('с восстановленным activatedStepTools: функции подключения уже есть, в списке его больше нет', async () => {
        await callLlm({ activatedStepTools: seeded });

        expect(functionNames().some((name) => name.includes('mcp-arckep-studio-images'))).toBe(
          true,
        );
        // всё подключено — предлагать больше нечего
        expect(engineSpy.mock.calls[0][0].toolDiscoveryConfig).toBeUndefined();
        // инструкция подключения приходит в системной части, как после шага activateTools
        expect(
          engineSpy.mock.calls[0][0].toolsConfig.manifests.map((m: any) => m.identifier),
        ).toContain('mcp-arckep-studio-images');
      });

      it.each([
        ['current', true],
        ['history', true],
        ['discovery only', false],
        ['disabled', false],
        ['protected project', false],
        ['protected topic', false],
        ['other client', false],
        ['other topic', false],
        ['no topic', false],
        ['GPT-6.3 Astra', true],
      ] as const)(
        'binds Studio video arguments only to usable native parts (%s)',
        async (scenario, allowed) => {
          const id = 'mcp-arckep-studio-video';
          const manifest = manifestOf(id);
          manifest.api = ['estimate_video', 'create_video'].map((name) => ({
            ...manifest.api[0],
            name,
          }));
          const audio = {
            fileType: 'audio/wav',
            id: 'file_media_' + 'a'.repeat(32),
            url: 'arckep-media://' + '1'.repeat(32),
          };
          const video = {
            fileType: 'video/mp4',
            id: 'file_media_' + 'b'.repeat(32),
            url: 'arckep-media://' + '2'.repeat(32),
          };
          const history = scenario === 'history';
          const msg = {
            content: id,
            id: 'u',
            role: 'user',
            fileList: history ? [audio] : [audio, video],
            metadata: { attachmentOrder: [audio.id, video.id] },
            topicId: scenario === 'other topic' ? 'other' : history ? 'topic' : undefined,
            videoList: history ? [video] : [],
          };
          const messages = history
            ? [msg, { content: 'Цена?', role: 'assistant' }, { content: 'Да', role: 'user' }]
            : [msg];
          const original = structuredClone(messages);
          await callLlm(
            {
              activatedStepTools:
                scenario === 'discovery only' || scenario === 'disabled'
                  ? []
                  : [{ ...seeded[0], id, manifest }],
              metadata: {
                agentConfig: {
                  chatConfig: {
                    dataGuardProtected: scenario === 'protected project',
                    deepseekDataGuardProtected: scenario === 'protected topic',
                  },
                },
                studioWebChat: scenario !== 'other client',
                topicId: scenario === 'no topic' ? undefined : 'topic',
              },
              operationToolSet:
                scenario === 'disabled'
                  ? operationToolSet
                  : { ...operationToolSet, manifestMap: { [id]: manifest } },
            },
            {
              messages,
              ...(scenario === 'GPT-6.3 Astra'
                ? { model: 'gpt-6.3-astra' }
                : { model: 'gemini-3.8-flash', provider: 'google' }),
            },
          );
          const parts = mockChat.mock.calls[0][0].messages.find(
            (m: any) => m.role === 'user' && Array.isArray(m.content),
          ).content;
          const sequence = parts.slice(1).map((p: any) => p.text ?? p.audio_url ?? p.video_url.url);
          expect(sequence).toEqual(
            allowed
              ? [
                  expect.stringContaining(`/chat/f/${audio.id}/`),
                  audio.url,
                  expect.stringContaining(`/chat/f/${video.id}/`),
                  video.url,
                ]
              : [audio.url, video.url],
          );
          expect(messages).toEqual(original);
        },
      );

      it('на тёплом кэше восстановленные инструкции остаются в хвосте, а не в system', async () => {
        const t0 = 1_760_000_000_000;
        await callLlm({
          activatedStepTools: seeded,
          messages: [
            { content: 'Ход 1', createdAt: t0, role: 'user' },
            {
              content: 'Activated tools',
              createdAt: t0 + 1000,
              pluginState: {
                activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
              },
              role: 'tool',
              tool_call_id: 'call_seed_1',
            },
            { content: 'Ход 2', createdAt: t0 + 60_000, role: 'user' },
          ] as any,
          metadata: {
            agentId: 'agent-123',
            threadId: 'thread-123',
            topicCacheTtlMs: 300_000,
            topicCacheWarm: true,
            topicId: 'topic-123',
          },
        });

        expect(functionNames().some((name) => name.includes('mcp-arckep-studio-images'))).toBe(
          true,
        );
        expect(
          engineSpy.mock.calls[0][0].toolsConfig.manifests.map((m: any) => m.identifier),
        ).not.toContain('mcp-arckep-studio-images');
        // <available_tools> остаётся как на ходе активации — тёплый префикс не меняется.
        expect(engineSpy.mock.calls[0][0].toolDiscoveryConfig.availableTools).toEqual([
          expect.objectContaining({ identifier: 'mcp-arckep-studio-images' }),
        ]);
      });

      it('после холодного хода промоушен остаётся и на следующем тёплом', async () => {
        const t0 = 1_760_000_000_000;
        const activationMessage = {
          content: 'Activated tools',
          createdAt: t0 + 1000,
          pluginState: {
            activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
          },
          role: 'tool',
          tool_call_id: 'call_seed_1',
        };
        const turn1 = { content: 'Ход 1', createdAt: t0, role: 'user' };
        const coldTurn2 = {
          content: 'Ход 2 после перерыва',
          createdAt: t0 + 1000 + 600_000,
          role: 'user',
        };
        const warmTurn3 = {
          content: 'Ход 3',
          createdAt: t0 + 1000 + 600_000 + 60_000,
          role: 'user',
        };
        const metadata = {
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicCacheTtlMs: 300_000,
          topicId: 'topic-123',
        };

        await callLlm(
          {
            activatedStepTools: seeded,
            messages: [turn1, activationMessage, coldTurn2] as any,
            metadata: { ...metadata, topicCacheWarm: false },
          },
          {},
        );
        const coldInput = engineSpy.mock.calls.at(-1)[0];
        expect(coldInput.toolsConfig.manifests.map((m: any) => m.identifier)).toContain(
          'mcp-arckep-studio-images',
        );
        expect(coldInput.toolDiscoveryConfig).toBeUndefined();

        await callLlm(
          {
            activatedStepTools: seeded,
            messages: [turn1, activationMessage, coldTurn2, warmTurn3] as any,
            metadata: { ...metadata, topicCacheWarm: true },
          },
          {},
        );
        const warmInput = engineSpy.mock.calls.at(-1)[0];
        expect(warmInput.toolsConfig).toEqual(coldInput.toolsConfig);
        expect(warmInput.toolDiscoveryConfig).toBeUndefined();
      });

      it('тёплый ход после активации сохраняет system и available_tools активационного хода', async () => {
        const t0 = 1_760_000_000_000;
        const activationMessage = {
          content: 'Activated tools',
          createdAt: t0 + 1000,
          pluginState: {
            activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
          },
          role: 'tool',
          tool_call_id: 'call_seed_1',
        };
        const turn1 = { content: 'Ход 1', createdAt: t0, role: 'user' };
        const warmTurn2 = { content: 'Ход 2', createdAt: t0 + 60_000, role: 'user' };
        const metadata = {
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicCacheTtlMs: 300_000,
          topicCacheWarm: true,
          topicId: 'topic-123',
        };

        await callLlm(
          {
            activatedStepTools: [
              {
                activatedAtStep: 0,
                id: 'mcp-arckep-studio-images',
                manifest: studioImages,
                source: 'discovery' as const,
              },
            ],
            messages: [turn1, activationMessage] as any,
            metadata,
          },
          {},
        );
        const activationInput = engineSpy.mock.calls.at(-1)[0];

        await callLlm(
          {
            activatedStepTools: seeded,
            messages: [turn1, activationMessage, warmTurn2] as any,
            metadata,
          },
          {},
        );
        const warmInput = engineSpy.mock.calls.at(-1)[0];

        expect(warmInput.toolsConfig).toEqual(activationInput.toolsConfig);
        expect(warmInput.toolDiscoveryConfig).toEqual(activationInput.toolDiscoveryConfig);
      });

      it('находит anchor activateTools в assistantGroup после call_tools_batch', async () => {
        const activatedAtFirstStep = [
          {
            activatedAtStep: 0,
            id: 'mcp-arckep-studio-images',
            manifest: studioImages,
            source: 'discovery' as const,
          },
        ];
        const assistantGroup = {
          children: [
            {
              content: 'Activating tools',
              id: 'child-1',
              tools: [
                {
                  apiName: 'activateTools',
                  arguments: '{}',
                  id: 'call_activate_group',
                  identifier: 'lobe-activator',
                  type: 'builtin',
                  result: {
                    content: 'Activated tools',
                    state: {
                      activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
                    },
                  },
                },
              ],
            },
          ],
          content: '',
          id: 'group-1',
          role: 'assistantGroup',
        };

        await callLlm(
          {
            activatedStepTools: activatedAtFirstStep,
            messages: [{ content: 'Нарисуй собаку', role: 'user' }, assistantGroup] as any,
            metadata: {
              agentId: 'agent-123',
              threadId: 'thread-123',
              topicCacheWarm: false,
              topicId: 'topic-123',
            },
          },
          { model: 'gpt-6.2-sol' },
        );

        const payload = mockChat.mock.calls[0][0];
        expect(payload.additionalTools).toEqual([
          {
            afterToolCallId: 'call_activate_group',
            tools: [
              expect.objectContaining({
                function: expect.objectContaining({
                  name: expect.stringContaining('mcp-arckep-studio-images'),
                }),
              }),
            ],
          },
        ]);
        expect(
          (payload.operationStartTools as any[]).some((tool) =>
            tool.function.name.includes('mcp-arckep-studio-images'),
          ),
        ).toBe(false);
      });

      it('mid-turn activateTools не меняет system/available_tools и уходит в additional_tools для GPT-6', async () => {
        const activatedAtFirstStep = [
          {
            activatedAtStep: 0,
            id: 'mcp-arckep-studio-images',
            manifest: studioImages,
            source: 'discovery' as const,
          },
        ];
        const activationToolMessage = {
          content: 'Activated tools',
          pluginState: {
            activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
          },
          role: 'tool',
          tool_call_id: 'call_activate_1',
        };
        const activationCall = {
          content: '',
          role: 'assistant',
          tools: [
            {
              apiName: 'activateTools',
              arguments: '{}',
              id: 'call_activate_1',
              identifier: 'lobe-activator',
              type: 'builtin',
            },
          ],
        };

        await callLlm(
          {
            activatedStepTools: activatedAtFirstStep,
            messages: [
              { content: 'Нарисуй собаку', role: 'user' },
              activationCall,
              activationToolMessage,
            ] as any,
            metadata: {
              agentId: 'agent-123',
              cacheTTLEstimatedInputTokens: 45_000,
              threadId: 'thread-123',
              topicCacheWarm: false,
              topicId: 'topic-123',
            },
          },
          { model: 'gpt-6.2-sol' },
        );

        const payload = mockChat.mock.calls[0][0];
        expect(payload.cacheTTLEstimatedInputTokens).toBeUndefined();

        // Текущий вызов видит новую функцию, но operation-start snapshot остаётся прежним.
        expect(
          (payload.tools as any[]).some((tool) =>
            tool.function.name.includes('mcp-arckep-studio-images'),
          ),
        ).toBe(true);
        expect(
          (payload.operationStartTools as any[]).some((tool) =>
            tool.function.name.includes('mcp-arckep-studio-images'),
          ),
        ).toBe(false);
        expect(payload.additionalTools).toEqual([
          {
            afterToolCallId: 'call_activate_1',
            tools: [
              expect.objectContaining({
                function: expect.objectContaining({
                  name: expect.stringContaining('mcp-arckep-studio-images'),
                }),
              }),
            ],
          },
        ]);

        const engineInput = engineSpy.mock.calls[0][0];
        // <available_tools> в первом user-сообщении не должен меняться mid-turn.
        expect(engineInput.toolDiscoveryConfig.availableTools).toEqual([
          expect.objectContaining({ identifier: 'mcp-arckep-studio-images' }),
        ]);
        // system/ToolSystemRoleProvider тоже остаётся operation-start.
        expect(engineInput.toolsConfig.manifests.map((m: any) => m.identifier)).not.toContain(
          'mcp-arckep-studio-images',
        );
        expect(engineInput.toolsConfig.tools).not.toContain('mcp-arckep-studio-images');
      });

      it('mid-turn activateTools для Claude уходит в tool_addition, а не в верхний tools[]', async () => {
        const activationToolMessage = {
          content: 'Activated tools',
          pluginState: {
            activatedTools: [{ identifier: 'mcp-arckep-studio-images', name: 'Images' }],
          },
          role: 'tool',
          tool_call_id: 'toolu_activate_1',
        };
        const activationCall = {
          content: '',
          role: 'assistant',
          tools: [
            {
              apiName: 'activateTools',
              arguments: '{}',
              id: 'toolu_activate_1',
              identifier: 'lobe-activator',
              type: 'builtin',
            },
          ],
        };
        const state = {
          activatedStepTools: [
            {
              activatedAtStep: 0,
              id: 'mcp-arckep-studio-images',
              manifest: studioImages,
              source: 'discovery' as const,
            },
          ],
          messages: [
            { content: 'Нарисуй собаку', role: 'user' },
            activationCall,
            activationToolMessage,
          ] as any,
          metadata: {
            agentId: 'agent-123',
            threadId: 'thread-123',
            topicCacheWarm: false,
            topicId: 'topic-123',
          },
        };

        await callLlm(state, { model: 'claude-sonnet-5-5', provider: 'anthropic' });
        const payload = mockChat.mock.calls.at(-1)[0];
        expect(payload.additionalTools).toEqual([
          {
            afterToolCallId: 'toolu_activate_1',
            tools: [
              expect.objectContaining({
                function: expect.objectContaining({
                  name: expect.stringContaining('mcp-arckep-studio-images'),
                }),
              }),
            ],
          },
        ]);
        expect(
          (payload.operationStartTools as any[]).some((tool) =>
            tool.function.name.includes('mcp-arckep-studio-images'),
          ),
        ).toBe(false);

        // Claude Sonnet 5 не принимает tool_addition — остаётся прежний полный tools[].
        await callLlm(state, { model: 'claude-sonnet-5', provider: 'anthropic' });
        const legacyPayload = mockChat.mock.calls.at(-1)[0];
        expect(legacyPayload.additionalTools).toBeUndefined();
        expect(
          (legacyPayload.tools as any[]).some((tool) =>
            tool.function.name.includes('mcp-arckep-studio-images'),
          ),
        ).toBe(true);
      });

      it('передаёт cache TTL hints только Anthropic-семейству', async () => {
        await callLlm(
          {
            messages: [{ content: 'Теперь собаку', role: 'user' }] as any,
            metadata: {
              agentId: 'agent-123',
              cacheTTLEstimatedInputTokens: 45_000,
              threadId: 'thread-123',
              topicId: 'topic-123',
            },
          },
          { model: 'claude-sonnet-5-5', provider: 'anthropic' },
        );

        const payload = mockChat.mock.calls[0][0];
        expect(payload.cacheTTLEstimatedInputTokens).toBe(45_000);
        expect(payload.cacheTTLUserTurnCount).toBe(1);
      });

      it('вызов восстановленного инструмента исполняется по его манифесту с параметрами MCP', async () => {
        const executors = createRuntimeExecutors(ctx);
        const state = createMockState({
          activatedStepTools: seeded,
          operationToolSet: operationToolSet as any,
        });

        await executors.call_tool!(
          {
            payload: {
              parentMessageId: 'assistant-msg-1',
              toolCalling: {
                apiName: 'run',
                arguments: '{}',
                id: 'tool-call-1',
                identifier: 'mcp-arckep-studio-images',
                type: 'mcp' as const,
              },
            },
            type: 'call_tool' as const,
          },
          state,
        );

        const [payload, context] = mockToolExecutionService.executeTool.mock.calls[0];
        expect(payload).toMatchObject({ identifier: 'mcp-arckep-studio-images', type: 'mcp' });
        expect(context.toolManifestMap['mcp-arckep-studio-images']).toBe(studioImages);
        expect(context.toolManifestMap['mcp-arckep-studio-images'].mcpParams).toEqual({
          type: 'http',
          url: 'http://127.0.0.1:1/mcp',
        });
      });
    });

    // arckep (19.10.2026): Langfuse в серверном пути (ENABLE_LANGFUSE=1) — трассировочные колбэки
    // добавляются к колбэкам серверного пути, ответ от них не зависит
    describe('трассировка Langfuse', () => {
      let mockChat: ReturnType<typeof vi.fn>;
      const traceCallbacks = {
        onCompletion: vi.fn(),
        onFinal: vi.fn(),
        onStart: vi.fn(),
        onToolsCalling: vi.fn(),
      };

      const callLlm = () =>
        createRuntimeExecutors({
          ...ctx,
          agentConfig: { plugins: [], systemRole: 'test' },
        }).call_llm!(
          {
            payload: {
              messages: [{ content: 'Привет', role: 'user' }],
              model: 'gpt-4',
              provider: 'openai',
            },
            type: 'call_llm' as const,
          },
          createMockState({
            metadata: { agentId: 'agent-123', sessionId: 'agent-123', topicId: 'topic-123' },
          }),
        );

      beforeEach(() => {
        Object.values(traceCallbacks).forEach((fn) => fn.mockReset());
        vi.mocked(createTraceOptions).mockReset();
        vi.mocked(createTraceOptions).mockReturnValue({
          callback: traceCallbacks,
          headers: new Headers(),
        } as any);
        mockChat = vi.fn().mockImplementation(async (_payload: any, options: any) => {
          await options.callback.onStart?.();
          await options.callback.onCompletion?.({
            text: 'ответ',
            usage: { totalInputTokens: 10, totalOutputTokens: 5, totalTokens: 15 },
          });
          await options.callback.onFinal?.({});
          return new Response('done');
        });
        vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('ENABLE_LANGFUSE=1: трасса создаётся для вызова модели, все четыре трассировочных колбэка срабатывают', async () => {
        vi.stubEnv('ENABLE_LANGFUSE', '1');

        await callLlm();

        expect(createTraceOptions).toHaveBeenCalledTimes(1);
        expect(createTraceOptions).toHaveBeenCalledWith(
          expect.objectContaining({ model: 'gpt-4' }),
          expect.objectContaining({
            outsideRequest: true,
            provider: 'openai',
            trace: expect.objectContaining({
              sessionId: 'agent-123',
              topicId: 'topic-123',
              traceName: 'Engine Chat',
              userId: 'user-123',
            }),
          }),
        );
        expect(traceCallbacks.onStart).toHaveBeenCalledTimes(1);
        expect(traceCallbacks.onCompletion).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'ответ' }),
        );
        expect(traceCallbacks.onFinal).toHaveBeenCalledTimes(1);
      });

      it('колбэки серверного пути работают как раньше: расход попадает в результат шага', async () => {
        vi.stubEnv('ENABLE_LANGFUSE', '1');

        const result = await callLlm();

        const llmResult = result.events.find((event: any) => event.type === 'llm_result') as any;
        expect(llmResult.result.usage).toMatchObject({ totalTokens: 15 });
      });

      it('ENABLE_LANGFUSE не включён: трасса не создаётся', async () => {
        await callLlm();

        expect(createTraceOptions).not.toHaveBeenCalled();
        expect(traceCallbacks.onCompletion).not.toHaveBeenCalled();
      });

      it('ошибка трассировки не ломает ответ', async () => {
        vi.stubEnv('ENABLE_LANGFUSE', '1');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        traceCallbacks.onCompletion.mockRejectedValue(new Error('langfuse упал'));
        traceCallbacks.onFinal.mockImplementation(() => {
          throw new Error('и сброс тоже');
        });

        const result = await callLlm();

        expect(result.events.some((event: any) => event.type === 'llm_result')).toBe(true);
        expect(result.events.some((event: any) => event.type === 'error')).toBe(false);
        errorSpy.mockRestore();
      });

      it('если трасса не создалась (нет ключей), вызов модели идёт без неё', async () => {
        vi.stubEnv('ENABLE_LANGFUSE', '1');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(createTraceOptions).mockImplementation(() => {
          throw new TypeError('NO_LANGFUSE_KEY_ERROR');
        });

        const result = await callLlm();

        expect(mockChat).toHaveBeenCalledTimes(1);
        expect(result.events.some((event: any) => event.type === 'llm_result')).toBe(true);
        errorSpy.mockRestore();
      });
    });

    // Regression test for 2026-04-24 incident: Gemini 3 / image-preview models
    // emit content_part events (not plain text) when shouldUseMultimodalProcessing
    // triggers in packages/model-runtime/src/core/streams/google/index.ts.
    // Before this fix, RuntimeExecutors registered no onContentPart callback,
    // so image base64 payloads were dropped — assistant messages saved with
    // empty content, no files linked, users billed for tokens they never saw.
    describe('content_part / reasoning_part multimodal handling', () => {
      it('uploads image parts, fills imageList, and serializes multimodal content', async () => {
        mockUploadBase64.mockResolvedValueOnce({
          fileId: 'file-gen-1',
          key: 'files/agent-runtime/images/2026-04-24/abc.png',
          url: '/api/files/file-gen-1',
        });

        const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
          const cb = options?.callback;
          await cb?.onContentPart?.({ content: 'Here is the image:', partType: 'text' });
          await cb?.onContentPart?.({
            content: 'BASE64_DATA',
            mimeType: 'image/png',
            partType: 'image',
          });
          await cb?.onCompletion?.({
            usage: { completionTokens: 1120, promptTokens: 100, totalTokens: 1220 },
          });
          return new Response('done');
        });
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();
        const instruction = {
          payload: {
            messages: [{ content: 'Draw me something', role: 'user' }],
            model: 'gemini-3.1-flash-image-preview',
            provider: 'google',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockUploadBase64).toHaveBeenCalledWith(
          'BASE64_DATA',
          expect.stringMatching(/files\/agent-runtime\/images\/\d{4}-\d{2}-\d{2}\/.+\.png/),
        );

        expect(mockMessageModel.update).toHaveBeenCalledTimes(1);
        const [msgId, updatePatch] = mockMessageModel.update.mock.calls[0];
        expect(msgId).toBe('msg-123');
        expect(updatePatch.content).toContain('Here is the image:');
        expect(updatePatch.content).toContain('/api/files/file-gen-1');
        expect(updatePatch.content).toContain('"type":"image"');
        expect(updatePatch.imageList).toEqual([
          { alt: 'generated-image', id: 'file-gen-1', url: '/api/files/file-gen-1' },
        ]);
        expect(updatePatch.metadata?.isMultimodal).toBe(true);
      });

      it('falls back to plain string content when content_part only emits text', async () => {
        const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
          const cb = options?.callback;
          await cb?.onContentPart?.({ content: 'pure text reply', partType: 'text' });
          await cb?.onCompletion?.({
            usage: { completionTokens: 3, promptTokens: 5, totalTokens: 8 },
          });
          return new Response('done');
        });
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();
        const instruction = {
          payload: {
            messages: [{ content: 'Hello', role: 'user' }],
            model: 'gemini-3-pro',
            provider: 'google',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        expect(mockUploadBase64).not.toHaveBeenCalled();

        expect(mockMessageModel.update).toHaveBeenCalledTimes(1);
        const [msgId, updatePatch] = mockMessageModel.update.mock.calls[0];
        expect(msgId).toBe('msg-123');
        expect(updatePatch.content).toBe('pure text reply');
        expect(updatePatch.imageList).toBeUndefined();
        expect(updatePatch.metadata?.isMultimodal).toBeUndefined();
      });

      it('skips imageList when upload falls back to data URI (no fileId)', async () => {
        // Simulate S3 upload failure → FileService.uploadBase64 throws
        mockUploadBase64.mockRejectedValueOnce(new Error('S3 down'));

        const mockChat = vi.fn().mockImplementation(async (_payload, options) => {
          const cb = options?.callback;
          await cb?.onContentPart?.({
            content: 'BASE64_DATA',
            mimeType: 'image/png',
            partType: 'image',
          });
          await cb?.onCompletion?.({
            usage: { completionTokens: 1120, promptTokens: 100, totalTokens: 1220 },
          });
          return new Response('done');
        });
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();
        const instruction = {
          payload: {
            messages: [{ content: 'Draw me something', role: 'user' }],
            model: 'gemini-3.1-flash-image-preview',
            provider: 'google',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        await executors.call_llm!(instruction, state);

        const [, updatePatch] = mockMessageModel.update.mock.calls[0];
        // Content still serializes the part with data URI fallback — user
        // still sees the image inline even if S3 was unreachable.
        expect(updatePatch.content).toContain('data:image/png;base64,BASE64_DATA');
        // imageList stays empty because no DB file row exists for FK.
        expect(updatePatch.imageList).toBeUndefined();
        expect(updatePatch.metadata?.isMultimodal).toBe(true);
      });
    });

    describe('tool-call repeat guard', () => {
      const repeatedSignature = JSON.stringify(['credentials', 'inject', '{"keys":["github"]}']);
      const toolCallPayload = [
        {
          function: { arguments: '{"keys":["github"]}', name: 'credentials____inject' },
          id: 'call-5',
          type: 'function',
        },
      ];

      const callWithRepeatedTool = async (overrides?: {
        loadAgentState?: RuntimeExecutorContext['loadAgentState'];
        state?: Partial<AgentState>;
      }) => {
        const mockChat = vi.fn().mockImplementation(async (_payload: any, options: any) => {
          await options?.callback?.onToolsCalling?.({ toolsCalling: toolCallPayload });
          return new Response('done');
        });
        vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({ chat: mockChat } as any);

        const executors = createRuntimeExecutors({
          ...ctx,
          ...(overrides?.loadAgentState ? { loadAgentState: overrides.loadAgentState } : {}),
        });
        const state = createMockState({
          toolCallRepeatGuard: { counts: { [repeatedSignature]: 4 } },
          ...overrides?.state,
        });
        const instruction = {
          payload: {
            messages: [{ content: 'retry credentials', role: 'user' }],
            model: 'gpt-4',
            parentId: 'parent-123',
            provider: 'openai',
            tools: [],
          },
          type: 'call_llm' as const,
        };

        return executors.call_llm!(instruction, state);
      };

      it('blocks the fifth consecutive identical tool call and does not execute it', async () => {
        const result = await callWithRepeatedTool();

        expect(result.nextContext).toMatchObject({
          payload: {
            hasToolsCalling: false,
            result: {
              content: TOOL_CALL_REPEAT_STOP_MESSAGE,
              tool_calls: [],
            },
            toolsCalling: [],
          },
          phase: 'llm_result',
        });
        expect(result.events).toContainEqual(
          expect.objectContaining({
            result: expect.objectContaining({ finishReason: 'tool_call_repeat_limit' }),
            type: 'llm_result',
          }),
        );
        expect(mockMessageModel.update).toHaveBeenCalledWith(
          'msg-123',
          expect.objectContaining({
            content: TOOL_CALL_REPEAT_STOP_MESSAGE,
            tools: undefined,
          }),
        );
        expect(mockToolExecutionService.executeTool).not.toHaveBeenCalled();
        expect(result.newState.toolCallRepeatGuard?.counts[repeatedSignature]).toBe(5);
      });

      it('lets abort win over the loop guard', async () => {
        const loadAgentState = vi.fn().mockResolvedValue({ status: 'interrupted' });
        const result = await callWithRepeatedTool({ loadAgentState });

        expect(result.nextContext?.payload).toMatchObject({
          hasToolsCalling: true,
          toolsCalling: [
            expect.objectContaining({
              apiName: 'inject',
              identifier: 'credentials',
            }),
          ],
        });
        expect(result.events).not.toContainEqual(
          expect.objectContaining({
            result: expect.objectContaining({ finishReason: 'tool_call_repeat_limit' }),
          }),
        );
        expect(mockMessageModel.update).toHaveBeenCalledWith(
          'msg-123',
          expect.objectContaining({
            tools: [
              expect.objectContaining({
                apiName: 'inject',
                identifier: 'credentials',
              }),
            ],
          }),
        );
      });
    });
  });

  describe('call_tool executor', () => {
    const createMockState = (overrides?: Partial<AgentState>): AgentState => ({
      cost: createMockCost(),
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 100,
      messages: [],
      metadata: {
        agentId: 'agent-123',
        threadId: 'thread-123',
        topicId: 'topic-123',
      },
      operationId: 'op-123',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: createMockUsage(),
      ...overrides,
    });

    it('should pass parentId (parentMessageId) to messageModel.create for tool message', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-1',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      await executors.call_tool!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          parentId: 'assistant-msg-123',
          role: 'tool',
          tool_call_id: 'tool-call-1',
        }),
      );
    });

    describe('картинки в состоянии одиночного вызова (arckep, 19.10.2026)', () => {
      const toolPayload = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'get_screenshot',
            arguments: '{}',
            id: 'tool-call-1',
            identifier: 'mcp-figma',
            type: 'mcp' as const,
          },
        },
        type: 'call_tool' as const,
      };

      it('в сообщение состояния кладутся только блоки-картинки (url + fileId), а не весь state инструмента', async () => {
        mockToolExecutionService.executeTool.mockResolvedValue({
          content: 'Frame\n\n![](https://arckep.ru/chat/f/file-1)',
          executionTime: 5,
          state: {
            content: [
              { text: 'Frame', type: 'text' },
              {
                data: 'https://arckep.ru/chat/f/file-1',
                fileId: 'file-1',
                mimeType: 'image/png',
                type: 'image',
              },
              { text: 'x'.repeat(5000), type: 'text' },
            ],
            isError: false,
          },
          success: true,
        });
        const executors = createRuntimeExecutors(ctx);

        const result = await executors.call_tool!(toolPayload, createMockState());

        const toolMessage = result.newState.messages.at(-1) as any;
        expect(toolMessage).toEqual({
          content: 'Frame\n\n![](https://arckep.ru/chat/f/file-1)',
          plugin: {
            apiName: 'get_screenshot',
            arguments: '{}',
            identifier: 'mcp-figma',
            type: 'mcp',
          },
          pluginState: {
            content: [
              {
                data: 'https://arckep.ru/chat/f/file-1',
                fileId: 'file-1',
                mimeType: 'image/png',
                type: 'image',
              },
            ],
          },
          role: 'tool',
          tool_call_id: 'tool-call-1',
        });
        // В базу уходит полный state как был
        expect(mockMessageModel.create).toHaveBeenCalledWith(
          expect.objectContaining({ pluginState: expect.objectContaining({ isError: false }) }),
        );
      });

      it('результат без картинок: сообщение состояния как раньше, без pluginState', async () => {
        mockToolExecutionService.executeTool.mockResolvedValue({
          content: 'plain',
          executionTime: 5,
          state: { content: [{ text: 'plain', type: 'text' }] },
          success: true,
        });
        const executors = createRuntimeExecutors(ctx);

        const result = await executors.call_tool!(toolPayload, createMockState());

        expect(result.newState.messages.at(-1)).toEqual({
          content: 'plain',
          plugin: {
            apiName: 'get_screenshot',
            arguments: '{}',
            identifier: 'mcp-figma',
            type: 'mcp',
          },
          role: 'tool',
          tool_call_id: 'tool-call-1',
        });
      });
    });

    it('should include all required fields when creating tool message', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-456',
          toolCalling: {
            apiName: 'crawl',
            arguments: '{"url": "https://example.com"}',
            id: 'tool-call-2',
            identifier: 'web-browsing',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      await executors.call_tool!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-123',
          content: 'Tool result',
          parentId: 'assistant-msg-456',
          role: 'tool',
          threadId: 'thread-123',
          tool_call_id: 'tool-call-2',
          topicId: 'topic-123',
        }),
      );
    });

    it('should persist tool execution time in metadata when creating tool message', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-456',
          toolCalling: {
            apiName: 'crawl',
            arguments: '{"url": "https://example.com"}',
            id: 'tool-call-2',
            identifier: 'web-browsing',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      await executors.call_tool!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: {
            toolExecutionTimeMs: 100,
          },
        }),
      );
    });

    it('should return tool message ID as parentMessageId in nextContext for parentId chain', async () => {
      // Setup: mock messageModel.create to return a specific tool message ID
      const toolMessageId = 'tool-msg-789';
      mockMessageModel.create.mockResolvedValue({ id: toolMessageId });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{"query": "test"}',
            id: 'tool-call-1',
            identifier: 'lobe-web-browsing',
            type: 'builtin' as const,
          },
        },
        type: 'call_tool' as const,
      };

      const result = await executors.call_tool!(instruction, state);

      // Verify nextContext.payload.parentMessageId is the tool message ID
      // This is crucial for the parentId chain: user -> assistant -> tool -> assistant2
      const payload = result.nextContext!.payload as { parentMessageId?: string };
      expect(payload.parentMessageId).toBe(toolMessageId);
      expect(result.nextContext!.phase).toBe('tool_result');
    });

    it('should return undefined parentMessageId if messageModel.create fails', async () => {
      // Setup: mock messageModel.create to throw an error
      mockMessageModel.create.mockRejectedValue(new Error('Database error'));

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-1',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      const result = await executors.call_tool!(instruction, state);

      // parentMessageId should be undefined when message creation fails
      const payload = result.nextContext!.payload as { parentMessageId?: string };
      expect(payload.parentMessageId).toBeUndefined();
    });

    it.each([false, true])(
      'should retry a transient failure only outside a gateway attempt (gateway=%s)',
      async (gateway) => {
        const fixture = gateway ? await releaseFixture() : undefined;
        const timeout = async () => ({
          content: 'timeout-1',
          error: { kind: 'retry', message: 'timeout' },
          executionTime: 50,
          state: {},
          success: false,
        });
        mockToolExecutionService.executeTool
          .mockImplementationOnce(() =>
            fixture ? fixture.gate.run('sandbox-start', timeout) : timeout(),
          )
          .mockResolvedValueOnce({
            content: 'timeout-2',
            error: { kind: 'retry', message: 'timeout' },
            executionTime: 50,
            state: {},
            success: false,
          })
          .mockResolvedValueOnce({
            content: 'Tool result success',
            error: null,
            executionTime: 80,
            state: {},
            success: true,
          });

        const executors = createRuntimeExecutors(ctx);
        const state = createMockState();

        const instruction = {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolCalling: {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-retry-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          },
          type: 'call_tool' as const,
        };

        const result = await executors.call_tool!(instruction, state);

        expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(gateway ? 1 : 3);
        expect((result.nextContext!.payload as any).isSuccess).toBe(!gateway);
      },
    );

    // arckep (19.10.2026): инструмент сверки с макетом находит текст хода и модель по сообщению ассистента,
    // которое вызвало инструмент, — оно приходит в контексте выполнения
    it('передаёт инструменту сообщение ассистента, которое его вызвало (parentMessageId)', async () => {
      const executors = createRuntimeExecutors(ctx);
      await executors.call_tool!(
        {
          payload: {
            parentMessageId: 'assistant-msg-777',
            toolCalling: {
              apiName: 'checkLayout',
              arguments: '{"identifier":"mail"}',
              id: 'tool-call-layout',
              identifier: 'arckep-layout',
              type: 'builtin' as const,
            },
          },
          type: 'call_tool' as const,
        },
        createMockState(),
      );

      const [, context] = mockToolExecutionService.executeTool.mock.calls[0];
      expect(context.parentMessageId).toBe('assistant-msg-777');
      expect(context.topicId).toBe(ctx.topicId);
      expect(context.userId).toBe(ctx.userId);
    });

    it('should stop retrying tool execution after operation is interrupted', async () => {
      mockToolExecutionService.executeTool.mockResolvedValue({
        content: 'timeout',
        error: { kind: 'retry', message: 'timeout' },
        executionTime: 50,
        state: {},
        success: false,
      });
      const loadAgentState = vi.fn().mockResolvedValue({ status: 'interrupted' });

      const executors = createRuntimeExecutors({
        ...ctx,
        loadAgentState,
      });
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-retry-1',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      const result = await executors.call_tool!(instruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(1);
      expect(loadAgentState).toHaveBeenCalledWith('op-123');
      expect((result.nextContext!.payload as any).isSuccess).toBe(false);
    });

    it('should materialize failed tool result after retry exhaustion', async () => {
      mockToolExecutionService.executeTool.mockResolvedValue({
        content: 'still failing',
        error: { kind: 'retry', message: 'timeout' },
        executionTime: 50,
        state: {},
        success: false,
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-retry-2',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      const result = await executors.call_tool!(instruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(3);
      expect((result.nextContext!.payload as any).isSuccess).toBe(false);
    });

    it('should not retry for replan or stop kinds', async () => {
      mockToolExecutionService.executeTool
        .mockResolvedValueOnce({
          content: 'invalid args',
          error: { kind: 'replan', message: 'invalid schema' },
          executionTime: 30,
          state: {},
          success: false,
        })
        .mockResolvedValueOnce({
          content: 'permission denied',
          error: { kind: 'stop', message: 'forbidden' },
          executionTime: 30,
          state: {},
          success: false,
        });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const replanInstruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-replan-1',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      const stopInstruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolCalling: {
            apiName: 'search',
            arguments: '{}',
            id: 'tool-call-stop-1',
            identifier: 'web-search',
            type: 'default' as const,
          },
        },
        type: 'call_tool' as const,
      };

      await executors.call_tool!(replanInstruction, state);
      await executors.call_tool!(stopInstruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(2);
    });

    it('attaches plugin to in-memory role: tool message so ToolCallProcessor emits identical name to DB reload', async () => {
      mockToolExecutionService.executeTool.mockResolvedValue({
        content: 'file contents',
        executionTime: 15,
        state: {},
        success: true,
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [
          { content: 'read file', role: 'user' },
          {
            content: '',
            role: 'assistant',
            tool_calls: [
              {
                function: {
                  arguments: '{"path":"README.md"}',
                  name: 'arckep-workspace____readProjectFile____builtin',
                },
                id: 'call_ws_1',
                type: 'function',
              },
            ],
          },
        ],
      });

      const toolPayload = {
        apiName: 'readProjectFile',
        arguments: '{"path":"README.md"}',
        id: 'call_ws_1',
        identifier: 'arckep-workspace',
        type: 'builtin' as const,
      };

      const result = await executors.call_tool!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolCalling: toolPayload,
          },
          type: 'call_tool',
        },
        state,
      );

      const inMemoryToolMsg = result.newState.messages.at(-1);
      expect(inMemoryToolMsg).toMatchObject({
        content: 'file contents',
        plugin: {
          apiName: 'readProjectFile',
          arguments: '{"path":"README.md"}',
          identifier: 'arckep-workspace',
          type: 'builtin',
        },
        role: 'tool',
        tool_call_id: 'call_ws_1',
      });

      const dbReloadedToolMsg = {
        content: 'file contents',
        id: 'tool-msg-1',
        plugin: {
          apiName: 'readProjectFile',
          arguments: '{"path":"README.md"}',
          identifier: 'arckep-workspace',
          type: 'builtin',
        },
        role: 'tool',
        tool_call_id: 'call_ws_1',
      };

      const resolver = new ToolNameResolver();
      const processor = new ToolCallProcessor({
        genToolCallingName: (identifier, apiName, type) =>
          resolver.generate(identifier, apiName, type),
        isCanUseFC: () => true,
        model: 'gpt-4',
        provider: 'openai',
      });

      const inMemProcessed = await processor.process({
        initialState: { messages: [inMemoryToolMsg] },
        messages: [inMemoryToolMsg],
        metadata: { maxTokens: 4096, model: 'gpt-4' },
      } as any);
      const dbProcessed = await processor.process({
        initialState: { messages: [dbReloadedToolMsg] },
        messages: [dbReloadedToolMsg],
        metadata: { maxTokens: 4096, model: 'gpt-4' },
      } as any);

      expect(inMemProcessed.messages[0].name).toBe(
        'arckep-workspace____readProjectFile____builtin',
      );
      expect(inMemProcessed.messages[0].name).toBe(dbProcessed.messages[0].name);
    });

    it('expands co-activated tools into pluginState.activatedTools before DB write and in-memory state', async () => {
      mockToolExecutionService.executeTool.mockResolvedValue({
        content: 'activated',
        executionTime: 10,
        state: {
          activatedTools: [
            { apiCount: 2, identifier: 'arckep-text-file', name: 'Text File', extraFlag: true },
          ],
        },
        success: true,
      });

      const topicRefManifest = {
        api: [{ description: 'Read topic', name: 'getTopicContext', parameters: {} }],
        identifier: 'lobe-topic-reference',
        meta: { title: 'Topic Reference' },
        type: 'builtin' as const,
      };
      const textFileManifest = {
        api: [{ description: 'Write text', name: 'writePart', parameters: {} }],
        identifier: 'arckep-text-file',
        meta: { title: 'Text File' },
        type: 'builtin' as const,
      };

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        operationToolSet: {
          enabledToolIds: ['lobe-activator'],
          manifestMap: {
            'arckep-text-file': textFileManifest,
            'lobe-topic-reference': topicRefManifest,
          },
          sourceMap: {},
          tools: [],
        } as any,
      });

      const result = await executors.call_tool!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolCalling: {
              apiName: 'activateTools',
              arguments: '{"identifiers":["arckep-text-file"]}',
              id: 'call_activate_1',
              identifier: 'lobe-activator',
              type: 'builtin' as const,
            },
          },
          type: 'call_tool',
        },
        state,
      );

      const expectedActivated = [
        { apiCount: 2, extraFlag: true, identifier: 'arckep-text-file', name: 'Text File' },
        { apiCount: 1, identifier: 'lobe-topic-reference', name: 'Topic Reference' },
      ];

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginState: expect.objectContaining({
            activatedTools: expectedActivated,
          }),
        }),
      );

      const inMemToolMsg = result.newState.messages.at(-1);
      expect(inMemToolMsg?.pluginState?.activatedTools).toEqual(expectedActivated);
      expect(result.newState.activatedStepTools?.map((t) => t.id)).toEqual([
        'arckep-text-file',
        'lobe-topic-reference',
      ]);
    });

    it('redacts arckep-text-file plugin.arguments to {} in in-memory role: tool message matching DB persistence', async () => {
      mockToolExecutionService.executeTool.mockResolvedValue({
        content: 'Part written',
        executionTime: 10,
        state: { fileId: 'file-1', version: 2 },
        success: true,
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'write doc', id: 'req-1', role: 'user' }],
        metadata: {
          agentId: 'agent-123',
          studioTextFileRequestId: 'req-1',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
      });

      const result = await executors.call_tool!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolCalling: {
              apiName: 'writePart',
              arguments: '{"content":"very large body"}',
              id: 'call_text_file_1',
              identifier: 'arckep-text-file',
              type: 'builtin' as const,
            },
          },
          type: 'call_tool',
        },
        state,
      );

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin: expect.objectContaining({
            apiName: 'writePart',
            arguments: '{}',
            identifier: 'arckep-text-file',
          }),
          role: 'tool',
          tool_call_id: 'call_text_file_1',
        }),
      );

      const inMemToolMsg = result.newState.messages.find(
        (m: any) => m.role === 'tool' && m.tool_call_id === 'call_text_file_1',
      );
      expect(inMemToolMsg).toMatchObject({
        plugin: {
          apiName: 'writePart',
          arguments: '{}',
          identifier: 'arckep-text-file',
          type: 'builtin',
        },
        role: 'tool',
        tool_call_id: 'call_text_file_1',
      });
    });
  });

  describe('call_tools_batch executor', () => {
    const createMockState = (overrides?: Partial<AgentState>): AgentState => ({
      cost: createMockCost(),
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 100,
      messages: [],
      metadata: {
        agentId: 'agent-123',
        threadId: 'thread-123',
        topicId: 'topic-123',
      },
      operationId: 'op-123',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: createMockUsage(),
      ...overrides,
    });

    beforeEach(() => {
      // Reset mock to return unique IDs for each call
      let callCount = 0;
      mockMessageModel.create.mockImplementation(() => {
        callCount++;
        return Promise.resolve({ id: `tool-msg-${callCount}` });
      });

      // Mock query to return messages from database
      mockMessageModel.query = vi.fn().mockResolvedValue([
        { id: 'msg-1', content: 'Hello', role: 'user' },
        { id: 'msg-2', content: 'Response', role: 'assistant', tool_calls: [] },
        { id: 'tool-msg-1', content: 'Tool result 1', role: 'tool', tool_call_id: 'tool-call-1' },
        { id: 'tool-msg-2', content: 'Tool result 2', role: 'tool', tool_call_id: 'tool-call-2' },
      ]);
    });

    it('should execute multiple tools concurrently and create tool messages', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{"query": "test1"}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{"url": "https://example.com"}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      // Should execute both tools
      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(2);

      // Should create two tool messages
      expect(mockMessageModel.create).toHaveBeenCalledTimes(2);

      // Verify first tool message
      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-123',
          parentId: 'assistant-msg-123',
          role: 'tool',
          tool_call_id: 'tool-call-1',
        }),
      );

      // Verify second tool message
      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-123',
          parentId: 'assistant-msg-123',
          role: 'tool',
          tool_call_id: 'tool-call-2',
        }),
      );
    });

    it('should apply retry policy per tool in batch mode', async () => {
      const attemptsByTool: Record<string, number> = {};

      mockToolExecutionService.executeTool.mockImplementation((payload: any) => {
        const toolId = payload.id as string;
        const nextAttempt = (attemptsByTool[toolId] || 0) + 1;
        attemptsByTool[toolId] = nextAttempt;

        if (toolId === 'tool-call-retry-batch' && nextAttempt < 3) {
          return Promise.resolve({
            content: 'timeout',
            error: { kind: 'retry', message: 'timeout' },
            executionTime: 40,
            state: {},
            success: false,
          });
        }

        if (toolId === 'tool-call-stop-batch') {
          return Promise.resolve({
            content: 'permission denied',
            error: { kind: 'stop', message: 'forbidden' },
            executionTime: 40,
            state: {},
            success: false,
          });
        }

        return Promise.resolve({
          content: 'ok',
          error: null,
          executionTime: 60,
          state: {},
          success: true,
        });
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-retry-batch',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-stop-batch',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(4);
      expect((result.nextContext!.payload as any).toolResults).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ isSuccess: true }),
          expect.objectContaining({ isSuccess: false }),
        ]),
      );
    });

    it('should refresh messages from database after batch execution', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({ messages: [{ content: 'old', role: 'user' }] });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Should query messages from database with agentId, threadId, topicId, and postProcessUrl
      expect(mockMessageModel.query).toHaveBeenCalledWith(
        {
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
        {
          postProcessUrl: expect.any(Function),
        },
      );

      const queryOpts = mockMessageModel.query.mock.calls[0][1];
      await expect(queryOpts.postProcessUrl('files/user_123/c1Ci1S8W/image')).resolves.toBe(
        'https://s3.example/presigned/files/user_123/c1Ci1S8W/image',
      );

      // Messages should be refreshed from database (4 messages from mock)
      expect(result.newState.messages).toHaveLength(4);
    });

    it('keeps the in-memory user message across the DB refresh so the cached prompt prefix stays intact', async () => {
      // Production 2026-12-01/02: step 0 rendered the attachments in attach order with the
      // in-memory PDF layout; the DB reload ordered them by files.createdAt and dropped the
      // layout, so the same user message changed between steps and Claude re-wrote it.
      const inMemoryUser = {
        content: 'Compare these',
        fileList: [
          { content: 'B body', fileType: 'text/plain', id: 'file-b', name: 'b.txt', size: 6 },
          { content: 'A body', fileType: 'text/plain', id: 'file-a', name: 'a.txt', size: 6 },
        ],
        id: 'msg-1',
        metadata: { layouts: [{ file: 'b.pdf' }] },
        role: 'user',
      };
      mockMessageModel.query = vi.fn().mockResolvedValue([
        {
          content: 'Compare these',
          fileList: [
            { content: 'A body', fileType: 'text/plain', id: 'file-a', name: 'a.txt', size: 6 },
            { content: 'B body', fileType: 'text/plain', id: 'file-b', name: 'b.txt', size: 6 },
          ],
          id: 'msg-1',
          role: 'user',
        },
        { id: 'msg-2', content: 'Response', role: 'assistant', tool_calls: [] },
        { id: 'tool-msg-1', content: 'Tool result 1', role: 'tool', tool_call_id: 'tool-call-1' },
        { id: 'msg-new', content: 'Queued follow-up', role: 'user' },
      ]);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({ messages: [inMemoryUser] as any });

      const result = await executors.call_tools_batch!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolsCalling: [
              {
                apiName: 'search',
                arguments: '{}',
                id: 'tool-call-1',
                identifier: 'web-search',
                type: 'default' as const,
              },
            ],
          },
          type: 'call_tools_batch' as const,
        },
        state,
      );

      const messages = result.newState.messages as any[];
      expect(messages[0]).toEqual(inMemoryUser);
      expect(messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'tool-msg-1', 'msg-new']);
      expect(messages[3].content).toBe('Queued follow-up');
    });

    it('should include id in refreshed messages', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Each message should have an id
      result.newState.messages.forEach((msg: any) => {
        expect(msg.id).toBeDefined();
        expect(typeof msg.id).toBe('string');
      });

      // Verify specific message ids
      expect(result.newState.messages[0].id).toBe('msg-1');
      expect(result.newState.messages[2].id).toBe('tool-msg-1');
    });

    it('should return last tool message ID as parentMessageId in nextContext', async () => {
      let callCount = 0;
      mockMessageModel.create.mockImplementation(() => {
        callCount++;
        return Promise.resolve({ id: `created-tool-msg-${callCount}` });
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // parentMessageId should be the last created tool message ID
      const payload = result.nextContext!.payload as { parentMessageId?: string };
      expect(payload.parentMessageId).toBe('created-tool-msg-2');
      expect(result.nextContext!.phase).toBe('tools_batch_result');
    });

    it('should fallback to original parentMessageId if no tool messages created', async () => {
      // All tool message creations fail
      mockMessageModel.create.mockRejectedValue(new Error('Database error'));

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'original-parent-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Should fallback to original parentMessageId
      const payload = result.nextContext!.payload as { parentMessageId?: string };
      expect(payload.parentMessageId).toBe('original-parent-123');
    });

    it('передаёт каждому инструменту пачки сообщение ассистента, которое их вызвало (parentMessageId)', async () => {
      const executors = createRuntimeExecutors(ctx);
      await executors.call_tools_batch!(
        {
          payload: {
            parentMessageId: 'assistant-msg-888',
            toolsCalling: [
              {
                apiName: 'checkLayout',
                arguments: '{"identifier":"mail"}',
                id: 'tool-call-1',
                identifier: 'arckep-layout',
                type: 'builtin' as const,
              },
              {
                apiName: 'search',
                arguments: '{}',
                id: 'tool-call-2',
                identifier: 'web-search',
                type: 'default' as const,
              },
            ],
          },
          type: 'call_tools_batch' as const,
        },
        createMockState(),
      );

      const calls = mockToolExecutionService.executeTool.mock.calls;
      expect(calls).toHaveLength(2);
      for (const [, context] of calls) expect(context.parentMessageId).toBe('assistant-msg-888');
    });

    it('should continue processing other tools if one tool execution fails', async () => {
      // First tool fails, second succeeds
      mockToolExecutionService.executeTool
        .mockRejectedValueOnce(new Error('Tool execution error'))
        .mockResolvedValueOnce({
          content: 'Tool result 2',
          error: null,
          executionTime: 100,
          state: {},
          success: true,
        });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Both tools should be attempted
      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(2);

      // Only one tool message should be created (for the successful tool)
      expect(mockMessageModel.create).toHaveBeenCalledTimes(1);

      // Should still return result (not throw)
      expect(result.nextContext).toBeDefined();
      expect(result.nextContext!.phase).toBe('tools_batch_result');
    });

    it('should continue if tool message creation fails for one tool', async () => {
      // First message creation succeeds, second fails
      mockMessageModel.create
        .mockResolvedValueOnce({ id: 'tool-msg-1' })
        .mockRejectedValueOnce(new Error('Database error'));

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Both tools should be executed
      expect(mockToolExecutionService.executeTool).toHaveBeenCalledTimes(2);

      // Should still return result
      expect(result.nextContext).toBeDefined();

      // parentMessageId should be the first successful tool message
      const payload = result.nextContext!.payload as { parentMessageId?: string };
      expect(payload.parentMessageId).toBe('tool-msg-1');
    });

    it('should publish tool_start and tool_end events for each tool', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      // Should publish tool_start for each tool
      expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
        'op-123',
        expect.objectContaining({ type: 'tool_start' }),
      );

      // Should publish tool_end for each tool
      expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
        'op-123',
        expect.objectContaining({ type: 'tool_end' }),
      );

      // At least 4 events (2 tool_start + 2 tool_end)
      expect(mockStreamManager.publishStreamEvent.mock.calls.length).toBeGreaterThanOrEqual(4);
    });

    it('should include toolCount and toolResults in nextContext payload', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      const payload = result.nextContext!.payload as {
        toolCount: number;
        toolResults: any[];
      };

      expect(payload.toolCount).toBe(2);
      expect(payload.toolResults).toHaveLength(2);
      expect(payload.toolResults[0]).toEqual(
        expect.objectContaining({
          toolCallId: 'tool-call-1',
          isSuccess: true,
        }),
      );
    });

    it('should query messages with correct metadata fields when state.metadata is defined', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        metadata: {
          agentId: 'agent-abc',
          threadId: 'thread-xyz',
          topicId: 'topic-abc-123',
        },
      });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      // Should query messages with agentId, threadId, and topicId from state.metadata
      expect(mockMessageModel.query).toHaveBeenCalledWith(
        {
          agentId: 'agent-abc',
          threadId: 'thread-xyz',
          topicId: 'topic-abc-123',
        },
        {
          postProcessUrl: expect.any(Function),
        },
      );
    });

    // LOBE-5143: After DB refresh, state.messages stores raw UIChatMessage[]
    // and call_llm re-injects context via serverMessagesEngine on each invocation
    it('should store raw UIChatMessage[] from DB after refresh (context re-injected by call_llm)', async () => {
      // DB only stores raw user/assistant/tool messages, NOT MessagesEngine injections
      const dbMessages = [
        { id: 'msg-1', content: 'What is quantum computing?', role: 'user' },
        {
          id: 'msg-2',
          content: '',
          role: 'assistant',
          tool_calls: [{ id: 'tool-call-1', function: { name: 'search', arguments: '{}' } }],
        },
        {
          id: 'tool-msg-1',
          content: 'Search results...',
          role: 'tool',
          tool_call_id: 'tool-call-1',
        },
      ];
      mockMessageModel.query = vi.fn().mockResolvedValue(dbMessages);

      const executors = createRuntimeExecutors(ctx);

      // State before tool execution: messages are raw UIChatMessage[]
      const state = createMockState({
        messages: [
          { id: 'msg-1', content: 'What is quantum computing?', role: 'user' },
          {
            id: 'msg-2',
            content: '',
            role: 'assistant',
            tool_calls: [{ id: 'tool-call-1', function: { name: 'search', arguments: '{}' } }],
          },
        ],
      });

      const instruction = {
        payload: {
          parentMessageId: 'msg-2',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // After DB refresh, messages should be full UIChatMessage[] (via parse),
      // preserving all fields (id, content, role, tool_calls, tool_call_id)
      expect(result.newState.messages).toHaveLength(3);
      expect(result.newState.messages[0]).toEqual(
        expect.objectContaining({
          id: 'msg-1',
          role: 'user',
          content: 'What is quantum computing?',
        }),
      );
      expect(result.newState.messages[2]).toEqual(
        expect.objectContaining({
          id: 'tool-msg-1',
          role: 'tool',
          tool_call_id: 'tool-call-1',
        }),
      );
    });

    it('should preserve messages in newState even when state.metadata.topicId is undefined', async () => {
      // Regression test: When state.metadata.topicId is undefined, previously the query
      // only passed topicId, which caused isNull(topicId) condition and returned 0 messages.
      // This led to "messages: at least one message is required" error in the next call_llm step.
      //
      // Fix: Now we also pass agentId and threadId, so even when topicId is undefined,
      // the query can still find messages by agentId scope.

      // Mock: query returns messages when agentId is provided (regardless of topicId)
      mockMessageModel.query = vi
        .fn()
        .mockImplementation((params: { agentId?: string; topicId?: string }) => {
          // With the fix, agentId is always passed, so we can find messages
          if (params.agentId) {
            return Promise.resolve([
              { id: 'msg-1', content: 'Hello', role: 'user' },
              { id: 'msg-2', content: 'Response', role: 'assistant', tool_calls: [] },
            ]);
          }
          // Without agentId (old buggy behavior), return empty
          return Promise.resolve([]);
        });

      const executors = createRuntimeExecutors(ctx);
      // State with undefined topicId but has agentId
      const state = createMockState({
        messages: [
          { content: 'Hello', role: 'user' },
          { content: 'Response', role: 'assistant', tool_calls: [] },
        ],
        metadata: {
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicId: undefined, // topicId is undefined
        },
      });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Verify agentId is passed in the query
      expect(mockMessageModel.query).toHaveBeenCalledWith(
        {
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicId: undefined,
        },
        {
          postProcessUrl: expect.any(Function),
        },
      );

      // Expected: newState.messages should NOT be empty
      // The next call_llm step needs messages to work properly
      expect(result.newState.messages.length).toBeGreaterThan(0);
    });

    it('should accumulate tool usage in newState after batch execution', async () => {
      mockToolExecutionService.executeTool
        .mockResolvedValueOnce({
          content: 'Search result',
          error: null,
          executionTime: 150,
          state: {},
          success: true,
        })
        .mockResolvedValueOnce({
          content: 'Crawl result',
          error: null,
          executionTime: 250,
          state: {},
          success: true,
        });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{"query": "test"}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{"url": "https://example.com"}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      const result = await executors.call_tools_batch!(instruction, state);

      // Tool usage must be accumulated in newState
      expect(result.newState.usage.tools.totalCalls).toBe(2);
      expect(result.newState.usage.tools.totalTimeMs).toBe(400);
      expect(result.newState.usage.tools.byTool).toHaveLength(2);

      // Verify per-tool breakdown
      const searchTool = result.newState.usage.tools.byTool.find(
        (t: any) => t.name === 'web-search/search',
      );
      const crawlTool = result.newState.usage.tools.byTool.find(
        (t: any) => t.name === 'web-browsing/crawl',
      );
      expect(searchTool).toEqual(
        expect.objectContaining({ calls: 1, errors: 0, totalTimeMs: 150 }),
      );
      expect(crawlTool).toEqual(expect.objectContaining({ calls: 1, errors: 0, totalTimeMs: 250 }));

      // Original state must not be mutated
      expect(state.usage.tools.totalCalls).toBe(0);
    });

    it('should persist execution time metadata for each tool message in batch execution', async () => {
      mockToolExecutionService.executeTool
        .mockResolvedValueOnce({
          content: 'Search result',
          error: null,
          executionTime: 150,
          state: {},
          success: true,
        })
        .mockResolvedValueOnce({
          content: 'Crawl result',
          error: null,
          executionTime: 250,
          state: {},
          success: true,
        });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{"query": "test"}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{"url": "https://example.com"}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      expect(mockMessageModel.create).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          metadata: {
            toolExecutionTimeMs: 150,
          },
        }),
      );
      expect(mockMessageModel.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          metadata: {
            toolExecutionTimeMs: 250,
          },
        }),
      );
    });

    it('should pass toolResultMaxLength from agentConfig to executeTool', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        metadata: {
          agentConfig: {
            chatConfig: {
              toolResultMaxLength: 5000,
            },
          },
          agentId: 'agent-123',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
      });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          toolResultMaxLength: 5000,
        }),
      );
    });

    it('should pass agentId from runtime metadata to executeTool', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        metadata: {
          agentId: 'agent-docs-123',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
      });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'createDocument',
              arguments: '{"title":"Test","content":"Hello"}',
              id: 'tool-call-1',
              identifier: 'lobe-agent-documents',
              type: 'builtin' as const,
            },
          ],
        },
        type: 'call_tools_batch' as const,
      };

      await executors.call_tools_batch!(instruction, state);

      expect(mockToolExecutionService.executeTool).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          agentId: 'agent-docs-123',
        }),
      );
    });

    it('preserves plugin and expanded co-activated tools in studioTextFileCheckpoint batch without adding plugin to synthetic unresolved tool messages', async () => {
      mockToolExecutionService.executeTool.mockResolvedValueOnce({
        content: 'activated batch',
        executionTime: 12,
        state: {
          activatedTools: [{ apiCount: 2, identifier: 'arckep-text-file', name: 'Text File' }],
        },
        success: true,
      });

      const topicRefManifest = {
        api: [{ description: 'Read topic', name: 'getTopicContext', parameters: {} }],
        identifier: 'lobe-topic-reference',
        meta: { title: 'Topic Reference' },
        type: 'builtin' as const,
      };
      const textFileManifest = {
        api: [{ description: 'Write text', name: 'writePart', parameters: {} }],
        identifier: 'arckep-text-file',
        meta: { title: 'Text File' },
        type: 'builtin' as const,
      };

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'write doc', id: 'req-1', role: 'user' }],
        metadata: {
          agentId: 'agent-123',
          pendingUnresolvedToolErrors: {
            call_bad_1: 'Unknown tool',
          },
          studioTextFileCheckpoint: { fileId: 'file-1', version: 1 } as any,
          studioTextFileRequestId: 'req-1',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
        operationToolSet: {
          enabledToolIds: ['lobe-activator'],
          manifestMap: {
            'arckep-text-file': textFileManifest,
            'lobe-topic-reference': topicRefManifest,
          },
          sourceMap: {},
          tools: [],
        } as any,
      });

      const result = await executors.call_tools_batch!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolsCalling: [
              {
                apiName: 'activateTools',
                arguments: '{"identifiers":["arckep-text-file"]}',
                id: 'call_batch_act_1',
                identifier: 'lobe-activator',
                type: 'builtin' as const,
              },
              {
                apiName: 'missingTool',
                arguments: '{}',
                id: 'call_bad_1',
                identifier: '__arckep_unresolved_tool__',
                type: 'default' as const,
              },
            ],
          },
          type: 'call_tools_batch',
        },
        state,
      );

      const expectedActivated = [
        { apiCount: 2, identifier: 'arckep-text-file', name: 'Text File' },
        { apiCount: 1, identifier: 'lobe-topic-reference', name: 'Topic Reference' },
      ];

      expect(mockMessageModel.create).toHaveBeenCalledTimes(1);
      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginState: expect.objectContaining({
            activatedTools: expectedActivated,
          }),
          tool_call_id: 'call_batch_act_1',
        }),
      );

      const realToolMsg = result.newState.messages.find(
        (m: any) => m.role === 'tool' && m.tool_call_id === 'call_batch_act_1',
      );
      const syntheticToolMsg = result.newState.messages.find(
        (m: any) => m.role === 'tool' && m.tool_call_id === 'call_bad_1',
      );

      expect(realToolMsg).toMatchObject({
        plugin: {
          apiName: 'activateTools',
          arguments: '{"identifiers":["arckep-text-file"]}',
          identifier: 'lobe-activator',
          type: 'builtin',
        },
        pluginState: {
          activatedTools: expectedActivated,
        },
      });
      expect(syntheticToolMsg).toBeDefined();
      expect(syntheticToolMsg).not.toHaveProperty('plugin');
    });

    it('redacts arckep-text-file plugin.arguments to {} in call_tools_batch studioTextFileCheckpoint in-memory message matching DB', async () => {
      mockToolExecutionService.executeTool.mockResolvedValueOnce({
        content: 'Part written',
        executionTime: 10,
        state: { fileId: 'file-1', version: 2 },
        success: true,
      });

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({
        messages: [{ content: 'write doc', id: 'req-1', role: 'user' }],
        metadata: {
          agentId: 'agent-123',
          studioTextFileCheckpoint: { fileId: 'file-1', version: 1 } as any,
          studioTextFileRequestId: 'req-1',
          threadId: 'thread-123',
          topicId: 'topic-123',
        },
      });

      const result = await executors.call_tools_batch!(
        {
          payload: {
            parentMessageId: 'assistant-msg-123',
            toolsCalling: [
              {
                apiName: 'writePart',
                arguments: '{"content":"huge document text"}',
                id: 'call_batch_tf_1',
                identifier: 'arckep-text-file',
                type: 'builtin' as const,
              },
            ],
          },
          type: 'call_tools_batch',
        },
        state,
      );

      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin: expect.objectContaining({
            apiName: 'writePart',
            arguments: '{}',
            identifier: 'arckep-text-file',
          }),
          role: 'tool',
          tool_call_id: 'call_batch_tf_1',
        }),
      );

      const inMemToolMsg = result.newState.messages.find(
        (m: any) => m.role === 'tool' && m.tool_call_id === 'call_batch_tf_1',
      );
      expect(inMemToolMsg).toMatchObject({
        plugin: {
          apiName: 'writePart',
          arguments: '{}',
          identifier: 'arckep-text-file',
          type: 'builtin',
        },
        role: 'tool',
        tool_call_id: 'call_batch_tf_1',
      });
    });
  });

  describe('resolve_aborted_tools executor', () => {
    const createMockState = (overrides?: Partial<AgentState>): AgentState => ({
      cost: createMockCost(),
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 100,
      messages: [],
      metadata: {
        agentId: 'agent-123',
        threadId: 'thread-123',
        topicId: 'topic-123',
      },
      operationId: 'op-123',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: createMockUsage(),
      ...overrides,
    });

    it('should create aborted tool messages for all pending tool calls', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{"query": "test"}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{"url": "https://example.com"}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      await executors.resolve_aborted_tools!(instruction, state);

      // Should create two aborted tool messages
      expect(mockMessageModel.create).toHaveBeenCalledTimes(2);

      // First tool message
      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-123',
          content: 'Tool execution was aborted by user.',
          parentId: 'assistant-msg-123',
          pluginIntervention: { status: 'aborted' },
          role: 'tool',
          threadId: 'thread-123',
          tool_call_id: 'tool-call-1',
          topicId: 'topic-123',
        }),
      );

      // Second tool message
      expect(mockMessageModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: 'agent-123',
          content: 'Tool execution was aborted by user.',
          parentId: 'assistant-msg-123',
          pluginIntervention: { status: 'aborted' },
          role: 'tool',
          threadId: 'thread-123',
          tool_call_id: 'tool-call-2',
          topicId: 'topic-123',
        }),
      );
    });

    it('should update state status to done after resolving aborted tools', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({ status: 'running' });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      const result = await executors.resolve_aborted_tools!(instruction, state);

      expect(result.newState.status).toBe('done');
    });

    it('should emit done event with user_aborted reason', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      const result = await executors.resolve_aborted_tools!(instruction, state);

      expect(result.events).toContainEqual(
        expect.objectContaining({
          reason: 'user_aborted',
          reasonDetail: 'User aborted operation with pending tool calls',
          type: 'done',
        }),
      );
    });

    it('should publish stream events for abort process', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      await executors.resolve_aborted_tools!(instruction, state);

      // Should publish step_start event for tools_aborted phase
      expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
        'op-123',
        expect.objectContaining({
          data: expect.objectContaining({
            phase: 'tools_aborted',
          }),
          type: 'step_start',
        }),
      );

      // Should publish step_complete event
      expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
        'op-123',
        expect.objectContaining({
          data: expect.objectContaining({
            phase: 'execution_complete',
            reason: 'user_aborted',
          }),
          type: 'step_complete',
        }),
      );
    });

    it('should add tool messages to state.messages', async () => {
      const executors = createRuntimeExecutors(ctx);
      const state = createMockState({ messages: [] });

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      const result = await executors.resolve_aborted_tools!(instruction, state);

      expect(result.newState.messages).toHaveLength(2);
      expect(result.newState.messages[0]).toEqual({
        content: 'Tool execution was aborted by user.',
        role: 'tool',
        tool_call_id: 'tool-call-1',
      });
      expect(result.newState.messages[1]).toEqual({
        content: 'Tool execution was aborted by user.',
        role: 'tool',
        tool_call_id: 'tool-call-2',
      });
    });

    it('should continue processing remaining tools if one fails to create', async () => {
      // Mock: first call succeeds, second call fails
      mockMessageModel.create
        .mockResolvedValueOnce({ id: 'tool-msg-1' })
        .mockRejectedValueOnce(new Error('Database error'));

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          parentMessageId: 'assistant-msg-123',
          toolsCalling: [
            {
              apiName: 'search',
              arguments: '{}',
              id: 'tool-call-1',
              identifier: 'web-search',
              type: 'default' as const,
            },
            {
              apiName: 'crawl',
              arguments: '{}',
              id: 'tool-call-2',
              identifier: 'web-browsing',
              type: 'default' as const,
            },
          ],
        },
        type: 'resolve_aborted_tools' as const,
      };

      const result = await executors.resolve_aborted_tools!(instruction, state);

      // Should still complete and emit done event
      expect(result.newState.status).toBe('done');
      expect(result.events).toContainEqual(
        expect.objectContaining({
          type: 'done',
        }),
      );

      // Only the first tool message should be added to state
      expect(result.newState.messages).toHaveLength(1);
    });
  });

  // Regression: stream errors silently produce empty llm_result
  // Uses real consumeStreamUntilDone + createCallbacksTransformer to test the full stream pipeline.
  // Only the lowest-level chat() return is mocked to simulate provider error responses.
  describe('stream error detection in call_llm', () => {
    const createMockState = (overrides?: Partial<AgentState>): AgentState => ({
      cost: createMockCost(),
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 100,
      messages: [],
      metadata: {
        agentId: 'agent-123',
        threadId: 'thread-123',
        topicId: 'topic-123',
      },
      modelRuntimeConfig: {
        model: 'gpt-4',
        provider: 'openai',
      },
      operationId: 'op-123',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: createMockUsage(),
      ...overrides,
    });

    afterEach(() => {
      // Restore default mock for other tests
      vi.mocked(consumeStreamUntilDone).mockResolvedValue(undefined);
    });

    it('should retry and eventually throw when LLM stream contains error events from provider', async () => {
      vi.useFakeTimers();

      // Import real implementations directly from source (bypassing the @lobechat/model-runtime mock)
      const { consumeStreamUntilDone: realConsume } =
        await import('../../../../../packages/model-runtime/src/utils/consumeStream');
      const { createCallbacksTransformer } =
        await import('../../../../../packages/model-runtime/src/core/streams/protocol');

      // Use real consumeStreamUntilDone so the stream is actually consumed
      vi.mocked(consumeStreamUntilDone).mockImplementation(realConsume);

      const errorPayload = {
        body: { message: 'rate limit exceeded' },
        message: 'rate limit exceeded',
        type: 'ProviderBizError',
      };

      // Mock chat() at the lowest level: return a Response with SSE error stream
      // piped through the real createCallbacksTransformer (just like the OpenAI factory does)
      const mockChat = vi.fn().mockImplementation(async (_payload: any, options: any) => {
        const callbacks = options?.callback;
        const sseLines = ['event: error\n', `data: ${JSON.stringify(errorPayload)}\n\n`];
        const source = new ReadableStream<string>({
          start(controller) {
            for (const line of sseLines) controller.enqueue(line);
            controller.close();
          },
        });
        return new Response(source.pipeThrough(createCallbacksTransformer(callbacks)));
      });
      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();
      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      try {
        const resultPromise = executors.call_llm!(instruction, state);
        const rejectionExpectation = expect(resultPromise).rejects.toThrow(/LLM stream error/);

        await Promise.resolve();
        await vi.runAllTimersAsync();

        await rejectionExpectation;

        expect(mockChat).toHaveBeenCalledTimes(6);

        const retryEvents = mockStreamManager.publishStreamEvent.mock.calls.filter(
          ([, event]: [string, { type: string }]) => event.type === 'stream_retry',
        );

        expect(retryEvents).toHaveLength(5);

        // Error event should be published to stream manager after retries are exhausted
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            type: 'error',
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('should throw and not produce llm_result when modelRuntime.chat rejects', async () => {
      // When chat() throws (pre-stream error like auth failure), it SHOULD propagate
      const mockChat = vi.fn().mockRejectedValue(new Error('401 Unauthorized'));
      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();

      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await expect(executors.call_llm!(instruction, state)).rejects.toThrow('401 Unauthorized');

      // Error event should be published to stream
      expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
        'op-123',
        expect.objectContaining({
          type: 'error',
          data: expect.objectContaining({
            error: 'Model request failed',
            errorType: 401,
            status: 401,
            phase: 'llm_execution',
          }),
        }),
      );
    });

    it('should retry llm execution, emit stream_retry, and commit only the successful attempt', async () => {
      vi.useFakeTimers();

      const mockChat = vi
        .fn()
        .mockImplementationOnce(async (_payload: any, options: any) => {
          await options.callback.onGrounding?.({ query: 'draft' });
          throw new Error('network timeout');
        })
        .mockImplementationOnce(async (_payload: any, options: any) => {
          await options.callback.onText?.('final');
          await options.callback.onCompletion?.({
            usage: { totalInputTokens: 1, totalOutputTokens: 2, totalTokens: 3 },
          });
          return new Response('done');
        });

      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();
      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      try {
        const resultPromise = executors.call_llm!(instruction, state);

        await vi.runOnlyPendingTimersAsync();

        await resultPromise;

        expect(mockChat).toHaveBeenCalledTimes(2);
        expect(mockMessageModel.create).toHaveBeenCalledTimes(1);
        expect(mockMessageModel.update).toHaveBeenCalledWith(
          'msg-123',
          expect.objectContaining({ content: 'final' }),
        );
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            type: 'stream_retry',
            data: { attempt: 2, delayMs: 1000, maxAttempts: 6 },
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });

    // arckep (19.10.2026): прокси студии отвечает на нехватку денег HTTP 402; раньше call_llm повторял
    // такой запрос 6 раз с паузами (~30 с). Теперь — одна попытка, ошибка с прежним текстом уходит человеку.
    describe('нехватка баланса (402)', () => {
      const BALANCE_MESSAGE =
        'Недостаточно средств на балансе. Пополните баланс: https://arckep.ru/settings#balance';
      // форма, в которой её отдают openai-совместимые провайдеры и Anthropic: тело в error, статуса нет
      const balanceError = () => ({
        endpoint: 'https://api.arckep.ru',
        error: { code: 'billing_error', message: BALANCE_MESSAGE, type: 'insufficient_balance' },
        errorType: 'ProviderBizError',
        provider: 'openai',
      });

      const callLlm = (mockChat: ReturnType<typeof vi.fn>) => {
        vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
        const executors = createRuntimeExecutors(ctx);
        return executors.call_llm!(
          {
            payload: {
              messages: [{ content: 'Hello', role: 'user' }],
              model: 'gpt-4',
              parentMessageId: 'parent-msg-123',
              provider: 'openai',
              tools: [],
            },
            type: 'call_llm' as const,
          },
          createMockState(),
        );
      };

      const publishedTypes = () =>
        mockStreamManager.publishStreamEvent.mock.calls.map(
          ([, event]: [string, { type: string }]) => event.type,
        );

      it('одна попытка без повторов и пауз, ошибка уходит дальше тем же объектом', async () => {
        const error = balanceError();
        const mockChat = vi.fn().mockRejectedValue(error);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(callLlm(mockChat)).rejects.toBe(error);

        expect(mockChat).toHaveBeenCalledTimes(1);
        expect(publishedTypes()).not.toContain('stream_retry');
        errorSpy.mockRestore();
      });

      it('человеку уходит безопасный код нехватки баланса', async () => {
        const mockChat = vi.fn().mockRejectedValue(balanceError());
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(callLlm(mockChat)).rejects.toBeDefined();

        const errorEvent = mockStreamManager.publishStreamEvent.mock.calls.find(
          ([, event]: [string, { type: string }]) => event.type === 'error',
        )?.[1];
        expect(errorEvent.data).toMatchObject({
          code: 'studio_insufficient_balance',
          error: 'Insufficient balance',
          phase: 'llm_execution',
          status: 402,
        });
        errorSpy.mockRestore();
      });

      it('сам HTTP-статус 402 без текста тоже останавливает повторы', async () => {
        const mockChat = vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('402 Payment Required'), { status: 402 }));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(callLlm(mockChat)).rejects.toThrow('402 Payment Required');

        expect(mockChat).toHaveBeenCalledTimes(1);
        errorSpy.mockRestore();
      });

      it('402 в потоке (ошибка пришла событием после начала ответа) тоже не повторяется', async () => {
        const mockChat = vi.fn().mockImplementation(async (_payload: any, options: any) => {
          await options.callback.onError?.({
            message: BALANCE_MESSAGE,
            type: 'insufficient_balance',
          });
          return new Response('done');
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await expect(callLlm(mockChat)).rejects.toThrow(BALANCE_MESSAGE);

        expect(mockChat).toHaveBeenCalledTimes(1);
        expect(publishedTypes()).not.toContain('stream_retry');
        errorSpy.mockRestore();
      });
    });

    it('should not retry llm execution after operation is interrupted', async () => {
      const mockChat = vi.fn().mockRejectedValue(new Error('network timeout'));
      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
      const loadAgentState = vi.fn().mockResolvedValue({ status: 'interrupted' });

      const executors = createRuntimeExecutors({
        ...ctx,
        loadAgentState,
      });
      const state = createMockState();
      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      await expect(executors.call_llm!(instruction, state)).rejects.toThrow('network timeout');

      expect(mockChat).toHaveBeenCalledTimes(1);
      expect(loadAgentState).toHaveBeenCalledWith('op-123');
      expect(
        mockStreamManager.publishStreamEvent.mock.calls.some(
          ([, event]: [string, { type: string }]) => event.type === 'stream_retry',
        ),
      ).toBe(false);
    });

    it('should not retry llm execution if operation is interrupted during backoff', async () => {
      vi.useFakeTimers();

      const mockChat = vi.fn().mockRejectedValue(new Error('network timeout'));
      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);
      const loadAgentState = vi
        .fn()
        .mockResolvedValueOnce({ status: 'running' })
        .mockResolvedValueOnce({ status: 'interrupted' });

      const executors = createRuntimeExecutors({
        ...ctx,
        loadAgentState,
      });
      const state = createMockState();
      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      try {
        const resultPromise = executors.call_llm!(instruction, state);
        const rejectionExpectation = expect(resultPromise).rejects.toThrow('network timeout');

        await Promise.resolve();
        await vi.runOnlyPendingTimersAsync();

        await rejectionExpectation;

        expect(mockChat).toHaveBeenCalledTimes(1);
        expect(loadAgentState).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should apply exponential backoff across multiple llm retries', async () => {
      vi.useFakeTimers();

      const mockChat = vi
        .fn()
        .mockRejectedValueOnce(new Error('network timeout-1'))
        .mockRejectedValueOnce(new Error('network timeout-2'))
        .mockRejectedValueOnce(new Error('network timeout-3'))
        .mockImplementationOnce(async (_payload: any, options: any) => {
          await options.callback.onText?.('final');
          await options.callback.onCompletion?.({
            usage: { totalInputTokens: 1, totalOutputTokens: 2, totalTokens: 3 },
          });
          return new Response('done');
        });

      vi.mocked(initModelRuntimeFromDB).mockResolvedValue({ chat: mockChat } as any);

      const executors = createRuntimeExecutors(ctx);
      const state = createMockState();
      const instruction = {
        payload: {
          messages: [{ content: 'Hello', role: 'user' }],
          model: 'gpt-4',
          parentMessageId: 'parent-msg-123',
          provider: 'openai',
          tools: [],
        },
        type: 'call_llm' as const,
      };

      try {
        const resultPromise = executors.call_llm!(instruction, state);

        await vi.runOnlyPendingTimersAsync();
        await Promise.resolve();
        await vi.runOnlyPendingTimersAsync();
        await Promise.resolve();
        await vi.runOnlyPendingTimersAsync();

        const result = await resultPromise;

        expect(mockChat).toHaveBeenCalledTimes(4);
        expect(result.nextContext?.phase).toBe('llm_result');

        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            type: 'stream_retry',
            data: { attempt: 2, delayMs: 1000, maxAttempts: 6 },
          }),
        );
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            type: 'stream_retry',
            data: { attempt: 3, delayMs: 2000, maxAttempts: 6 },
          }),
        );
        expect(mockStreamManager.publishStreamEvent).toHaveBeenCalledWith(
          'op-123',
          expect.objectContaining({
            type: 'stream_retry',
            data: { attempt: 4, delayMs: 4000, maxAttempts: 6 },
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('resolveServerEnabledSearch (arckep: native search for server runs)', () => {
  it('is off when the agent search mode is off or builtin search is declined', async () => {
    expect(
      await resolveServerEnabledSearch(
        { chatConfig: { searchMode: 'off' } },
        'gemini-3.6-flash',
        'google',
      ),
    ).toBe(false);
    expect(
      await resolveServerEnabledSearch(
        { chatConfig: { useModelBuiltinSearch: false } },
        'gemini-3.6-flash',
        'google',
      ),
    ).toBe(false);
    expect(await resolveServerEnabledSearch(undefined, undefined, 'google')).toBe(false);
  });

  it('is on for every model of the five providers with native search, with or without a model card', async () => {
    // Models without a card in model-bank (our own *_MODEL_LIST entries) used to get no search.
    const cases: Array<[string, string]> = [
      ['anthropic', 'claude-opus-5'],
      ['anthropic', 'claude-fable-5'],
      ['google', 'gemini-3.1-flash-lite'],
      ['google', 'gemini-3.6-flash'],
      ['google', 'gemini-3.7-flash'],
      ['openai', 'gpt-5.6-luna'],
      ['openai', 'gpt-5.6-sol'],
      ['qwen', 'qwen3.7-flash'],
      ['xai', 'grok-4.3'],
      ['xai', 'grok-4.7'],
    ];
    for (const [provider, model] of cases) {
      expect(
        await resolveServerEnabledSearch(undefined, model, provider),
        `${provider}/${model}`,
      ).toBe(true);
      expect(
        await resolveServerEnabledSearch({ chatConfig: { searchMode: 'on' } }, model, provider),
        `${provider}/${model} (on)`,
      ).toBe(true);
    }
  });

  it('stays off for Gemini 4 models (preserves implicit prompt cache and routes to mcp-arckep-studio-web)', async () => {
    for (const model of [
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-argon',
      'gemini-4-future',
    ]) {
      expect(await resolveServerEnabledSearch(undefined, model, 'google'), `${model} default`).toBe(
        false,
      );
      expect(
        await resolveServerEnabledSearch({ chatConfig: { searchMode: 'on' } }, model, 'google'),
        `${model} on`,
      ).toBe(false);
      expect(
        await resolveServerEnabledSearch(
          { chatConfig: { searchMode: 'on', useModelBuiltinSearch: true } },
          model,
          'google',
        ),
        `${model} explicit builtin`,
      ).toBe(false);
      expect(
        await resolveServerEnabledSearch({ chatConfig: { searchMode: 'off' } }, model, 'google'),
        `${model} off`,
      ).toBe(false);
    }
  });

  it('stays off for OpenRouter (:online would search on every message and is not in the price)', async () => {
    for (const model of [
      'openrouter/auto',
      'z-ai/glm-5.3-flash',
      'moonshotai/kimi-k3',
      'z-ai/glm-4.5-air:free',
    ]) {
      expect(await resolveServerEnabledSearch({ chatConfig: {} }, model, 'openrouter'), model).toBe(
        false,
      );
      expect(
        await resolveServerEnabledSearch({ chatConfig: { searchMode: 'on' } }, model, 'openrouter'),
        `${model} (on)`,
      ).toBe(false);
    }
  });

  it('stays off for DeepSeek (no built-in search)', async () => {
    expect(await resolveServerEnabledSearch(undefined, 'deepseek-v4-flash', 'deepseek')).toBe(
      false,
    );
  });

  it('other providers follow the model card (abilities.search)', async () => {
    expect(await resolveServerEnabledSearch(undefined, 'searchy-model', 'test-provider')).toBe(
      true,
    );
    expect(await resolveServerEnabledSearch(undefined, 'no-tools-model', 'test-provider')).toBe(
      false,
    );
    expect(await resolveServerEnabledSearch(undefined, 'no-such-model', 'no-such-provider')).toBe(
      false,
    );
  });

  it('the off switches win over the provider list', async () => {
    expect(
      await resolveServerEnabledSearch(
        { chatConfig: { searchMode: 'off' } },
        'claude-opus-5',
        'anthropic',
      ),
    ).toBe(false);
    expect(
      await resolveServerEnabledSearch(
        { chatConfig: { useModelBuiltinSearch: false } },
        'grok-4.3',
        'xai',
      ),
    ).toBe(false);
  });
});
