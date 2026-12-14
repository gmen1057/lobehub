import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KnowledgeRetrievalService } from './index';

const mocks = vi.hoisted(() => ({
  file: vi.fn(),
  files: vi.fn(),
  document: vi.fn(),
  parse: vi.fn(),
  search: vi.fn(),
  embeddings: vi.fn(),
  runtime: vi.fn(),
}));
vi.mock('@/database/models/file', () => ({
  FileModel: class {
    findById = mocks.file;
    findByIds = mocks.files;
  },
}));
vi.mock('@/database/models/document', () => ({
  DocumentModel: class {
    findByFileId = mocks.document;
  },
}));
vi.mock('@/database/models/chunk', () => ({
  ChunkModel: class {
    semanticSearchForChat = mocks.search;
  },
}));
vi.mock('@/server/services/document', () => ({
  DocumentService: class {
    parseFile = mocks.parse;
  },
}));
vi.mock('@/server/globalConfig', () => ({ getServerDefaultFilesConfig: () => ({}) }));
vi.mock('@/server/modules/ModelRuntime', () => ({ initModelRuntimeFromDB: mocks.runtime }));

describe('shared owner-scoped knowledge retrieval', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('does not parse or read documents when file ownership lookup denies access', async () => {
    mocks.file.mockResolvedValue(undefined);
    const result = await new KnowledgeRetrievalService({} as any, 'owner').getFileContents([
      'foreign-file',
    ]);
    expect(result[0]).toMatchObject({ error: 'File not found', content: '' });
    expect(mocks.document).not.toHaveBeenCalled();
    expect(mocks.parse).not.toHaveBeenCalled();
  });

  it('reads existing originals without requiring embeddings', async () => {
    mocks.file.mockResolvedValue({ name: 'contacts.vcf' });
    mocks.document.mockResolvedValue({ content: 'FULL ORIGINAL', metadata: {} });
    const result = await new KnowledgeRetrievalService({} as any, 'owner').getFileContents([
      'owned-file',
    ]);
    expect(result[0].content).toBe('FULL ORIGINAL');
    expect(mocks.embeddings).not.toHaveBeenCalled();
  });

  it('re-parses a cached 0-char loader-error document row and surfaces error if still unreadable', async () => {
    mocks.file.mockResolvedValue({ name: 'plan.docx' });
    mocks.document.mockResolvedValue({
      content: '',
      metadata: {},
      pages: [
        {
          charCount: 0,
          lineCount: 0,
          metadata: { error: 'Failed to load DOCX file: old parser failure' },
          pageContent: '',
        },
      ],
      totalCharCount: 0,
    });
    mocks.parse.mockResolvedValueOnce({
      content: 'План отдела\n| № | Сроки |',
      metadata: {},
      pages: [{ charCount: 25, lineCount: 2, metadata: { pageNumber: 1 }, pageContent: 'ok' }],
      totalCharCount: 25,
    });

    const service = new KnowledgeRetrievalService({} as any, 'owner');
    const healed = await service.getFileContents(['file_docx_1']);
    expect(mocks.parse).toHaveBeenCalledWith('file_docx_1');
    expect(healed[0]).toMatchObject({
      content: 'План отдела\n| № | Сроки |',
      totalCharCount: 25,
      totalLineCount: 2,
    });

    mocks.parse.mockResolvedValueOnce({
      content: '',
      metadata: {},
      pages: [
        {
          charCount: 0,
          lineCount: 0,
          metadata: { error: 'Failed to load DOCX file: corrupted "zip" header' },
          pageContent: '',
        },
      ],
      totalCharCount: 0,
    });
    const corrupted = await service.getFileContents(['file_docx_2']);
    expect(corrupted[0]).toMatchObject({
      content: '',
      error: "Failed to load DOCX file: corrupted 'zip' header",
    });
  });

  it('removes foreign file IDs before the vector search that has no internal tenant filter', async () => {
    mocks.runtime.mockResolvedValue({ embeddings: mocks.embeddings });
    mocks.embeddings.mockResolvedValue([[1, 2]]);
    mocks.files.mockResolvedValue([{ id: 'owned' }]);
    mocks.search.mockResolvedValue([]);
    const service = new KnowledgeRetrievalService({} as any, 'owner');
    await service.semanticSearchForChat({ fileIds: ['owned', 'foreign'], query: 'contact' });
    expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({ fileIds: ['owned'] }));
  });
  it.each([
    undefined,
    null,
    {},
    { query: null },
    { query: 12 },
    { query: [] },
    { query: '' },
    { query: ' \t\n' },
  ])('rejects invalid input %j before provider initialization or DB work', async (input) => {
    const findMany = vi.fn();
    const service = new KnowledgeRetrievalService(
      { query: { knowledgeBaseFiles: { findMany } } } as any,
      'owner',
    );
    await expect(service.semanticSearchForChat(input as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.runtime).not.toHaveBeenCalled();
    expect(mocks.embeddings).not.toHaveBeenCalled();
    expect(mocks.files).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});
