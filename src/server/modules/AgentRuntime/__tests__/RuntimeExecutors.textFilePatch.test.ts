// @vitest-environment node
import type { AgentState } from '@lobechat/agent-runtime';
import { AgentRuntime } from '@lobechat/agent-runtime';
import { TopicReferenceIdentifier } from '@lobechat/builtin-tool-topic-reference';
import { TEXT_FILE_TOOL } from '@lobechat/builtin-tools';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { getTestDB } from '@/database/core/getTestDB';
import { topics, users } from '@/database/schemas';
import { serverMessagesEngine } from '@/server/modules/Mecha/ContextEngineering';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';
import { parseTextFileReceipt, RECEIPT_PREFIX } from '@/server/services/textFiles/store';
import { ToolExecutionService } from '@/server/services/toolExecution';
import { BuiltinToolsExecutor } from '@/server/services/toolExecution/builtin';

import { buildDefaultAnthropicPayload } from '../../../../../packages/model-runtime/src/core/anthropicCompatibleFactory';
import { createRuntimeExecutors, type RuntimeExecutorContext } from '../RuntimeExecutors';

const { blobs } = vi.hoisted(() => ({ blobs: new Map<string, Buffer>() }));

vi.mock('@/server/modules/ModelRuntime', () => ({ initModelRuntimeFromDB: vi.fn() }));
vi.mock('@/server/modules/Mecha/ContextEngineering', () => ({ serverMessagesEngine: vi.fn() }));
vi.mock('@/server/services/message', () => ({ MessageService: class {} }));
vi.mock('@/server/services/file', () => ({
  FileService: class {
    getFileByteArray = async (key: string) => blobs.get(key);
    uploadBuffer = async (key: string, data: Buffer) => {
      blobs.set(key, data);
      return { key };
    };
  },
}));
vi.mock('@/envs/file', () => ({ fileEnv: { NEXT_PUBLIC_S3_FILE_PATH: 'files' } }));
vi.mock('@/server/services/agentDocuments', () => ({ AgentDocumentsService: vi.fn() }));
vi.mock('../arckepSearch', () => ({ resolveServerEnabledSearch: vi.fn(async () => false) }));
vi.mock('../serverModelParams', () => ({ resolveServerModelParams: vi.fn(async () => ({})) }));
vi.mock('../llmTrace', () => ({
  createEngineTraceCallbacks: vi.fn(),
  withEngineTrace: (_trace: unknown, callbacks: unknown) => callbacks,
}));

const CANONICAL_RECEIPT =
  RECEIPT_PREFIX +
  JSON.stringify({
    documentId: '11111111-1111-5111-a111-111111111111',
    fileId: '22222222-2222-5222-a222-222222222222',
    fileName: 'Module1.bas',
    part: 2,
    status: 'ready',
  });

const FULL_PATCH_OUTPUT =
  CANONICAL_RECEIPT +
  '\nPatch applied: 1 edit, lines 10 -> 11 (+1 / -0), encoding utf-8 -> utf-8, lineEnding CRLF.\n@@ -1,2 +1,3 @@\n+Dim x As Long';

const manifest = (identifier: string, apiName: string) =>
  ({
    api: [{ description: 'desc', name: apiName, parameters: { properties: {}, type: 'object' } }],
    identifier,
    meta: { title: identifier },
    type: 'builtin',
  }) as any;

// Sizes of a real turn (22.12.2026): result chars of every page read, then the saved patch.
const PAGES_BEFORE_SAVE = [14_324, 3926, 2660, 24_466, 24_324, 20_204, 20_192, 20_564];
const PAGES_AFTER_SAVE = [22_902, 9270, 12_967, 11_264, 10_006, 11_653, 12_047];
const READ_ARGUMENT_CHARS = 143;
const PATCH = { argumentChars: 866, resultChars: 1177 };

const makeRuntimeCtx = (executeTool: ReturnType<typeof vi.fn>) => {
  const create = vi.fn(async () => ({ id: 'tool_msg_1' }));
  const publishStreamEvent = vi.fn();
  const ctx = {
    messageModel: {
      addFiles: vi.fn(),
      create,
      query: vi.fn(async () => []),
      update: vi.fn(),
    },
    operationId: 'op_patch_exec',
    serverDB: {},
    stepIndex: 1,
    streamManager: {
      publishStreamChunk: vi.fn(),
      publishStreamEvent,
    },
    toolExecutionService: { executeTool },
    topicId: 'topic_1',
    userId: 'user_1',
  } as unknown as RuntimeExecutorContext;

  return { create, ctx, publishStreamEvent };
};

describe('RuntimeExecutors arckep-text-file/patchFile & co-activation', () => {
  it('strips diff tail in DB messages and tool_end events while keeping full diff in newState.messages for LLM (call_tool & call_tools_batch)', async () => {
    const patchResult = {
      content: FULL_PATCH_OUTPUT,
      executionTime: 12,
      state: {
        documentId: '11111111-1111-5111-a111-111111111111',
        part: 2,
        status: 'ready',
      },
      success: true,
    };

    const toolCall = {
      apiName: 'patchFile',
      arguments: JSON.stringify({
        documentId: '11111111-1111-5111-a111-111111111111',
        edits: [{ newText: 'Dim x As Long', oldText: 'Dim y As Long' }],
      }),
      id: 'tc_patch_1',
      identifier: TEXT_FILE_TOOL,
      type: 'builtin' as const,
    };

    const baseState = () => {
      const s = AgentRuntime.createInitialState({
        messages: [
          { content: 'Patch file', id: 'user_req_1', role: 'user' },
          {
            content: '',
            role: 'assistant',
            tool_calls: [
              {
                function: {
                  arguments: toolCall.arguments,
                  name: 'arckep-text-file____patchFile____builtin',
                },
                id: toolCall.id,
                type: 'function',
              },
            ],
          },
        ] as any,
        metadata: {
          agentId: 'agent_1',
          studioTextFileEnabled: true,
          studioTextFileRequestId: 'user_req_1',
          topicId: 'topic_1',
        },
        operationId: 'op_patch_exec',
      });
      s.operationToolSet = {
        enabledToolIds: [TEXT_FILE_TOOL],
        manifestMap: { [TEXT_FILE_TOOL]: manifest(TEXT_FILE_TOOL, 'patchFile') },
        sourceMap: {},
        tools: [],
      };
      return s;
    };

    // 1. call_tool
    {
      const executeTool = vi.fn(async () => patchResult);
      const { create, ctx, publishStreamEvent } = makeRuntimeCtx(executeTool);
      const executors = createRuntimeExecutors(ctx);
      const { newState } = await executors.call_tool!(
        {
          payload: { parentMessageId: 'asst_1', toolCalling: toolCall },
          type: 'call_tool',
        } as any,
        baseState(),
      );

      // DB receives canonical 2-line receipt + masked arguments '{}'
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          content: CANONICAL_RECEIPT,
          plugin: expect.objectContaining({ arguments: '{}', identifier: TEXT_FILE_TOOL }),
        }),
      );
      // SSE tool_end receives canonical 2-line receipt
      const toolEndCall = publishStreamEvent.mock.calls.find((c) => c[1]?.type === 'tool_end');
      expect(toolEndCall?.[1].data.result.content).toBe(CANONICAL_RECEIPT);
      // LLM in-memory state keeps the full diff tail and, on a short turn, the edits as they were sent
      const toolMsg = newState.messages.find((m: any) => m.role === 'tool');
      expect(toolMsg?.content).toBe(FULL_PATCH_OUTPUT);
      const asstMsg = newState.messages.find((m: any) => m.role === 'assistant');
      expect(asstMsg.tool_calls[0].function.arguments).toBe(toolCall.arguments);
    }

    // 2. call_tools_batch
    {
      const executeTool = vi.fn(async () => patchResult);
      const { create, ctx, publishStreamEvent } = makeRuntimeCtx(executeTool);
      const executors = createRuntimeExecutors(ctx);
      const { newState } = await executors.call_tools_batch!(
        {
          payload: { parentMessageId: 'asst_1', toolsCalling: [toolCall] },
          type: 'call_tools_batch',
        } as any,
        baseState(),
      );

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          content: CANONICAL_RECEIPT,
          plugin: expect.objectContaining({ arguments: '{}', identifier: TEXT_FILE_TOOL }),
        }),
      );
      const toolEndCall = publishStreamEvent.mock.calls.find((c) => c[1]?.type === 'tool_end');
      expect(toolEndCall?.[1].data.result.content).toBe(CANONICAL_RECEIPT);
      const toolMsg = newState.messages.find((m: any) => m.role === 'tool');
      expect(toolMsg?.content).toBe(FULL_PATCH_OUTPUT);
    }
  });

  it('co-activates lobe-topic-reference when arckep-text-file is discovered in call_tool', async () => {
    const executeTool = vi.fn(async () => ({
      content: 'Activated arckep-text-file',
      executionTime: 5,
      state: {
        activatedTools: [{ identifier: TEXT_FILE_TOOL, name: 'Текстовый файл' }],
      },
      success: true,
    }));
    const { ctx } = makeRuntimeCtx(executeTool);
    const executors = createRuntimeExecutors(ctx);

    const state = AgentRuntime.createInitialState({
      messages: [{ content: 'Edit file', role: 'user' }] as any,
      metadata: { agentId: 'agent_1', studioTextFileEnabled: true, topicId: 'topic_1' },
      operationId: 'op_patch_exec',
    });
    state.operationToolSet = {
      enabledToolIds: ['lobe-activator'],
      manifestMap: {
        [TEXT_FILE_TOOL]: manifest(TEXT_FILE_TOOL, 'patchFile'),
        [TopicReferenceIdentifier]: manifest(TopicReferenceIdentifier, 'getTopicContext'),
      },
      sourceMap: {},
      tools: [],
    };

    const { newState } = await executors.call_tool!(
      {
        payload: {
          parentMessageId: 'asst_1',
          toolCalling: {
            apiName: 'activateTools',
            arguments: JSON.stringify({ identifiers: [TEXT_FILE_TOOL] }),
            id: 'tc_act_1',
            identifier: 'lobe-activator',
            type: 'builtin',
          },
        },
        type: 'call_tool',
      } as any,
      state,
    );

    expect((newState.activatedStepTools ?? []).map((t) => t.id)).toEqual([
      TEXT_FILE_TOOL,
      TopicReferenceIdentifier,
    ]);
  });

  it('preserves deterministic toolsToExecute order in call_tools_batch even when earlier tools finish later', async () => {
    const slowPageContent =
      JSON.stringify({ endLine: 250, nextStartLine: 251, startLine: 1, totalLines: 500 }) +
      '\n' +
      'A'.repeat(5000);
    const fastPageContent =
      JSON.stringify({ endLine: 500, nextStartLine: null, startLine: 251, totalLines: 500 }) +
      '\n' +
      'B'.repeat(5000);

    const callSlow = {
      apiName: 'getTopicContext',
      arguments: JSON.stringify({ fileId: 'f1', mode: 'code_artifacts', startLine: 1 }),
      id: 'tc_page_1',
      identifier: TopicReferenceIdentifier,
      type: 'builtin' as const,
    };
    const callFast = {
      apiName: 'getTopicContext',
      arguments: JSON.stringify({ fileId: 'f1', mode: 'code_artifacts', startLine: 251 }),
      id: 'tc_page_2',
      identifier: TopicReferenceIdentifier,
      type: 'builtin' as const,
    };

    const executeTool = vi.fn(async (payload: any) => {
      if (payload.id === 'tc_page_1') {
        await new Promise((resolve) => setTimeout(resolve, 35));
        return { content: slowPageContent, executionTime: 35, state: undefined, success: true };
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { content: fastPageContent, executionTime: 1, state: undefined, success: true };
    });

    let msgSeq = 0;
    const { ctx } = makeRuntimeCtx(executeTool);
    ctx.messageModel.create = vi.fn(async (input: any) => ({
      id: `msg_${input.tool_call_id}_${++msgSeq}`,
    })) as any;

    const state = AgentRuntime.createInitialState({
      messages: [
        { content: 'Read and continue', id: 'user_req_order', role: 'user' },
        {
          content: '',
          role: 'assistant',
          tool_calls: [
            {
              function: {
                arguments: callSlow.arguments,
                name: 'lobe-topic-reference____getTopicContext____builtin',
              },
              id: callSlow.id,
              type: 'function',
            },
            {
              function: {
                arguments: callFast.arguments,
                name: 'lobe-topic-reference____getTopicContext____builtin',
              },
              id: callFast.id,
              type: 'function',
            },
          ],
        },
      ] as any,
      metadata: {
        agentId: 'agent_1',
        studioTextFileCheckpoint: {
          documentId: '11111111-1111-5111-a111-111111111111',
          part: 1,
          status: 'ready',
        },
        studioTextFileEnabled: true,
        studioTextFileRequestId: 'user_req_order',
        topicId: 'topic_1',
      },
      operationId: 'op_patch_order',
    });
    state.operationToolSet = {
      enabledToolIds: [TopicReferenceIdentifier],
      manifestMap: {
        [TopicReferenceIdentifier]: manifest(TopicReferenceIdentifier, 'getTopicContext'),
      },
      sourceMap: {},
      tools: [],
    };

    const executors = createRuntimeExecutors(ctx);
    const { newState, nextContext } = await executors.call_tools_batch!(
      {
        payload: { parentMessageId: 'asst_1', toolsCalling: [callSlow, callFast] },
        type: 'call_tools_batch',
      } as any,
      state,
    );

    const batchToolResults = (nextContext?.payload as any)?.toolResults ?? [];
    expect(batchToolResults.map((r: any) => r.toolCallId)).toEqual(['tc_page_1', 'tc_page_2']);
    // lastToolMessageId follows toolsToExecute order (tc_page_2), not settlement order
    expect((nextContext?.payload as any)?.parentMessageId).toMatch(/^msg_tc_page_2_/);
    // No save in this batch, so both pages stay in full
    const toolMessages = newState.messages.filter((m: any) => m.role === 'tool');
    expect(toolMessages.map((m: any) => m.tool_call_id)).toEqual(['tc_page_1', 'tc_page_2']);
    expect(toolMessages[0].content).toBe(slowPageContent);
    expect(toolMessages[1].content).toBe(fastPageContent);
  });

  it('restores in-memory patchFile edits[] arguments after DB reload in call_tools_batch when patchFile fails before any checkpoint', async () => {
    const patchArgs = JSON.stringify({
      edits: [
        { newText: '    x = 10', oldText: '    x = 1' },
        { newText: '    y = 20', oldText: '    MISSING_LINE' },
      ],
      sourceFileId: 'f_src_1',
    });
    const readCall = {
      apiName: 'getTopicContext',
      arguments: JSON.stringify({ fileId: 'f_src_1', mode: 'code_artifacts', startLine: 1 }),
      id: 'tc_read_1',
      identifier: TopicReferenceIdentifier,
      type: 'builtin' as const,
    };
    const failedPatchCall = {
      apiName: 'patchFile',
      arguments: patchArgs,
      id: 'tc_patch_fail_1',
      identifier: TEXT_FILE_TOOL,
      type: 'builtin' as const,
    };

    const patchErrorContent =
      'ARCKEP_TEXT_FILE_ERROR_V1\n' +
      JSON.stringify({
        diagnostics: [
          { index: 0, level: 'exact', message: 'Matched L2..2 (exact).', ok: true },
          { code: 'not_found', index: 1, message: 'oldText was not found in the file.', ok: false },
        ],
        message: 'Atomic patch rejected (1/2 failed, 0 changes saved)',
        reason: 'patch_failed',
      });

    const executeTool = vi.fn(async (payload: any) => {
      if (payload.id === 'tc_read_1') {
        return { content: 'page body', executionTime: 4, state: undefined, success: true };
      }
      return {
        content: patchErrorContent,
        error: { code: 'INVALID_ARGUMENT', message: 'patch_failed' },
        executionTime: 6,
        state: undefined,
        success: false,
      };
    });

    const { create, ctx } = makeRuntimeCtx(executeTool);
    // Simulate Postgres rows where call_llm & call_tools_batch persisted '{}' for arckep-text-file
    ctx.messageModel.query = vi.fn(async () => [
      {
        content: 'Fix file',
        createdAt: 1000,
        id: 'user_req_fail',
        role: 'user',
        updatedAt: 1000,
      },
      {
        content: '',
        createdAt: 1001,
        id: 'asst_fail_1',
        parentId: 'user_req_fail',
        role: 'assistant',
        tools: [{ ...readCall }, { ...failedPatchCall, arguments: '{}' }],
        updatedAt: 1001,
      },
      {
        content: 'page body',
        createdAt: 1002,
        id: 'tool_msg_read',
        parentId: 'asst_fail_1',
        plugin: { ...readCall },
        role: 'tool',
        tool_call_id: readCall.id,
        updatedAt: 1002,
      },
      {
        content: patchErrorContent,
        createdAt: 1003,
        id: 'tool_msg_patch',
        parentId: 'asst_fail_1',
        plugin: { ...failedPatchCall, arguments: '{}' },
        role: 'tool',
        tool_call_id: failedPatchCall.id,
        updatedAt: 1003,
      },
    ]) as any;

    const state = AgentRuntime.createInitialState({
      messages: [
        { content: 'Fix file', id: 'user_req_fail', role: 'user' },
        {
          content: '',
          role: 'assistant',
          tool_calls: [
            {
              function: {
                arguments: readCall.arguments,
                name: 'lobe-topic-reference____getTopicContext____builtin',
              },
              id: readCall.id,
              type: 'function',
            },
            {
              function: {
                arguments: patchArgs,
                name: 'arckep-text-file____patchFile____builtin',
              },
              id: failedPatchCall.id,
              type: 'function',
            },
          ],
        },
      ] as any,
      metadata: {
        agentId: 'agent_1',
        studioTextFileEnabled: true,
        studioTextFileRequestId: 'user_req_fail',
        topicId: 'topic_1',
      },
      operationId: 'op_patch_fail',
    });
    state.operationToolSet = {
      enabledToolIds: [TEXT_FILE_TOOL, TopicReferenceIdentifier],
      manifestMap: {
        [TEXT_FILE_TOOL]: manifest(TEXT_FILE_TOOL, 'patchFile'),
        [TopicReferenceIdentifier]: manifest(TopicReferenceIdentifier, 'getTopicContext'),
      },
      sourceMap: {},
      tools: [],
    };

    const executors = createRuntimeExecutors(ctx);
    const { newState } = await executors.call_tools_batch!(
      {
        payload: { parentMessageId: 'asst_fail_1', toolsCalling: [readCall, failedPatchCall] },
        type: 'call_tools_batch',
      } as any,
      state,
    );

    // Postgres still received masked '{}' arguments
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        plugin: expect.objectContaining({ arguments: '{}', id: failedPatchCall.id }),
        tool_call_id: failedPatchCall.id,
      }),
    );

    // But in-memory newState.messages restored the original edits[] for the next LLM retry step!
    const allToolsInState: any[] = [];
    for (const msg of newState.messages as any[]) {
      if (Array.isArray(msg.tools)) allToolsInState.push(...msg.tools);
      if (Array.isArray(msg.children)) {
        for (const child of msg.children) {
          if (Array.isArray(child?.tools)) allToolsInState.push(...child.tools);
        }
      }
    }
    const restoredPatchTool = allToolsInState.find((t) => t.id === failedPatchCall.id);
    expect(restoredPatchTool).toBeDefined();
    expect(restoredPatchTool.arguments).toBe(patchArgs);
    expect(JSON.parse(restoredPatchTool.arguments).edits).toHaveLength(2);
  });

  // Provider caches reuse only an identical request start, so every request must begin with the previous one.
  it.each([
    { executor: 'call_tool', rewritesExpected: 0, model: 'claude-opus-5-5', promptChars: 400 },
    {
      executor: 'call_tools_batch',
      rewritesExpected: 0,
      model: 'claude-opus-5-5',
      promptChars: 400,
    },
    // The prompt alone is above the 92K limit of this model on every step.
    { executor: 'call_tool', rewritesExpected: 1, model: 'claude-haiku-5-5', promptChars: 500_000 },
  ] as const)(
    'keeps the sent request start after a file save: $executor, $model, prompt $promptChars',
    async ({ executor, rewritesExpected, model, promptChars }) => {
      const engine = await vi.importActual<any>('@/server/modules/Mecha/ContextEngineering');
      vi.mocked(serverMessagesEngine).mockImplementation(engine.serverMessagesEngine);

      let seq = 0;
      const makeStep = (resultChars: number, saved = false) => {
        const id = `tc_${++seq}`;
        const argument = 'a'.repeat(saved ? PATCH.argumentChars : READ_ARGUMENT_CHARS);
        const head = saved ? CANONICAL_RECEIPT : JSON.stringify({ startLine: seq });
        return {
          call: {
            apiName: saved ? 'patchFile' : 'getTopicContext',
            arguments: JSON.stringify(saved ? { edits: argument } : { query: argument }),
            id,
            identifier: saved ? TEXT_FILE_TOOL : TopicReferenceIdentifier,
            type: 'builtin' as const,
          },
          result: {
            content: `${head}\n`.padEnd(resultChars, `${id} `),
            executionTime: 1,
            state: saved ? { documentId: 'doc', part: 2, status: 'ready' } : undefined,
            success: true,
          },
        };
      };
      type Step = ReturnType<typeof makeStep>;

      const results = new Map<string, Step['result']>();
      const { ctx } = makeRuntimeCtx(vi.fn(async (call: any) => results.get(call.id)));
      ctx.agentConfig = { chatConfig: {}, plugins: [], systemRole: 'Agent' } as any;
      const executors = createRuntimeExecutors(ctx);
      let state = AgentRuntime.createInitialState({
        messages: [{ content: 'q'.repeat(promptChars), id: 'request', role: 'user' }] as any,
        metadata: {
          agentId: 'agent_1',
          studioTextFileEnabled: true,
          studioTextFileRequestId: 'request',
          topicId: 'topic_1',
        },
        modelRuntimeConfig: { model, provider: 'anthropic' },
        operationId: 'op_cache',
      });

      // Real call_llm up to the provider call, then the real Anthropic body without moving cache marks.
      const sentRequest = async (): Promise<string[]> => {
        const chatPayload = await new Promise<any>((resolve, reject) => {
          vi.mocked(initModelRuntimeFromDB).mockResolvedValue({
            chat: (payload: any) => {
              resolve(payload);
              return new Promise(() => {});
            },
          } as any);
          const payload = {
            messages: state.messages,
            model,
            parentMessageId: 'p',
            provider: 'anthropic',
          };
          Promise.resolve(executors.call_llm!({ payload, type: 'call_llm' } as any, state)).catch(
            reject,
          );
        });
        const body: any = await buildDefaultAnthropicPayload(
          chatPayload,
          undefined,
          undefined,
          true,
        );
        return [body.tools, body.system, ...body.messages].map((part) =>
          JSON.stringify(part, (key, value) => (key === 'cache_control' ? undefined : value)),
        );
      };

      const runStep = async (steps: Step[], type: 'call_tool' | 'call_tools_batch') => {
        for (const { call, result } of steps) results.set(call.id, result);
        const tool_calls = steps.map(({ call }) => ({
          function: {
            arguments: call.arguments,
            name: `${call.identifier}____${call.apiName}____builtin`,
          },
          id: call.id,
          type: 'function',
        }));
        state.messages.push({ content: '', role: 'assistant', tool_calls } as any);
        const calls = steps.map(({ call }) => call);
        const payload =
          type === 'call_tool'
            ? { parentMessageId: 'a', toolCalling: calls[0] }
            : { parentMessageId: 'a', toolsCalling: calls };
        ({ newState: state } = await executors[type]!({ payload, type } as any, state));
      };

      for (const chars of PAGES_BEFORE_SAVE) await runStep([makeStep(chars)], 'call_tool');
      const size = executor === 'call_tool' ? 1 : 2;
      const rest = [makeStep(PATCH.resultChars, true)].concat(
        PAGES_AFTER_SAVE.map((chars) => makeStep(chars)),
      );
      let previous = await sentRequest();
      let rewrites = 0;
      while (rest.length > 0) {
        await runStep(rest.splice(0, size), executor);
        const current = await sentRequest();
        if (previous.some((part, index) => part !== current[index])) rewrites++;
        previous = current;
      }

      expect(state.metadata?.studioTextFileCheckpoint).toBeDefined();
      expect(rewrites).toBe(rewritesExpected);
    },
  );
});

describe('RuntimeExecutors arckep-text-file/writePart parts of one answer (#bug-332)', () => {
  const userId = 'user_1';
  const topicId = 'topic_1';
  let serverDB: Awaited<ReturnType<typeof getTestDB>>;

  beforeAll(async () => {
    serverDB = await getTestDB();
    await serverDB.insert(users).values({ id: userId });
    await serverDB.insert(topics).values({ id: topicId, userId });
  });

  // Taken from the refused calls of a real turn: call order, fields, types and sizes. The text is synthetic.
  const REAL_PARTS = [
    { bytes: 5636, chars: 3388, final: false },
    { bytes: 7046, chars: 3956, final: false },
    { bytes: 645, chars: 397, final: true },
  ].map(({ bytes, chars, final }, index) => ({
    final,
    part: index + 1,
    text: 'я'.repeat(bytes - chars) + 'x'.repeat(2 * chars - bytes),
  }));

  const writePart = (args: object, id: string) => ({
    apiName: 'writePart',
    arguments: JSON.stringify(args),
    id,
    identifier: TEXT_FILE_TOOL,
    type: 'builtin' as const,
  });

  const makeState = (operationId: string) => {
    const state = AgentRuntime.createInitialState({
      messages: [{ content: 'Write a file', id: 'request', role: 'user' }] as any,
      metadata: {
        agentId: 'agent_1',
        studioTextFileEnabled: true,
        studioTextFileRequestId: 'request',
        topicId,
      },
      operationId,
    });
    state.operationToolSet = {
      enabledToolIds: [TEXT_FILE_TOOL],
      manifestMap: { [TEXT_FILE_TOOL]: manifest(TEXT_FILE_TOOL, 'writePart') },
      sourceMap: {},
      tools: [],
    };
    return state;
  };

  const runAnswer = async (
    ctx: RuntimeExecutorContext,
    state: AgentState,
    toolsCalling: { id: string }[],
  ) => {
    const payload = { parentMessageId: 'assistant', toolsCalling };
    const { newState, nextContext } = await createRuntimeExecutors(ctx).call_tools_batch!(
      { payload, type: 'call_tools_batch' } as any,
      state,
    );
    const results = (nextContext?.payload as any)?.toolResults as any[] | undefined;
    return { newState, results };
  };

  /** The real tool path with the test database and files kept in memory. */
  const makeRealCtx = (operationId: string) => {
    const { ctx } = makeRuntimeCtx(vi.fn());
    return Object.assign(ctx, {
      operationId,
      serverDB,
      toolExecutionService: new ToolExecutionService({
        builtinToolsExecutor: new BuiltinToolsExecutor(serverDB, userId),
        mcpService: {} as any,
      }),
    });
  };

  it.each([
    // The server issues documentId in the result of part 1, so this answer could not contain it.
    { alreadySaved: 0, answer: 'the whole file without documentId' },
    { alreadySaved: 1, answer: 'the remaining parts with the issued documentId' },
  ])('saves every part of a real answer: $answer', async ({ alreadySaved }) => {
    const operationId = `op_parts_${alreadySaved}`;
    const ctx = makeRealCtx(operationId);
    const fileName = 'file.txt';
    const calls = (parts: typeof REAL_PARTS, documentId?: string) =>
      parts.map((part) => writePart({ documentId, fileName, ...part }, `call_${part.part}`));

    let state = makeState(operationId);
    let documentId: string | undefined;
    if (alreadySaved) {
      ({ newState: state } = await runAnswer(ctx, state, calls(REAL_PARTS.slice(0, alreadySaved))));
      documentId = state.metadata?.studioTextFileCheckpoint.documentId;
    }
    const { newState, results } = await runAnswer(
      ctx,
      state,
      calls(REAL_PARTS.slice(alreadySaved), documentId),
    );

    const outcomes = results!.map(
      ({ data }) => data.state?.status ?? JSON.parse(data.content.split('\n')[1]).reason,
    );
    expect(outcomes).toEqual(['draft', 'draft', 'ready'].slice(alreadySaved));
    expect(newState.metadata?.studioTextFileCheckpoint).toMatchObject({ part: 3, status: 'ready' });

    const { fileId } = parseTextFileReceipt(results!.at(-1).data.content)!;
    const saved = blobs.get(`files/${userId}/code-artifacts/${topicId}/${fileId}/source.txt`);
    expect(saved?.toString('utf8')).toBe(REAL_PARTS.map(({ text }) => text).join(''));
  });

  it('explains the gap to the model and the log when storage fails on a middle part', async () => {
    const operationId = 'op_parts_storage';
    const fileName = 'private-name.txt';
    const setBlob = vi.spyOn(blobs, 'set');
    setBlob.mockImplementationOnce((key, data) => Map.prototype.set.call(blobs, key, data) as any);
    setBlob.mockImplementationOnce(() => {
      throw new Error('storage is down');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { newState, results } = await runAnswer(
      makeRealCtx(operationId),
      makeState(operationId),
      REAL_PARTS.map((part) => writePart({ fileName, ...part }, `call_${part.part}`)),
    );
    const logged = JSON.stringify(warn.mock.calls);
    vi.restoreAllMocks();

    const { documentId } = newState.metadata?.studioTextFileCheckpoint ?? {};
    expect(results!.map(({ isSuccess }) => isSuccess)).toEqual([true, false, false]);
    expect(results![1].data.content).toContain('storage_error');
    const refusal = JSON.parse(results![2].data.content.split('\n')[1]);
    expect(refusal.reason).toBe('not_found');
    expect(refusal.message).toContain(`documentId="${documentId}" is 1. Send part 2 next`);
    expect(logged).toContain(JSON.stringify(refusal.message).slice(1, -1));
    expect(logged).not.toContain(fileName);
  });

  it('tells the model and the log what is wrong in a patch without edits (#bug-364)', async () => {
    const operationId = 'op_patch_refused';
    const ctx = makeRealCtx(operationId);
    const fileName = 'private-name.txt';
    const patchFile = (args: object, id: string) => ({
      ...writePart(args, id),
      apiName: 'patchFile',
    });

    const written = await runAnswer(ctx, makeState(operationId), [
      writePart({ fileName, final: true, part: 1, text: 'private old' }, 'call_write'),
    ]);
    const { documentId } = written.newState.metadata!.studioTextFileCheckpoint;

    // Fields, types and count of a really refused call.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refused = await runAnswer(ctx, written.newState, [
      patchFile({ _appliedEditsCount: 19, documentId, final: false }, 'call_refused'),
    ]);
    const logged = warn.mock.calls;
    vi.restoreAllMocks();

    const refusal = JSON.parse(refused.results![0].data.content.split('\n')[1]);
    expect(refusal.reason).toBe('invalid_patch');
    expect(refusal.message).toMatch(
      /^Nothing was saved\..* edits must list .* remove unknown fields _appliedEditsCount\.$/,
    );
    expect(logged).toEqual([
      ['[text-file]', expect.objectContaining({ ...refusal, stage: 'patch_failed' })],
    ]);
    expect(JSON.stringify(logged)).not.toContain('private');

    const edits = [{ newText: 'private new', oldText: 'private old' }];
    const { results } = await runAnswer(ctx, refused.newState, [
      patchFile({ documentId, edits, final: false }, 'call_fixed'),
    ]);
    const receipt = parseTextFileReceipt(results![0].data.content)!;
    expect(receipt).toMatchObject({ documentId, part: 2, status: 'draft' });
    const saved = blobs.get(
      `files/${userId}/code-artifacts/${topicId}/${receipt.fileId}/source.txt`,
    );
    expect(saved?.toString('utf8')).toBe('private new');
  });

  it('does not retry a refused part whose message contains a 5xx part number', async () => {
    const operationId = 'op_parts_no_retry';
    const ctx = makeRealCtx(operationId);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await runAnswer(ctx, makeState(operationId), [
      writePart({ fileName: 'file.txt', ...REAL_PARTS[0] }, 'call_1'),
      writePart({ fileName: 'file.txt', final: true, part: 501, text: 'tail' }, 'call_501'),
    ]);
    const warnings = warn.mock.calls.length;
    const ends = (ctx.streamManager.publishStreamEvent as ReturnType<typeof vi.fn>).mock.calls
      .map(([, event]) => event)
      .filter((event) => event.type === 'tool_end');
    vi.restoreAllMocks();

    expect(warnings).toBe(1);
    expect(ends.map(({ data }) => data.attempts)).toEqual([1, 1]);
    expect(ends[1].data.result.content).toContain('part 500 is not saved yet');
  });

  /** Tool calls that finish only on demand, to see what has started by then. */
  const makeGatedTools = () => {
    const started: string[] = [];
    const finish = new Map<string, (error?: Error) => void>();
    const executeTool = vi.fn(
      ({ id }: { id: string }) =>
        new Promise((resolve, reject) => {
          started.push(id);
          finish.set(id, (error) =>
            error ? reject(error) : resolve({ content: id, executionTime: 1, success: true }),
          );
        }),
    );
    return { executeTool, finish, started };
  };
  const read = {
    apiName: 'getTopicContext',
    arguments: '{}',
    id: 'read',
    identifier: TopicReferenceIdentifier,
    type: 'builtin' as const,
  };

  it('queues only file parts, goes on after a failed part and keeps the order of results', async () => {
    const { executeTool, finish, started } = makeGatedTools();
    const { ctx } = makeRuntimeCtx(executeTool);
    const answer = runAnswer(ctx, makeState('op_queue'), [
      writePart({}, 'part_1'),
      writePart({}, 'part_2'),
      read,
      writePart({}, 'part_3'),
    ]);

    await vi.waitFor(() => expect(started.toSorted()).toEqual(['part_1', 'read']));
    finish.get('part_1')!();
    await vi.waitFor(() => expect(started).toHaveLength(3));
    expect(started.at(-1)).toBe('part_2');
    finish.get('part_2')!(new Error('tool crashed'));
    await vi.waitFor(() => expect(started.at(-1)).toBe('part_3'));
    finish.get('part_3')!();
    finish.get('read')!();

    const { results } = await answer;
    expect(results!.map(({ toolCallId }) => toolCallId)).toEqual(['part_1', 'read', 'part_3']);
  });

  it('does not start queued parts after Stop', async () => {
    const { executeTool, finish, started } = makeGatedTools();
    const { ctx, publishStreamEvent } = makeRuntimeCtx(executeTool);
    const stop = new AbortController();
    ctx.signal = stop.signal;
    const answer = runAnswer(ctx, makeState('op_stop'), [
      writePart({}, 'part_1'),
      writePart({}, 'part_2'),
    ]);

    await vi.waitFor(() => expect(started).toEqual(['part_1']));
    stop.abort();
    finish.get('part_1')!();

    expect((await answer).newState.status).toBe('interrupted');
    expect(started).toEqual(['part_1']);
    const starts = publishStreamEvent.mock.calls.filter(([, event]) => event.type === 'tool_start');
    expect(starts).toHaveLength(1);
  });
});
