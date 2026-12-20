import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MessageContentProcessor } from '../../../../context-engine/src/processors/MessageContent';
import { userAuthMiddleware } from '../../middleware/auth';
import fileRoutes from '../../routes/files.route';
import { ResponsesService } from '../responses.service';

// Stub external dependencies so ResponsesService can be imported in isolation
vi.mock('@/server/modules/AgentRuntime/InMemoryStreamEventManager', () => ({
  InMemoryStreamEventManager: class {},
}));
vi.mock('@/server/modules/AgentRuntime/StreamEventManager', () => ({}));
vi.mock('@/server/services/agentRuntime', () => ({ AgentRuntimeService: class {} }));
vi.mock('@/server/services/aiAgent', () => ({ AiAgentService: class {} }));
vi.mock('../../common/base.service', () => ({
  BaseService: class {
    db: any;
    userId = '';
    constructor(_db: unknown, userId: string) {
      this.userId = userId;
    }
    log() {}
  },
}));

vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: async () => ({}) }));
vi.mock('@/database/models/apiKey', () => ({ ApiKeyModel: class {} }));
vi.mock('@/database/models/user', () => ({ UserModel: class {} }));
vi.mock('@/database/models/rbac', () => ({ RbacModel: class {} }));
vi.mock('@/database/models/asyncTask', () => ({ AsyncTaskModel: class {} }));
vi.mock('@/database/models/chunk', () => ({ ChunkModel: class {} }));
vi.mock('@/database/models/document', () => ({ DocumentModel: class {} }));
vi.mock('@/database/models/knowledgeBase', () => ({ KnowledgeBaseModel: class {} }));
vi.mock('@/server/modules/S3', () => ({ FileS3: class {} }));
vi.mock('@/server/services/document', () => ({ DocumentService: class {} }));
vi.mock('@/server/services/projectWorkspace', () => ({}));
vi.mock('@/server/services/file/safeDelete', () => ({}));
vi.mock('@/envs/auth', () => ({ authEnv: { ENABLE_OIDC: true } }));
vi.mock('@/libs/oidc-provider/jwt', () => ({
  validateOIDCJWT: async () => ({ userId: 'browser' }),
}));
vi.mock('../../helpers/arckepServiceAuth', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveArckepUser: async (_db: unknown, id: number) => 'user-' + id,
}));

const create = vi.fn();
const findByKey = vi.fn();
const findById = vi.fn();
vi.mock('@/database/models/file', () => ({
  FileModel: class {
    create = create;
    findByKey = findByKey;
    findById = findById;
  },
}));
vi.mock('@/server/services/file', () => ({
  FileService: class {
    getFullFileUrl = async (url: string) => `https://files.test/${url}`;
  },
}));

const extract = (input: any) => {
  const svc = new (ResponsesService as any)(null, null);
  return svc['extractAttachments'](input);
};

describe('ResponsesService.extractAttachments (arckep)', () => {
  it('marks only explicitly selected Office originals', async () => {
    findById.mockResolvedValueOnce({
      fileType: 'application/msword',
      name: 'a.doc',
      size: 42,
      url: 'files/a.doc',
    });
    const files = await extract([
      { role: 'user', type: 'message', content: [{ file_id: 'file_doc', type: 'input_office' }] },
    ]);
    expect(files).toMatchObject([
      { fileId: 'file_doc', officeOriginal: true, mimeType: 'application/msword' },
    ]);
  });

  it('строковый ввод — вложений нет', async () => {
    expect(await extract('привет')).toEqual([]);
  });

  it('input_image с https и input_file по id пользователя → files для execAgent', async () => {
    findById.mockResolvedValueOnce({
      fileType: 'application/pdf',
      name: 'договор.pdf',
      size: 1234,
      url: 'files/abc.pdf',
    });
    const files = await extract([
      {
        content: [
          { text: 'что на фото?', type: 'input_text' },
          { image_url: 'https://s3.example/img.png', type: 'input_image' },
          { file_id: 'file_1', type: 'input_file' },
        ],
        role: 'user',
        type: 'message',
      },
    ]);
    expect(files).toEqual([
      { name: 'image', url: 'https://s3.example/img.png' },
      {
        fileId: 'file_1',
        mimeType: 'application/pdf',
        name: 'договор.pdf',
        size: 1234,
        url: 'https://files.test/files/abc.pdf',
      },
    ]);
    expect(findById).toHaveBeenCalledWith('file_1');
  });

  it.each(['input_file', 'input_office'])(
    'отклоняет чужой или несуществующий %s до запуска',
    async (type) => {
      findById.mockResolvedValueOnce(null);
      await expect(
        extract([
          {
            content: [
              { image_url: 'http://plain.example/img.png', type: 'input_image' },
              { file_id: 'file_foreign', type },
            ],
            role: 'user',
            type: 'message',
          },
        ]),
      ).rejects.toThrow('Attachment not found or inaccessible');
      expect(
        await extract([
          {
            type: 'message',
            role: 'user',
            content: [{ image_url: 'http://plain.example/img.png', type: 'input_image' }],
          },
        ]),
      ).toEqual([]);
    },
  );

  it('берётся последнее сообщение пользователя', async () => {
    const files = await extract([
      {
        content: [{ image_url: 'https://s3.example/old.png', type: 'input_image' }],
        role: 'user',
        type: 'message',
      },
      { content: 'ответ', role: 'assistant', type: 'message' },
      {
        content: [{ image_url: 'https://s3.example/new.png', type: 'input_image' }],
        role: 'user',
        type: 'message',
      },
    ]);
    expect(files.map((f: any) => f.url)).toEqual(['https://s3.example/new.png']);
  });
});

describe('Studio media', () => {
  const key = 'a'.repeat(64);
  const app = new Hono().use('*', userAuthMiddleware).route('/api/v1/files', fileRoutes);
  const media = {
    name: 'recording.webm',
    size: 2_147_483_648,
    fileType: 'video/webm',
    url: 'arckep-media://xyz',
  };
  const register = (body: object, token = key, user = '17') => {
    vi.stubEnv('ARCKEP_ENGINE_SERVICE_KEY', key);
    return app.request('/api/v1/files/register-external', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Arckep-User-Id': user,
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('requires Studio service auth and a resolved user even with valid browser auth', async () => {
    expect((await register(media, '')).status).toBe(401);
    expect((await register(media, 'oidc')).status).toBe(403);
    expect((await register(media, key, '')).status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { size: 2_147_483_649 },
    { size: 0 },
    { size: 1.5 },
    { fileType: 'text/plain' },
    { url: 'https://outside.invalid/video' },
    { url: 'arckep-media://a/b' },
    { userId: 'other' },
  ])('rejects invalid metadata %o', async (bad) => {
    expect((await register({ ...media, ...bad })).status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  });

  it('registers 2 GiB once per owner, without global dedup, parsing or URL signing', async () => {
    const res = await register({ ...media, clientMediaId: 'xyz', id: 'ignored' });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data).toEqual({
      id: expect.stringMatching(/^file_media_/),
      name: media.name,
      size: media.size,
      indexing: 'none',
      mime: media.fileType,
      url: media.url,
    });
    const row = { id: data.id, ...media };
    expect(create).toHaveBeenCalledWith(row, false);
    findByKey.mockResolvedValueOnce(row);
    expect(findByKey).toHaveBeenCalledWith(media.url);
    expect((await (await register(media)).json()).data).toEqual(data);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await (await register(media, key, '18')).json()).data.id).not.toBe(data.id);
    create.mockRejectedValueOnce(new Error('duplicate key'));
    findByKey.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    expect((await (await register(media)).json()).data).toEqual(data);
  });

  it('separates legacy audio when the model accepts it', async () => {
    const processor = new MessageContentProcessor({
      fileContext: { enabled: true },
      model: 'test',
      provider: 'test',
      isCanUseAudio: () => true,
    });
    const url = 'https://files.test/audio.wav';
    const { messages } = await processor.process({
      metadata: {},
      messages: [
        {
          content: 'listen',
          role: 'user',
          fileList: [{ id: 'legacy', mimeType: 'audio/wav', url }],
        },
      ],
    } as any);
    expect(messages[0].content).toEqual([
      { text: 'listen', type: 'text' },
      { audio_url: url, mimeType: 'audio/wav', type: 'input_audio' },
    ]);
  });

  it('keeps typed media in the same order after the database splits videoList from fileList', async () => {
    const audio = {
      id: 'a',
      name: 'song.wav',
      size: 22,
      fileType: 'audio/wav',
      url: 'arckep-media://a',
    };
    const video = { ...media, id: 'v' };
    findById.mockResolvedValueOnce(audio).mockResolvedValueOnce(video);
    const files = await extract([
      {
        role: 'user',
        type: 'message',
        content: [
          { type: 'input_file', file_id: 'a' },
          { type: 'input_file', file_id: 'v' },
        ],
      },
    ]);
    expect(files).toEqual(
      [audio, video].map(({ fileType, id, ...rest }) => ({
        fileId: id,
        mimeType: fileType,
        ...rest,
      })),
    );
    const processor = new MessageContentProcessor({
      fileContext: { enabled: true },
      model: 'test',
      provider: 'test',
      isCanUseVision: () => true,
    });
    const doc = {
      id: 'd',
      fileType: 'text/plain',
      content: 'document',
      name: 'doc',
      size: 8,
      url: 'doc',
    };
    const base = {
      content: 'prompt',
      role: 'user',
      imageList: [{ id: 'i', url: 'https://test/image.png' }],
      metadata: { attachmentOrder: ['a', 'i', 'v', 'd'] },
    };
    const { messages } = await processor.process({
      metadata: {},
      messages: [
        { ...base, fileList: [audio, video, doc] },
        { ...base, fileList: [audio, doc], videoList: [video] },
      ],
    } as any);
    expect(messages[0].content).toEqual(messages[1].content);
    expect(messages[0].content).toEqual([
      { type: 'text', text: expect.stringContaining('document') },
      { type: 'input_audio', audio_url: audio.url, mimeType: audio.fileType },
      { type: 'image_url', image_url: { detail: 'auto', url: 'https://test/image.png' } },
      { type: 'video_url', video_url: { url: video.url, mimeType: video.fileType } },
    ]);
    expect((messages[0].content as any)[0].text).not.toContain('arckep-media://');
    await expect(
      processor.process({
        metadata: {},
        messages: [
          { role: 'user', content: 'x', metadata: { attachmentOrder: ['file_media_missing'] } },
        ],
      } as any),
    ).rejects.toThrow('Media attachment not found');
  });
});
