import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createServerAgentToolsEngine,
  createServerToolsEngine,
} from '@/server/modules/Mecha/AgentToolsEngine';
import {
  compactToolFileBlocks,
  HeliumToolFiles,
} from '@/server/modules/Mecha/ContextEngineering/heliumToolFiles';
import { createToolImageUrlResolver } from '@/server/modules/Mecha/ContextEngineering/toolResultImageUrl';

import { MessagesEngine } from '../../../../packages/context-engine/src/engine/messages/MessagesEngine';
import { LobeGoogleAI } from '../../../../packages/model-runtime/src/providers/google';
import { GOOGLE_REQUEST_LIMIT_BYTES } from '../../../../packages/model-runtime/src/providers/google/requestSize';
import { contentBlocksToString, processContentBlocks } from './contentProcessor';

const E2B = 'mcp-arckep-e2b-sandbox';
const mocks = vi.hoisted(() => ({
  fileModelCtor: vi.fn(),
  findById: vi.fn(),
  sign: vi.fn(),
  head: vi.fn(),
  bytes: vi.fn(),
}));
vi.mock('@/database/models/file', () => ({
  FileModel: class {
    constructor(...args: unknown[]) {
      mocks.fileModelCtor(...args);
    }
    findById = mocks.findById;
  },
}));
vi.mock('@/server/services/file', () => ({
  FileService: class {
    getFullFileUrl = mocks.sign;
    getFileMetadata = mocks.head;
    getFileByteArray = mocks.bytes;
  },
}));

const manifest = (identifier = E2B) => ({
  api: [
    {
      description: 'Прочитать файл. Возвращает base64. Платно: существующая цена.',
      name: 'read_file',
      parameters: { properties: { path: { type: 'string' } }, required: ['path'], type: 'object' },
    },
    {
      description: 'Выполнить код. Файл возвращается как base64. Платно: существующая цена.',
      name: 'execute_and_get_file',
      parameters: {
        properties: { code: { type: 'string' }, output_file: { type: 'string' } },
        required: ['code', 'output_file'],
        type: 'object',
      },
    },
  ],
  identifier,
  meta: { description: 'Sandbox', title: 'Sandbox' },
  type: 'mcp' as const,
});

describe('actual sandbox schema and following model payload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findById.mockResolvedValue({ fileType: 'image/png', size: 4, url: 'owned/scan.png' });
    mocks.sign.mockResolvedValue('https://storage.example/owned/scan.png?signed=fixture');
  });

  it('assembles the transformed file contract into API schemas and system context without changing installed data', async () => {
    const installed = manifest();
    const original = JSON.stringify(installed);
    const engine = createServerToolsEngine({
      installedPlugins: [{ identifier: E2B, manifest: installed } as any],
      isModelSupportToolUse: () => true,
    });
    const result = engine.generateToolsDetailed({
      model: 'fixture',
      provider: 'fixture',
      toolIds: [E2B],
    });
    const read = result.tools?.find((tool) => tool.function.name.includes('read_file'))?.function;
    expect(read?.description).toContain('ссылка на сохранённый файл');
    expect(read?.description).not.toContain('Возвращает base64');
    expect(read?.description).toContain('Платно: существующая цена.');
    expect(read?.parameters).toEqual(installed.api[0].parameters);
    expect(JSON.stringify(installed)).toBe(original);
    const payload = await new MessagesEngine({
      enableSystemDate: false,
      messages: [{ content: 'Сделай Excel', createdAt: 1, updatedAt: 1, id: 'u', role: 'user' }],
      model: 'fixture',
      provider: 'fixture',
      toolsConfig: { manifests: result.enabledManifests, tools: result.enabledToolIds },
    }).process();
    expect(payload.messages.find((message) => message.role === 'system')?.content).toContain(
      'PDF/Excel возвращаются ссылкой для скачивания, без просмотра их содержимого',
    );
  });

  it('does not override arbitrary MCP schemas with similar names', () => {
    const installed = manifest('mcp-arckep-e2b-sandbox-custom');
    const engine = createServerToolsEngine({
      installedPlugins: [{ identifier: installed.identifier, manifest: installed } as any],
      isModelSupportToolUse: () => true,
    });
    expect(engine.getPluginManifest(installed.identifier)).toEqual(installed);
  });

  it('tells only Helium to inspect files attached to a function response', () => {
    const engine = createServerAgentToolsEngine(
      {
        installedPlugins: [{ identifier: E2B, manifest: manifest() } as any],
        isModelSupportToolUse: () => true,
      },
      { agentConfig: { plugins: [E2B] }, provider: 'google', model: 'gemini-helium' },
    );
    const sandbox = engine.getPluginManifest(E2B);
    expect(sandbox?.systemRole).toContain('к ответу функции приложены');
    expect(sandbox?.api[0].description).not.toContain('PDF/Excel');
  });

  it.each([true, false])(
    'next model payload respects vision=%s and resolves the owned fileId',
    async (vision) => {
      const blocks = await processContentBlocks(
        [
          {
            text: JSON.stringify({
              content_base64: 'aGVsbG8=',
              filename: 'scan.png',
              success: true,
            }),
            type: 'text',
          },
        ],
        {
          uploadBase64: vi.fn(async () => ({
            fileId: 'owned-scan',
            url: 'https://arckep.ru/chat/f/owned-scan',
          })),
        } as any,
        { fileImagesAsMedia: true },
      );
      const db = {} as any;
      const output = await new MessagesEngine({
        capabilities: { isCanUseFC: () => true, isCanUseVision: () => vision },
        enableSystemDate: false,
        messages: [
          { content: 'Прочитай страницу', id: 'u', role: 'user' },
          {
            content: '',
            id: 'a',
            role: 'assistant',
            tools: [
              { apiName: 'read_file', arguments: '{}', id: 'call', identifier: E2B, type: 'mcp' },
            ],
          },
          {
            content: contentBlocksToString(blocks),
            id: 't',
            plugin: { apiName: 'read_file', identifier: E2B },
            pluginState: { content: blocks },
            role: 'tool',
            tool_call_id: 'call',
          },
        ] as any,
        model: 'fixture',
        provider: 'fixture',
        toolResultImages: { resolveImageUrl: createToolImageUrlResolver(db, 'owner-fixture') },
      }).process();
      const serialized = JSON.stringify(output.messages);
      expect(serialized).not.toContain('aGVsbG8=');
      expect(serialized).toContain('Файл готов:');
      if (vision) {
        expect(serialized).toContain('"type":"image_url"');
        expect(serialized).toContain('https://storage.example/owned/scan.png?signed=fixture');
        expect(mocks.fileModelCtor).toHaveBeenCalledWith(db, 'owner-fixture');
        expect(mocks.findById).toHaveBeenCalledWith('owned-scan');
        expect(mocks.sign).toHaveBeenCalledWith('owned/scan.png');
      } else {
        expect(serialized).not.toContain('"type":"image_url"');
        expect(mocks.findById).not.toHaveBeenCalled();
        expect(mocks.sign).not.toHaveBeenCalled();
      }
    },
  );
});

describe('Helium signed function files', () => {
  const model = 'gemini-helium';
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+B9a8AAAAASUVORK5CYII=';
  const pdf = Buffer.from('%PDF-1.4\nSample 745\n%%EOF').toString('base64');
  const context = async (guard = false, ids = ['a', 'b']) => {
    const stage = new HeliumToolFiles();
    const results = await Promise.all(
      ids.map(async (id, index) => {
        const blocks = await processContentBlocks(
          [
            {
              text: JSON.stringify({
                filename: index ? 'scan.pdf' : 'red.png',
                content_base64: index ? pdf : png,
              }),
              type: 'text',
            },
          ],
          {
            uploadBase64: async () => ({ fileId: id, url: 'https://arckep.ru/chat/f/' + id }),
          } as any,
          { fileImagesAsMedia: true },
        );
        return {
          id: 'result-' + id,
          role: 'tool',
          tool_call_id: id,
          content: contentBlocksToString(blocks),
          plugin: { identifier: E2B, apiName: 'read_file' },
          pluginState: { content: compactToolFileBlocks({ content: blocks }) },
        };
      }),
    );
    const { messages } = await new MessagesEngine({
      model,
      provider: 'google',
      enableSystemDate: false,
      deepseekDataGuardProtected: guard,
      capabilities: { isCanUseFC: () => true, isCanUseVision: () => true },
      messages: [
        { id: 'u', role: 'user', content: 'inspect' },
        {
          id: 'assistant',
          role: 'assistant',
          content: '',
          tools: ids.map((id, i) => ({
            id,
            apiName: 'read_file',
            identifier: E2B,
            arguments: '{}',
            type: 'mcp',
            ...(!i && { thoughtSignature: 'YWJj' }),
          })),
        },
        ...results.reverse(),
      ] as any,
      toolResultImages: { collectFile: stage.collect, resolveImageUrl: mocks.sign },
    }).process();
    expect(JSON.stringify(messages)).not.toContain(png);
    expect(JSON.stringify(messages)).not.toContain(pdf);
    const googleToolFiles = await stage.prepare({} as any, 'owner', messages as any);
    return { googleToolFiles, messages: messages as any };
  };
  beforeEach(() => {
    vi.clearAllMocks();
    const bytes = (key: string) => Buffer.from(key.endsWith('a') ? png : pdf, 'base64');
    mocks.findById.mockImplementation(async (id: string) => ({
      url: 'files/mcp/files/2026-12-20/' + id,
      fileType: id === 'a' ? 'image/png' : 'application/pdf',
      size: bytes(id).length,
    }));
    mocks.head.mockImplementation(async (key: string) => ({ contentLength: bytes(key).length }));
    mocks.bytes.mockImplementation(async (key: string) => bytes(key));
  });
  it('sends owned PNG and PDF once, bound to their own calls, even after a retry', async () => {
    const { googleToolFiles, messages } = await context();
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"red 745"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1775,"candidatesTokenCount":6,"totalTokenCount":1781}}\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      );
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const runtime = new LobeGoogleAI({
          apiKey: 'test-only',
          baseURL: 'https://google-test.invalid',
        });
        const response = await runtime.chat({ model, messages }, { googleToolFiles });
        expect(await response.text()).toContain('red 745');
        const [input, init] = spy.mock.calls[attempt];
        const { contents } = await new Request(input, init).json();
        expect(contents).toHaveLength(3);
        expect(contents[1].parts.map((p: any) => [p.functionCall.id, p.thoughtSignature])).toEqual([
          ['a', 'YWJj'],
          ['b', undefined],
        ]);
        const parts = contents[2].parts.map((p: any) => p.functionResponse);
        expect(parts.map((p: any) => [p.id, p.parts])).toEqual([
          ['a', [{ inlineData: { data: png, mimeType: 'image/png' } }]],
          ['b', [{ inlineData: { data: pdf, mimeType: 'application/pdf' } }]],
        ]);
        expect(parts.map((p: any) => typeof p.response.result)).toEqual(['string', 'string']);
      }
      expect(mocks.bytes).toHaveBeenCalledTimes(2);
      expect(mocks.sign).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    [0, 1],
    // Without the UTF-8 history both 5 MiB files would still fit with this photo.
    [5_900_000, 1],
    [13_000_000, 2],
  ])(
    'fits automatic files after history and user input (%i base64 bytes, %i omitted)',
    async (photoBytes, omitted) => {
      const ids = photoBytes ? ['a', 'b'] : ['a', 'b', 'c'];
      const size = 5 * 1024 * 1024;
      mocks.findById.mockImplementation(async (id: string) => ({
        fileType: id === 'a' ? 'image/png' : 'application/pdf',
        size,
        url: 'files/mcp/files/day/' + id,
      }));
      mocks.head.mockResolvedValue({ contentLength: size });
      mocks.bytes.mockImplementation(async (key: string) => {
        const bytes = Buffer.alloc(size, key.charCodeAt(key.length - 1));
        Buffer.from(key.endsWith('a') ? png : pdf, 'base64').copy(bytes);
        return bytes;
      });
      const { googleToolFiles, messages } = await context(false, ids);
      const history = 'История 🦉'.repeat(7000);
      messages.unshift({ role: 'user', content: history }, { role: 'assistant', content: 'ok' });
      const data = 'A'.repeat(photoBytes);
      if (photoBytes)
        messages[2].content = [
          { type: 'text', text: 'inspect' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + data } },
        ];
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
          async () =>
            new Response(
              'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":1}}\n\n',
              { headers: { 'Content-Type': 'text/event-stream' } },
            ),
        );
      try {
        const runtime = new LobeGoogleAI({
          apiKey: 'test-only',
          baseURL: 'https://google-test.invalid',
        });
        for (let i = 0; i < 2; i++) {
          const response = await runtime.chat({ model, messages }, { googleToolFiles });
          await response.text();
          const body = await new Request(...spy.mock.calls[i]).text();
          expect(Buffer.byteLength(body)).toBeLessThanOrEqual(GOOGLE_REQUEST_LIMIT_BYTES);
          const { contents } = JSON.parse(body);
          expect(contents[0].parts[0].text === history).toBe(true);
          if (photoBytes) expect(contents[2].parts[1].inlineData.data === data).toBe(true);
          expect(contents[3].parts[0].thoughtSignature).toBe('YWJj');
          const replies = contents[4].parts.map((p: any) => p.functionResponse);
          expect(replies.map((r: any) => r.id)).toEqual(ids);
          for (const [index, reply] of replies.entries()) {
            expect(reply.response.result).toContain('/chat/f/' + ids[index]);
            expect(reply.parts?.length ?? 0).toBe(index < omitted ? 0 : 1);
            if (index < omitted) expect(reply.response.omittedFiles).toContain('не поместился');
          }
        }
        expect(mocks.bytes).toHaveBeenCalledTimes(ids.length);
      } finally {
        spy.mockRestore();
      }
    },
  );
  it.each(['protected', 'foreign', 'large', 'external', 'wrong bytes'])(
    'skips %s files',
    async (cause) => {
      if (cause === 'foreign') mocks.findById.mockResolvedValue(undefined);
      if (cause === 'large') mocks.head.mockResolvedValue({ contentLength: 1024 ** 3 });
      if (cause === 'external')
        mocks.findById.mockResolvedValue({
          url: 'https://example.com/files/mcp/files/x/a',
          fileType: 'image/png',
          size: 12,
        });
      if (cause === 'wrong bytes')
        mocks.bytes.mockImplementation(async (key: string) =>
          Buffer.alloc(Buffer.from(key.endsWith('a') ? png : pdf, 'base64').length),
        );
      const { googleToolFiles } = await context(cause === 'protected');
      expect(googleToolFiles?.('a') ?? []).toEqual([]);
      expect(googleToolFiles?.('b') ?? []).toEqual([]);
      if (cause === 'protected') expect(mocks.findById).not.toHaveBeenCalled();
      if (cause !== 'wrong bytes') expect(mocks.bytes).not.toHaveBeenCalled();
      expect(mocks.sign).not.toHaveBeenCalled();
    },
  );
});
