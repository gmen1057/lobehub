// @vitest-environment node
import { messagePlugins, messages, users } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { expect, it, vi } from 'vitest';

import { MessageService } from '../message.service';

vi.mock('@/server/services/agentRuntime', () => ({ AgentRuntimeService: class {} }));
vi.mock('@/server/services/file', () => ({ FileService: class {} }));
vi.mock('../chat.service', () => ({ ChatService: class {} }));
vi.mock('../responsesStreamHub', () => ({ responsesStreamHub: {} }));

it('projects only call ids and outcome flags for owned tool rows, including legacy failures', async () => {
  const db = await getTestDB();
  const userId = 'mcp-owner';
  await db.insert(users).values([{ id: userId }, { id: 'mcp-other' }]);
  await db.insert(messages).values(
    ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      metadata: id === 'a' ? { toolStatus: 'unknown' } : undefined,
      role: 'tool',
      userId,
    })),
  );
  await db.insert(messagePlugins).values([
    { id: 'a', toolCallId: 'c1', userId },
    { id: 'b', state: { content: [], isError: true }, toolCallId: 'c2', userId },
    { id: 'c', state: { content: ['private'] }, toolCallId: 'c3', userId },
    { id: 'd', toolCallId: 'c4', userId },
    { id: 'e', toolCallId: 'private', userId: 'mcp-other' },
  ]);
  const service = new MessageService(db, userId);
  vi.spyOn(service as any, 'resolveOperationPermission').mockResolvedValue({ isPermitted: true });
  const result = await service.getMessages({ userId });
  expect(JSON.stringify(result)).not.toContain('private');
  const byId = Object.fromEntries(result.messages.map((row) => [row.id, row]));
  expect(byId.a).toMatchObject({ toolCallId: 'c1', toolStatus: 'unknown' });
  expect(byId.b).toMatchObject({ toolCallId: 'c2', toolStatus: 'failed' });
  expect(byId.c).toMatchObject({ toolCallId: 'c3', toolStatus: 'completed' });
  expect(byId.d).toMatchObject({ toolCallId: 'c4', toolStatus: null });
  expect(byId.e).not.toHaveProperty('toolCallId');
}, 20_000);
