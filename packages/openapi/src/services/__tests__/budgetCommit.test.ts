import { randomUUID } from 'node:crypto';

import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { files, messages, messagesFiles, topics } from '@/database/schemas';
import {
  bindBudgetRun,
  BudgetConflict,
  budgetPromptMessage,
  commitBudget,
} from '@/server/modules/AgentRuntime/budgetCompletion';
import { createTestUser } from '@/server/routers/lambda/__tests__/integration/setup';
import {
  BUDGET_DELIVERY_GRACE_MS,
  findOrphanPlaceholderIdsInTopic,
  markOrphanPlaceholdersInDB,
  ORPHAN_PLACEHOLDER_ERROR,
} from '@/server/services/agentRuntime/orphanPlaceholders';

import { userAuthMiddleware } from '../../middleware/auth';
import routes from '../../routes/responses.route';

vi.mock('../responses.service', () => ({}));
vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: () => db }));
vi.mock('@/envs/auth', () => ({ authEnv: { ENABLE_OIDC: true } }));
vi.mock('@/libs/oidc-provider/jwt', () => ({
  validateOIDCJWT: async () => ({ userId: 'browser' }),
}));
vi.mock('../../helpers/arckepServiceAuth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveArckepUser: async (_: unknown, id: number) => (id === 42 ? userId : null),
}));

let db: Awaited<ReturnType<typeof getTestDB>>;
let userId: string;
let run: { assistantMessageId: string; runId: string; topicId: string };
const read = async () =>
  (await db.select().from(messages).where(eq(messages.id, run.assistantMessageId)))[0];
const body = (text = 'Привет 🌍', lastSeq = 3) => ({
  ...run,
  lastSeq,
  reason: 'budget_limit' as const,
  text,
});
const serviceKey = 'a'.repeat(64);
const app = new Hono().use('*', userAuthMiddleware).route('/responses', routes);
const deliver = async (input: object = body(), token = serviceKey, header = '42') =>
  app.request('/responses/budget-commit', {
    body: JSON.stringify(input),
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'X-Arckep-User-Id': header,
    },
    method: 'POST',
  });

describe('Studio ordinary budget delivery', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    vi.stubEnv('ARCKEP_ENGINE_SERVICE_KEY', serviceKey);
    db = await getTestDB();
    userId = await createTestUser(db);
    const [topic] = await db.insert(topics).values({ userId }).returning();
    const parentId = randomUUID();
    const assistantMessageId = randomUUID();
    await db
      .insert(messages)
      .values({ content: 'Q', id: parentId, role: 'user', topicId: topic.id, userId });
    await db.insert(messages).values({
      content: '...',
      metadata: { createdBy: 'execAgent' },
      id: assistantMessageId,
      parentId,
      role: 'assistant',
      topicId: topic.id,
      userId,
    });
    run = { assistantMessageId, runId: randomUUID(), topicId: topic.id };
    await bindBudgetRun(db, userId, run, 'model', parentId);
  }, 30000);

  it('rolls back a failed write, then replays the same ACK without another update', async () => {
    await expect(commitBudget(db, userId, body(), { imageIds: ['missing'] })).rejects.toThrow(
      BudgetConflict,
    );
    expect((await read()).content).toBe('...');
    const first = await deliver();
    expect(first.status).toBe(200);
    const row = await read();
    expect(row).toMatchObject({
      error: null,
      metadata: { createdBy: 'execAgent', finishReason: 'budget_limit' },
    });
    expect(row.content).toBe(
      'Привет 🌍\n\n---\n\nОтвет дошёл до лимита расходов на этот запрос. Сохранили готовую часть.',
    );
    expect(budgetPromptMessage(row).content).toBe(body().text);
    expect(
      budgetPromptMessage({ content: row.content, metadata: {}, role: 'assistant' }).content,
    ).toBe(row.content);
    const ack = await first.json();
    expect(ack).toEqual({
      assistantMessageId: run.assistantMessageId,
      lastSeq: 3,
      runId: run.runId,
      status: 'committed',
    });
    for (const replay of await Promise.all([deliver(), deliver()]))
      expect(await replay.json()).toEqual(ack);
    expect(await read()).toEqual(row);
  });

  it('extends a confirmed prefix, prevents stale delivery, replacement and post-edit overwrite', async () => {
    await commitBudget(db, userId, body('При', 1));
    expect((await deliver()).status).toBe(200);
    const saved = await read();
    expect((await deliver(body('При', 1))).status).toBe(409);
    expect((await deliver(body('Другая версия', 5))).status).toBe(409);
    expect(await read()).toEqual(saved);
    await db
      .update(messages)
      .set({ content: 'Прив' })
      .where(eq(messages.id, run.assistantMessageId));
    expect((await deliver()).status).toBe(409);
    expect((await read()).content).toBe('Прив');
  });

  it('persists a multimodal response with just one owned attachment and a separate notice', async () => {
    const fileId = randomUUID();
    await db.insert(files).values({
      fileType: 'image/png',
      id: fileId,
      name: 'image.png',
      size: 1,
      url: 'files/image.png',
      userId,
    });
    const input = body(JSON.stringify([{ image: 'files/image.png', type: 'image' }]));
    const extras = { imageIds: [fileId], multimodal: true };
    await commitBudget(db, userId, input, extras);
    await commitBudget(db, userId, input, extras);
    expect(await read()).toMatchObject({
      content: input.text,
      metadata: { budgetNotice: expect.stringContaining('лимита'), isMultimodal: true },
    });
    const links = await db
      .select()
      .from(messagesFiles)
      .where(eq(messagesFiles.messageId, run.assistantMessageId));
    expect(links).toEqual([{ fileId, messageId: run.assistantMessageId, userId }]);
  });

  it('requires service auth, owner, strict shape, topic, parent and run', async () => {
    expect((await deliver(body(), 'oidc')).status).toBe(403);
    expect((await deliver(body(), serviceKey, '')).status).toBe(401);
    expect((await deliver(body(), serviceKey, '12')).status).toBe(401);
    expect((await deliver({ ...body(), jobId: 'background' })).status).toBe(400);
    expect((await deliver({ ...body(), runId: randomUUID() })).status).toBe(409);
    await expect(commitBudget(db, 'another', body())).rejects.toThrow(BudgetConflict);
    const [different] = await db.insert(topics).values({ userId }).returning();
    expect((await deliver({ ...body(), topicId: different.id })).status).toBe(409);
    await db
      .update(messages)
      .set({ parentId: null })
      .where(eq(messages.id, run.assistantMessageId));
    expect((await deliver()).status).toBe(409);
    await db.delete(topics).where(eq(topics.id, run.topicId));
    expect((await deliver()).status).toBe(409);
    expect(await read()).toBeUndefined();
  });

  it('protects a pending delivery from both orphan selection and stale candidate ids', async () => {
    const row = await read();
    const nowMs = row.updatedAt.getTime() + 29 * 60 * 1000;
    const params = { db, nowMs, topicId: run.topicId, userId };
    expect(await findOrphanPlaceholderIdsInTopic(params)).toEqual([]);
    expect(await markOrphanPlaceholdersInDB({ ...params, candidateIds: [row.id] })).toEqual([]);
    expect(await read()).toEqual(row);
    expect((await deliver()).status).toBe(200);
    expect(budgetPromptMessage(await read()).content).toBe(body().text);
  });

  it.each(['none', 'before', 'after'])(
    'recovers only a pristine reaped binding (edit %s)',
    async (edit) => {
      const row = await read();
      const nowMs = row.updatedAt.getTime() + BUDGET_DELIVERY_GRACE_MS + 60_000;
      const touch = (ms: number) =>
        db
          .update(messages)
          .set({ updatedAt: new Date(ms) })
          .where(eq(messages.id, row.id));
      if (edit === 'before') await touch(row.updatedAt.getTime() + 1);
      const params = { db, nowMs, topicId: run.topicId, userId };
      const candidateIds = await findOrphanPlaceholderIdsInTopic(params);
      expect(candidateIds).toEqual([row.id]);
      expect(await markOrphanPlaceholdersInDB({ ...params, candidateIds })).toEqual([row.id]);
      expect(await read()).toMatchObject({ content: '', error: ORPHAN_PLACEHOLDER_ERROR });
      if (edit === 'after') await touch(nowMs + 1);
      expect((await deliver({ ...body(), runId: randomUUID() })).status).toBe(409);
      if (edit !== 'none') {
        expect((await deliver()).status).toBe(409);
        expect((await read()).content).toBe('');
        return;
      }
      expect((await deliver()).status).toBe(200);
      const delivered = await read();
      expect(delivered.error).toBeNull();
      expect(budgetPromptMessage(delivered).content).toBe(body().text);
      expect((await deliver()).status).toBe(200);
      expect(await read()).toEqual(delivered);
    },
  );

  it('rejects a late first attempt after rebinding to another run', async () => {
    const next = { ...run, runId: randomUUID() };
    await expect(bindBudgetRun(db, userId, next, 'model', undefined, randomUUID())).rejects.toThrow(
      BudgetConflict,
    );
    await bindBudgetRun(db, userId, next, 'model', undefined, run.runId);
    expect((await deliver()).status).toBe(409);
    expect((await deliver({ ...body(), ...next })).status).toBe(200);
  });

  it('preserves source text inside and outside code blocks and closed artifacts', async () => {
    const code = '#include <stdio.h>\nArray<string> a; i<n; i < n && j > 0';
    const text = [code, '```cpp', code, '```', '<lobeArtifact>ok</lobeArtifact>'].join('\n');
    expect((await deliver(body(text))).status).toBe(200);
    const row = await read();
    expect(row.content).toBe(
      text + '\n\n---\n\nОтвет дошёл до лимита расходов на этот запрос. Сохранили готовую часть.',
    );
    expect(budgetPromptMessage(row).content).toBe(text);
    expect(row.metadata).not.toHaveProperty('budgetNotice');
  });

  it.each([
    '~~~ts\nconst x',
    '{"key":"value',
    '<lobeArtifact>ok</lobeArtifact>\n<lobeArtifact type="text/html"><html>',
  ])('keeps the notice outside structured content', async (text) => {
    expect((await deliver(body(text))).status).toBe(200);
    const row = await read();
    expect(row.content).toBe(text);
    expect(row.metadata).toMatchObject({ budgetNotice: expect.stringContaining('лимита') });
  });

  it.each([
    [
      'budget_exhausted',
      'На балансе не хватило средств для этой задачи на выбранной модели. Пополните счёт или выберите модель полегче.',
    ],
    ['budget_limit', 'Модель исчерпала лимит расходов на этот запрос до начала ответа.'],
  ] as const)(
    'explains %s clearly when budget runs out before any text output',
    async (reason, expectedNotice) => {
      const res = await deliver({ ...run, lastSeq: 1, reason, text: '' });
      expect(res.status).toBe(200);
      const row = await read();
      expect(row.content).toBe(expectedNotice);
      expect(row.metadata).toMatchObject({ finishReason: reason });
      expect(budgetPromptMessage(row).content).toBe('');
    },
  );
});
