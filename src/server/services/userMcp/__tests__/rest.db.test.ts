// @vitest-environment node
import { createHash } from 'node:crypto';

import type { LobeChatDatabase } from '@lobechat/database';
import {
  agents,
  asyncTasks,
  topics,
  userInstalledPlugins,
  users,
} from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AsyncTaskModel } from '@/database/models/asyncTask';
import { releaseFixture } from '@/server/services/__tests__/releaseFixture';

import ArckepRoutes from '../../../../../packages/openapi/src/routes/arckep.route';
import PluginsRoutes from '../../../../../packages/openapi/src/routes/plugins.route';
import { gatePaidToolCall, markTopicUntrusted } from '../../toolExecution/topicTrust';
import { UserMcpGatewayError } from '../gateway';
import { markInstanceLost } from '../installation';

/**
 * arckep (19.10.2026, этап 3, п. 3.В и 3.Д): REST своих подключений (`/api/v1/plugins/user-mcp`) и решений по
 * подтверждениям (`/api/v1/arckep/topics/:id/confirmations/:id`) на настоящей базе: проверки полей, служебный
 * вход, ошибка шлюза без записи строки, шифротекст `sealed` наружу не уходит ни в одном ответе.
 */

const state = vi.hoisted(() => ({ db: undefined as any }));
const mockList = vi.hoisted(() => vi.fn());

vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: async () => state.db }));
// Keep these REST tests independent of the job worker, model registry and cron runtime.
vi.mock('../../../../../packages/openapi/src/routes/arckep-engine-slot.route', () => ({
  default: { routes: [] },
}));
vi.mock('../../../../../packages/openapi/src/controllers/arckep-cron.controller', () => ({}));
vi.mock('@/server/globalConfig', () => ({}));
vi.mock('@/database/repositories/aiInfra', () => ({}));
vi.mock('@/database/models/agent', () => ({}));
vi.mock('@/database/models/userMemory', () => ({}));
vi.mock('@/database/models/userMemory/preference', () => ({}));
vi.mock('@/server/services/agent', () => ({}));
vi.mock('@/server/services/memory/userMemory/arckepAutoExtract', () => ({}));
vi.mock('@/server/services/projectWorkspace', () => ({}));
vi.mock('@/server/modules/AgentRuntime/arckepSearch', () => ({}));
vi.mock('@/server/modules/AgentRuntime/reasoningLevels', () => ({}));
vi.mock('@/server/modules/AgentRuntime/serverModelParams', () => ({}));
vi.mock('../../toolExecution/serverRuntimes/arckepStudio', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveArckepUserId: async () => 15,
}));
vi.mock('../gateway', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listUserMcpTools: mockList,
}));
// вход: тестовая «служебная» или «ключ API» учётка по заголовку
vi.mock('../../../../../packages/openapi/src/middleware/auth', () => ({
  requireAuth: async (c: any, next: any) => {
    const who = c.req.header('x-test-auth');
    if (!who) return c.json({ error: 'auth' }, 401);
    c.set('userId', c.req.header('x-test-user') ?? 'u1');
    c.set('authType', who);
    await next();
  },
}));

const SEALED = 'enc:v1:AAAA_bbbb-CCCC';
const SEALED_B = 'enc:v1:ZZZZ_yyyy-XXXX';
const ID = 'umcp-abcdefghijkl';
const body = (patch: Record<string, unknown> = {}) => ({
  description: 'Мои заметки',
  display: { host: 'notion.example' },
  identifier: ID,
  kind: 'remote',
  sealed: SEALED,
  title: 'Мой Notion',
  ...patch,
});

// маршруты — экземпляры Hono: запрос идёт через их `.request`, префиксы /plugins и /arckep снимаются
const dispatch = (path: string, init: RequestInit) =>
  path.startsWith('/arckep/')
    ? ArckepRoutes.request(path.slice('/arckep'.length), init)
    : PluginsRoutes.request(path.slice('/plugins'.length) || '/', init);
const call = (
  method: string,
  path: string,
  options: { auth?: string; body?: unknown; user?: string } = {},
) =>
  dispatch(path, {
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers: {
      'Content-Type': 'application/json',
      ...(options.auth === undefined
        ? { 'x-test-auth': 'arckep-service' }
        : options.auth
          ? { 'x-test-auth': options.auth }
          : {}),
      ...(options.user ? { 'x-test-user': options.user } : {}),
    },
    method,
  });

describe('REST своих подключений', () => {
  let db: LobeChatDatabase;
  const tools = [
    { description: 'Поиск', name: 'search', parameters: { type: 'object' } },
    { description: 'Чтение', name: 'read_page', parameters: { type: 'object' } },
  ];
  const rows = (user = 'u1') =>
    db.select().from(userInstalledPlugins).where(eq(userInstalledPlugins.userId, user));

  beforeEach(async () => {
    vi.clearAllMocks();
    db = await getTestDB();
    state.db = db;
    await db.delete(users);
    await db.insert(users).values([{ id: 'u1' }, { id: 'u2' }]);
    mockList.mockResolvedValue(tools);
  });

  describe('POST /plugins/user-mcp', () => {
    it('создаёт строку: manifest из tools/list, customParams с sealed; ответ без шифротекста', async () => {
      const response = await call('POST', '/plugins/user-mcp', { body: body() });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('enc:v1');
      expect(text).not.toContain(SEALED);
      const { data } = JSON.parse(text);
      expect(data).toMatchObject({
        description: 'Мои заметки',
        identifier: ID,
        installed: true,
        title: 'Мой Notion',
        tools: ['search', 'read_page'],
        type: 'customPlugin',
        userMcp: { display: { host: 'notion.example' }, kind: 'remote' },
      });

      // шлюзу — заголовки п. 3.Б без темы
      expect(mockList).toHaveBeenCalledWith({
        dispatchDeadline: expect.any(Number),
        headers: {
          'X-Arckep-User': '15',
          'X-Arckep-User-Mcp-Config': SEALED,
          'X-Arckep-User-Mcp-Id': ID,
        },
      });

      const [row] = await rows();
      expect(row.identifier).toBe(ID);
      expect(row.type).toBe('customPlugin');
      expect(row.customParams).toMatchObject({
        arckepUserMcp: { display: { host: 'notion.example' }, kind: 'remote', sealed: SEALED },
        mcp: { type: 'http', url: 'http://127.0.0.1:8410/mcp/user-mcp' },
      });
      expect(row.manifest).toMatchObject({
        identifier: ID,
        mcpParams: { name: ID, type: 'http', url: 'http://127.0.0.1:8410/mcp/user-mcp' },
        meta: { description: 'Мои заметки', title: 'Мой Notion' },
        type: 'mcp',
      });
      expect((row.manifest as any).api.map((api: any) => api.name)).toEqual([
        'search',
        'read_page',
      ]);
      expect(row.settings).toEqual({});
    });

    it('только служебный вход студии: ключ API и вход без прав не создают, шлюз не зовётся', async () => {
      expect(
        (await call('POST', '/plugins/user-mcp', { auth: 'apikey', body: body() })).status,
      ).toBe(403);
      expect((await call('POST', '/plugins/user-mcp', { auth: '', body: body() })).status).toBe(
        401,
      );
      expect(mockList).not.toHaveBeenCalled();
      expect(await rows()).toHaveLength(0);
    });

    it.each([
      ['префикс mcp-arckep- запрещён', { identifier: 'mcp-arckep-abcdefghij' }],
      ['идентификатор не по формату (заглавные)', { identifier: 'umcp-ABCDEFGHIJKL' }],
      ['идентификатор короче 12', { identifier: 'umcp-abcdefghijk' }],
      ['идентификатор длиннее 12', { identifier: 'umcp-abcdefghijklm' }],
      ['неизвестный вид', { kind: 'stdio' }],
      ['sealed — открытый текст', { sealed: 'my-secret-token' }],
      ['sealed без base64url', { sealed: 'enc:v1:abc def' }],
      ['sealed с переводом строки', { sealed: 'enc:v1:abc\nX-Evil: 1' }],
      ['sealed длиннее 8000', { sealed: `enc:v1:${'A'.repeat(8000)}` }],
      ['пустое название', { title: '   ' }],
      ['название длиннее 80', { title: 'x'.repeat(81) }],
      ['описание длиннее 300', { description: 'x'.repeat(301) }],
      ['display — не строки', { display: { host: 5 } }],
      ['значение display длиннее 200', { display: { host: 'x'.repeat(201) } }],
      [
        'display больше 10 полей',
        { display: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])) },
      ],
      ['лишнее поле token', { token: 'plain-secret' }],
      ['лишнее поле url', { url: 'https://example.com/mcp' }],
    ])('поля: %s → 400, ничего не записано', async (_name, patch) => {
      const response = await call('POST', '/plugins/user-mcp', { body: body(patch) });
      expect(response.status).toBe(400);
      expect(mockList).not.toHaveBeenCalled();
      expect(await rows()).toHaveLength(0);
    });

    it('description можно не передавать: описание по умолчанию называет сервер и число инструментов', async () => {
      const { description: _omit, ...rest } = body();
      const response = await call('POST', '/plugins/user-mcp', { body: rest });
      expect(response.status).toBe(200);
      expect((await response.json()).data.description).toContain('инструментов — 2');
    });

    it('ошибка шлюза — его русский текст и статус, строка не пишется', async () => {
      for (const [message, status] of [
        ['Недостаточно средств на балансе', 402],
        ['Адрес внутренней сети запрещён', 400],
        ['Сервер не ответил за 2 минуты', 504],
      ] as const) {
        mockList.mockRejectedValueOnce(new UserMcpGatewayError(message, status, status !== 504));
        const response = await call('POST', '/plugins/user-mcp', { body: body() });
        expect(response.status).toBe(status);
        const json = await response.json();
        expect(json.error).toBe(message);
        expect(json.success).toBe(false);
        expect(await db.select().from(asyncTasks)).toHaveLength(status === 504 ? 1 : 0);
      }
      expect((await call('POST', '/plugins/user-mcp', { body: body() })).status).toBe(409);
      expect(mockList).toHaveBeenCalledTimes(3);
      expect(await rows()).toHaveLength(0);
    });

    it('шлюз ответил без единого инструмента — 422, строки нет', async () => {
      mockList.mockResolvedValueOnce([]);
      const response = await call('POST', '/plugins/user-mcp', { body: body() });
      expect(response.status).toBe(422);
      expect(await rows()).toHaveLength(0);
      expect(await db.select().from(asyncTasks)).toHaveLength(0);
    });

    it('последнее место занято до шлюза и скрыто от пользователя, другой владелец не ждёт', async () => {
      const gate = await releaseFixture();
      const create = (kind: string, identifier = ID, user = 'u1') =>
        call('POST', '/plugins/user-mcp', { body: body({ identifier, kind }), user });
      const other = 'umcp-remote000000';
      for (const phase of ['mcp-rights', 'sandbox-start']) {
        await gate.close(phase);
        expect((await create('github')).status).toBe(503);
        expect(await db.select().from(asyncTasks)).toHaveLength(0);
        await gate.open(phase);
      }
      const selected = ['umcp-000000000000'];
      await db.insert(agents).values({ plugins: selected, userId: 'u1' });
      await db.insert(userInstalledPlugins).values(
        Array.from({ length: 9 }, (_, i) => ({
          identifier: 'umcp-' + String(i).padStart(12, '0'),
          type: 'customPlugin' as const,
          userId: 'u1',
        })),
      );
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<typeof tools>();
      mockList.mockImplementationOnce(() => {
        started.resolve();
        return reply.promise;
      });
      const waiting = create('github');
      await started.promise;
      try {
        const [marker] = await db.select().from(asyncTasks);
        expect(marker).toMatchObject({ metadata: { identifier: ID }, status: null });
        const tasks = new AsyncTaskModel(db, 'u1');
        expect(await tasks.findById(marker.id)).toBeUndefined();
        await tasks.delete(marker.id);
        for (const path of ['/plugins', '/plugins/catalog']) {
          const response = await call('GET', path);
          expect(response.status).toBe(200);
          expect(await response.text()).not.toContain(ID);
        }
        expect((await call('POST', '/plugins/user-mcp/' + ID + '/refresh')).status).toBe(404);
        expect((await create('catalog', other)).status).toBe(409);
        expect((await create('remote', other)).status).toBe(409);
        expect((await create('github')).status).toBe(409);
        expect((await create('remote', other, 'u2')).status).toBe(200);
        expect(mockList).toHaveBeenCalledTimes(2);
        await gate.close('mcp-rights');
      } finally {
        reply.resolve(tools);
      }
      expect((await waiting).status).toBe(200);
      expect(await gate.active('mcp-rights')).toHaveLength(0);
      await gate.open('mcp-rights');
      expect((await create('catalog', other)).status).toBe(409);
      expect(mockList).toHaveBeenCalledTimes(2);
      expect(await rows()).toHaveLength(10);
      expect(await db.select().from(asyncTasks)).toHaveLength(0);
      expect((await create('github')).status).toBe(200);
      expect(await rows()).toHaveLength(10);
      expect(await db.select({ plugins: agents.plugins }).from(agents)).toEqual([
        { plugins: selected },
      ]);
    });

    it('истёкший резерв не позволяет позднему ответу перезаписать новое подключение', async () => {
      const create = (sealed: string) =>
        call('POST', '/plugins/user-mcp', { body: body({ kind: 'catalog', sealed }) });
      mockList.mockImplementationOnce(async () => {
        await db
          .update(asyncTasks)
          .set({ createdAt: new Date(0) })
          .where(eq(asyncTasks.userId, 'u1'));
        expect((await create(SEALED_B)).status).toBe(200);
        return tools;
      });
      expect((await create(SEALED)).status).toBe(409);
      expect((await rows())[0].customParams).toMatchObject({ arckepUserMcp: { sealed: SEALED_B } });
      expect(mockList).toHaveBeenCalledTimes(2);
    });

    it('повтор с тем же идентификатором обновляет строку этого человека, чужую не трогает', async () => {
      await call('POST', '/plugins/user-mcp', { body: body() });
      await call('POST', '/plugins/user-mcp', { body: body({ sealed: SEALED_B, title: 'Новый' }) });
      const mine = await rows();
      expect(mine).toHaveLength(1);
      expect((mine[0].customParams as any).arckepUserMcp.sealed).toBe(SEALED_B);
      expect(await rows('u2')).toHaveLength(0);

      await call('POST', '/plugins/user-mcp', { body: body(), user: 'u2' });
      expect((await rows('u2'))[0].identifier).toBe(ID);
      expect((await rows())[0].customParams).toMatchObject({ arckepUserMcp: { sealed: SEALED_B } });
    });
  });

  describe('MCP v3', () => {
    const endpoint = '/plugins/user-mcp/' + ID + '/installation';
    const draft = body({ display: { repo: 'demo/project' }, kind: 'github' });
    const save = (data: unknown = draft) => call('POST', '/plugins/user-mcp/draft', { body: data });
    const version = createHash('sha256').update(SEALED, 'utf8').digest('hex');
    const attempt = '156267de-4cf7-4691-85d5-863b41545770';
    const second = '156267de-4cf7-4691-85d5-863b41545771';
    const install = (id = attempt, hash = version) =>
      call('POST', endpoint, { body: { attempt_id: id, config_version: hash } });
    const get = async () => (await (await call('GET', endpoint)).json()).data;
    const rpc = (items = [{ name: 'ping' }]) =>
      Response.json({ id: 1, jsonrpc: '2.0', result: { tools: items } });
    const gateway = vi.fn();
    const action = vi.fn();
    const result = vi.fn();

    beforeEach(() => {
      vi.stubEnv('MCP_INSTALL_V3_ENABLED', 'true');
      vi.stubEnv('MCP_INSTALL_ENGINE_KEY', 'mock-key');
      vi.stubGlobal('fetch', gateway);
      action.mockImplementation(() => rpc());
      result.mockImplementation(() => new Response(null, { status: 404 }));
      gateway.mockImplementation((url: URL, init: RequestInit) => {
        switch (url.pathname) {
          case '/internal/user-mcp/profile': {
            return Response.json({ mcp_install_v3: true, memory_mb: 2048, vcpu: 2 });
          }
          case '/internal/user-mcp/result': {
            return result(init);
          }
          case '/internal/user-mcp/v3': {
            return action(init);
          }
          default: {
            throw new Error('Unexpected gateway URL');
          }
        }
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it('черновик виден только владельцу в каталоге, запуск и обновление закрыты даже при откате', async () => {
      const response = await save();
      const text = await response.text();
      expect(text).not.toMatch(/enc:v1:|installVersion|attempts/);
      const summary = JSON.parse(text).data;
      expect(summary).toMatchObject({
        identifier: ID,
        installed: false,
        title: draft.title,
        tools: [],
        userMcp: { display: draft.display, kind: draft.kind },
      });
      const [row] = await rows();
      expect(row.manifest).toBeNull();
      expect(row.customParams).toMatchObject({
        arckepUserMcp: { installVersion: 3, sealed: SEALED },
      });
      expect((await save()).status).toBe(200);
      expect((await save({ ...draft, sealed: SEALED_B })).status).toBe(409);
      expect(await get()).toEqual({
        attempt_id: null,
        config_version: version,
        connection_id: ID,
        kind: 'github',
        ready: false,
        tool_count: 0,
      });
      expect((await (await call('GET', '/plugins/catalog')).json()).data.plugins).toContainEqual(
        summary,
      );
      expect(await (await call('GET', '/plugins')).text()).not.toContain(ID);
      expect(await (await call('GET', '/plugins/catalog', { user: 'u2' })).text()).not.toContain(
        ID,
      );
      expect((await call('GET', endpoint, { user: 'u2' })).status).toBe(404);
      expect((await call('GET', endpoint, { auth: 'apikey' })).status).toBe(403);
      expect(
        (await call('POST', '/plugins/user-mcp/draft', { auth: 'apikey', body: draft })).status,
      ).toBe(403);
      expect(
        (
          await call('POST', endpoint, {
            auth: 'apikey',
            body: { attempt_id: attempt, config_version: version },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call('POST', endpoint, {
            body: { attempt_id: attempt, config_version: version, ready: true },
          })
        ).status,
      ).toBe(400);
      expect((await install(attempt, 'f'.repeat(64))).status).toBe(409);
      expect((await call('POST', '/plugins/' + ID + '/install')).status).toBe(404);
      for (const enabled of ['true', 'false']) {
        vi.stubEnv('MCP_INSTALL_V3_ENABLED', enabled);
        expect((await call('POST', '/plugins/user-mcp', { body: draft })).status).toBe(409);
        expect((await call('POST', '/plugins/user-mcp/' + ID + '/refresh')).status).toBe(409);
      }
      expect((await install()).status).toBe(503);
      expect((await save()).status).toBe(503);
      expect(mockList).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
    });

    it('конкурирующие подтверждения и потеря ответа после записи дают ровно один список', async () => {
      await save();
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<Response>();
      action.mockImplementationOnce(() => {
        started.resolve();
        return reply.promise;
      });
      const first = install();
      await started.promise;
      expect(await get()).toMatchObject({ attempt_id: attempt, ready: false });
      expect((await install(second)).status).toBe(409);
      expect((await install()).status).toBe(409);
      reply.resolve(rpc());
      expect((await first).status).toBe(200);
      const status = await get();
      expect(status).toEqual({
        attempt_id: attempt,
        config_version: version,
        connection_id: ID,
        kind: 'github',
        ready: true,
        tool_count: 1,
      });
      expect((await (await install()).json()).data).toEqual(status);
      expect((await install(second)).status).toBe(409);
      expect(action).toHaveBeenCalledTimes(1);
      expect(action.mock.calls[0][0]).toMatchObject({
        cache: 'no-store',
        redirect: 'error',
        method: 'POST',
        headers: {
          'X-Arckep-User': '15',
          'X-Arckep-Gateway-Key': 'mock-key',
          'X-Arckep-Mcp-Attempt': attempt,
          'X-Arckep-User-Mcp-Config': SEALED,
          'X-Arckep-User-Mcp-Id': ID,
        },
      });
      expect(JSON.parse(action.mock.calls[0][0].body)).toEqual({
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/list',
        params: {},
      });
      expect((await rows())[0].customParams).toMatchObject({
        arckepUserMcp: { installVersion: 3 },
      });
      expect(await (await call('GET', '/plugins')).text()).not.toContain(SEALED);
    });

    it('не захватывает попытку во время паузы и выдаёт поздний результат без повторной установки', async () => {
      const gate = await releaseFixture();
      await gate.close('mcp-rights');
      expect((await save()).status).toBe(503);
      expect(await rows()).toHaveLength(0);
      await gate.open('mcp-rights');
      await save();
      await gate.close();
      expect((await install()).status).toBe(503);
      expect(await get()).toMatchObject({ attempt_id: null, ready: false });
      expect(gateway).not.toHaveBeenCalled();
      expect(await gate.uncertain('mcp-rights')).toEqual([]);
      await gate.open();
      action.mockRejectedValueOnce(new Error('lost'));
      expect((await install()).status).toBe(503);
      expect(await gate.uncertain()).toHaveLength(1);
      await gate.close();
      await gate.close('mcp-rights');
      result.mockImplementation(() => Response.json({ tools: [{ name: 'late' }] }));
      expect(await get()).toMatchObject({ attempt_id: attempt, ready: true });
      expect((await call('DELETE', '/plugins/' + ID)).status).toBe(503);
      expect(action).toHaveBeenCalledTimes(1);
      expect(await gate.uncertain()).toHaveLength(1);
    });

    it('поздний список после 503 фиксируется через GET один раз, после утраты VM старый кэш не оживляет его', async () => {
      await save();
      action.mockReturnValueOnce(
        Response.json({ id: 1, jsonrpc: '2.0', error: { data: { status: 503 }, message: SEALED } }),
      );
      const failure = await install();
      expect(failure.status).toBe(503);
      expect(await failure.text()).not.toContain(SEALED);
      expect(await get()).toMatchObject({ ready: false });
      result.mockImplementation(() => Response.json({ tools: [{ name: 'find' }] }));
      expect(await get()).toMatchObject({ attempt_id: attempt, ready: true });
      expect(result.mock.calls[1][0]).toMatchObject({
        method: 'GET',
        headers: { 'X-Arckep-Mcp-Attempt': attempt },
      });
      const [ready] = await rows();
      await markInstanceLost(db, ready);
      expect(await get()).toMatchObject({ attempt_id: attempt, ready: false, tool_count: 0 });
      expect((await install()).status).toBe(409);
      expect(action).toHaveBeenCalledTimes(1);
      expect(result).toHaveBeenCalledTimes(2);
      expect((await install(second)).status).toBe(200);
      await markInstanceLost(db, ready);
      expect(await get()).toMatchObject({ attempt_id: second, ready: true });
      expect((await rows())[0].customParams).toMatchObject({
        arckepUserMcp: { installVersion: 3, sealed: SEALED },
      });
    });

    it('два черновика конкурируют за последнее место, без раскрытия лишних полей', async () => {
      const bad = await save({
        ...draft,
        display: { ...draft.display, token: 'must-stay-private' },
      });
      expect(bad.status).toBe(400);
      expect(await bad.text()).not.toContain('must-stay-private');
      const request = (i: number) =>
        save({ ...draft, identifier: 'umcp-' + String(i).padStart(12, '0') });
      for (let i = 0; i < 9; i++) expect((await request(i)).status).toBe(200);
      const responses = await Promise.all([request(9), request(10)]);
      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(await rows()).toHaveLength(10);
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      ['другой идентификатор', 'umcp-remote000001', 'Достигнут предел подключений'],
      ['тот же идентификатор', ID, 'Состояние подключения изменилось'],
    ])('HTTPS и черновик при девяти подключениях, %s', async (_, identifier, error) => {
      const ready = 'umcp-remote000000';
      const remote = (id: string) =>
        call('POST', '/plugins/user-mcp', { body: body({ identifier: id, sealed: SEALED_B }) });
      expect((await remote(ready)).status).toBe(200);
      await db.insert(agents).values({ plugins: [ready], userId: 'u1' });
      for (let i = 0; i < 8; i++) {
        expect(
          (await save({ ...draft, identifier: 'umcp-' + String(i).padStart(12, '0') })).status,
        ).toBe(200);
      }
      expect(await rows()).toHaveLength(9);

      // Finish a competing draft while the HTTPS list is still in flight.
      const started = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<typeof tools>();
      mockList.mockImplementationOnce(() => {
        started.resolve();
        return reply.promise;
      });
      const waiting = remote(identifier);
      await started.promise;
      const saved = await save();
      reply.resolve(tools);
      const lost = await waiting;
      expect(saved.status).toBe(200);
      const mine = await rows();
      expect.soft(mine.length).toBe(10);
      expect.soft(mine.find((row) => row.identifier === ID)).toMatchObject({
        customParams: { arckepUserMcp: { installVersion: 3, kind: 'github', sealed: SEALED } },
        manifest: null,
      });
      expect(lost.status).toBe(409);
      expect(await lost.json()).toMatchObject({ error, success: false });
      expect((await remote(ready)).status).toBe(200);
      expect((await call('POST', '/plugins/user-mcp/' + ready + '/refresh')).status).toBe(200);
      expect(await rows()).toHaveLength(10);
      expect(await db.select({ plugins: agents.plugins }).from(agents)).toEqual([
        { plugins: [ready] },
      ]);
      expect(gateway).not.toHaveBeenCalled();
    });

    it('запоздалое обновление HTTPS не заменяет черновик, созданный после удаления', async () => {
      const remote = () => call('POST', '/plugins/user-mcp', { body: body() });
      expect((await remote()).status).toBe(200);
      mockList.mockImplementationOnce(async () => {
        await call('DELETE', '/plugins/' + ID);
        await save({ ...draft, sealed: SEALED_B });
        return tools;
      });
      expect((await remote()).status).toBe(409);
      expect(await get()).toMatchObject({ attempt_id: null, kind: 'github', ready: false });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('удаление и замена во время запроса не позволяют вернуть прежний список', async () => {
      await save();
      action.mockImplementationOnce(async () => {
        await call('DELETE', '/plugins/' + ID);
        await save({ ...draft, sealed: SEALED_B });
        return rpc();
      });
      expect((await install()).status).toBe(409);
      expect(await get()).toMatchObject({ attempt_id: null, ready: false });
      expect((await rows())[0].manifest).toBeNull();
    });

    it('непригодный список, несогласованный профиль и пустой ключ не открывают инструменты', async () => {
      await save();
      action.mockReturnValueOnce(rpc([{ name: 'invalid name' }]));
      expect((await install()).status).toBe(422);
      gateway.mockReturnValueOnce(Response.json({ mcp_install_v3: false }));
      expect((await install(second)).status).toBe(503);
      expect((await install()).status).toBe(409);
      vi.stubEnv('MCP_INSTALL_ENGINE_KEY', '');
      expect((await install('156267de-4cf7-4691-85d5-863b41545772')).status).toBe(503);
      expect(await get()).toMatchObject({ ready: false });
      expect(action).toHaveBeenCalledTimes(1);
      expect(mockList).not.toHaveBeenCalled();
    });

    it('старый готовый каталог не запускается повторно, HTTPS остаётся на прежнем пути', async () => {
      vi.stubEnv('MCP_INSTALL_V3_ENABLED', 'false');
      await call('POST', '/plugins/user-mcp', { body: body({ kind: 'catalog' }) });
      vi.stubEnv('MCP_INSTALL_V3_ENABLED', 'true');
      expect(await get()).toMatchObject({
        attempt_id: null,
        kind: 'catalog',
        ready: true,
        tool_count: 2,
      });
      expect((await install()).status).toBe(409);
      expect((await call('POST', '/plugins/user-mcp/' + ID + '/refresh')).status).toBe(409);
      await markInstanceLost(db, (await rows())[0]);
      expect(await get()).toMatchObject({ attempt_id: null, ready: false });
      expect((await save(body())).status).toBe(400);
      expect((await call('POST', '/plugins/user-mcp', { body: body(), user: 'u2' })).status).toBe(
        200,
      );
      expect((await call('GET', endpoint, { user: 'u2' })).status).toBe(400);
      expect(
        (await call('POST', '/plugins/user-mcp/' + ID + '/refresh', { user: 'u2' })).status,
      ).toBe(200);
      expect(gateway).not.toHaveBeenCalled();
    });
  });

  describe('список, настройки, удаление, обновление', () => {
    beforeEach(async () => {
      await call('POST', '/plugins/user-mcp', { body: body() });
    });

    it('GET /plugins отдаёт своё подключение с userMcp и без шифротекста', async () => {
      const response = await call('GET', '/plugins');
      const text = await response.text();
      expect(text).not.toContain('enc:v1');
      const mine = JSON.parse(text).data.plugins.find((p: any) => p.identifier === ID);
      expect(mine.userMcp).toEqual({ display: { host: 'notion.example' }, kind: 'remote' });
      expect(Object.keys(mine).sort()).toEqual(
        [
          'description',
          'identifier',
          'installed',
          'publicSettings',
          'secretFilled',
          'settingsFilled',
          'title',
          'tools',
          'type',
          'userMcp',
        ].sort(),
      );
      expect(mine).toMatchObject({ publicSettings: {}, secretFilled: false });
    });

    it('каталог: свои umcp-* этого человека (installed: true, с userMcp), чужих нет; установить из каталога нельзя', async () => {
      // у человека B (u2) своё подключение с другим идентификатором
      const other = 'umcp-zzzzzzzzzzzz';
      await call('POST', '/plugins/user-mcp', {
        body: body({
          display: { host: 'other.example' },
          identifier: other,
          title: 'Чужой сервер',
        }),
        user: 'u2',
      });

      const catalogOf = async (user?: string) => {
        const response = await call('GET', '/plugins/catalog', { user });
        const text = await response.text();
        expect(text).not.toContain('enc:v1');
        return JSON.parse(text).data.plugins as any[];
      };

      const mine = (await catalogOf()).filter((p) => p.identifier.startsWith('umcp-'));
      expect(mine.map((p) => p.identifier)).toEqual([ID]);
      expect(mine[0]).toMatchObject({
        description: 'Мои заметки',
        installed: true,
        title: 'Мой Notion',
        tools: ['search', 'read_page'],
        userMcp: { display: { host: 'notion.example' }, kind: 'remote' },
      });

      const theirs = (await catalogOf('u2')).filter((p) => p.identifier.startsWith('umcp-'));
      expect(theirs.map((p) => p.identifier)).toEqual([other]);
      expect(theirs[0].userMcp).toEqual({ display: { host: 'other.example' }, kind: 'remote' });

      // у человека без своих подключений их в каталоге нет
      await db.insert(users).values({ id: 'u3' });
      expect((await catalogOf('u3')).some((p) => p.identifier.startsWith('umcp-'))).toBe(false);

      // установить из каталога нельзя ни своё, ни чужое
      expect((await call('POST', `/plugins/${ID}/install`, { user: 'u2' })).status).toBe(404);
      expect((await call('POST', `/plugins/${ID}/install`)).status).toBe(404);
    });

    it('PATCH настроек для umcp-* отклоняется: ключи зашифрованы целиком', async () => {
      const response = await call('PATCH', `/plugins/${ID}`, {
        body: { settings: { 'X-MCP-Host': 'x' } },
      });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('нет настроек');
      expect((await rows())[0].settings).toEqual({});
    });

    it('DELETE удаляет только строку этого человека', async () => {
      await call('POST', '/plugins/user-mcp', { body: body(), user: 'u2' });
      expect((await call('DELETE', `/plugins/${ID}`)).status).toBe(200);
      expect(await rows()).toHaveLength(0);
      expect(await rows('u2')).toHaveLength(1);
    });

    it('refresh: перечитывает инструменты, название и описание остаются; ответ без шифротекста', async () => {
      mockList.mockResolvedValueOnce([
        { description: 'Новый', name: 'create_page', parameters: { type: 'object' } },
      ]);
      const response = await call('POST', `/plugins/user-mcp/${ID}/refresh`);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('enc:v1');
      expect(JSON.parse(text).data).toMatchObject({
        description: 'Мои заметки',
        title: 'Мой Notion',
        tools: ['create_page'],
      });
      expect(mockList).toHaveBeenLastCalledWith({
        headers: expect.objectContaining({
          'X-Arckep-User-Mcp-Config': SEALED,
          'X-Arckep-User-Mcp-Id': ID,
          // шлюз держит список в кэше 10 минут: при обновлении просим читать заново
          'X-Arckep-User-Mcp-Refresh': '1',
        }),
      });
      expect(((await rows())[0].manifest as any).api.map((api: any) => api.name)).toEqual([
        'create_page',
      ]);
      expect((await rows())[0].customParams).toMatchObject({ arckepUserMcp: { sealed: SEALED } });
    });

    it('refresh сохраняет все действия для повторного открытия списка и прежний ключ', async () => {
      const many = Array.from({ length: 476 }, (_, i) => ({
        ...tools[0],
        name: i === 98 ? 'get_page_records' : `action_${i}`,
      }));
      mockList.mockResolvedValueOnce(many);
      const response = await call('POST', `/plugins/user-mcp/${ID}/refresh`);
      const expected = many.map((t) => t.name);
      expect((await response.json()).data.tools).toEqual(expected);
      const list = await call('GET', '/plugins');
      const text = await list.text();
      expect(text).not.toContain(SEALED);
      expect(
        JSON.parse(text).data.plugins.find((row: { identifier: string }) => row.identifier === ID)
          .tools,
      ).toEqual(expected);
      const [saved] = await rows();
      expect(saved.customParams).toMatchObject({ arckepUserMcp: { sealed: SEALED } });
      // A previous slot reads only the safe inline part of the manifest.
      expect(saved.manifest?.api).toHaveLength(60);
    });

    it('refresh: чужое и несуществующее подключение — 404, обычный ключ API — 403, ошибка шлюза — её текст', async () => {
      expect((await call('POST', `/plugins/user-mcp/${ID}/refresh`, { user: 'u2' })).status).toBe(
        404,
      );
      expect((await call('POST', '/plugins/user-mcp/umcp-zzzzzzzzzzzz/refresh')).status).toBe(404);
      expect(
        (await call('POST', `/plugins/user-mcp/${ID}/refresh`, { auth: 'apikey' })).status,
      ).toBe(403);
      // не по формату — 400 до базы
      expect((await call('POST', '/plugins/user-mcp/mcp-arckep-figma/refresh')).status).toBe(400);

      mockList.mockRejectedValueOnce(new UserMcpGatewayError('Сервер не ответил за 2 минуты', 504));
      const failed = await call('POST', `/plugins/user-mcp/${ID}/refresh`);
      expect(failed.status).toBe(504);
      expect((await failed.json()).error).toBe('Сервер не ответил за 2 минуты');
      // прежний manifest цел
      expect(((await rows())[0].manifest as any).api).toHaveLength(2);
    });

    it('refresh: у строки нет sealed — 409 «добавьте заново»', async () => {
      await db
        .update(userInstalledPlugins)
        .set({ customParams: { mcp: { type: 'http', url: 'x' } } as any })
        .where(and(eq(userInstalledPlugins.userId, 'u1'), eq(userInstalledPlugins.identifier, ID)));
      const response = await call('POST', `/plugins/user-mcp/${ID}/refresh`);
      expect(response.status).toBe(409);
    });
  });
});

describe('REST подтверждений платных запусков', () => {
  let db: LobeChatDatabase;
  const topicId = 'tpc_rest';
  const toolCall = {
    apiName: 'create_image',
    arguments: '{"prompt":"кот"}',
    identifier: 'mcp-arckep-studio-images',
  };

  const ask = async (request = toolCall) => {
    const held = await gatePaidToolCall(db, 'u1', topicId, request);
    if (held.action !== 'blocked') throw new Error('unreachable');
    return JSON.parse(
      held.content
        .split('\n')
        .find((l) => l.startsWith('ARCKEP_CONFIRM '))!
        .slice(15),
    ).id as string;
  };
  const decide = (
    id: string,
    action: unknown,
    options: { auth?: string; topic?: string; user?: string } = {},
  ) =>
    call('POST', `/arckep/topics/${options.topic ?? topicId}/confirmations/${id}`, {
      auth: options.auth,
      body: { action },
      user: options.user,
    });

  beforeEach(async () => {
    db = await getTestDB();
    state.db = db;
    await db.delete(users);
    await db.insert(users).values([{ id: 'u1' }, { id: 'u2' }]);
    await db.insert(topics).values([
      { id: topicId, title: 'моя', userId: 'u1' },
      { id: 'tpc_u2', title: 'чужая', userId: 'u2' },
    ]);
    await markTopicUntrusted(db, 'u1', topicId, ID);
  });

  it('одобрить → {status: approved}; повтор вызова выполняется один раз', async () => {
    const id = await ask();
    const response = await decide(id, 'approve');
    expect(response.status).toBe(200);
    expect((await response.json()).data).toEqual({ status: 'approved' });
    // двойной щелчок
    expect((await (await decide(id, 'approve')).json()).data).toEqual({ status: 'approved' });
    expect(await gatePaidToolCall(db, 'u1', topicId, toolCall)).toEqual({ action: 'proceed' });
    // уже выполнено → 409
    expect((await decide(id, 'approve')).status).toBe(409);
  });

  it('отклонить → {status: rejected}; потом одобрить уже нельзя (409)', async () => {
    const id = await ask();
    expect((await (await decide(id, 'reject')).json()).data).toEqual({ status: 'rejected' });
    expect((await decide(id, 'approve')).status).toBe(409);
    expect(await gatePaidToolCall(db, 'u1', topicId, toolCall)).toMatchObject({
      code: 'ARCKEP_CONFIRMATION_REJECTED',
    });
  });

  it('просроченный запрос — 410', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
      const id = await ask();
      vi.setSystemTime(new Date('2026-10-19T12:16:00Z'));
      const response = await decide(id, 'approve');
      expect(response.status).toBe(410);
      expect((await response.json()).error).toContain('устарел');
    } finally {
      vi.useRealTimers();
    }
  });

  it('чужая тема и чужой запрос — 404, статус не меняется; несуществующий номер — 404', async () => {
    const id = await ask();
    expect((await decide(id, 'approve', { user: 'u2' })).status).toBe(404);
    expect((await decide(id, 'approve', { topic: 'tpc_u2' })).status).toBe(404);
    expect((await decide('cfm_00000000000000000000', 'approve')).status).toBe(404);
    expect(await gatePaidToolCall(db, 'u1', topicId, toolCall)).toMatchObject({
      code: 'ARCKEP_CONFIRMATION_REQUIRED',
    });
  });

  it('только служебный вход студии; поля проверяются', async () => {
    const id = await ask();
    expect((await decide(id, 'approve', { auth: 'apikey' })).status).toBe(403);
    expect((await decide(id, 'maybe')).status).toBe(400);
    expect((await decide('cfm_short', 'approve')).status).toBe(400);
    expect((await decide(id, 'approve', { auth: '' })).status).toBe(401);
    const extra = await call('POST', `/arckep/topics/${topicId}/confirmations/${id}`, {
      body: { action: 'approve', userId: 'u2' },
    });
    expect(extra.status).toBe(400);
  });

  describe('«любые сайты» (#bug-410)', () => {
    const page = {
      apiName: 'web_fetch',
      arguments: '{"request":{"url":"https://example.com/page"}}',
      identifier: 'mcp-arckep-studio-web',
    };
    const put = (body: unknown, options: { auth?: string; user?: string } = {}) =>
      call('PUT', '/arckep/page-access', { ...options, body } as any);
    const access = async () =>
      (await db.select().from(userInstalledPlugins)).map((row) => [row.userId, row.settings]);

    beforeEach(async () => {
      await db
        .insert(userInstalledPlugins)
        .values(
          ['u1', 'u2'].map(
            (userId) =>
              ({ identifier: page.identifier, settings: {}, type: 'customPlugin', userId }) as any,
          ),
        );
    });

    it('решение на карточке и выключатель меняют настройку только этого человека', async () => {
      const id = await ask(page);
      const response = await decide(id, 'approve_any_site');
      expect((await response.json()).data).toEqual({ status: 'approved' });
      expect(await access()).toContainEqual(['u1', { page_access: 'any' }]);
      expect(await access()).toContainEqual(['u2', {}]);

      expect((await (await put({ any_site: false })).json()).data).toEqual({ any_site: false });
      expect(await access()).toContainEqual(['u1', { page_access: 'ask' }]);
    });

    it('только служебный вход студии; поля проверяются; нет подключения — 404', async () => {
      const id = await ask(page);
      expect((await decide(id, 'approve_any_site', { auth: 'apikey' })).status).toBe(403);
      expect((await put({ any_site: true }, { auth: 'apikey' })).status).toBe(403);
      expect((await put({ any_site: true }, { auth: '' })).status).toBe(401);
      for (const body of [{}, { any_site: 'any' }, { any_site: true, userId: 'u2' }])
        expect((await put(body)).status).toBe(400);
      expect((await decide(await ask(), 'approve_any_site')).status).toBe(400);
      expect(await access()).toEqual([
        ['u1', {}],
        ['u2', {}],
      ]);

      await db.delete(userInstalledPlugins);
      expect((await put({ any_site: true })).status).toBe(404);
    });
  });
});
