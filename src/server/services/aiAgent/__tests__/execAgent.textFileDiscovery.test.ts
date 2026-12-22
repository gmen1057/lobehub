// @vitest-environment node
import type { LobeChatDatabase } from '@lobechat/database';
import { agents, files, messages } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import OpenAI from 'openai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { inMemoryAgentStateManager } from '@/server/modules/AgentRuntime/InMemoryAgentStateManager';
import { inMemoryStreamEventManager } from '@/server/modules/AgentRuntime/InMemoryStreamEventManager';
import {
  createMockResponsesAPIStream,
  createMockResponsesStream,
} from '@/server/routers/lambda/__tests__/integration/aiAgent/helpers';
import { createTestUser } from '@/server/routers/lambda/__tests__/integration/setup';
import { AgentRuntimeService } from '@/server/services/agentRuntime';
import { TextFileStore } from '@/server/services/textFiles/store';

import { AiAgentService } from '../index';

let db: LobeChatDatabase;
vi.mock('@/database/core/db-adaptor', () => ({ getServerDB: () => db }));
const { bytes } = vi.hoisted(() => ({ bytes: new Map<string, Buffer>() }));
vi.mock('@/server/services/file', () => ({
  FileService: class {
    getFullFileUrl = async (key: string) => key;
    uploadBuffer = async (key: string, buffer: Buffer) => {
      bytes.set(key, Buffer.from(buffer));
      return { key };
    };
    getFileByteArray = async (key: string) => bytes.get(key);
  },
}));

function toolResponse(name: string, args: Record<string, unknown>, callId: string) {
  const item = { arguments: JSON.stringify(args), call_id: callId, name, type: 'function_call' };
  return createMockResponsesStream([
    { type: 'response.created', response: { id: callId, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: callId,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
      },
    },
  ]);
}

describe('Studio automatic file writing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    inMemoryAgentStateManager.clear();
    inMemoryStreamEventManager.clear();
    bytes.clear();
  });

  it('advertises only the catalogue entry, activates with topic-reference, stays active in the 4-turn window, and drops after inactivity', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-offline-fixture');
    vi.stubEnv('ARCKEP_HEADLESS_TOOLS', '1');
    db = await getTestDB();
    const userId = await createTestUser(db);
    const [agent] = await db
      .insert(agents)
      .values({ model: 'gpt-5-pro', provider: 'openai', systemRole: 'Test', title: 'Test', userId })
      .returning();
    const service = new AiAgentService(db, userId);
    const runtime = new AgentRuntimeService(db, userId, { queueService: null });
    const run = async (prompt: string, topicId?: string) => {
      const op = await service.execAgent({
        agentId: agent.id,
        appContext: topicId ? { topicId } : undefined,
        autoStart: false,
        prompt,
        studioTextFilesEnabled: true,
        studioWebChat: true,
      });
      await runtime.executeSync(op.operationId);
      return op.topicId;
    };
    const captured: Array<{ tools: string[]; input: string }> = [];
    const fileName = 'Модуль.ts';
    const text = 'export const value = 42;\n';
    const sdk = vi.spyOn(OpenAI.Responses.prototype, 'create');
    sdk.mockImplementation((async (params: any) => {
      const tools: string[] = (params.tools ?? []).flatMap((tool: { name?: string }) =>
        tool.name ? [tool.name] : [],
      );
      captured.push({ tools, input: JSON.stringify([params.input, params.instructions]) });
      if (captured.length === 2)
        return toolResponse(
          tools.find((n) => n.includes('activateTools'))!,
          { identifiers: ['arckep-text-file'] },
          'call_activate',
        );
      if (captured.length === 3)
        return toolResponse(
          tools.find((n) => n.includes('writePart'))!,
          { fileName, final: true, part: 1, text },
          'call_write',
        );
      // Turn 6 (after 3 idle turns, outside RECENT_ACTIVE_TOOL_USER_MESSAGES = 4): stale writePart must fail
      if (captured.length === 8)
        return toolResponse(
          'arckep-text-file____writePart____builtin',
          { fileName: 'unexpected', final: true, part: 1, text },
          'call_stale',
        );
      return createMockResponsesAPIStream('Готово');
    }) as any);
    const topicId = await run('Привет'); // captured[0]
    await run('Собери модуль', topicId); // captured[1] activate -> captured[2] writePart -> captured[3] done
    await run('Как дела?', topicId); // captured[4] (still inside 4-turn window -> stays active!)
    await run('Что ещё?', topicId); // captured[5] (still inside 4-turn window)
    await run('Про погоду', topicId); // captured[6] (still inside 4-turn window)
    await run('Давний вопрос', topicId); // captured[7] (dropped! stale call fails) -> captured[8] done
    expect(captured).toHaveLength(9);

    // Before activation (Turn 1, Turn 2 step 0) and after 4-turn window expires (Turn 6): schema absent
    for (const i of [0, 1, 7]) {
      expect(captured[i].tools.some((name) => name.includes('activateTools'))).toBe(true);
      expect(captured[i].tools.some((name) => name.includes('writePart'))).toBe(false);
      expect(captured[i].tools.some((name) => name.includes('patchFile'))).toBe(false);
      expect(captured[i].input).toContain('Создать файл с полным модулем');
      expect(captured[i].input).not.toContain('Prefer patchFile to atomically edit');
    }

    // Immediately after activateTools(['arckep-text-file']): writePart + patchFile + co-activated getTopicContext
    expect(captured[2].tools.some((name) => name.includes('writePart'))).toBe(true);
    expect(captured[2].tools.some((name) => name.includes('patchFile'))).toBe(true);
    expect(captured[2].tools.some((name) => name.includes('getTopicContext'))).toBe(true);

    // On the next turn inside the 4-turn window: arckep-text-file + topic-reference STAY active (no re-activation!)
    expect(captured[4].tools.some((name) => name.includes('writePart'))).toBe(true);
    expect(captured[4].tools.some((name) => name.includes('patchFile'))).toBe(true);
    expect(captured[4].tools.some((name) => name.includes('getTopicContext'))).toBe(true);

    expect(
      (sdk.mock.calls[2][0].tools as Array<{ name?: string; parameters?: unknown }>).find((tool) =>
        tool.name?.includes('writePart'),
      )?.parameters,
    ).toMatchObject({
      required: expect.arrayContaining(['fileName', 'part', 'text', 'final']),
      properties: { documentId: { type: 'string' }, text: { type: 'string' } },
    });
    expect(
      (sdk.mock.calls[2][0].tools as Array<{ name?: string; parameters?: unknown }>).find((tool) =>
        tool.name?.includes('patchFile'),
      )?.parameters,
    ).toMatchObject({
      required: ['edits'],
      properties: {
        documentId: { type: 'string' },
        edits: { type: 'array' },
        sourceFileId: { type: 'string' },
      },
    });
    const saved = await new TextFileStore(db, userId, topicId).list();
    expect(saved).toHaveLength(1);
    const [file] = saved;
    expect(file).toMatchObject({ fileName, part: 1, status: 'ready' });
    expect([...bytes.values()]).toEqual([Buffer.from(text)]);
  }, 60_000);

  // #bug-265: resending a message erases the previous answers but not the saved file versions. The model saw only
  // the attachment, patched it again, and the whole paid edit was rejected with part_conflict.
  it('continues the saved version when a resent message patches the same attachment again', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-offline-fixture');
    vi.stubEnv('ARCKEP_HEADLESS_TOOLS', '1');
    db = await getTestDB();
    const userId = await createTestUser(db);
    const [agent] = await db
      .insert(agents)
      .values({ model: 'gpt-5-pro', provider: 'openai', systemRole: 'Test', title: 'Test', userId })
      .returning();
    const source = 'LIMIT = 10\nMODE = "old"\nRETRIES = 3\n';
    const attachment = {
      fileId: 'file_resent_attachment',
      mimeType: 'text/plain',
      name: 'worker.py',
      size: source.length,
      url: `files/${userId}/worker.py`,
    };
    bytes.set(attachment.url, Buffer.from(source));
    await db.insert(files).values({
      fileType: attachment.mimeType,
      id: attachment.fileId,
      name: attachment.name,
      size: attachment.size,
      url: attachment.url,
      userId,
    });

    const service = new AiAgentService(db, userId);
    const runtime = new AgentRuntimeService(db, userId, { queueService: null });
    const requests: any[] = [];
    const sdk = vi.spyOn(OpenAI.Responses.prototype, 'create');
    const send = async (oldText: string, newText: string, topicId?: string) => {
      const first = requests.length;
      sdk.mockImplementation((async (params: any) => {
        requests.push(params);
        const tool = (name: string) =>
          params.tools.find((item: { name?: string }) => item.name?.includes(name)).name;
        const step = requests.length - first;
        if (step === 1)
          return toolResponse(
            tool('activateTools'),
            { identifiers: ['arckep-text-file'] },
            `call_activate_${first}`,
          );
        if (step === 2)
          return toolResponse(
            tool('patchFile'),
            {
              edits: [{ newText, oldText }],
              fileName: attachment.name,
              sourceFileId: attachment.fileId,
            },
            `call_patch_${first}`,
          );
        return createMockResponsesAPIStream('Готово');
      }) as any);
      const op = await service.execAgent({
        agentId: agent.id,
        appContext: topicId ? { topicId } : undefined,
        autoStart: false,
        files: [attachment],
        prompt: 'Улучши файл',
        studioTextFilesEnabled: true,
        studioWebChat: true,
      });
      await runtime.executeSync(op.operationId);
      return { steps: requests.slice(first).map((item) => item.input), topicId: op.topicId };
    };

    const { steps: firstTurn, topicId } = await send('MODE = "old"', 'MODE = "new"');
    const store = new TextFileStore(db, userId, topicId);
    const [version1] = await store.list();
    expect(version1).toMatchObject({ fileName: attachment.name, part: 1, status: 'ready' });
    expect(JSON.stringify(firstTurn[0])).not.toContain('already edited in this conversation');

    await db.delete(messages).where(eq(messages.topicId, topicId));
    const { steps } = await send('RETRIES = 3', 'RETRIES = 5', topicId);

    // Before its first step the model knows which saved version belongs to the attachment.
    const [system] = steps[0];
    expect(system.content).toContain(
      JSON.stringify({
        sourceFileId: attachment.fileId,
        documentId: version1.documentId,
        latestFileId: version1.fileId,
        version: 1,
        fileName: attachment.name,
      }),
    );
    // The hint stays the same between steps, otherwise every step would miss the prompt cache.
    expect(steps).toHaveLength(3);
    for (const input of steps) expect(input[0]).toEqual(system);

    const versions = await store.list();
    expect(versions).toMatchObject([
      { documentId: version1.documentId, fileName: attachment.name, part: 2, status: 'ready' },
    ]);
    const latest = [...bytes].find(([key]) => key.includes(versions[0].fileId))![1];
    expect(latest.toString()).toBe('LIMIT = 10\nMODE = "new"\nRETRIES = 5\n');
    expect(JSON.stringify(steps[2])).toContain('Earlier edits are kept');
  }, 60_000);
});
