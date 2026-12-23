// @vitest-environment node
import {
  type AgentState,
  DEFAULT_SECURITY_BLACKLIST,
  GeneralChatAgent,
} from '@lobechat/agent-runtime';
import { ArckepLayoutIdentifier, ArckepLayoutManifest } from '@lobechat/builtin-tool-arckep-layout';
import type { LobeToolManifest, OperationToolSet } from '@lobechat/context-engine';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { serverMessagesEngine } from '@/server/modules/Mecha/ContextEngineering';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { ToolExecutionService } from '@/server/services/toolExecution';
import { BuiltinToolsExecutor } from '@/server/services/toolExecution/builtin';

import { OpenAIStream } from '../../../../../packages/model-runtime/src/core/streams/openai/openai';
import { createRuntimeExecutors, type RuntimeExecutorContext } from '../RuntimeExecutors';
// Обезличено с реального отказа openrouter/free, #bug-281: форма обёртки и экранирование
// сохранены, содержимое документов заменено нейтральным.
import envelopes from './fixtures/writeArtifactArgsEnvelope.json';

const { saveHtml } = vi.hoisted(() => ({
  saveHtml: vi.fn(async (_html: string, _name: string) => ({
    address: '/chat/file/1',
    fileId: 'file-1',
  })),
}));

vi.mock('@/server/services/arckepLayout/deps', () => ({
  createLayoutDeps: () => ({
    artifactMessages: async () => [],
    recentRenderCount: async () => 0,
    saveHtml,
  }),
}));
vi.mock('@/server/modules/ModelRuntime', () => ({ initModelRuntimeFromDB: vi.fn() }));
vi.mock('@/server/modules/Mecha/ContextEngineering', () => ({ serverMessagesEngine: vi.fn() }));
vi.mock('@/server/modules/Mecha/ContextEngineering/toolResultImageUrl', () => ({
  createToolImageUrlResolver: vi.fn(() => vi.fn()),
}));
vi.mock('@/server/services/message', () => ({ MessageService: vi.fn() }));
vi.mock('@/server/services/file', () => ({ FileService: vi.fn() }));
vi.mock('@/server/services/market', () => ({ MarketService: vi.fn() }));
vi.mock('@/server/services/klavis', () => ({ KlavisService: vi.fn() }));
vi.mock('@/server/services/agentDocuments', () => ({
  AgentDocumentsService: vi.fn().mockImplementation(() => ({
    getAgentDocuments: vi.fn().mockResolvedValue([]),
  })),
}));

const TOOL_NAME = 'arckep-layout____writeArtifact____builtin';
const MODEL = { model: 'openrouter/free', provider: 'openrouter' };

const manifestMap = {
  [ArckepLayoutIdentifier]: ArckepLayoutManifest as unknown as LobeToolManifest,
};
const operationToolSet: OperationToolSet = {
  enabledToolIds: [ArckepLayoutIdentifier],
  manifestMap,
  sourceMap: { [ArckepLayoutIdentifier]: 'builtin' },
  tools: [],
};

const createState = (): AgentState => ({
  cost: {
    calculatedAt: new Date().toISOString(),
    currency: 'USD',
    llm: { byModel: [], currency: 'USD', total: 0 },
    tools: { byTool: [], currency: 'USD', total: 0 },
    total: 0,
  },
  createdAt: new Date().toISOString(),
  lastModified: new Date().toISOString(),
  maxSteps: 20,
  messages: [{ content: 'Create a document', role: 'user' }],
  metadata: { agentId: 'agent-1', topicId: 'topic-1' },
  modelRuntimeConfig: MODEL,
  operationId: 'op-envelope',
  operationToolSet,
  securityBlacklist: DEFAULT_SECURITY_BLACKLIST,
  status: 'running',
  stepCount: 0,
  toolManifestMap: manifestMap,
  usage: {
    humanInteraction: {
      approvalRequests: 0,
      promptRequests: 0,
      selectRequests: 0,
      totalWaitingTimeMs: 0,
    },
    llm: { apiCalls: 0, processingTimeMs: 0, tokens: { input: 0, output: 0, total: 0 } },
    tools: { byTool: [], totalCalls: 0, totalTimeMs: 0 },
  },
});

describe('RuntimeExecutors — tool arguments envelope (#bug-281)', () => {
  let ctx: RuntimeExecutorContext;
  let messageModel: any;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(serverMessagesEngine).mockImplementation(async (params) => {
      params.onSourceIds?.(params.messages.map((m) => m.id));
      return params.messages as any;
    });

    let seq = 0;
    messageModel = {
      addFiles: vi.fn(),
      create: vi.fn(async () => ({ id: `db-msg-${++seq}` })),
      query: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
    };
    ctx = {
      agentConfig: { plugins: [], systemRole: 'Helpful assistant' },
      loadAgentState: vi.fn(async () => null),
      messageModel,
      operationId: 'op-envelope',
      serverDB: {} as any,
      stepIndex: 0,
      streamManager: {
        publishStreamChunk: vi.fn(async () => 'chunk-1'),
        publishStreamEvent: vi.fn(async () => 'evt-1'),
      } as any,
      toolExecutionService: new ToolExecutionService({
        builtinToolsExecutor: new BuiltinToolsExecutor({} as any, 'user-1'),
        mcpService: {} as any,
      }),
      topicId: 'topic-1',
      userId: 'user-1',
    };
  });

  /** Runs `call_llm` on OpenRouter chat chunks, each item being one `delta.tool_calls`. */
  const callLLM = async (toolCallDeltas: object[][]) => {
    vi.mocked(initModelRuntimeFromDB).mockResolvedValueOnce({
      chat: async (_payload: unknown, options: any) => {
        const chunk = (delta: object, finish_reason: string | null = null) => ({
          choices: [{ delta, finish_reason, index: 0 }],
          id: 'gen-1',
          object: 'chat.completion.chunk',
        });
        const source = new ReadableStream({
          start(controller) {
            for (const tool_calls of toolCallDeltas) controller.enqueue(chunk({ tool_calls }));
            controller.enqueue(chunk({}, 'tool_calls'));
            controller.close();
          },
        });
        return new Response(OpenAIStream(source, { callbacks: options.callback }));
      },
    } as any);

    const executors = createRuntimeExecutors(ctx);
    const state = createState();
    const result = await executors.call_llm!(
      { payload: { messages: state.messages, tools: [], ...MODEL }, type: 'call_llm' } as any,
      state,
    );
    return { executors, result };
  };

  const persistedTools = () => messageModel.update.mock.calls.at(-1)[1].tools;
  const wireToolCalls = (state: AgentState) => state.messages.at(-1)!.tool_calls;
  const streamedArguments = (): string[] =>
    vi
      .mocked(ctx.streamManager.publishStreamChunk)
      .mock.calls.flatMap(([, , chunk]) =>
        chunk.chunkType === 'tools_calling'
          ? (chunk.toolsCalling ?? []).map((t) => t.arguments)
          : [],
      );

  it.each(envelopes)('saves a complete $name document on the first call', async (envelope) => {
    const inner: string = JSON.parse(envelope.arguments).arguments;
    // The first delta may end in the middle of the key, before we know it is an envelope.
    const pieces = [
      envelope.arguments.slice(0, 5),
      ...envelope.arguments.slice(5).match(/[\S\s]{1,500}/g)!,
    ];

    const { executors, result } = await callLLM(
      pieces.map((piece, i) => [
        i === 0
          ? { function: { arguments: piece, name: TOOL_NAME }, id: 'call_1', index: 0 }
          : { function: { arguments: piece }, index: 0 },
      ]),
    );

    // The permission check must see exactly what is executed.
    const audit = vi.fn(async () => false);
    const agent = new GeneralChatAgent({
      agentConfig: { maxSteps: 20 },
      globalInterventionAudits: [{ resolver: audit, type: 'spy' }],
      modelRuntimeConfig: MODEL,
      operationId: 'op-envelope',
      userId: 'user-1',
    });
    const instruction: any = [await agent.runner(result.nextContext!, result.newState)].flat()[0];
    expect(instruction.type).toBe('call_tool');
    await executors.call_tool!(instruction, result.newState);

    expect(saveHtml).toHaveBeenCalledTimes(1);
    expect(saveHtml.mock.calls[0][0]).toBe(JSON.parse(inner).content);

    expect(audit).toHaveBeenCalledWith(JSON.parse(inner), expect.anything());
    expect(persistedTools()).toMatchObject([{ arguments: inner }]);
    expect(wireToolCalls(result.newState)).toMatchObject([
      { function: { arguments: inner, name: TOOL_NAME } },
    ]);
    const toolMessage = messageModel.create.mock.calls
      .map(([message]: any) => message)
      .find((message: any) => message.role === 'tool');
    expect(toolMessage.plugin.arguments).toBe(inner);

    // Responses streams only append deltas. A prefix of the envelope cannot be retracted.
    const snapshots = streamedArguments();
    expect(snapshots.every((args) => inner.startsWith(args))).toBe(true);
    expect(snapshots.at(-1)).toBe(inner);
  });

  it.each([
    ['another field rules out an envelope', ',"title":"Example"}'],
    ['the stream stops before the closing brace', ' '],
  ])('flushes the original arguments when %s', async (_, tail) => {
    const prefix = '{"arguments":"{}"';
    await callLLM([
      [{ function: { arguments: prefix, name: TOOL_NAME }, id: 'call_1', index: 0 }],
      [{ function: { arguments: tail }, index: 0 }],
    ]);
    expect(streamedArguments().at(-1)).toBe(prefix + tail);
    expect(persistedTools()).toMatchObject([{ arguments: prefix + tail }]);
  });

  // openai.ts gives a parallel call without an id the id of the first one, and parseToolCalls
  // keeps both when they arrive in the first delta.
  it('keeps the arguments of another call that shares the id', async () => {
    const inner: string = JSON.parse(envelopes[0].arguments).arguments;
    const other = '{"identifier":"other","title":"Other","content":"<svg></svg>"}';

    const { result } = await callLLM([
      [
        {
          function: { arguments: envelopes[0].arguments, name: TOOL_NAME },
          id: 'call_1',
          index: 0,
        },
        { function: { arguments: other, name: TOOL_NAME }, index: 1 },
      ],
    ]);

    const calls = wireToolCalls(result.newState);
    expect(calls.map((call: any) => call.id)).toEqual(['call_1', 'call_1']);
    expect(calls.map((call: any) => call.function.arguments)).toEqual([inner, other]);
    expect(persistedTools().map((tool: any) => tool.arguments)).toEqual([inner, other]);
  });
});
