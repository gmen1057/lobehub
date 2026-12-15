// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { agents, agentsToSessions, sessions, users } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq, inArray } from 'drizzle-orm';
import { expect, it, onTestFinished } from 'vitest';

import { AgentModel } from '@/database/models/agent';

import { releaseFixture } from '../__tests__/releaseFixture';
import { loadBuiltin } from './builtinProvision';

it('does not provision or migrate a legacy Inbox during a pause and still reads its own row', async () => {
  const db = await getTestDB();
  const gate = await releaseFixture();
  const userId = randomUUID();
  const other = randomUUID();
  const model = new AgentModel(db, userId);
  const read = () => loadBuiltin(db, userId, model, 'inbox');
  const owned = () => db.select().from(agents).where(eq(agents.userId, userId));
  await db.insert(users).values([{ id: userId }, { id: other }]);
  onTestFinished(async () => {
    await db.delete(users).where(inArray(users.id, [userId, other]));
  });
  await db.insert(agents).values({ slug: 'inbox', userId: other });
  const [session] = await db.insert(sessions).values({ slug: 'inbox', userId }).returning();
  await gate.close('mcp-rights');
  await expect(read()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(await owned()).toEqual([]);

  const [legacy] = await db
    .insert(agents)
    .values({ slug: 'legacy', userId, virtual: false })
    .returning();
  await db.insert(agentsToSessions).values({ agentId: legacy.id, sessionId: session.id, userId });
  await expect(read()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(await owned()).toEqual([legacy]);

  await gate.open('mcp-rights');
  const migrated = await read();
  expect(migrated).toMatchObject({ id: legacy.id, slug: 'inbox', userId, virtual: true });
  await gate.close('mcp-rights');
  expect(await read()).toEqual(migrated);
  expect(await owned()).toEqual([migrated]);
  expect(await gate.uncertain('mcp-rights')).toEqual([]);
});
