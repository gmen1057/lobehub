import { getTestDB } from '@lobechat/database/test-utils';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { agents, userInstalledPlugins } from '@/database/schemas';
import { createTestUser } from '@/server/routers/lambda/__tests__/integration/setup';
import { releaseFixture } from '@/server/services/__tests__/releaseFixture';
import { getScopePermissions } from '@/utils/rbac';

import agentRoutes from '../agents.route';

const { hasAnyPermission } = vi.hoisted(() => ({ hasAnyPermission: vi.fn() }));
vi.mock('@/database/models/rbac', () => ({
  RbacModel: class {
    hasAnyPermission = hasAnyPermission;
  },
}));
vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: async () => db }));
vi.mock('@/database/models/agent', () => ({}));
vi.mock('@/database/models/apiKey', () => ({}));
vi.mock('@/database/models/user', () => ({}));
vi.mock('@/libs/oidc-provider/jwt', () => ({}));
vi.mock('@/server/services/projectWorkspace', () => ({
  WorkspaceError: class extends Error {},
  isWorkspaceEnabled: () => false,
}));
vi.mock('../../controllers/arckep.controller', () => ({}));

const a = 'umcp-aaaaaaaaaaaa';
const b = 'umcp-bbbbbbbbbbbb';
const catalog = 'umcp-cccccccccccc';
const absent = 'umcp-xxxxxxxxxxxx';
const change = (identifier: string, enabled = true, source = 'remote') => ({
  userMcpChange: { enabled, identifier, source },
});
const preserve = (plugins: string[]) => ({ plugins, preserveUserMcp: true });

let db: Awaited<ReturnType<typeof getTestDB>>;
let userId: string;
let id: string;
const app = new Hono<{ Variables: { authType: string; userId: string } }>();
app.use('*', async (c, next) => {
  c.set('userId', userId);
  c.set('authType', c.req.header('test-auth') ?? 'arckep-service');
  await next();
});
app.route('/api/v1/agents', agentRoutes);

const patch = (body: unknown, suffix = '/plugins', auth = 'arckep-service') =>
  app.request(`/api/v1/agents/${id}${suffix}`, {
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'test-auth': auth },
    method: 'PATCH',
  });
const read = () => db.query.agents.findFirst({ where: eq(agents.id, id) });
const setup = (fields: Partial<typeof agents.$inferInsert>) =>
  db.update(agents).set(fields).where(eq(agents.id, id));
const install = (identifier: string, kind: string, owner = userId, installVersion?: number) =>
  db.insert(userInstalledPlugins).values({
    customParams: { arckepUserMcp: { installVersion, kind } } as never,
    identifier,
    manifest: { api: [{ name: 'ping' }] } as never,
    type: 'customPlugin',
    userId: owner,
  });

describe('PATCH /api/v1/agents/:id/plugins', () => {
  beforeEach(async () => {
    db = await getTestDB();
    userId = await createTestUser(db);
    hasAnyPermission.mockImplementation(async (permissions: string[]) =>
      permissions.includes(getScopePermissions('AGENT_UPDATE', ['OWNER'])[0]),
    );
    const [agent] = await db
      .insert(agents)
      .values({ params: { top_p: 0.7 }, plugins: ['one', 'two'], title: 'Original', userId })
      .returning();
    id = agent.id;
    await install(a, 'remote');
    await install(b, 'remote');
    await install(catalog, 'catalog');
  }, 30_000);

  it('pauses both plugin write paths but allows unrelated settings', async () => {
    const gate = await releaseFixture();
    await gate.close('mcp-rights');
    expect((await patch(change(a))).status).toBe(503);
    expect((await patch({ plugins: [] }, '')).status).toBe(503);
    expect((await patch({ title: 'Updated' }, '')).status).toBe(200);
    expect((await read())?.plugins).toEqual(['one', 'two']);
    expect(await gate.active('mcp-rights')).toEqual([]);
  });

  it('retains both concurrent additions, the old order and unrelated settings', async () => {
    const results = await Promise.all([patch(change(a)), patch(change(b))]);
    expect(results.map((response) => response.status)).toEqual([200, 200]);
    for (const result of results) {
      expect(await result.json()).toMatchObject({
        data: { id, plugins: expect.any(Array) },
        success: true,
      });
    }
    const saved = await read();
    expect(saved).toMatchObject({ params: { top_p: 0.7 }, title: 'Original' });
    expect(saved?.plugins?.slice(0, 2)).toEqual(['one', 'two']);
    expect(saved?.plugins?.slice(2).sort()).toEqual([a, b]);
  });

  it('ignores stale access grants and omissions while applying regular fields', async () => {
    await setup({ plugins: [a, 'one', b] });
    expect((await patch(change(a, false))).status).toBe(200);
    const result = await patch({
      ...preserve([a, 'two', absent, 'umcp-invalid']),
      params: { temperature: 0.3 },
      title: 'Edited',
    });
    expect(result.status).toBe(200);
    expect(await read()).toMatchObject({
      params: { temperature: 0.3, top_p: 0.7 },
      plugins: ['two', b],
      title: 'Edited',
    });
  });

  it('checks the final limit, allows retries at 40 and rolls back all fields on overflow', async () => {
    const tools = Array.from({ length: 39 }, (_, i) => `tool-${i}`);
    await setup({ plugins: tools });
    for (const body of [change(a), change(a), preserve([...tools, a, absent])]) {
      expect((await patch(body)).status).toBe(200);
    }
    expect((await patch(change(b))).status).toBe(400);
    expect((await patch({ ...preserve([...tools, 'extra']), title: 'Overflow' })).status).toBe(400);
    expect(await read()).toMatchObject({ plugins: [...tools, a], title: 'Original' });
  });

  it.each([
    ['remote', a],
    ['isolated', catalog],
    ['sync', absent],
  ])(
    'allows only a targeted %s removal while a legacy list still exceeds 40',
    async (source, identifier) => {
      const tools = Array.from({ length: 40 }, (_, i) => `tool-${i}`);
      const legacy = [b, identifier, ...tools];
      expect((await patch({ plugins: legacy }, '')).status).toBe(200);
      expect((await read())?.plugins).toEqual(legacy);

      // A shorter full replacement would still leave 41 entries and must not bypass the limit.
      expect((await patch({ ...preserve(tools.slice(1)), title: 'Rejected' })).status).toBe(400);
      expect(await read()).toMatchObject({ plugins: legacy, title: 'Original' });

      const remaining = [b, ...tools];
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await patch(change(identifier, false, source));
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ data: { id, plugins: remaining } });
      }
      expect((await patch(change(catalog, true, 'isolated'))).status).toBe(400);
      expect((await read())?.plugins).toEqual(remaining);
      expect((await patch(change(b, false))).status).toBe(200);
      expect((await read())?.plugins).toEqual(tools);
    },
  );

  it('checks both the agent and the installation owner, including for global updaters', async () => {
    const other = await createTestUser(db);
    await install(absent, 'remote', other);
    const foreign = 'umcp-ffffffffffff';
    await install(foreign, 'github', other, 3);
    hasAnyPermission.mockResolvedValue(true);
    for (const body of [
      change(absent),
      change(absent, true, 'sync'),
      change(foreign, true, 'isolated'),
      change(a, true, 'isolated'),
      change(a, false, 'isolated'),
      change(catalog),
      change(catalog, false),
    ]) {
      expect((await patch(body)).status).toBe(404);
    }
    await setup({ userId: other });
    for (const body of [change(a), preserve([]), change(a, false, 'sync')]) {
      expect((await patch(body)).status).toBe(404);
    }
    expect((await read())?.plugins).toEqual(['one', 'two']);
  });

  it('checks installation when enabling and allows cleanup after uninstall', async () => {
    await setup({ plugins: [a, absent, b] });
    expect((await patch(change(absent, true, 'sync'))).status).toBe(404);
    expect((await patch(change(absent))).status).toBe(404);
    expect((await patch(change(absent, false, 'sync'))).status).toBe(200);
    expect((await read())?.plugins).toEqual([a, b]);
  });

  it.each([
    ['remote', null],
    ['catalog', null],
    ['github', null],
    ['remote', { api: [] }],
    ['catalog', { api: [] }],
    ['github', { api: [] }],
    ['github', { api: [null, {}, { name: ' ' }, { name: 'bad____name' }] }],
  ] as const)(
    'rejects %s without usable tools (%j) but still removes it',
    async (kind, manifest) => {
      await install(absent, kind, userId, kind === 'remote' ? undefined : 3);
      await setup({ plugins: [a, absent] });
      await db
        .update(userInstalledPlugins)
        .set({ manifest: manifest as never })
        .where(
          and(eq(userInstalledPlugins.userId, userId), eq(userInstalledPlugins.identifier, absent)),
        );

      const manual = kind === 'remote' ? 'remote' : 'isolated';
      expect((await patch(change(absent, true, manual))).status).toBe(404);
      expect((await read())?.plugins).toEqual([a, absent]);
      const revoked = await patch(change(absent, false, manual));
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toMatchObject({ data: { id, plugins: [a] }, success: true });
      expect((await read())?.plugins).toEqual([a]);
      expect((await patch(change(absent, true, manual))).status).toBe(404);
      expect((await patch(change(absent, true, 'sync'))).status).toBe(404);
      expect((await read())?.plugins).toEqual([a]);
    },
  );

  it.each(['github', 'catalog'])(
    'requires an explicit grant for ready v3 %s installations',
    async (kind) => {
      const fetch = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected network request'));
      try {
        await install(absent, kind, userId, 3);
        await setup({ plugins: [a], slug: 'inbox', virtual: true });
        expect((await patch(change(absent, true, 'sync'))).status).toBe(200);
        expect((await patch(change(absent))).status).toBe(404);
        expect((await read())?.plugins).toEqual([a]);

        await setup({ plugins: ['one'], slug: 'personal', virtual: false });
        const result = await patch(change(absent, true, 'isolated'));
        expect(result.status).toBe(200);
        const payload = await result.json();
        expect(payload).toMatchObject({ data: { id, plugins: ['one', absent] } });
        expect(JSON.stringify(payload)).not.toContain('installVersion');
        expect((await patch(change(absent, true, 'sync'))).status).toBe(200);
        expect((await read())?.plugins).toEqual(['one', absent]);
        expect((await patch(change(absent, false, 'sync'))).status).toBe(200);
        expect((await read())?.plugins).toEqual(['one']);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        fetch.mockRestore();
      }
    },
  );

  it('allows a manual grant for legacy isolated connections without changing other selections', async () => {
    await setup({ plugins: [a, b] });
    expect((await patch(change(catalog, true, 'isolated'))).status).toBe(200);
    expect((await read())?.plugins).toEqual([a, b, catalog]);
    expect((await patch(change(catalog, false, 'isolated'))).status).toBe(200);
    expect((await read())?.plugins).toEqual([a, b]);
  });

  it.each([
    ['inbox', true, [], true],
    ['personal', false, [a], true],
    ['personal', false, ['mcp-arckep-github'], true],
    ['personal', false, ['lobe-memory', 'mcp-arckep-studio-video'], false],
    ['virtual', true, [a], false],
  ] as const)(
    'rechecks sync eligibility on %s (virtual %s) with %j',
    async (slug, virtual, plugins, add) => {
      await setup({ plugins: [...plugins], slug, virtual });
      expect((await patch(change(catalog, true, 'sync'))).status).toBe(200);
      expect((await read())?.plugins).toEqual(add ? [...plugins, catalog] : plugins);
    },
  );

  it('rejects mixed or incomplete modes before changing anything', async () => {
    for (const body of [
      {},
      { plugins: [] },
      { preserveUserMcp: true },
      { plugins: [], preserveUserMcp: false },
      { ...change(a), ...preserve([]) },
      { ...change(a), plugins: [] },
      { ...change(a), title: 'Mixed' },
      { ...change(a), unknown: true },
      { userMcpChange: { ...change(a).userMcpChange, other: 1 } },
      change('mcp-arckep-github'),
      change('umcp-invalid'),
      change(a, true, 'other'),
    ]) {
      expect((await patch(body)).status).toBe(400);
    }
    expect(await read()).toMatchObject({ plugins: ['one', 'two'], title: 'Original' });
  });

  it('requires service auth and AGENT_UPDATE and retains the built-in system role guard', async () => {
    expect((await patch(change(a, true, 'sync'), '/plugins', 'api-key')).status).toBe(403);
    hasAnyPermission.mockResolvedValueOnce(false);
    expect((await patch(change(a))).status).toBe(403);
    await setup({ slug: 'inbox', virtual: true });
    expect((await patch({ ...preserve([]), systemRole: 'Override' })).status).toBe(400);
    expect((await read())?.plugins).toEqual(['one', 'two']);
    userId = '';
    expect((await patch(change(a))).status).toBe(401);
  });

  it('leaves regular PATCH replacement and response unchanged', async () => {
    await setup({ plugins: [a] });
    const result = await patch({ plugins: ['two'] }, '', 'api-key');
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ data: { id, plugins: ['two'] }, success: true });
    expect((await read())?.plugins).toEqual(['two']);
  });
});
