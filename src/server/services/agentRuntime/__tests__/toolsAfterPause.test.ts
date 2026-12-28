// @vitest-environment node
import { LobeActivatorManifest } from '@lobechat/builtin-tool-activator';
import { AgentDocumentsManifest } from '@lobechat/builtin-tool-agent-documents';
import { generateToolsFromManifest } from '@lobechat/context-engine';
import { LobeOpenAI, resolveTopicCacheTtlMs } from '@lobechat/model-runtime';
import { describe, expect, it, vi } from 'vitest';

import { createRuntimeExecutors } from '@/server/modules/AgentRuntime/RuntimeExecutors';
import { initModelRuntimeFromDB } from '@/server/modules/ModelRuntime';

import { AgentRuntimeService } from '../AgentRuntimeService';

const saved: any[] = [];
vi.mock('@/envs/app', () => ({ appEnv: { APP_URL: 'http://localhost:3010' } }));
vi.mock('@/database/models/message', () => ({ MessageModel: vi.fn(() => ({})) }));
vi.mock('@/server/modules/AgentRuntime', () => ({
  AgentRuntimeCoordinator: vi.fn(() => ({
    createAgentOperation: vi.fn(),
    saveAgentState: vi.fn(async (_, state) => void saved.push(state)),
  })),
  createStreamEventManager: vi.fn(() => ({})),
}));
vi.mock('@/server/modules/ModelRuntime', () => ({ initModelRuntimeFromDB: vi.fn() }));
vi.mock('@/server/services/mcp', () => ({ mcpService: {} }));
vi.mock('@/server/services/queue', () => ({
  QueueService: vi.fn(() => ({ getImpl: vi.fn(() => ({})) })),
}));
vi.mock('@/server/services/queue/impls', () => ({ LocalQueueServiceImpl: class {} }));
vi.mock('@/server/services/toolExecution', () => ({ ToolExecutionService: vi.fn(() => ({})) }));
vi.mock('@/server/services/toolExecution/builtin', () => ({
  BuiltinToolsExecutor: vi.fn(() => ({})),
}));
vi.mock('@lobechat/builtin-tools/dynamicInterventionAudits', () => ({
  dynamicInterventionAudits: [],
}));
vi.mock('@/server/services/message', () => ({ MessageService: vi.fn() }));
vi.mock('@/server/services/file', () => ({ FileService: vi.fn() }));
vi.mock('@/server/services/agentDocuments', () => ({ AgentDocumentsService: vi.fn() }));
vi.mock('@/server/modules/AgentRuntime/arckepSearch', () => ({
  resolveServerEnabledSearch: vi.fn(async () => false),
}));
vi.mock('@/server/modules/AgentRuntime/serverModelParams', () => ({
  resolveServerModelParams: vi.fn(async () => ({})),
}));

const MODEL = 'gpt-6.2-sol';
const DOCUMENTS = 'mcp-arckep-studio-documents';
const SANDBOX = 'mcp-arckep-e2b-sandbox';
const connector = (identifier: string, title: string, length: number): any => ({
  api: [
    {
      description: 'd'.repeat(length),
      name: 'run',
      parameters: { properties: {}, type: 'object' },
    },
  ],
  identifier,
  meta: { description: 'connector', title },
  type: 'default',
});
const activator = LobeActivatorManifest as any;
const toolSet: any = {
  enabledToolIds: [activator.identifier],
  manifestMap: {
    [activator.identifier]: activator,
    [AgentDocumentsManifest.identifier]: AgentDocumentsManifest,
    [DOCUMENTS]: connector(DOCUMENTS, 'Documents', 9600),
    [SANDBOX]: connector(SANDBOX, 'Sandbox', 4927),
  },
  sourceMap: {},
  tools: generateToolsFromManifest(activator),
};

const MINUTE = 60_000;
let clock = 0;
const row = (message: any) => ({ createdAt: clock, updatedAt: clock, ...message });
const call = (id: string, identifier: string, activated?: string[]): any[] => {
  const tool = {
    apiName: activated ? 'activateTools' : 'run',
    arguments: '{}',
    id: `call_${id}`,
    identifier,
    type: 'default',
  };
  return [
    row({ content: '', id: `${id}_a`, role: 'assistant', tools: [tool] }),
    row({
      content: 'y'.repeat(900),
      id: `${id}_t`,
      plugin: tool,
      pluginState: activated && {
        activatedTools: activated.map((i) => ({ identifier: i, name: i })),
      },
      role: 'tool',
      tool_call_id: tool.id,
    }),
  ];
};

/** Запрос, который уходит провайдеру первым в ходе: createOperation → call_llm → LobeOpenAI. */
const firstRequest = async (messages: any[]) => {
  const user = messages.at(-1);
  const last = Math.max(0, ...messages.slice(0, -1).map((m) => m.updatedAt));
  const topicCacheTtlMs = resolveTopicCacheTtlMs({ model: MODEL, provider: 'openai' });
  const agentConfig = {
    chatConfig: {},
    model: MODEL,
    plugins: [],
    provider: 'openai',
    systemRole: 's',
  };
  saved.length = 0;
  await new AgentRuntimeService({} as any, 'user-1', { queueService: null }).createOperation({
    agentConfig,
    appContext: {
      agentId: 'agent-1',
      topicCacheTtlMs,
      topicCacheWarm: last > 0 && user.createdAt - last < topicCacheTtlMs,
    },
    autoStart: false,
    initialContext: {} as any,
    initialMessages: messages,
    modelRuntimeConfig: { model: MODEL, provider: 'openai' },
    operationId: 'op-1',
    toolSet,
    userId: 'user-1',
  } as any);

  const runtime = new LobeOpenAI({ apiKey: 'test' });
  const create = vi
    .spyOn(runtime['client'].responses, 'create')
    .mockResolvedValue(new ReadableStream({ start: (c) => c.close() }) as any);
  vi.mocked(initModelRuntimeFromDB).mockResolvedValue(runtime as any);
  await createRuntimeExecutors({
    agentConfig,
    messageModel: {
      create: vi.fn(async () => ({ id: 'reply' })),
      query: vi.fn(async () => []),
      update: vi.fn(),
    },
    operationId: 'op-1',
    stepIndex: 0,
    streamManager: { publishStreamChunk: vi.fn(), publishStreamEvent: vi.fn() },
    toolExecutionService: {},
    userId: 'user-1',
  } as any).call_llm!(
    { payload: { messages, model: MODEL, provider: 'openai' }, type: 'call_llm' } as any,
    { ...saved[0], status: 'running' },
  ).catch(() => {});
  const { input, tools } = create.mock.calls[0][0] as any;
  return JSON.parse(
    JSON.stringify({ input, tools }, (key, value) =>
      key === 'prompt_cache_breakpoint' ? undefined : value,
    ),
  );
};
const functions = (request: any): string[] =>
  [
    ...request.tools,
    ...request.input.flatMap((i: any) => (i.type === 'additional_tools' ? i.tools : [])),
  ].map((tool: any) => tool.name);

/**
 * Форма реальной темы GPT-6, только вызовы и паузы в минутах: документы подключены в первом ходе и больше не
 * нужны, песочница работает в каждом. Расход, который вернул провайдер: второе сообщение после перерыва
 * прочитало из кэша 0 токенов и записало переписку заново, потому что в системное сообщение вернулись
 * инструкции документов.
 */
describe('инструменты темы после перерыва дольше срока кэша (#bug-377)', () => {
  it('первое сообщение видит подключённые инструменты, следующие продолжают его запрос', async () => {
    clock = Date.UTC(2026, 0, 1);
    const rows: any[] = [];
    const ask = (id: string, pause: number) => {
      clock += pause * MINUTE;
      rows.push(row({ content: 'task', id, role: 'user' }));
    };
    const answer = (id: string) => rows.push(row({ content: 'done', id, role: 'assistant' }));

    ask('u1', 0);
    rows.push(...call('c1', activator.identifier, [DOCUMENTS, AgentDocumentsManifest.identifier]));
    rows.push(...call('c2', DOCUMENTS));
    answer('a1');
    ask('u2', 2);
    rows.push(...call('c3', activator.identifier, [SANDBOX]), ...call('c4', SANDBOX));
    answer('a2');
    for (const i of [3, 4, 5]) {
      ask(`u${i}`, 3);
      rows.push(...call(`c${i + 2}`, SANDBOX));
      answer(`a${i}`);
    }

    let previous: any;
    // Перерыв и ещё два сообщения, затем второй перерыв.
    for (const [i, pause] of [36, 2, 5, 90, 1].entries()) {
      ask(`p${i}`, pause);
      const request = await firstRequest([...rows]);
      answer(`r${i}`);

      expect(functions(request)).toContain(`${DOCUMENTS}____run`);
      if (previous) {
        expect(request.tools).toEqual(previous.tools);
        expect(request.input.slice(0, previous.input.length)).toEqual(previous.input);
      }
      previous = request;
    }
  });
});
