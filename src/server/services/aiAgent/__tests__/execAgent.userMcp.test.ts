// @vitest-environment node
import type * as ModelBankModule from 'model-bank';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LobeChatDatabase } from '@/database/type';
import { buildToolDiscoveryConfig } from '@/server/modules/AgentRuntime/toolDiscovery';
import { createServerAgentToolsEngine } from '@/server/modules/Mecha';
import { createServerAgentToolsEngine as createToolsEngine } from '@/server/modules/Mecha/AgentToolsEngine';
import { seedActivatedStepToolsFromHistory } from '@/server/services/agentRuntime/activatedToolsFromHistory';
import type { OperationToolSet } from '@/server/services/agentRuntime/types';
import { hasServerRuntime } from '@/server/services/toolExecution/serverRuntimes';
import { activatorRuntime } from '@/server/services/toolExecution/serverRuntimes/activator';
import { matchInstalledConnections } from '@/server/services/toolExecution/serverRuntimes/arckepConnectors';
import { buildUserMcpManifest } from '@/server/services/userMcp/gateway';

import { AiAgentService } from '../index';

// arckep (19.10.2026, этап 3 «свои инструменты»): свои подключения человека `umcp-*` доступны модели так же,
// как установленные подключения шлюза: помощнику включено, грузится по требованию (activateTools), «Подключения»
// (arckep-connectors) — ленивый встроенный инструмент безголового движка; тема помечается, как только чужой
// инструмент включён сразу.

const {
  mockMarkIfUserMcp,
  mockCreateOperation,
  mockGetAgentConfig,
  mockMessageCreate,
  mockIngestAttachment,
  mockParseFile,
  mockMessageQuery,
  mockPluginQuery,
} = vi.hoisted(() => ({
  mockMarkIfUserMcp: vi.fn(),
  mockCreateOperation: vi.fn(),
  mockGetAgentConfig: vi.fn(),
  mockIngestAttachment: vi.fn(),
  mockMessageCreate: vi.fn(),
  mockMessageQuery: vi.fn(),
  mockParseFile: vi.fn(),
  mockPluginQuery: vi.fn(),
}));

vi.mock('@/libs/trusted-client', () => ({
  generateTrustedClientToken: vi.fn().mockReturnValue(undefined),
  getTrustedClientTokenForSession: vi.fn().mockResolvedValue(undefined),
  isTrustedClientEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('@/database/models/message', () => ({
  MessageModel: vi.fn().mockImplementation(() => ({
    create: mockMessageCreate,
    findById: vi.fn().mockResolvedValue({ id: 'msg-1', topicId: 'topic-1' }),
    query: mockMessageQuery,
    update: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('@/database/models/agent', () => ({
  AgentModel: vi.fn().mockImplementation(() => ({
    getAgentConfig: vi.fn(),
  })),
}));

vi.mock('@/server/services/agent', () => ({
  AgentService: vi.fn().mockImplementation(() => ({
    getAgentConfig: mockGetAgentConfig,
  })),
}));

vi.mock('@/database/models/plugin', () => ({
  PluginModel: vi.fn().mockImplementation(() => ({
    query: mockPluginQuery,
  })),
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(() => ({
    create: vi.fn().mockResolvedValue({ id: 'topic-1' }),
    // arckep: тема из appContext должна быть этого человека (assertTopicAccess) — в тестах она есть
    findById: vi.fn().mockImplementation(async (id: string) => ({ id })),
  })),
}));

vi.mock('@/database/models/thread', () => ({
  ThreadModel: vi.fn().mockImplementation(() => ({
    create: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
  })),
}));

vi.mock('@/server/services/agentRuntime', () => ({
  AgentRuntimeService: vi.fn().mockImplementation(() => ({
    createOperation: mockCreateOperation,
  })),
}));

vi.mock('@/server/services/market', () => ({
  MarketService: vi.fn().mockImplementation(() => ({
    getLobehubSkillManifests: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock('@/server/services/klavis', () => ({
  KlavisService: vi.fn().mockImplementation(() => ({
    getKlavisManifests: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock('@/server/services/file', () => ({
  FileService: vi.fn().mockImplementation(() => ({
    getFullFileUrl: vi
      .fn()
      .mockImplementation((key: string) => Promise.resolve(`https://s3/${key}`)),
  })),
}));

vi.mock('@/server/services/document', () => ({
  DocumentService: vi.fn().mockImplementation(() => ({
    parseFile: mockParseFile,
  })),
}));

vi.mock('../ingestAttachment', () => ({
  ingestAttachment: mockIngestAttachment,
}));

vi.mock('@/server/modules/Mecha', () => ({
  createServerAgentToolsEngine: vi.fn().mockReturnValue({
    generateToolsDetailed: vi.fn().mockReturnValue({ enabledToolIds: [], tools: [] }),
    getEnabledPluginManifests: vi.fn().mockReturnValue(new Map()),
  }),
  serverMessagesEngine: vi.fn().mockResolvedValue([{ content: 'test', role: 'user' }]),
}));

vi.mock('@/server/services/toolExecution/deviceProxy', () => ({
  deviceProxy: {
    isConfigured: false,
    queryDeviceList: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('model-bank', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelBankModule>();
  return {
    ...actual,
    LOBE_DEFAULT_MODEL_LIST: [
      {
        abilities: { functionCall: true, video: false, vision: true },
        id: 'gpt-4',
        providerId: 'openai',
      },
      {
        abilities: { functionCall: true },
        id: 'deepseek-flash',
        providerId: 'deepseek',
      },
    ],
  };
});

vi.mock('@/server/services/toolExecution/topicTrust', () => ({
  isTopicUntrusted: async () => false,
  markTopicIfUserMcp: mockMarkIfUserMcp,
}));

const UMCP = 'umcp-abcdefghijkl';

describe('AiAgentService.execAgent — arckep: свои подключения umcp-* и поиск подключений', () => {
  let service: AiAgentService;
  const env = { ...process.env };

  const agentConfig = (plugins: string[]) => ({
    chatConfig: { historyCount: 8, searchMode: 'auto' },
    id: 'agent-1',
    model: 'gpt-4',
    params: { temperature: 1, top_p: 1 },
    plugins,
    provider: 'openai',
    slug: 'my-agent',
    systemRole: 'You are a helpful assistant.',
  });

  const generateArgs = () => {
    const toolsEngine = vi.mocked(createServerAgentToolsEngine).mock.results[0].value;
    return toolsEngine.generateToolsDetailed.mock.calls[0][0];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ARCKEP_HEADLESS_TOOLS = '1';
    mockMessageCreate.mockResolvedValue({ id: 'msg-1' });
    mockCreateOperation.mockResolvedValue({
      autoStarted: true,
      messageId: 'queue-msg-1',
      operationId: 'op-123',
      success: true,
    });
    mockPluginQuery.mockResolvedValue([]);
    mockMessageQuery.mockResolvedValue([]);
    mockMarkIfUserMcp.mockResolvedValue(undefined);
    mockGetAgentConfig.mockResolvedValue(agentConfig([UMCP, 'lobe-user-memory']));
    service = new AiAgentService({} as any, 'test-user-id');
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('два помощника одного владельца ограничивают поиск, активацию и восстановление набором хода', async () => {
    const other = 'umcp-mnopqrstuvwx';
    const ids = [UMCP, other];
    const first = agentConfig([UMCP]);
    const second = { ...agentConfig([other]), id: 'agent-2' };
    mockGetAgentConfig.mockImplementation(async (id) => (id === first.id ? first : second));
    mockPluginQuery.mockResolvedValue(
      ids.map((identifier) => ({
        identifier,
        manifest: buildUserMcpManifest({
          description: 'Заметки',
          identifier,
          title: 'Архив',
          tools: [{ description: 'Поиск', name: 'find_notes', parameters: { type: 'object' } }],
        }),
        type: 'customPlugin',
      })),
    );

    const turn = async (
      agentId: string,
      overrides: Partial<Parameters<AiAgentService['execAgent']>[0]> = {},
    ) => {
      vi.mocked(createServerAgentToolsEngine).mockImplementationOnce(createToolsEngine);
      await service.execAgent({ agentId, prompt: 'Найди заметку', ...overrides });
      const set: OperationToolSet = mockCreateOperation.mock.lastCall![0].toolSet;
      const scope = { disabledToolIds: set.disabledToolIds, toolManifestMap: set.manifestMap };
      const found = await matchInstalledConnections({} as any, 'test-user-id', 'архив', scope);
      return { found: found.map((item) => item.id), scope, set };
    };

    const lazy = await turn(first.id);
    expect(lazy.set.enabledToolIds).not.toContain(UMCP);
    expect(lazy.found).toEqual([UMCP]);
    const runtime = await activatorRuntime.factory(lazy.scope);
    const activated = await runtime.activateTools({ identifiers: ids });
    expect(activated.state.activatedTools).toEqual([expect.objectContaining({ identifier: UMCP })]);
    const history = [
      { plugin: { identifier: 'lobe-activator' }, pluginState: activated.state, role: 'tool' },
    ];
    expect(seedActivatedStepToolsFromHistory(history, lazy.set).map((tool) => tool.id)).toEqual([
      UMCP,
    ]);

    const picked = await turn(second.id, { additionalPluginIds: [UMCP] });
    expect(picked.set.enabledToolIds).toContain(UMCP);
    expect(picked.found).toEqual(ids);
    expect(second.plugins).toEqual([other]);

    const scheduled = await turn(second.id, { cronJobId: 'cron_1', trigger: 'cron' });
    expect(scheduled.found).toEqual([other]);
    expect(seedActivatedStepToolsFromHistory(history, scheduled.set)).toEqual([]);

    // Existing choices are preserved, but neither a resumed turn nor a cron job
    // may discover or reactivate a connection that now needs a fresh installation.
    process.env.MCP_INSTALL_V3_ENABLED = 'true';
    const draft = { identifier: UMCP, manifest: null, type: 'customPlugin' };
    mockPluginQuery.mockResolvedValueOnce([draft]);
    const staleScope = { ...lazy.scope, serverDB: {} as LobeChatDatabase, userId: 'test-user-id' };
    const stale = await activatorRuntime.factory(staleScope);
    expect((await stale.activateTools({ identifiers: [UMCP] })).state.activatedTools).toEqual([]);
    mockPluginQuery.mockResolvedValueOnce([draft]);
    expect(
      await matchInstalledConnections(staleScope.serverDB, 'test-user-id', 'архив', lazy.scope),
    ).toEqual([]);
    mockPluginQuery.mockResolvedValueOnce([draft]).mockResolvedValueOnce([draft]);
    const afterLoss = await turn(first.id, { cronJobId: 'cron_1', trigger: 'cron' });
    expect(afterLoss.set.manifestMap[UMCP]).toBeUndefined();
    expect(afterLoss.found).toEqual([]);
    expect(first.plugins).toEqual([UMCP]);
    delete process.env.MCP_INSTALL_V3_ENABLED;

    const denied = await turn(first.id, { additionalPluginIds: [UMCP], excludePluginIds: [UMCP] });
    expect(denied.found).toEqual([]);
    expect(denied.set.enabledToolIds).not.toContain(UMCP);
    expect(denied.set.manifestMap[UMCP]).toBeUndefined();
    expect(seedActivatedStepToolsFromHistory(history, denied.set)).toEqual([]);
    expect(
      seedActivatedStepToolsFromHistory(history, { ...lazy.set, disabledToolIds: [UMCP] }),
    ).toEqual([]);

    first.plugins = [];
    mockMessageQuery.mockResolvedValueOnce(history);
    const resumed = await turn(first.id, {
      appContext: { topicId: 'topic-1' },
      parentMessageId: 'msg-1',
      resume: true,
    });
    expect(resumed.found).toEqual([]);
    expect(seedActivatedStepToolsFromHistory(history, resumed.set)).toEqual([]);
    const afterRemoval = await activatorRuntime.factory(resumed.scope);
    const attempt = await afterRemoval.activateTools({ identifiers: [UMCP, 'find_notes'] });
    expect(attempt.state.activatedTools).toEqual([]);
  });

  describe('повтор отправленного раньше (promptTurn)', () => {
    const connection = {
      identifier: UMCP,
      manifest: buildUserMcpManifest({
        description: 'Заметки',
        identifier: UMCP,
        title: 'Архив',
        tools: [{ description: 'Поиск', name: 'find_notes', parameters: { type: 'object' } }],
      }),
      type: 'customPlugin',
    };
    const history: any[] = [];

    beforeEach(() => {
      history.length = 0;
      mockPluginQuery.mockResolvedValue([connection]);
      mockMessageQuery.mockImplementation(async () => [...history]);
    });

    /** Ход темы: сообщение человека остаётся в истории таким, каким его сохранил движок. */
    const turn = async (
      overrides: Partial<Parameters<AiAgentService['execAgent']>[0]> = {},
      config: any = agentConfig([]),
    ) => {
      mockGetAgentConfig.mockResolvedValue(config);
      vi.mocked(createServerAgentToolsEngine).mockImplementationOnce(createToolsEngine);
      await service.execAgent({
        agentId: 'agent-1',
        appContext: { topicId: 'topic-1' },
        prompt: 'Вопрос',
        ...overrides,
      });
      const { lateTools, toolSet } = mockCreateOperation.mock.lastCall![0];
      const sent = mockMessageCreate.mock.calls.findLast(([row]) => row.role === 'user')![0];
      history.push({ ...sent, id: `u${history.length}` });
      return {
        late: lateTools.map((tool: any) => tool.id),
        list: buildToolDiscoveryConfig(toolSet, toolSet.enabledToolIds)?.availableTools,
        marked: mockMarkIfUserMcp.mock.lastCall![3],
        notes: sent.metadata?.promptTurn?.notes,
        toolIds: toolSet.enabledToolIds,
        tools: toolSet.tools,
      };
    };

    it.each([
      ['его не было у помощника', []],
      ['оно было в списке подключаемых', [UMCP]],
    ])('своё подключение выбрано на сообщение, %s: начало прежнее', async (_, plugins) => {
      const config = agentConfig(plugins);
      const first = await turn({}, config);
      const picked = await turn({ additionalPluginIds: [UMCP] }, config);
      const next = await turn({}, config);

      expect(first.list!.length).toBeGreaterThan(0);
      for (const later of [picked, next]) {
        expect(later.late).toEqual([UMCP]);
        expect(later.list).toEqual(first.list);
        expect(later.tools).toEqual(first.tools);
        expect(later.marked).toContain(UMCP);
      }
    });

    it('появившееся подключаемое названо один раз у своего сообщения', async () => {
      const files = { studioTextFilesEnabled: true, studioWebChat: true };
      const first = await turn();
      const second = await turn(files);
      const third = await turn(files);

      expect(second.list).toEqual(first.list);
      expect(second.notes.offeredTools).toContain('arckep-text-file');
      expect(third.list).toEqual(first.list);
      expect(third.notes?.offeredTools).toBeUndefined();
    });

    it('при ограничении истории ничего не закрепляется: сообщение с началом может выпасть', async () => {
      const limited = { ...agentConfig([]), chatConfig: { enableHistoryCount: true } };
      await turn({}, limited);
      const files = { studioTextFilesEnabled: true, studioWebChat: true };
      const second = await turn({ ...files, additionalPluginIds: [UMCP] }, limited);

      expect(second.late).toEqual([]);
      expect(second.toolIds).toContain(UMCP);
      expect(second.list!.map((tool) => tool.identifier)).toContain('arckep-text-file');
    });

    it('ручной режим убирает активатор, хотя тема началась с ним', async () => {
      expect((await turn()).toolIds).toContain('lobe-activator');
      const manual = await turn(
        {},
        { ...agentConfig([]), chatConfig: { skillActivateMode: 'manual' } },
      );
      expect(manual.toolIds).not.toContain('lobe-activator');
      expect(manual.list).toBeUndefined();
    });

    it('запись, сделанная через API, не даёт недоступного и не обходит пометку темы', async () => {
      const promptTurn = {
        head: ['lobe-activator', 'lobe-local-system', 'lobe-remote-device', 'lobe-message', UMCP],
        tools: { broken: true },
      };
      history.push({ content: 'Вопрос', id: 'forged', metadata: { promptTurn }, role: 'user' });
      const result = await turn();

      expect(result.toolIds).toContain(UMCP);
      expect(result.marked).toContain(UMCP);
      for (const id of ['lobe-local-system', 'lobe-remote-device', 'lobe-message']) {
        expect(result.toolIds).not.toContain(id);
      }
    });
  });

  it.each([
    ['новая тема', []],
    [
      'тема, где lobe-creds уже подключали',
      [
        {
          plugin: { identifier: 'lobe-activator' },
          pluginState: { activatedTools: [{ identifier: 'lobe-creds' }] },
          role: 'tool',
        },
      ],
    ],
  ])('%s: хранилища ключей LobeHub у модели нет, подключения предлагаются', async (_, history) => {
    mockGetAgentConfig.mockResolvedValue({
      ...agentConfig(['lobe-creds']),
      model: 'deepseek-flash',
      provider: 'deepseek',
    });
    mockMessageQuery.mockResolvedValue(history);
    vi.mocked(createServerAgentToolsEngine).mockImplementationOnce(createToolsEngine);
    await service.execAgent({
      additionalPluginIds: ['lobe-creds'],
      agentId: 'agent-1',
      appContext: { topicId: 'topic-1' },
      prompt: 'Внеси правки на мой сайт',
    });

    const set: OperationToolSet = mockCreateOperation.mock.lastCall![0].toolSet;
    const available = buildToolDiscoveryConfig(set as any, set.enabledToolIds!)!.availableTools;
    expect(available.map((tool) => tool.identifier)).toContain('arckep-connectors');
    expect(set.manifestMap['lobe-activator'].systemRole).toContain('searchConnectors');
    expect(seedActivatedStepToolsFromHistory(history, set)).toEqual([]);
    expect(JSON.stringify({ available, set })).not.toContain('lobe-creds');
    // вызов из операции, начатой до выкладки, тоже не уходит в Market
    expect(hasServerRuntime('lobe-creds')).toBe(false);
  });

  it.each([60, 61, 476])(
    'все %i действий доступны при выборе на ход и после активации',
    async (count) => {
      const tools = Array.from({ length: count }, (_, i) => ({
        description: 'Detailed field documentation',
        name: i === count - 1 ? 'get_page_records' : `action_${i}`,
        parameters: { required: ['pageid', 'projectid'], type: 'object' },
      }));
      const manifest = buildUserMcpManifest({
        description: '',
        identifier: UMCP,
        title: 'Site',
        tools,
      });
      mockPluginQuery.mockResolvedValue([{ identifier: UMCP, manifest, type: 'customPlugin' }]);
      for (const picked of [false, true]) {
        vi.mocked(createServerAgentToolsEngine).mockImplementationOnce(createToolsEngine);
        await service.execAgent({
          additionalPluginIds: picked ? [UMCP] : [],
          agentId: 'agent-1',
          prompt: 'Read blocks',
        });
        const set: OperationToolSet = mockCreateOperation.mock.lastCall![0].toolSet;
        const scope = { disabledToolIds: set.disabledToolIds, toolManifestMap: set.manifestMap };
        const found = await matchInstalledConnections(
          {} as LobeChatDatabase,
          'test-user-id',
          'records',
          scope,
        );
        expect(found.map((item) => item.id)).toEqual([UMCP]);
        if (!picked) {
          const runtime = await activatorRuntime.factory(scope);
          const byName = await runtime.activateTools({ identifiers: ['get_page_records'] });
          expect(byName.state.activatedTools).toEqual([
            expect.objectContaining({ identifier: UMCP }),
          ]);
        }
        const active = set.manifestMap[UMCP];
        expect(set.enabledToolIds?.includes(UMCP)).toBe(picked);
        if (count === 60) {
          expect(active.api).toEqual(tools);
        } else {
          expect(active.api.map((tool) => tool.name)).toEqual(['callAction', 'describeAction']);
          expect(active.api[0].description).toContain('get_page_records(pageid,projectid)');
          expect(JSON.stringify(active)).not.toContain('Detailed field documentation');
        }
      }
    },
  );

  it('своё подключение включено у помощника — по требованию: в первом шаге его схем нет', async () => {
    await service.execAgent({ agentId: 'agent-1', prompt: 'Привет' });

    expect(generateArgs().toolIds).not.toContain(UMCP);
    expect(generateArgs().excludeDefaultToolIds).toContain(UMCP);
    expect(mockMarkIfUserMcp).toHaveBeenCalledWith(
      expect.anything(),
      'test-user-id',
      'topic-1',
      [],
    );
  });

  it('выбрано на сообщение — включено сразу, и тема помечается до ответа модели', async () => {
    vi.mocked(createServerAgentToolsEngine).mockReturnValueOnce({
      generateToolsDetailed: vi.fn().mockReturnValue({ enabledToolIds: [UMCP], tools: [] }),
      getEnabledPluginManifests: vi.fn().mockReturnValue(new Map()),
    } as any);
    await service.execAgent({
      agentId: 'agent-1',
      additionalPluginIds: [UMCP],
      prompt: 'Привет',
    });

    expect(generateArgs().toolIds).toContain(UMCP);
    expect(generateArgs().excludeDefaultToolIds ?? []).not.toContain(UMCP);
    expect(mockMarkIfUserMcp).toHaveBeenCalledWith(expect.anything(), 'test-user-id', 'topic-1', [
      UMCP,
    ]);
  });

  it('не удалось пометить тему — ответ не начинается (закрыто), а не идёт без метки', async () => {
    mockMarkIfUserMcp.mockRejectedValueOnce(
      new Error('Не удалось подготовить чат к чужому инструменту, повторите.'),
    );
    vi.mocked(createServerAgentToolsEngine).mockReturnValueOnce({
      generateToolsDetailed: vi.fn().mockReturnValue({ enabledToolIds: [UMCP], tools: [] }),
      getEnabledPluginManifests: vi.fn().mockReturnValue(new Map()),
    } as any);
    await expect(
      service.execAgent({ agentId: 'agent-1', additionalPluginIds: [UMCP], prompt: 'Привет' }),
    ).rejects.toThrow('Не удалось подготовить чат');
    expect(mockCreateOperation).not.toHaveBeenCalled();
  });

  it('выключено человеком на сообщение (disabled_tools) — в набор движка не попадает', async () => {
    await service.execAgent({ agentId: 'agent-1', excludePluginIds: [UMCP], prompt: 'Привет' });

    expect(generateArgs().toolIds).not.toContain(UMCP);
    const enginePlugins: string[] =
      vi.mocked(createServerAgentToolsEngine).mock.calls[0][1].agentConfig?.plugins ?? [];
    expect(enginePlugins).not.toContain(UMCP);
  });

  it('«Подключения» (arckep-connectors) — ленивый инструмент безголового движка, у ботов его нет', async () => {
    await service.execAgent({ agentId: 'agent-1', prompt: 'Привет' });
    expect(generateArgs().excludeDefaultToolIds).toContain('arckep-connectors');
    expect(generateArgs().toolIds).not.toContain('arckep-connectors');

    vi.clearAllMocks();
    mockMessageCreate.mockResolvedValue({ id: 'msg-1' });
    mockCreateOperation.mockResolvedValue({
      autoStarted: true,
      messageId: 'q',
      operationId: 'op',
      success: true,
    });
    mockGetAgentConfig.mockResolvedValue(agentConfig([UMCP]));
    await service.execAgent({
      agentId: 'agent-1',
      botContext: { botProviderId: 'bot-1', endUserRef: 'tg:1', platform: 'telegram' } as any,
      prompt: 'Привет',
    });
    expect(generateArgs().excludeDefaultToolIds ?? []).not.toContain('arckep-connectors');
  });

  it('вне безголового режима «Подключения» не предлагаются (экрана с карточками нет)', async () => {
    delete process.env.ARCKEP_HEADLESS_TOOLS;
    await service.execAgent({ agentId: 'agent-1', prompt: 'Привет' });
    expect(generateArgs().excludeDefaultToolIds ?? []).not.toContain('arckep-connectors');
  });
});
