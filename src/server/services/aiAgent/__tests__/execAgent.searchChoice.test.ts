// @vitest-environment node
import { LobeDeepSeekAI } from '@lobechat/model-runtime';
import type * as ModelBankModule from 'model-bank';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveServerEnabledSearch } from '@/server/modules/AgentRuntime/arckepSearch';
import type * as MechaModule from '@/server/modules/Mecha';
import { createServerAgentToolsEngine } from '@/server/modules/Mecha';

import { activatorRuntime } from '../../toolExecution/serverRuntimes/activator';
import type * as TopicTrustModule from '../../toolExecution/topicTrust';
import { AiAgentService } from '../index';

// arckep (19.10.2026, выбор поиска): запуск по расписанию у модели с платным встроенным поиском ищет «Поиском
// Arckep» (встроенный выключается), в обычном чате «Поиск Arckep» у такой модели — вторым, по требованию.

const {
  mockCreateOperation,
  mockFindCronJob,
  mockFindPlugin,
  mockGetAgentConfig,
  mockIsTopicUntrusted,
  mockMessageCreate,
  mockQueryPlugins,
} = vi.hoisted(() => ({
  mockCreateOperation: vi.fn(),
  mockFindCronJob: vi.fn(),
  mockFindPlugin: vi.fn(),
  mockGetAgentConfig: vi.fn(),
  mockIsTopicUntrusted: vi.fn(),
  mockMessageCreate: vi.fn(),
  mockQueryPlugins: vi.fn(),
}));

vi.mock('@/server/services/toolExecution/topicTrust', async (importOriginal) => ({
  ...(await importOriginal<typeof TopicTrustModule>()),
  isTopicUntrusted: mockIsTopicUntrusted,
}));

vi.mock('@/libs/trusted-client', () => ({
  generateTrustedClientToken: vi.fn().mockReturnValue(undefined),
  getTrustedClientTokenForSession: vi.fn().mockResolvedValue(undefined),
  isTrustedClientEnabled: vi.fn().mockReturnValue(false),
}));

vi.mock('@/database/models/message', () => ({
  MessageModel: vi.fn().mockImplementation(() => ({
    create: mockMessageCreate,
    query: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('@/database/models/agent', () => ({
  AgentModel: vi.fn().mockImplementation(() => ({
    getAgentConfig: vi.fn(),
  })),
}));

vi.mock('@/database/models/agentCronJob', () => ({
  AgentCronJobModel: vi.fn().mockImplementation(() => ({
    findById: mockFindCronJob,
  })),
}));

vi.mock('@/server/services/agent', () => ({
  AgentService: vi.fn().mockImplementation(() => ({
    getAgentConfig: mockGetAgentConfig,
  })),
}));

vi.mock('@/database/models/plugin', () => ({
  PluginModel: vi.fn().mockImplementation(() => ({
    findById: mockFindPlugin,
    query: mockQueryPlugins,
  })),
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(() => ({
    create: vi.fn().mockResolvedValue({ id: 'topic-1' }),
    findById: vi.fn().mockResolvedValue({ id: 'topic-1' }),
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
    getFullFileUrl: vi.fn().mockResolvedValue('https://s3/file'),
  })),
}));

vi.mock('@/server/services/document', () => ({
  DocumentService: vi.fn().mockImplementation(() => ({
    parseFile: vi.fn(),
  })),
}));

vi.mock('@/server/modules/Mecha', () => ({
  createServerAgentToolsEngine: vi.fn(),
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
    ],
  };
});

const WEB = 'mcp-arckep-studio-web';
const CRON = { cronJobId: 'cron_1', trigger: 'cron' };

describe('AiAgentService.execAgent — arckep: какой поиск у модели', () => {
  let service: AiAgentService;

  const manifest = (identifier: string) => ({
    api: identifier === WEB ? [{ name: 'web_search' }, { name: 'web_fetch' }] : [],
    identifier,
    meta: { title: identifier },
    type: 'builtin',
  });

  const baseConfig = (overrides: Record<string, unknown> = {}) => ({
    chatConfig: { historyCount: 8 },
    id: 'agent-1',
    knowledgeBases: [],
    model: 'gpt-4',
    params: {},
    plugins: [],
    provider: 'openai',
    slug: 'my-agent',
    systemRole: 'You are a helpful assistant.',
    ...overrides,
  });

  /** Движок с настоящим getPluginManifest: ленивые манифесты попадают в карту операции. */
  const run = async (
    config: Record<string, unknown>,
    params: Record<string, unknown> = {},
  ): Promise<{
    chatConfig: any;
    eager: string[];
    excludedDefaults: string[];
    lazy: string[];
    webApis: string[];
  }> => {
    const added = new Map<string, any>();
    const engine = {
      addPluginManifest: vi.fn((item: any) => added.set(item.identifier, item)),
      generateToolsDetailed: vi.fn().mockReturnValue({
        enabledManifests: [],
        enabledToolIds: [],
        tools: [],
      }),
      getEnabledPluginManifests: vi.fn().mockReturnValue(new Map()),
      getPluginManifest: vi.fn((id: string) => added.get(id) ?? manifest(id)),
    };
    vi.mocked(createServerAgentToolsEngine).mockReturnValueOnce(engine as any);
    mockGetAgentConfig.mockResolvedValue(baseConfig(config));

    await service.execAgent({ agentId: 'agent-1', prompt: 'Собери новости', ...params });

    const createArgs = mockCreateOperation.mock.calls[0][0];
    return {
      chatConfig: createArgs.agentConfig.chatConfig,
      eager: engine.generateToolsDetailed.mock.calls[0][0].toolIds,
      excludedDefaults: engine.generateToolsDetailed.mock.calls[0][0].excludeDefaultToolIds ?? [],
      lazy: Object.keys(createArgs.toolSet.manifestMap),
      webApis: (createArgs.toolSet.manifestMap[WEB]?.api ?? []).map((api: any) => api.name),
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockMessageCreate.mockResolvedValue({ id: 'msg-1' });
    mockCreateOperation.mockResolvedValue({
      autoStarted: true,
      messageId: 'queue-msg-1',
      operationId: 'op-123',
      success: true,
    });
    mockFindCronJob.mockResolvedValue({ cronPattern: '0 9 * * *', id: 'cron_1', name: 'Новости' });
    mockFindPlugin.mockResolvedValue({ identifier: WEB });
    mockIsTopicUntrusted.mockResolvedValue(false);
    mockQueryPlugins.mockResolvedValue([]);
    service = new AiAgentService({} as any, 'test-user-id');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('запуск по расписанию', () => {
    it.each([
      ['openai', 'gpt-4'],
      ['anthropic', 'claude-opus-5'],
      ['google', 'gemini-3.7-flash'],
      ['xai', 'grok-4.3'],
    ])('%s: встроенный поиск выключен, «Поиск Arckep» сразу в наборе', async (provider, model) => {
      const { chatConfig, eager, lazy } = await run({ model, provider }, CRON);

      expect(chatConfig.useModelBuiltinSearch).toBe(false);
      expect(chatConfig.historyCount).toBe(8);
      expect(eager).toContain(WEB);
      expect(lazy).not.toContain(WEB);
      expect(mockFindPlugin).toHaveBeenCalledWith(WEB);
    });

    it('подключение у человека удалено — остаётся встроенный поиск', async () => {
      mockFindPlugin.mockResolvedValue(undefined);

      const { chatConfig, eager } = await run({}, CRON);

      expect(chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(eager).not.toContain(WEB);
    });

    it('база не ответила — запуск идёт со встроенным поиском', async () => {
      mockFindPlugin.mockRejectedValue(new Error('db down'));

      const { chatConfig, eager } = await run({}, CRON);

      expect(chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(eager).not.toContain(WEB);
    });

    it('поиск выключен — ни встроенного, ни «Поиска Arckep»', async () => {
      const { chatConfig, eager, lazy } = await run({ chatConfig: { searchMode: 'off' } }, CRON);

      expect(chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(eager).not.toContain(WEB);
      expect(lazy).not.toContain(WEB);
      expect(mockFindPlugin).not.toHaveBeenCalled();
    });

    it('Qwen (встроенный поиск отдельно не оплачивается) и DeepSeek — как раньше', async () => {
      const qwen = await run({ model: 'qwen3.7-flash', provider: 'qwen' }, CRON);
      expect(qwen.chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(qwen.eager).not.toContain(WEB);

      mockCreateOperation.mockClear();
      const deepseek = await run({ model: 'deepseek-v4-flash', provider: 'deepseek' }, CRON);
      expect(deepseek.chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(deepseek.eager).toContain(WEB);
      expect(mockFindPlugin).not.toHaveBeenCalled();
    });
  });

  describe('обычный чат', () => {
    it('явно выключенный инструмент не возвращается через выбор на сообщение или defaults', async () => {
      const id = 'lobe-agent-documents';
      const { eager, excludedDefaults, lazy } = await run(
        { chatConfig: { skillActivateMode: 'manual' }, plugins: [id] },
        { additionalPluginIds: [id], excludePluginIds: [id] },
      );
      expect(eager).not.toContain(id);
      expect(lazy).not.toContain(id);
      expect(excludedDefaults).toContain(id);
    });

    it.each(['auto', 'manual'])(
      '%s: учитывает режим для уже выбранных тяжёлых инструментов',
      async (mode) => {
        const plugins = ['lobe-agent-documents', 'mcp-arckep-studio-images'];
        const { eager, lazy } = await run({
          chatConfig: { skillActivateMode: mode },
          plugins,
        });

        for (const id of plugins) {
          expect(eager.includes(id)).toBe(mode === 'manual');
          expect(lazy.includes(id)).toBe(mode === 'auto');
        }
        expect(eager).not.toContain('lobe-calculator');
      },
    );

    it('модель с платным встроенным поиском: встроенный остаётся, «Поиск Arckep» — по требованию', async () => {
      const { chatConfig, eager, lazy } = await run({
        model: 'claude-opus-5',
        provider: 'anthropic',
      });

      expect(chatConfig.useModelBuiltinSearch).toBeUndefined();
      expect(eager).not.toContain(WEB);
      expect(lazy).toContain(WEB);
      expect(mockFindPlugin).not.toHaveBeenCalled();
    });

    it('поиск выключен — «Поиск Arckep» не предлагается', async () => {
      const { eager, lazy } = await run({ chatConfig: { searchMode: 'off' } });

      expect(eager).not.toContain(WEB);
      expect(lazy).not.toContain(WEB);
    });

    it('человек снял встроенный поиск — «Поиск Arckep» сразу, как раньше', async () => {
      const { eager, lazy } = await run({ chatConfig: { useModelBuiltinSearch: false } });

      expect(eager).toContain(WEB);
      expect(lazy).not.toContain(WEB);
    });

    it('Qwen — без второго поиска; DeepSeek — «Поиск Arckep» сразу, как раньше', async () => {
      const qwen = await run({ model: 'qwen3.7-flash', provider: 'qwen' });
      expect(qwen.eager).not.toContain(WEB);
      expect(qwen.lazy).not.toContain(WEB);

      mockCreateOperation.mockClear();
      const deepseek = await run({ model: 'deepseek-v4-flash', provider: 'deepseek' });
      expect(deepseek.eager).toContain(WEB);
      expect(deepseek.lazy).not.toContain(WEB);
    });

    it('ручной режим навыков и бот (свой набор без активатора) — не предлагается', async () => {
      const manual = await run({ chatConfig: { skillActivateMode: 'manual' } });
      expect(manual.lazy).not.toContain(WEB);
      expect(manual.eager).not.toContain(WEB);

      mockCreateOperation.mockClear();
      const bot = await run(
        {},
        { botContext: { botProviderId: 'bot-1', endUserRef: 'tg:1', platform: 'telegram' } as any },
      );
      expect(bot.lazy).not.toContain(WEB);
      expect(bot.eager).not.toContain(WEB);
    });
  });

  // #bug-406: настройки помощника сняты с темы, где activateTools(['mcp-arckep-studio-web']) вернул «Not found»
  describe('DeepSeek Flash: чем открыть адрес из сообщения', () => {
    const flash = (
      chatConfig: Record<string, unknown> = {},
      extra: Record<string, unknown> = {},
    ) => ({
      chatConfig: { searchMode: 'auto', useModelBuiltinSearch: true, ...chatConfig },
      model: 'deepseek-flash',
      provider: 'deepseek',
      ...extra,
    });
    const inTopic = { appContext: { topicId: 'topic-1' } };
    const UMCP = 'umcp-aaaaaaaaaaaa';
    /** То же условие, по которому call_llm просит у провайдера deepseek_web_search */
    const sendsNativeSearch = (chatConfig: any) =>
      resolveServerEnabledSearch({ chatConfig }, 'deepseek-flash', 'deepseek');

    it.each([undefined, 'low', 'high', 'max'])(
      'обычная тема, размышления %s: встроенный поиск остаётся, по требованию только web_fetch',
      async (level) => {
        const result = await run(flash({ arckepReasoningLevel: level }), inTopic);
        expect(await sendsNativeSearch(result.chatConfig)).toBe(true);
        expect(result.eager).not.toContain(WEB);
        expect(result.lazy).toContain(WEB);
        expect(result.webApis).toEqual(['web_fetch']);
      },
    );

    it.each([undefined, 'low', 'high', 'max', 'none'])(
      'помеченная тема, размышления %s: встроенный поиск снят, «Поиск Arckep» сразу',
      async (level) => {
        mockIsTopicUntrusted.mockResolvedValue(true);
        const result = await run(flash({ arckepReasoningLevel: level }), inTopic);
        expect(await sendsNativeSearch(result.chatConfig)).toBe(false);
        expect(result.eager).toContain(WEB);
        expect(result.lazy).not.toContain(WEB);
      },
    );

    // #bug-410: `web_fetch` нужен с первого шага — повтор вызова после согласия с инструментом «по требованию» отклоняется
    it.each([undefined, 'low', 'high', 'max'])(
      'помеченная тема, разрешены любые сайты, размышления %s: встроенный поиск и web_fetch сразу',
      async (level) => {
        mockIsTopicUntrusted.mockResolvedValue(true);
        mockFindPlugin.mockResolvedValue({ identifier: WEB, settings: { page_access: 'any' } });
        const result = await run(flash({ arckepReasoningLevel: level }), inTopic);
        expect(await sendsNativeSearch(result.chatConfig)).toBe(true);
        expect(result.eager).toContain(WEB);
        expect(result.lazy).not.toContain(WEB);
      },
    );

    it('разрешены любые сайты: бот — «Поиск Arckep» вместо встроенного; выбранный человеком набор полный', async () => {
      mockIsTopicUntrusted.mockResolvedValue(true);
      mockFindPlugin.mockResolvedValue({ identifier: WEB, settings: { page_access: 'any' } });
      const bot = await run(flash(), { ...inTopic, botContext: { platform: 'telegram' } });
      expect(bot.chatConfig.useModelBuiltinSearch).toBe(false);
      expect(bot.eager).toContain(WEB);

      mockCreateOperation.mockClear();
      const { lazy, webApis } = await run(flash({}, { plugins: [WEB] }), inTopic);
      expect(lazy).toContain(WEB);
      expect(webApis).toEqual(['web_search', 'web_fetch']);
    });

    it('без размышлений в обычной теме — «Поиск Arckep» сразу, как раньше', async () => {
      const { chatConfig, eager } = await run(flash({ arckepReasoningLevel: 'none' }), inTopic);
      expect(chatConfig.useModelBuiltinSearch).toBe(true);
      expect(eager).toContain(WEB);
    });

    it.each([false, true])('поиск выключен (тема помечена: %s) — ничего', async (untrusted) => {
      mockIsTopicUntrusted.mockResolvedValue(untrusted);
      for (const level of [undefined, 'none']) {
        mockCreateOperation.mockClear();
        const config = flash({ arckepReasoningLevel: level, searchMode: 'off' });
        const { eager, lazy } = await run(config, inTopic);
        expect([...eager, ...lazy]).not.toContain(WEB);
      }
    });

    it('чужой инструмент включён с первого шага: выбран на сообщение или ручной режим', async () => {
      const picked = await run(flash(), { additionalPluginIds: [UMCP] });
      expect(picked.chatConfig.useModelBuiltinSearch).toBe(false);
      expect(picked.eager).toContain(WEB);

      mockCreateOperation.mockClear();
      const manual = await run(flash({ skillActivateMode: 'manual' }, { plugins: [UMCP] }));
      expect(manual.chatConfig.useModelBuiltinSearch).toBe(false);
      expect(manual.eager).toContain(WEB);
    });

    it('чужой инструмент у помощника, но в теме не подключён — обычная тема', async () => {
      const { chatConfig, webApis } = await run(flash({}, { plugins: [UMCP] }), inTopic);
      expect(chatConfig.useModelBuiltinSearch).toBe(true);
      expect(webApis).toEqual(['web_fetch']);
    });

    it('помеченная тема, «Поиск Arckep» не установлен или выключен — встроенный остаётся', async () => {
      mockIsTopicUntrusted.mockResolvedValue(true);
      mockFindPlugin.mockResolvedValue(undefined);
      const missing = await run(flash(), inTopic);
      expect(missing.chatConfig.useModelBuiltinSearch).toBe(true);

      mockCreateOperation.mockClear();
      mockFindPlugin.mockResolvedValue({ identifier: WEB });
      const off = await run(flash(), { ...inTopic, excludePluginIds: [WEB] });
      expect(off.chatConfig.useModelBuiltinSearch).toBe(true);
      expect([...off.eager, ...off.lazy]).not.toContain(WEB);
    });

    it('человек сам включил «Поиск Arckep» помощнику — набор полный', async () => {
      const { lazy, webApis } = await run(flash({}, { plugins: [WEB] }), inTopic);
      expect(lazy).toContain(WEB);
      expect(webApis).toEqual(['web_search', 'web_fetch']);
    });

    it.each([
      { level: undefined, native: true, untrusted: false, web: [] },
      { level: undefined, native: false, untrusted: true, web: ['web_search', 'web_fetch'] },
      { access: 'any', level: undefined, native: true, untrusted: true, web: ['web_fetch'] },
      // без размышлений API не принимает встроенный поиск рядом с функциями: 400 (#bug-333)
      {
        access: 'any',
        level: 'none',
        native: false,
        untrusted: true,
        web: ['web_search', 'web_fetch'],
      },
    ])(
      'настоящий движок инструментов, тело запроса к DeepSeek: %j',
      async ({ access, level, native, untrusted, web }) => {
        mockFindPlugin.mockResolvedValue({ identifier: WEB, settings: { page_access: access } });
        const api = (name: string) => ({
          description: name,
          name,
          parameters: { properties: { request: { type: 'object' } }, type: 'object' },
        });
        const webManifest = {
          api: [api('web_search'), api('web_fetch')],
          identifier: WEB,
          mcpParams: { type: 'http', url: 'http://127.0.0.1:8422/mcp' },
          meta: { description: 'Поиск и чтение страниц', title: 'Поиск Arckep' },
          type: 'mcp',
        };
        mockQueryPlugins.mockResolvedValue([
          { identifier: WEB, manifest: webManifest, type: 'customPlugin' },
        ]);
        mockIsTopicUntrusted.mockResolvedValue(untrusted);
        const mecha = await vi.importActual<typeof MechaModule>('@/server/modules/Mecha');
        const send = async () => {
          vi.mocked(createServerAgentToolsEngine).mockImplementationOnce(
            mecha.createServerAgentToolsEngine,
          );
          mockGetAgentConfig.mockResolvedValue(baseConfig(flash({ arckepReasoningLevel: level })));
          await service.execAgent({
            agentId: 'agent-1',
            prompt: 'Посмотри страницу https://example.com/page',
            ...inTopic,
          });
          return mockCreateOperation.mock.lastCall![0];
        };
        const { agentConfig, toolSet } = await send();
        // следующее сообщение темы — тот же набор: кэш переписки не сбрасывается
        expect((await send()).toolSet.tools).toEqual(toolSet.tools);
        const runtime = new LobeDeepSeekAI({ apiKey: 'test' }) as any;
        const create = vi
          .spyOn(runtime.client.chat.completions, 'create')
          .mockResolvedValue(new ReadableStream());
        await runtime.chat({
          enabledSearch: await sendsNativeSearch(agentConfig.chatConfig),
          messages: [{ content: 'Посмотри страницу', role: 'user' }],
          model: 'deepseek-flash',
          tools: toolSet.tools,
          ...(level === 'none' && { thinking: { type: 'disabled' } }),
        } as any);
        const sent = (create.mock.calls[0][0] as any).tools.map(
          (tool: any) => tool.function?.name ?? tool.type,
        );
        expect(sent.filter((name: string) => name.startsWith(WEB))).toEqual(
          web.map((name) => `${WEB}____${name}____mcp`),
        );
        expect(sent.includes('deepseek_web_search')).toBe(native);
        if (untrusted) return;

        // тот самый вызов activateTools: раньше state.notFound = ['mcp-arckep-studio-web']
        const activator = (await activatorRuntime.factory({
          toolManifestMap: toolSet.manifestMap,
        } as any)) as any;
        const { state } = await activator.activateTools({ identifiers: [WEB] });
        expect(state.notFound ?? []).toEqual([]);
        expect(state.activatedTools).toMatchObject([{ identifier: WEB }]);
        expect(toolSet.manifestMap[WEB].api.map((item: any) => item.name)).toEqual(['web_fetch']);
      },
    );
  });
});
