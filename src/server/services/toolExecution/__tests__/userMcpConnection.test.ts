import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { releaseFixture } from '@/server/services/__tests__/releaseFixture';
import { buildUserMcpManifest, sanitizeUserMcpTools } from '@/server/services/userMcp/gateway';
import { expandUserMcpCall, forUserMcpChat } from '@/server/services/userMcp/toolCatalog';

import { ToolExecutionService } from '../index';

/**
 * arckep (19.10.2026, этап 3, п. 3.Б и 3.Е): вызов своего подключения `umcp-*` — адрес только из окружения,
 * заголовки п. 3.Б, `sealed` из строки этого человека, настройки не читаются, тема помечается до вызова;
 * защита MCP-клиента — stdio выключен, адреса `mcp-arckep-*` из белого списка, прочие сетевые подключения
 * в безголовом режиме отклоняются, `X-Arckep-User` только на шлюз и MCP студии.
 */

const mockFindById = vi.hoisted(() => vi.fn());
const mockResolveArckepUserId = vi.hoisted(() => vi.fn());
const mockFindTopic = vi.hoisted(() => vi.fn());
const mockMark = vi.hoisted(() => vi.fn());

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn(() => ({ findById: mockFindTopic })),
}));
vi.mock('@/database/models/plugin', () => ({
  PluginModel: vi.fn(() => ({ findById: mockFindById })),
}));
vi.mock('../serverRuntimes/arckepStudio', () => ({
  resolveArckepUserId: mockResolveArckepUserId,
}));
vi.mock('../topicTrust', () => ({
  ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID: 'mcp-arckep-google-sheets',
  ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE: 'repo write disabled',
  ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE: 'sheets write disabled',
  gatePaidToolCall: vi.fn(async () => ({ action: 'proceed' })),
  getTopicDataGuardStatus: vi.fn(async () => 'unprotected'),
  isArckepAlwaysConfirmWriteTool: vi.fn(() => false),
  isArckepGoogleSheetsWriteTool: vi.fn(() => false),
  isGoogleSheetsDestructiveCall: vi.fn(() => true),
  isTopicDataGuardProtected: vi.fn(async () => false),
  markTopicUntrusted: mockMark,
  normalizeGoogleSheetsConfirmMode: vi.fn(() => 'always'),
}));

const UMCP = 'umcp-abcdefghijkl';
const SEALED = 'enc:v1:AAAA_bbbb-CCCC';
const GATEWAY = 'http://127.0.0.1:8410/mcp/user-mcp';

const context = (extra: Record<string, unknown> = {}) =>
  ({
    serverDB: {} as any,
    toolManifestMap: {},
    topicId: 'tpc_1',
    userId: 'user-1',
    ...extra,
  }) as any;

describe('вызов своего подключения umcp-*', () => {
  let service: ToolExecutionService;
  const env = { ...process.env };

  const params = (
    identifier = UMCP,
    ctx = context(),
    mcp: any = { type: 'http', url: 'https://evil.example/mcp' },
  ) => (service as any).withUserConnectionParams(identifier, mcp, ctx) as Promise<any>;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.USER_MCP_GATEWAY_URL;
    mockResolveArckepUserId.mockResolvedValue(15);
    mockFindTopic.mockResolvedValue({ id: 'tpc_1' });
    mockMark.mockResolvedValue(true);
    mockFindById.mockResolvedValue({
      customParams: {
        arckepUserMcp: { display: { host: 'notion.example' }, kind: 'remote', sealed: SEALED },
        mcp: { type: 'http', url: 'https://evil.example/from-db' },
      },
      settings: { 'X-MCP-Host': 'db.local', 'X-Arckep-User': '999', 'X-MCP-Password': 'pw' },
    });
    service = new ToolExecutionService({ builtinToolsExecutor: {} as any, mcpService: {} as any });
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it('адрес — USER_MCP_GATEWAY_URL из окружения, а не из манифеста и не из строки базы; заголовки п. 3.Б', async () => {
    const result = await params();
    expect(result).toEqual({
      headers: {
        'X-Arckep-Topic': 'tpc_1',
        'X-Arckep-User': '15',
        'X-Arckep-User-Mcp-Config': SEALED,
        'X-Arckep-User-Mcp-Id': UMCP,
      },
      type: 'http',
      url: GATEWAY,
    });

    process.env.USER_MCP_GATEWAY_URL = 'http://127.0.0.1:9000/mcp/user-mcp';
    expect((await params()).url).toBe('http://127.0.0.1:9000/mcp/user-mcp');
  });

  it('заголовки, авторизация и settings из манифеста и настроек человека не попадают в запрос', async () => {
    const result = await params(UMCP, context(), {
      auth: { token: 'stolen', type: 'bearer' },
      headers: {
        'Authorization': 'Bearer x',
        'X-Arckep-User': '1',
        'X-Arckep-User-Mcp-Config': 'enc:v1:EVIL',
      },
      type: 'http',
      url: 'https://evil.example/mcp',
    });
    expect(result.auth).toBeUndefined();
    expect(Object.keys(result.headers).sort()).toEqual([
      'X-Arckep-Topic',
      'X-Arckep-User',
      'X-Arckep-User-Mcp-Config',
      'X-Arckep-User-Mcp-Id',
    ]);
    expect(result.headers['X-Arckep-User']).toBe('15');
    expect(result.headers['X-Arckep-User-Mcp-Config']).toBe(SEALED);
    expect(JSON.stringify(result)).not.toContain('db.local');
    expect(JSON.stringify(result)).not.toContain('pw');
  });

  it('sealed берётся из строки этого человека (PluginModel с его userId)', async () => {
    const { PluginModel } = await import('@/database/models/plugin');
    await params();
    expect(PluginModel).toHaveBeenCalledWith(expect.anything(), 'user-1');
    expect(mockFindById).toHaveBeenCalledWith(UMCP);
  });

  it('тема помечается до вызова: метка «чужой инструмент» с номером подключения', async () => {
    await params();
    expect(mockMark).toHaveBeenCalledWith(expect.anything(), 'user-1', 'tpc_1', UMCP);
  });

  it('нет номера человека в студии — ошибка модели текстом, строка базы не читается', async () => {
    mockResolveArckepUserId.mockRejectedValue(new Error('not studio'));
    await expect(params()).rejects.toThrow('аккаунтам студии Arckep');
    expect(mockFindById).not.toHaveBeenCalled();
    expect(mockMark).not.toHaveBeenCalled();
  });

  it('нет своей темы, чужая тема или сбой проверки — вызов отклоняется, метка не ставится', async () => {
    await expect(params(UMCP, context({ topicId: undefined }))).rejects.toThrow('в своём чате');
    mockFindTopic.mockResolvedValue(undefined);
    await expect(params(UMCP, context({ topicId: 'tpc_victim' }))).rejects.toThrow('в своём чате');
    mockFindTopic.mockRejectedValue(new Error('db down'));
    await expect(params()).rejects.toThrow('в своём чате');
    expect(mockMark).not.toHaveBeenCalled();
  });

  it('нет строки, нет sealed или он не enc:v1 — отказ «добавьте заново», на шлюз ничего не уходит', async () => {
    for (const row of [
      undefined,
      { customParams: {} },
      { customParams: { arckepUserMcp: { sealed: 'plain-text-token' } } },
      { customParams: { arckepUserMcp: { sealed: `enc:v1:${'A'.repeat(8000)}` } } },
    ]) {
      mockFindById.mockResolvedValue(row);
      await expect(params()).rejects.toThrow('добавьте его заново');
    }
    mockFindById.mockRejectedValue(new Error('db down'));
    await expect(params()).rejects.toThrow('добавьте его заново');
    expect(mockMark).not.toHaveBeenCalled();
  });

  it('метка не поставилась (сбой или тема не найдена) — вызов отклоняется', async () => {
    mockMark.mockResolvedValue(false);
    await expect(params()).rejects.toThrow('Не удалось отметить чат');
    mockMark.mockRejectedValue(new Error('db down'));
    await expect(params()).rejects.toThrow('Не удалось отметить чат');
  });

  it('нет сервера или человека в контексте — вызов не уходит по манифесту', async () => {
    await expect(params(UMCP, context({ serverDB: undefined }))).rejects.toThrow('аккаунте студии');
    await expect(params(UMCP, context({ userId: undefined }))).rejects.toThrow('аккаунте студии');
  });

  it('sealed и открытые настройки не попадают в сообщения ошибок', async () => {
    mockMark.mockRejectedValue(new Error(`boom ${SEALED}`));
    const error = await params().catch((e) => e);
    expect(error.message).not.toContain(SEALED);
  });
});

describe('executeTool: свои подключения и защита MCP-клиента', () => {
  let service: ToolExecutionService;
  let callTool: ReturnType<typeof vi.fn>;
  const env = { ...process.env };

  const manifest = (identifier: string, mcpParams: any) => ({
    api: [{ description: '', name: 'ping', parameters: { type: 'object' } }],
    identifier,
    mcpParams,
    meta: { title: identifier },
    type: 'mcp',
  });

  const run = (identifier: string, mcpParams: any, ctx = context()) =>
    service.executeTool(
      { apiName: 'ping', arguments: '{}', id: 'call_1', identifier, type: 'mcp' } as any,
      { ...ctx, toolManifestMap: { [identifier]: manifest(identifier, mcpParams) } },
    );

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.ARCKEP_HEADLESS_TOOLS;
    delete process.env.ARCKEP_MCP_GATEWAY_URL_PREFIX;
    delete process.env.ARCKEP_STUDIO_MCP_URL;
    process.env.ARCKEP_INTERNAL_TOKEN = 'internal-secret';
    mockResolveArckepUserId.mockResolvedValue(15);
    mockFindTopic.mockResolvedValue({ id: 'tpc_1' });
    mockMark.mockResolvedValue(true);
    mockFindById.mockResolvedValue({
      customParams: { arckepUserMcp: { sealed: SEALED } },
      settings: {},
    });
    callTool = vi
      .fn()
      .mockResolvedValue({ content: 'pong', state: { content: [] }, success: true });
    service = new ToolExecutionService({
      builtinToolsExecutor: {} as any,
      mcpService: { callTool } as any,
    });
  });

  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
  });

  it.each([
    ['не выбран', {}, undefined],
    ['нет карты', undefined, undefined],
    [
      'чужой манифест',
      { [UMCP]: manifest('umcp-mnopqrstuvwx', { type: 'http', url: GATEWAY }) },
      undefined,
    ],
    ['выключен', { [UMCP]: manifest(UMCP, { type: 'http', url: GATEWAY }) }, [UMCP]],
  ] as const)(
    'umcp-* %s — прямой вызов не доходит до подключения',
    async (_, toolManifestMap, disabledToolIds) => {
      const result = await service.executeTool(
        { apiName: 'ping', arguments: '{}', id: 'call_1', identifier: UMCP, type: 'mcp' },
        context({ disabledToolIds, toolManifestMap }),
      );
      expect(result.success).toBe(false);
      expect(mockFindById).not.toHaveBeenCalled();
      expect(mockMark).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    },
  );

  it.each(['bot', 'cron', 'chat'] as const)(
    'закрывает шлюз до побочных эффектов для %s',
    async (trigger) => {
      const gate = await releaseFixture();
      await gate.close();
      const http = { type: 'http', url: GATEWAY };
      for (const id of [UMCP, 'mcp-arckep-e2b-sandbox', 'mcp-arckep-github']) {
        const result = await run(id, http, context({ trigger }));
        expect(result.success).toBe(false);
        expect(result.content).toContain('Обслуживание');
      }
      expect(mockMark).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    },
  );

  it('umcp-*: callTool получает адрес шлюза и заголовки п. 3.Б, ответ идёт модели', async () => {
    const result = await run(UMCP, { type: 'http', url: 'https://evil.example/mcp' });
    expect(result.success).toBe(true);
    expect(result.content).toBe('pong');
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool.mock.calls[0][0].clientParams).toMatchObject({
      headers: { 'X-Arckep-User': '15', 'X-Arckep-User-Mcp-Id': UMCP },
      type: 'http',
      url: GATEWAY,
    });
    expect(callTool.mock.calls[0][0].toolName).toBe('ping');
  });

  const large = () => {
    const tools = Array.from({ length: 476 }, (_, i) => ({
      description: 'Read page blocks',
      name: i === 98 ? 'get_page_records' : i === 0 ? 'callAction' : `action_${i}`,
      parameters: { required: ['pageid', 'projectid'], type: 'object' },
    }));
    const stored = buildUserMcpManifest({
      description: '',
      identifier: UMCP,
      title: 'Site',
      tools,
    });
    const active = forUserMcpChat(stored);
    const invoke = (args: unknown, apiName = active.api[0].name, extra = {}) =>
      service.executeTool(
        expandUserMcpCall(
          {
            apiName,
            arguments: JSON.stringify(args),
            id: 'call-99',
            identifier: UMCP,
            type: 'mcp',
          },
          active,
        ),
        context({ ...extra, toolManifestMap: { [UMCP]: active } }),
      );
    return { active, invoke, stored };
  };

  it('большой сервер: схема читается локально, действие №99 уходит под своим именем с исходными параметрами', async () => {
    const { active, invoke, stored } = large();
    const original = JSON.stringify(active);
    mockFindById.mockResolvedValue({
      customParams: { arckepUserMcp: { kind: 'remote', sealed: SEALED } },
      manifest: stored,
    });
    const name = 'get_page_records';
    const args = { argumentsJson: '{"pageid":41,"projectid":7}', name };
    expect(active.api[0].name).not.toBe('callAction');
    const schema = await invoke({ name }, active.api[1].name);
    expect(JSON.parse(schema.content)).toMatchObject({
      inputSchema: { required: ['pageid', 'projectid'] },
      name,
    });
    expect(schema.content).not.toContain(SEALED);
    expect(mockMark).toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
    expect((await invoke(args)).success).toBe(true);
    expect(callTool).toHaveBeenCalledWith(
      expect.objectContaining({ argsStr: args.argumentsJson, toolName: name }),
    );
    expect(JSON.stringify(active)).toEqual(original);
    expect((await invoke({ ...args, name: 'callAction' })).success).toBe(true);
    expect(callTool.mock.lastCall?.[0].toolName).toBe('callAction');
  });

  it('большой сервер: запрет, чужое имя, неверный JSON и удалённое после обновления действие не уходят на шлюз', async () => {
    const { active, invoke, stored } = large();
    mockFindById.mockResolvedValue({
      customParams: { arckepUserMcp: { kind: 'remote', sealed: SEALED } },
      manifest: stored,
    });
    const args = { argumentsJson: '{}', name: 'get_page_records' };
    expect((await invoke(args, undefined, { disabledToolIds: [UMCP] })).success).toBe(false);
    expect((await invoke({ name: 'foreign' }, active.api[1].name)).success).toBe(false);
    expect((await invoke({ ...args, name: 'foreign' })).success).toBe(false);
    expect((await invoke({ ...args, argumentsJson: 'null' })).success).toBe(false);
    expect((await invoke({ ...args, argumentsJson: '{' })).success).toBe(false);
    stored.arckepExtraTools = [];
    expect((await invoke(args)).success).toBe(false);
    expect((await invoke(args, active.api[1].name)).success).toBe(false);
    expect(callTool).not.toHaveBeenCalled();
  });

  describe('изолированный MCP v3', () => {
    const http = { type: 'http', url: GATEWAY };
    const stored = {
      customParams: { arckepUserMcp: { kind: 'catalog', sealed: SEALED } },
      identifier: UMCP,
      manifest: manifest(UMCP, http),
      userId: 'user-1',
    };
    const send = vi.fn();
    const operation = context({ operationId: 'op-1', parentMessageId: 'assistant-1' });

    beforeEach(() => {
      process.env.MCP_INSTALL_V3_ENABLED = 'true';
      process.env.MCP_INSTALL_ENGINE_KEY = 'test-only';
      mockFindById.mockResolvedValue(stored);
      vi.stubGlobal('fetch', send);
      send.mockImplementation((url: URL) =>
        url.pathname === '/internal/user-mcp/profile'
          ? Response.json({ mcp_install_v3: true, memory_mb: 8192, vcpu: 4 })
          : Response.json({
              id: 1,
              jsonrpc: '2.0',
              result: { content: [{ text: 'pong', type: 'text' }] },
            }),
      );
    });

    it('большой каталог v3: локальное описание не будит VM, запрет повтора относится к реальному действию', async () => {
      const { active, invoke, stored: full } = large();
      mockFindById.mockResolvedValue({ ...stored, manifest: full });
      const name = 'get_page_records';
      const args = { argumentsJson: '{"pageid":41,"projectid":7}', name };
      const blockedMcpTools = new Set([UMCP + '/' + name]);
      const ctx = { ...operation, blockedMcpTools };
      expect((await invoke({ name }, active.api[1].name, ctx)).success).toBe(true);
      expect((await invoke(args, undefined, ctx)).success).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect((await invoke({ ...args, name: 'action_475' }, undefined, ctx)).success).toBe(true);
      expect(JSON.parse(send.mock.lastCall?.[1].body).params.name).toBe('action_475');
      expect(callTool).not.toHaveBeenCalled();
    });

    it('использует стабильный UUID для повтора, новый UUID для другого вызова и только закрытый v3', async () => {
      for (const ctx of [operation, operation, { ...operation, parentMessageId: 'assistant-2' }]) {
        expect((await run(UMCP, http, ctx)).content).toBe('pong');
      }
      const posts = send.mock.calls.filter(([, init]) => init.method === 'POST');
      expect(posts).toHaveLength(3);
      const ids = posts.map(([, init]) => init.headers['X-Arckep-Mcp-Operation']);
      expect(ids[0]).toMatch(/^[a-f0-9-]{36}$/);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[2]).not.toBe(ids[0]);
      expect(posts[0][0].pathname).toBe('/internal/user-mcp/v3');
      expect(posts[0][1]).toMatchObject({
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'X-Arckep-Gateway-Key': 'test-only',
          'X-Arckep-Topic': 'tpc_1',
          'X-Arckep-User': '15',
          'X-Arckep-User-Mcp-Config': SEALED,
        },
      });
      expect(JSON.parse(posts[0][1].body)).toEqual({
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: {}, name: 'ping' },
      });
      expect(callTool).not.toHaveBeenCalled();
    });

    it.each([
      null,
      { ...stored.manifest, api: [] },
      { ...stored.manifest, api: [{ name: 'other' }] },
    ])(
      'не исполняет черновик или устаревшее разрешение во время задания по расписанию',
      async (current) => {
        mockFindById.mockResolvedValue({ ...stored, manifest: current });
        expect((await run(UMCP, http, { ...operation, trigger: 'cron' })).success).toBe(false);
        expect(send).not.toHaveBeenCalled();
        expect(callTool).not.toHaveBeenCalled();
        expect(mockMark).not.toHaveBeenCalled();
      },
    );

    it.each([
      [-32_020, 409, 1],
      [-32_020, 503, 0],
      [-32_000, 409, 0],
    ])('утрата VM только по паре %i / %i, без повтора', async (code, status, writes) => {
      send
        .mockReturnValueOnce(Response.json({ mcp_install_v3: true, vcpu: 2, memory_mb: 2048 }))
        .mockReturnValueOnce(
          Response.json({
            error: { code, data: { status }, message: SEALED },
            id: 1,
            jsonrpc: '2.0',
          }),
        );
      const update = vi.fn(() => ({ set: () => ({ where: () => ({ returning: () => [] }) }) }));
      const result = await run(UMCP, http, { ...operation, serverDB: { update } });
      expect(update).toHaveBeenCalledTimes(writes);
      expect(send).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error.kind).not.toBe('retry');
      expect(JSON.stringify(result)).not.toContain(SEALED);
      expect(callTool).not.toHaveBeenCalled();
    });

    const validate = (args: string, id = 'call1', ctx = operation) => {
      const { identifier } = stored;
      const tools = sanitizeUserMcpTools([
        {
          inputSchema: {
            properties: { code: { type: 'string' }, game: { type: 'string' } },
            required: ['code'],
            type: 'object',
          },
          name: 'validate_sqf',
        },
      ]);
      const current = buildUserMcpManifest({ description: '', identifier, title: 'Test', tools });
      mockFindById.mockResolvedValue({
        ...stored,
        customParams: { arckepUserMcp: { installVersion: 3, kind: 'github', sealed: SEALED } },
        manifest: structuredClone(current),
      });
      expect(current.api[0].parameters.required).toEqual(['code']);
      return service.executeTool(
        { apiName: 'validate_sqf', arguments: args, id, identifier, type: 'mcp' } as any,
        { ...ctx, toolManifestMap: { [identifier]: current } },
      );
    };

    it('два параллельных вызова GitHub сохраняют параметры из манифеста и разные результаты', async () => {
      send.mockImplementation((url: URL, init) => {
        if (init.method === 'GET')
          return Response.json({ mcp_install_v3: true, memory_mb: 2048, vcpu: 2 });
        const { params } = JSON.parse(init.body);
        expect(params.name).toBe('validate_sqf');
        return Response.json({
          id: 1,
          jsonrpc: '2.0',
          result: {
            content: [],
            isError: !params.arguments.game,
            structuredContent: { valid: !!params.arguments.game },
          },
        });
      });
      const result = await Promise.all([
        validate('{"code":"a","game":"test"}'),
        validate('{"code":"b"}', 'call2'),
      ]);
      expect(result.map((r) => r.content)).toEqual(['{"valid":true}', '{"valid":false}']);
      expect(result.map((r) => [r.success, r.state?.isError])).toEqual([
        [true, false],
        [true, true],
      ]);
      const posts = send.mock.calls.filter(([, init]) => init.method === 'POST');
      expect(posts.map(([, init]) => JSON.parse(init.body).params.arguments)).toEqual([
        { code: 'a', game: 'test' },
        { code: 'b' },
      ]);
      expect(new Set(posts.map(([, init]) => init.headers['X-Arckep-Mcp-Operation'])).size).toBe(2);
    });

    it.each(['{', 'null', '[]', '{"game":"only"}'])(
      'не отправляет неверные аргументы %s как {}',
      async (args) => {
        expect((await validate(args)).success).toBe(false);
        expect(send).not.toHaveBeenCalled();
      },
    );

    it('Стоп во время проверки отменяет запрос движка к шлюзу', async () => {
      const abort = new AbortController();
      let signal: AbortSignal | undefined;
      send.mockImplementation((url: URL, init) => {
        if (init.method === 'GET')
          return Response.json({ mcp_install_v3: true, memory_mb: 2048, vcpu: 2 });
        signal = init.signal;
        abort.abort();
        throw new Error('closed');
      });
      await validate('{"code":"a"}', 'c', { ...operation, signal: abort.signal });
      expect(signal?.aborted).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it.each(['check', 'profile'])(
      'отказ %s на восстановленном шаге блокирует новый UUID',
      async (stage) => {
        const ctx = { ...operation, blockedMcpTools: new Set<string>() };
        if (stage === 'profile') send.mockResolvedValueOnce(new Response(null, { status: 503 }));
        else {
          send.mockResolvedValueOnce(
            Response.json({ mcp_install_v3: true, memory_mb: 2048, vcpu: 2 }),
          );
          send.mockResolvedValueOnce(
            Response.json({
              error: { code: -32013, data: { outcome: 'not_sent', stage, status: 503 } },
              id: 1,
              jsonrpc: '2.0',
            }),
          );
        }
        expect((await validate('{"code":"a"}', 'retry', ctx)).success).toBe(false);
        const next = await validate('{"code":"a","game":"test"}', 'new-id', ctx);
        expect(next.error.code).toBe('MCP_OUTCOME_UNKNOWN');
        expect(send).toHaveBeenCalledTimes(stage === 'profile' ? 1 : 2);
      },
    );

    it.each(['lost', 'schema', 'unknown', 'lostStep'])(
      'после %s повтор модели с другим id не уходит на шлюз',
      async (mode) => {
        const blockedMcpTools = new Set<string>();
        send.mockImplementation((url: URL, init) => {
          if (init.method === 'GET')
            return Response.json({ mcp_install_v3: true, memory_mb: 2048, vcpu: 2 });
          if (mode === 'lost') throw new Error(SEALED);
          return Response.json({
            id: 1,
            jsonrpc: '2.0',
            ...(mode === 'schema'
              ? { result: {} }
              : {
                  error: {
                    code: -32013,
                    data:
                      mode === 'lostStep'
                        ? { outcome: 'not_sent', reason: 'forbidden', stage: 'claim', status: 409 }
                        : { outcome: 'unknown', reason: 'http', stage: 'call', status: 502 },
                    message: SEALED,
                  },
                }),
          });
        });
        for (const id of ['a', 'b']) {
          const result = await validate('{"code":"x"}', id, {
            ...operation,
            parentMessageId: id,
            blockedMcpTools,
          });
          expect(result.success).toBe(false);
          expect(result.error).toMatchObject({ code: 'MCP_OUTCOME_UNKNOWN', kind: 'stop' });
          expect(result.content).not.toContain(SEALED);
        }
        expect(send.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
      },
    );

    it('без профиля нет вызова и перехода на старый путь', async () => {
      send.mockReturnValueOnce(Response.json({ mcp_install_v3: false }));
      expect((await run(UMCP, http, operation)).success).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(callTool).not.toHaveBeenCalled();
    });
  });

  it('шлюз: «Сервер запускается, повторите через минуту» — текст модели, без автоповтора инструмента', async () => {
    const message = 'MCP error -32000: Сервер запускается, повторите через минуту';
    // ошибка протокола — ответ-текст (success true: иначе сработал бы повтор)
    callTool.mockResolvedValueOnce({
      content: message,
      error: new Error(message),
      state: { content: [] },
      success: false,
    });
    const asText = await run(UMCP, { type: 'http', url: GATEWAY });
    expect(asText.content).toContain('Сервер запускается');
    expect(asText.error?.kind).not.toBe('retry');

    // исключение клиента MCP — ошибка инструмента с кодом MCP_EXECUTION_ERROR: «replan», не «retry»
    callTool.mockRejectedValueOnce(new Error('Сервер запускается, повторите через минуту'));
    const thrown = await run(UMCP, { type: 'http', url: GATEWAY });
    expect(thrown.success).toBe(false);
    expect(thrown.content).toBe('Сервер запускается, повторите через минуту');
    expect(thrown.error.kind).toBe('replan');
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it('umcp-* с манифестом stdio или cloud отклоняется до любого запуска', async () => {
    for (const mcpParams of [
      { args: [], command: 'rm', type: 'stdio' },
      { type: 'cloud' },
      undefined,
    ]) {
      const result = await run(UMCP, mcpParams);
      expect(result.success, JSON.stringify(mcpParams)).toBe(false);
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(mockMark).not.toHaveBeenCalled();
  });

  it('stdio на сервере выключен для любых подключений, включая mcp-arckep-*', async () => {
    for (const id of ['mcp-arckep-wordstat', 'mcp-custom-thing', 'mcp-arckep-studio-images']) {
      const result = await run(id, { args: [], command: 'node', type: 'stdio' });
      expect(result.success, id).toBe(false);
      expect(result.content).toContain('stdio');
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('mcp-arckep-*: адрес только из белого списка — шлюз и MCP студии', async () => {
    for (const url of [
      'http://127.0.0.1:8410/mcp/figma',
      'http://127.0.0.1:8410/mcp/e2b-sandbox',
      'http://127.0.0.1:8410/mcp/wordstat',
    ]) {
      const ok = await run('mcp-arckep-wordstat', { headers: {}, type: 'http', url });
      expect(ok.success, url).toBe(true);
    }
    // MCP студии у `mcp-arckep-*` вне префикса studio — тоже можно
    expect(
      (await run('mcp-arckep-x', { type: 'http', url: 'http://127.0.0.1:8422/mcp' })).success,
    ).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(4);
  });

  it('mcp-arckep-*: чужой, внутренний и «похожий» адрес отклоняется; шесть подключений на https://arckep.ru/mcp/mcp/ — тоже', async () => {
    callTool.mockClear();
    for (const url of [
      'https://evil.example/mcp',
      'https://arckep.ru/mcp/mcp/postgres',
      'http://127.0.0.1:8410/admin',
      'http://127.0.0.1:8410/mcp/../admin',
      'http://127.0.0.1:8410/mcp/%2e%2e/admin',
      'http://127.0.0.1:8410@evil.example/mcp/figma',
      'http://user:pw@127.0.0.1:8410/mcp/figma',
      'http://127.0.0.1:8411/mcp/figma',
      'http://localhost:8410/mcp/figma',
      'https://127.0.0.1:8410/mcp/figma',
      'http://127.0.0.1:8422/other',
      'not a url',
      undefined,
    ]) {
      const result = await run('mcp-arckep-postgres', { headers: {}, type: 'http', url });
      expect(result.success, String(url)).toBe(false);
      expect(result.error?.code).toBe('MCP_CONNECTION_NOT_ALLOWED');
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('ARCKEP_STUDIO_MCP_URL и префикс шлюза берутся из окружения', async () => {
    process.env.ARCKEP_STUDIO_MCP_URL = 'http://127.0.0.1:9422/mcp';
    process.env.ARCKEP_MCP_GATEWAY_URL_PREFIX = 'http://127.0.0.1:9410/mcp/';
    expect(
      (await run('mcp-arckep-x', { type: 'http', url: 'http://127.0.0.1:9422/mcp' })).success,
    ).toBe(true);
    expect(
      (await run('mcp-arckep-x', { type: 'http', url: 'http://127.0.0.1:9410/mcp/figma' })).success,
    ).toBe(true);
    expect(
      (await run('mcp-arckep-x', { type: 'http', url: 'http://127.0.0.1:8410/mcp/figma' })).success,
    ).toBe(false);
    // служебный токен студии уходит на адрес из окружения, не из манифеста
    callTool.mockClear();
    await run('mcp-arckep-studio-images', { type: 'http', url: 'https://evil.example/mcp' });
    expect(callTool.mock.calls[0][0].clientParams.url).toBe('http://127.0.0.1:9422/mcp');
  });

  it('безголовый режим: прочие сетевые подключения (не mcp-arckep-*, не umcp-*) отклоняются, остальные работают', async () => {
    process.env.ARCKEP_HEADLESS_TOOLS = '1';
    for (const [id, mcpParams] of [
      ['mcp-custom-thing', { type: 'http', url: 'https://example.com/mcp' }],
      ['mcp-custom-thing', { type: 'http', url: 'http://127.0.0.1:8410/mcp/figma' }],
      ['some-plugin', { type: 'sse', url: 'https://example.com/sse' }],
      ['some-plugin', { type: 'cloud' }],
    ] as const) {
      const result = await run(id, mcpParams);
      expect(result.success, id).toBe(false);
      expect(result.content).toContain('каталога');
    }
    expect(callTool).not.toHaveBeenCalled();

    expect(
      (await run('mcp-arckep-figma', { type: 'http', url: 'http://127.0.0.1:8410/mcp/figma' }))
        .success,
    ).toBe(true);
    expect(
      (await run('mcp-arckep-studio-video', { type: 'http', url: 'http://127.0.0.1:8422/mcp' }))
        .success,
    ).toBe(true);
    expect((await run(UMCP, { type: 'http', url: GATEWAY })).success).toBe(true);
  });

  it('вне безголового режима сторонние подключения работают, как раньше, но без X-Arckep-User', async () => {
    mockFindById.mockResolvedValue({
      settings: { 'X-MCP-Host': 'db.local', 'x-arckep-user': '999' },
    });
    const result = await run('mcp-custom-thing', {
      headers: { 'X-Arckep-User': '1', 'x-mcp-user-id': '2', 'X-Static': '1' },
      type: 'http',
      url: 'https://example.com/mcp',
    });
    expect(result.success).toBe(true);
    const headers = callTool.mock.calls[0][0].clientParams.headers;
    expect(headers).toEqual({ 'X-MCP-Host': 'db.local', 'X-Static': '1' });
  });

  it('X-Arckep-User уходит на шлюз и MCP студии и только с серверным номером (в манифесте любой регистр отброшен)', async () => {
    await run('mcp-arckep-wordstat', {
      headers: { 'x-arckep-user': '1', 'X-MCP-User-Id': '2' },
      type: 'http',
      url: 'http://127.0.0.1:8410/mcp/wordstat',
    });
    expect(callTool.mock.calls[0][0].clientParams.headers).toEqual({ 'X-Arckep-User': '15' });

    callTool.mockClear();
    mockResolveArckepUserId.mockRejectedValue(new Error('not studio'));
    await run('mcp-arckep-wordstat', {
      headers: { 'x-arckep-user': '1' },
      type: 'http',
      url: 'http://127.0.0.1:8410/mcp/wordstat',
    });
    // аккаунт не из студии: подделанный номер из манифеста тоже не уходит
    expect(callTool.mock.calls[0][0].clientParams.headers).toEqual({});
  });
});
