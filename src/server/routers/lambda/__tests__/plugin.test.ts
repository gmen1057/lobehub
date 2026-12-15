// @vitest-environment node
import { expect, it, vi } from 'vitest';

import { pluginRouter } from '../plugin';

const { write, query } = vi.hoisted(() => ({ query: vi.fn(), write: vi.fn() }));
vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: async () => ({}) }));
vi.mock('@/database/server', () => ({ getServerDB: async () => ({}) }));
vi.mock('@/database/models/plugin', () => ({
  PluginModel: class {
    create = write;
    findById = write;
    query = query;
    update = write;
  },
}));

it('generic plugin routes cannot expose or replace private Studio connections', async () => {
  const caller = pluginRouter.createCaller({ userId: 'u1' });
  const identifier = 'umcp-abcdefghijkl';
  const item = {
    customParams: {},
    identifier,
    manifest: {},
    settings: {},
    type: 'customPlugin' as const,
  };
  query.mockResolvedValueOnce([
    { ...item, customParams: { arckepUserMcp: { sealed: 'enc:v1:example' } } },
    { identifier: 'other' },
  ]);

  expect(await caller.getPlugins()).toEqual([{ identifier: 'other' }]);
  await expect(caller.createOrInstallPlugin(item)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(caller.createPlugin(item)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(caller.updatePlugin({ id: identifier, manifest: {} })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
  expect(write).not.toHaveBeenCalled();
});
