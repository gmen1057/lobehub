import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UserModel } from '@/database/models/user';
import { UserPersonaModel } from '@/database/models/userMemory/persona';
import { UserMemoryPreferenceModel } from '@/database/models/userMemory/preference';
import {
  agents,
  agentsToSessions,
  documents,
  files,
  messages,
  messagesFiles,
  sessions,
  topics,
} from '@/database/schemas';
import {
  createTestAgent,
  createTestUser,
} from '@/server/routers/lambda/__tests__/integration/setup';

import { userAuthMiddleware } from '../../middleware/auth';
import routes from '../../routes/responses.route';
import { BackgroundPrepareSchema } from '../../types/backgroundTurns.type';
import { BackgroundTurnsService } from '../backgroundTurns.service';

vi.mock('@/server/services/agentRuntime', () => ({}));
vi.mock('@/server/services/aiAgent', () => ({}));
vi.mock('../responsesStreamHub', () => ({}));
vi.mock('@/server/globalConfig', () => ({ getServerDefaultAgentConfig: () => ({}) }));
vi.mock('@/server/services/file', () => ({
  FileService: class {
    getFullFileUrl = async (path: string) => 'https://example.test/' + path;
  },
}));
vi.mock('@/server/services/document', () => ({
  DocumentService: class {
    parseFile = async () => ({ content: 'PDF text' });
  },
}));
vi.mock('@/server/services/aiAgent/modelVision', () => ({ modelHasVision: async () => true }));
vi.mock('@/server/services/projectWorkspace', () => ({
  isWorkspaceEnabled: () => true,
  hasEverHadAgentsMd: async () => false,
  resolveTopicWorkspaceSnapshot: async () => ({
    rulesBlock: 'Use metric units',
    indexBlock: 'Project notes',
  }),
}));
vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: () => db }));
vi.mock('@/envs/auth', () => ({ authEnv: { ENABLE_OIDC: true } }));
vi.mock('@/libs/oidc-provider/jwt', () => ({
  validateOIDCJWT: async () => ({ userId: 'browser' }),
}));
vi.mock('../../helpers/arckepServiceAuth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveArckepUser: async (_: unknown, id: number) => (id === 17 ? userId : null),
}));

let db: Awaited<ReturnType<typeof getTestDB>>;
let userId: string;
let agentId: string;
let service: BackgroundTurnsService;
const request = () =>
  BackgroundPrepareSchema.parse({
    agentId,
    jobId: 'job1',
    model: 'gpt-6.3-astra',
    provider: 'openai',
    input: 'question',
  });
const read = () => db.select().from(messages).where(eq(messages.userId, userId));

describe('Studio background prepare', () => {
  beforeEach(async () => {
    db = await getTestDB();
    userId = await createTestUser(db);
    agentId = await createTestAgent(db, userId);
    await db.update(agents).set({ systemRole: 'Be concise' }).where(eq(agents.id, agentId));
    service = new BackgroundTurnsService(db, userId);
  }, 30000);
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('enforces service auth before validation on both routes and resolves the Studio user', async () => {
    const key = 'a'.repeat(64);
    vi.stubEnv('ARCKEP_ENGINE_SERVICE_KEY', key);
    const app = new Hono().use('*', userAuthMiddleware).route('/responses', routes);
    const post = (path: string, token: string, user = '17', body: object = {}) =>
      app.request('/responses/' + path, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'content-type': 'application/json',
          'X-Arckep-User-Id': user,
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
      });
    for (const path of ['prepare', 'commit']) {
      expect((await post(path, '')).status).toBe(401);
      expect((await post(path, 'oidc')).status).toBe(403);
      expect((await post(path, key, '')).status).toBe(401);
      expect((await post(path, key, '42')).status).toBe(401);
      expect((await post(path, key)).status).toBe(400);
    }
    for (const stream of [false, true]) {
      const response = await app.request('/responses', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Arckep-User-Id': '17',
          'Authorization': 'Bearer ' + key,
        },
        body: JSON.stringify({
          model: agentId,
          stream,
          input: [
            {
              role: 'user',
              type: 'message',
              content: [{ type: 'input_file', file_id: 'missing' }],
            },
          ],
        }),
      });
      expect(response.status).toBe(404);
    }
    const response = await post('prepare', key, '17', request());
    expect(response.status).toBe(200);
    const prepared = await response.json();
    expect(prepared).toMatchObject({ agentId, userMessageId: (await read())[0].id });
    const delivery = await post('commit', key, '17', {
      agentId,
      jobId: 'job1',
      userMessageId: prepared.userMessageId,
      topicId: prepared.topicId,
      model: 'gpt-6.3-astra',
      provider: 'openai',
      status: 'completed',
      text: 'answer',
    });
    expect(await delivery.json()).toMatchObject({
      status: 'committed',
      assistantMessageId: expect.any(String),
    });
    const replay = await service.prepare(request());
    expect(replay.messages).toEqual(prepared.messages);
    expect(await read()).toHaveLength(2);
  });

  it('uses the same persona, pinned rules, memory precedence and independent timezone as execAgent', async () => {
    const user = new UserModel(db, userId);
    await user.updateSetting({ general: { timezone: 'Pacific/Auckland' } });
    await new UserPersonaModel(db, userId).upsertPersona({ persona: 'I design sailing yachts' });
    await new UserMemoryPreferenceModel(db, userId).createRule('Always show speeds in knots');
    await db
      .update(agents)
      .set({ systemRole: 'Local zone {{timezone}}' })
      .where(eq(agents.id, agentId));

    const preview = async (enabled: boolean, disabledTools?: string[]) => {
      const body = BackgroundPrepareSchema.parse({ ...request(), disabledTools, preview: true });
      const { instructions, messages } = await service.prepare(body);
      expect(instructions).toContain('Local zone Pacific/Auckland');
      expect(messages.at(-1)?.content).toContain('question');
      if (enabled) {
        expect(messages[0].role).toBe('user');
        expect(messages[0].content).toContain('<user_memory>');
        expect(messages[0].content).toContain('I design sailing yachts');
        expect(messages[0].content).toContain('Always show speeds in knots');
      } else {
        const context = JSON.stringify({ instructions, messages });
        expect(context).not.toContain('<user_memory>');
        expect(context).not.toContain('I design sailing yachts');
        expect(context).not.toContain('Always show speeds in knots');
      }
    };
    await preview(true);
    await user.updateSetting({ memory: { enabled: false } });
    await preview(false);
    await db
      .update(agents)
      .set({ chatConfig: { autoCreateTopicThreshold: 2, memory: { enabled: true } } })
      .where(eq(agents.id, agentId));
    await preview(true);
    await user.updateSetting({ memory: { enabled: true } });
    await preview(false, ['lobe-user-memory']);
    await db
      .update(agents)
      .set({ chatConfig: { autoCreateTopicThreshold: 2, memory: { enabled: false } } })
      .where(eq(agents.id, agentId));
    await preview(false);
  });

  it('accepts reordered or repeated disabled tools on replay but rejects a changed set', async () => {
    const body = { ...request(), disabledTools: ['lobe-user-memory', 'lobe-search'] };
    const first = await service.prepare(body);
    const disabledTools = ['lobe-search', 'lobe-user-memory', 'lobe-search'];
    const replay = await service.prepare({ ...body, disabledTools });
    expect(replay.userMessageId).toBe(first.userMessageId);
    await expect(
      service.prepare({ ...body, disabledTools: ['lobe-search'] }),
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it('previews without writing, stores one question and ordered links, replays the same context after restart', async () => {
    const fileId = 'file_media_' + 'a'.repeat(32);
    await db.insert(files).values({
      id: fileId,
      name: 'clip.mp4',
      userId,
      fileType: 'video/mp4',
      size: 123,
      url: 'arckep-media://video',
    });
    const body = BackgroundPrepareSchema.parse({
      ...request(),
      instructions: 'In French',
      fileIds: [fileId],
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'watch' },
            { type: 'input_file', file_id: fileId },
          ],
        },
      ],
    });
    const preview = await service.prepare({ ...body, preview: true });
    expect(preview.userMessageId).toBeNull();
    expect(await read()).toHaveLength(0);
    expect(preview.instructions).toContain('Be concise');
    expect(preview.instructions).toContain('Use metric units');
    expect(preview.instructions).toContain('In French');
    const first = await service.prepare({ ...body, expectedTopicVersion: preview.topicVersion });
    const replay = await new BackgroundTurnsService(db, userId).prepare(body);
    expect(replay).toMatchObject({
      topicId: first.topicId,
      userMessageId: first.userMessageId,
      messages: first.messages,
    });
    expect(first.messages).toEqual(preview.messages);
    expect(first.messages.at(-1)?.content).toContainEqual(
      expect.objectContaining({
        type: 'video_url',
        video_url: expect.objectContaining({ url: 'arckep-media://video' }),
      }),
    );
    expect(await read()).toMatchObject([
      { role: 'user', clientId: 'bg:job1:user', content: 'watch' },
    ]);
    expect(
      await db.select().from(messagesFiles).where(eq(messagesFiles.userId, userId)),
    ).toMatchObject([{ fileId, messageId: first.userMessageId }]);
    const next = await service.prepare({ ...request(), jobId: 'job2', topicId: first.topicId! });
    expect(next.messages.map((m) => m.content)).toContainEqual(first.messages.at(-1)?.content);
    expect(next.messages.at(-1)?.content).toContain('question');
    await expect(service.prepare({ ...body, input: 'changed' })).rejects.toMatchObject({
      status: 409,
    });
  });

  it('adds verified PDF pages once on the first turn and on history reload', async () => {
    const { PDF_PREP_VERSION } = await import('@/server/services/aiAgent/pdfPrepare');
    const [page] = await db
      .insert(files)
      .values({ userId, name: 'page.png', size: 120, fileType: 'image/png', url: 'verified.png' })
      .returning();
    const [pdf] = await db
      .insert(files)
      .values({
        userId,
        name: 'source.pdf',
        size: 512,
        fileType: 'application/pdf',
        url: 'original.pdf',
        metadata: {
          pdfPrep: {
            version: PDF_PREP_VERSION,
            status: 'done',
            pageCount: 1,
            startedAt: 1,
            pages: [
              {
                index: 1,
                total: 1,
                page: 1,
                width: 100,
                height: 100,
                mime: 'image/png',
                fileId: page.id,
                key: 'unverified.png',
              },
            ],
          },
        },
      })
      .returning();
    await db.insert(documents).values({
      userId,
      fileId: pdf.id,
      content: 'PDF text',
      fileType: pdf.fileType,
      sourceType: 'file',
      source: pdf.url,
      totalCharCount: 8,
      totalLineCount: 1,
    });
    const first = await service.prepare({ ...request(), fileIds: [pdf.id] });
    const next = await service.prepare({
      ...request(),
      topicId: first.topicId!,
      jobId: 'followup',
    });
    for (const turn of [first, next]) {
      const encoded = JSON.stringify(turn.messages);
      expect(encoded).toContain('PDF text');
      expect(encoded).not.toContain('unverified.png');
      expect(encoded.match(/https:\/\/example.test\/verified.png/g)).toBeTruthy();
      expect(encoded.match(/"type":"image_url"/g)).toHaveLength(1);
    }
  });

  it('resolves a legacy session and serializes simultaneous prepares', async () => {
    const [session] = await db.insert(sessions).values({ userId }).returning();
    await db.insert(agentsToSessions).values({ agentId, sessionId: session.id, userId });
    const body = { ...request(), agentId: undefined, sessionId: session.id };
    const [first, second] = await Promise.all([service.prepare(body), service.prepare(body)]);
    expect(second).toMatchObject({
      agentId,
      topicId: first.topicId,
      userMessageId: first.userMessageId,
    });
    expect(await db.select().from(topics).where(eq(topics.userId, userId))).toHaveLength(1);
    expect(await read()).toHaveLength(1);
    const another = await createTestAgent(db, userId);
    await expect(service.prepare({ ...body, agentId: another })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('rejects stale context, protected projects and inaccessible agents, topics and files', async () => {
    const other = await createTestUser(db);
    const foreign = await createTestAgent(db, other);
    const [topic] = await db.insert(topics).values({ agentId: foreign, userId: other }).returning();
    const [file] = await db
      .insert(files)
      .values({
        userId: other,
        name: 'private',
        fileType: 'audio/webm',
        size: 123,
        url: 'arckep-media://private',
      })
      .returning();
    for (const bad of [
      { agentId: foreign },
      { topicId: topic.id },
      { fileIds: [file.id] },
      { fileIds: ['missing'] },
      { sessionId: 'unknown' },
    ]) {
      await expect(service.prepare({ ...request(), ...bad })).rejects.toMatchObject({
        status: 404,
      });
    }
    expect(await db.select().from(topics).where(eq(topics.userId, userId))).toHaveLength(0);
    const [own] = await db.insert(topics).values({ agentId, userId }).returning();
    const body = { ...request(), topicId: own.id };
    const snapshot = await service.prepare({ ...body, preview: true });
    await db
      .insert(messages)
      .values({ topicId: own.id, agentId, userId, role: 'user', content: 'other' });
    await expect(
      service.prepare({ ...body, expectedTopicVersion: snapshot.topicVersion }),
    ).rejects.toMatchObject({ status: 409 });
    await db
      .update(agents)
      .set({ chatConfig: { autoCreateTopicThreshold: 2, dataGuardProtected: true } })
      .where(eq(agents.id, agentId));
    await expect(service.prepare(body)).rejects.toMatchObject({ status: 409 });
    expect(await read()).toHaveLength(1);
  });
});
