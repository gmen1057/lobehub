import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, topics } from '@/database/schemas';
import {
  createTestAgent,
  createTestUser,
} from '@/server/routers/lambda/__tests__/integration/setup';

import type { BackgroundCommit } from '../../types/backgroundTurns.type';
import { BackgroundTurnsService } from '../backgroundTurns.service';

vi.mock('../responses.service', () => ({}));
vi.mock('../responsesStreamHub', () => ({}));
vi.mock('@/server/services/agent', () => ({}));
vi.mock('@/server/services/agentDocuments', () => ({}));
vi.mock('@/server/services/file', () => ({}));
vi.mock('@/server/services/document', () => ({}));
vi.mock('@/server/services/projectWorkspace', () => ({}));
vi.mock('@/server/modules/Mecha/ContextEngineering', () => ({}));

let db: Awaited<ReturnType<typeof getTestDB>>;
let userId: string;
let body: BackgroundCommit;
const deliver = (values: Partial<BackgroundCommit> = {}) =>
  new BackgroundTurnsService(db, userId).commit({ ...body, ...values });
const read = () => db.select().from(messages).where(eq(messages.userId, userId));

describe('Studio background commit', () => {
  beforeEach(async () => {
    db = await getTestDB();
    userId = await createTestUser(db);
    const agentId = await createTestAgent(db, userId);
    const [topic] = await db.insert(topics).values({ userId, agentId }).returning();
    const [question] = await db
      .insert(messages)
      .values({
        agentId,
        clientId: 'bg:job:user',
        content: 'Q',
        role: 'user',
        topicId: topic.id,
        userId,
      })
      .returning();
    body = {
      agentId,
      jobId: 'job',
      model: 'gpt-6.3-astra',
      provider: 'openai',
      status: 'completed',
      text: 'answer',
      topicId: topic.id,
      userMessageId: question.id,
    };
  }, 30000);

  it('keeps one answer and ID across retries after a lost ACK, updates partial content', async () => {
    const first = await deliver({ status: 'incomplete', text: 'part' });
    const results = await Promise.all([deliver(), deliver()]);
    expect(results).toEqual([first, first]);
    const beforeRetry = await read();
    expect(await deliver()).toEqual(first);
    expect(await deliver({ status: 'cancelled', text: '' })).toEqual(first);
    const rows = await read();
    expect(rows).toEqual(beforeRetry);
    expect(rows).toHaveLength(2);
    const answer = rows.find((row) => row.role === 'assistant')!;
    expect(first).toEqual({ assistantMessageId: answer.id, status: 'committed' });
    expect(answer).toMatchObject({
      content: 'answer',
      clientId: 'bg:job:assistant',
      parentId: body.userMessageId,
      model: body.model,
      provider: 'openai',
      topicId: body.topicId,
      agentId: body.agentId,
    });
  });

  it.each(['incomplete', 'cancelled', 'failed'] as const)(
    'preserves partial text, usage and reason on %s',
    async (status) => {
      const error = status === 'failed' ? { code: 'provider_error' } : null;
      await deliver({
        status,
        error,
        text: 'partial',
        usage: { output_tokens: 4 },
        finishReason: 'stop',
      });
      expect((await read()).find((row) => row.role === 'assistant')).toMatchObject({
        content: 'partial',
        error,
        metadata: {
          status,
          usage: { output_tokens: 4 },
          finishReason: 'stop',
          backgroundJobId: 'job',
        },
      });
    },
  );

  it('cannot switch the parent, user, job, agent or topic', async () => {
    const [other] = await db.insert(topics).values({ userId, agentId: body.agentId }).returning();
    for (const bad of [
      { jobId: 'another' },
      { agentId: 'wrong' },
      { topicId: other.id },
      { userMessageId: 'other' },
    ]) {
      await expect(deliver(bad)).rejects.toMatchObject({ status: 404 });
    }
    const stranger = await createTestUser(db);
    expect(await new BackgroundTurnsService(db, stranger).commit(body)).toEqual({
      status: 'topic_deleted',
    });
    expect(await read()).toHaveLength(1);
  });

  it('acknowledges deletion without recreating the conversation', async () => {
    await db.delete(topics).where(eq(topics.id, body.topicId));
    expect(await deliver()).toEqual({ status: 'topic_deleted' });
    expect(await read()).toHaveLength(0);
    expect(await db.select().from(topics).where(eq(topics.userId, userId))).toHaveLength(0);
  });
});
