// @vitest-environment node
import type { LobeChatDatabase } from '@lobechat/database';
import { idGenerator } from '@lobechat/database';
import {
  agents,
  chunks,
  fileChunks,
  files,
  globalFiles,
  projectFileRevisions,
  projectWorkspaceFiles,
  users,
} from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq, inArray } from 'drizzle-orm';
import { sha256 } from 'js-sha256';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ProjectWorkspaceModule from '@/server/services/projectWorkspace';
import {
  findWorkspaceFileReferences,
  ProjectWorkspaceStore,
  WorkspaceError,
  type WorkspaceStorageAdapter,
} from '@/server/services/projectWorkspace';

import { FileDeleteConflictError, isPgForeignKeyViolation, safeDeleteFiles } from '../safeDelete';

// The real module stays in place; only the reference check gets a spy around the real
// implementation so one test can make it answer from a stale snapshot.
vi.mock('@/server/services/projectWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectWorkspaceModule>();
  return {
    ...actual,
    findWorkspaceFileReferences: vi.fn(actual.findWorkspaceFileReferences),
  };
});

const isServerDB = process.env.TEST_SERVER_DB === '1';

class InMemoryStorage implements WorkspaceStorageAdapter {
  public readonly objects = new Map<string, Uint8Array>();

  uploadBuffer = vi.fn(async (key: string, buffer: Buffer): Promise<{ key: string }> => {
    this.objects.set(key, new Uint8Array(buffer));
    return { key };
  });

  deleteFile = vi.fn(async (key: string) => {
    this.objects.delete(key);
  });

  deleteFiles = vi.fn(async (keys: string[]): Promise<unknown> => {
    for (const key of keys) this.objects.delete(key);
    return { Deleted: keys.map((Key) => ({ Key })) };
  });

  getFileByteArray = vi.fn(async (key: string): Promise<Uint8Array> => {
    const found = this.objects.get(key);
    if (!found) {
      const err: any = new Error(`NoSuchKey: ${key}`);
      err.Code = 'NoSuchKey';
      throw err;
    }
    return found;
  });

  createPreSignedUrlForPreview = vi.fn(async (key: string) => `https://s3.mock.local/${key}`);
}

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('safeDeleteFiles', () => {
  let db: LobeChatDatabase;
  let storage: InMemoryStorage;
  let userId: string;
  let otherUserId: string;
  let agentId: string;
  const prevWorkspaceEnv = process.env.ARCKEP_WORKSPACE_ENABLED;

  const cleanTables = async () => {
    // agents cascade the workspace rows that hold NO ACTION references to `files`
    await db.delete(agents);
    await db.delete(files);
    await db.delete(globalFiles);
    await db.delete(users);
  };

  const seedGlobalFile = async (hashId: string, url: string, creator = userId) => {
    await db.insert(globalFiles).values({ creator, fileType: 'text/plain', hashId, size: 4, url });
  };

  const seedFile = async (params: {
    body?: string;
    fileHash?: string | null;
    name?: string;
    owner?: string;
    url: string;
  }): Promise<string> => {
    const id = idGenerator('files');
    const body = params.body ?? `body of ${params.url}`;
    await db.insert(files).values({
      fileHash: params.fileHash ?? null,
      fileType: 'text/plain',
      id,
      name: params.name ?? 'note.txt',
      size: Buffer.byteLength(body),
      url: params.url,
      userId: params.owner ?? userId,
    });
    storage.objects.set(params.url, new Uint8Array(Buffer.from(body)));
    return id;
  };

  const seedChunk = async (fileId: string): Promise<string> => {
    const [chunk] = await db.insert(chunks).values({ text: 'chunk text', userId }).returning();
    await db.insert(fileChunks).values({ chunkId: chunk!.id, fileId, userId });
    return chunk!.id;
  };

  const fileRow = async (id: string) => {
    const rows = await db.select().from(files).where(eq(files.id, id));
    return rows[0];
  };

  const globalRow = async (hashId: string) => {
    const rows = await db.select().from(globalFiles).where(eq(globalFiles.hashId, hashId));
    return rows[0];
  };

  beforeEach(async () => {
    process.env.ARCKEP_WORKSPACE_ENABLED = '1';
    db = await getTestDB();
    await cleanTables();
    storage = new InMemoryStorage();
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    userId = `usr_sd_${suffix}`;
    otherUserId = `usr_sd_other_${suffix}`;
    agentId = `agt_sd_${suffix}`;
    await db.insert(users).values([{ id: userId }, { id: otherUserId }]);
    await db.insert(agents).values({
      id: agentId,
      slug: `project-${suffix}`,
      title: 'Проект',
      userId,
      virtual: false,
    });
    vi.mocked(findWorkspaceFileReferences).mockClear();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanTables();
    if (prevWorkspaceEnv === undefined) delete process.env.ARCKEP_WORKSPACE_ENABLED;
    else process.env.ARCKEP_WORKSPACE_ENABLED = prevWorkspaceEnv;
  });

  describe('shared S3 key', () => {
    it('(а) keeps the object while another row points at the key and removes it once with the last row', async () => {
      const sharedKey = 'files/shared/report.txt';
      const firstId = await seedFile({ url: sharedKey });
      const secondId = await seedFile({ owner: otherUserId, url: sharedKey });

      const first = await safeDeleteFiles(db, { fileIds: [firstId], storage, userId });

      expect(first.deletedFiles.map((f) => f.id)).toEqual([firstId]);
      expect(first.removedS3Keys).toEqual([]);
      expect(await fileRow(firstId)).toBeUndefined();
      expect(await fileRow(secondId)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(storage.objects.has(sharedKey)).toBe(true);

      const second = await safeDeleteFiles(db, {
        fileIds: [secondId],
        storage,
        userId: otherUserId,
      });

      expect(second.removedS3Keys).toEqual([sharedKey]);
      expect(await fileRow(secondId)).toBeUndefined();
      expect(storage.deleteFile).toHaveBeenCalledTimes(1);
      expect(storage.deleteFile).toHaveBeenCalledWith(sharedKey);
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(storage.objects.has(sharedKey)).toBe(false);
    });

    it('keeps the object when rows with different hashes share one key, and drops only the orphan global_files row', async () => {
      const sharedKey = 'files/code-interpreter-exports/out.csv';
      const hashA = sha256('export a');
      const hashB = sha256('export b');
      await seedGlobalFile(hashA, sharedKey);
      await seedGlobalFile(hashB, 'files/elsewhere/b.csv');
      const idA = await seedFile({ fileHash: hashA, url: sharedKey });
      const idB = await seedFile({ fileHash: hashB, url: sharedKey });

      const result = await safeDeleteFiles(db, { fileIds: [idA], storage, userId });

      expect(result.removedS3Keys).toEqual([]);
      expect(await globalRow(hashA)).toBeUndefined();
      expect(await globalRow(hashB)).toBeDefined();
      expect(await fileRow(idB)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.objects.has(sharedKey)).toBe(true);
    });

    it('(б) keeps the object while global_files.url still points at the key', async () => {
      const key = 'files/dedup/photo.png';
      const ownHash = sha256('own content');
      const foreignHash = sha256('other content');
      // another hash is registered globally under the very same key
      await seedGlobalFile(foreignHash, key, otherUserId);
      await seedGlobalFile(ownHash, 'files/dedup/original.png');
      const id = await seedFile({ fileHash: ownHash, url: key });

      const result = await safeDeleteFiles(db, { fileIds: [id], storage, userId });

      expect(await fileRow(id)).toBeUndefined();
      expect(await globalRow(ownHash)).toBeUndefined();
      expect(await globalRow(foreignHash)).toBeDefined();
      expect(result.removedS3Keys).toEqual([]);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.objects.has(key)).toBe(true);
    });

    it('(б) REMOVE_GLOBAL_FILE off: the global_files row stays and so does its object', async () => {
      const key = 'files/dedup/kept.bin';
      const hash = sha256('kept content');
      await seedGlobalFile(hash, key);
      const id = await seedFile({ fileHash: hash, url: key });

      const result = await safeDeleteFiles(db, {
        fileIds: [id],
        removeGlobalFile: false,
        storage,
        userId,
      });

      expect(await fileRow(id)).toBeUndefined();
      expect(await globalRow(hash)).toBeDefined();
      expect(result.removedS3Keys).toEqual([]);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.objects.has(key)).toBe(true);
    });

    it('removes the global_files row and the object with the last row of a hash', async () => {
      const key = 'files/solo/doc.txt';
      const hash = sha256('solo content');
      await seedGlobalFile(hash, key);
      const keptId = await seedFile({ fileHash: hash, owner: otherUserId, url: key });
      const id = await seedFile({ fileHash: hash, url: key });

      await safeDeleteFiles(db, { fileIds: [id], storage, userId });
      expect(await globalRow(hash)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();

      const last = await safeDeleteFiles(db, { fileIds: [keptId], storage, userId: otherUserId });
      expect(await globalRow(hash)).toBeUndefined();
      expect(last.removedS3Keys).toEqual([key]);
      expect(storage.deleteFile).toHaveBeenCalledTimes(1);
      expect(storage.objects.has(key)).toBe(false);
    });
  });

  describe('workspace references', () => {
    const registerInProject = async (fileId: string, path = 'docs/note.txt') => {
      const store = new ProjectWorkspaceStore(db, userId, storage);
      return store.registerUploadedFile(agentId, {
        fileId,
        kind: 'text',
        mimeType: 'text/plain',
        path,
      });
    };

    it('refuses a file registered in a project: nothing is deleted and S3 is not touched', async () => {
      const key = 'uploads/2026-11-16/passport.md';
      const id = await seedFile({ url: key });
      const chunkId = await seedChunk(id);
      await registerInProject(id);

      const error = await safeDeleteFiles(db, { fileIds: [id], storage, userId }).catch((e) => e);

      expect(error).toBeInstanceOf(FileDeleteConflictError);
      expect(error.reason).toBe('workspace_reference');
      expect(error.sources).toEqual(
        expect.arrayContaining(['project_workspace_files', 'project_file_revisions']),
      );
      expect(await fileRow(id)).toBeDefined();
      expect(await db.select().from(chunks).where(eq(chunks.id, chunkId))).toHaveLength(1);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(storage.objects.has(key)).toBe(true);
      // the check ran inside the delete transaction, not on the pool
      expect(vi.mocked(findWorkspaceFileReferences).mock.calls.at(-1)![0]).not.toBe(db);
    });

    it('(в) a stale reference check still cannot lose the object: the foreign key rolls the delete back', async () => {
      const key = 'uploads/2026-11-16/race.md';
      const id = await seedFile({ url: key });
      const chunkId = await seedChunk(id);
      const registered = await registerInProject(id, 'docs/race.md');
      expect(
        await db.select().from(projectFileRevisions).where(eq(projectFileRevisions.fileId, id)),
      ).toHaveLength(1);

      // The check answers "no references" although the revision exists — what a snapshot
      // taken before the registration committed would say.
      vi.mocked(findWorkspaceFileReferences).mockResolvedValueOnce({
        referenced: false,
        sources: [],
      });

      const error = await safeDeleteFiles(db, { fileIds: [id], storage, userId }).catch((e) => e);

      expect(error).toBeInstanceOf(FileDeleteConflictError);
      expect(error.reason).toBe('foreign_key');
      expect(isPgForeignKeyViolation(error.cause)).toBe(true);
      // rolled back as a whole: the row, its chunks and the workspace file are all in place
      expect(await fileRow(id)).toBeDefined();
      expect(await db.select().from(chunks).where(eq(chunks.id, chunkId))).toHaveLength(1);
      expect(await db.select().from(fileChunks).where(eq(fileChunks.fileId, id))).toHaveLength(1);
      expect(
        await db
          .select()
          .from(projectWorkspaceFiles)
          .where(eq(projectWorkspaceFiles.id, registered.file.id)),
      ).toHaveLength(1);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(storage.objects.has(key)).toBe(true);
    });

    it('one referenced file blocks the whole batch', async () => {
      const freeId = await seedFile({ url: 'files/batch/free.txt' });
      const usedId = await seedFile({ url: 'files/batch/used.txt' });
      await registerInProject(usedId, 'docs/used.txt');

      await expect(
        safeDeleteFiles(db, { fileIds: [freeId, usedId], storage, userId }),
      ).rejects.toBeInstanceOf(FileDeleteConflictError);

      expect(await fileRow(freeId)).toBeDefined();
      expect(await fileRow(usedId)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
    });
  });

  describe('S3 step after the commit', () => {
    it('touches S3 only after the row is gone', async () => {
      const key = 'files/order/a.txt';
      const id = await seedFile({ url: key });
      const chunkId = await seedChunk(id);
      let rowsSeenByS3: number | undefined;
      storage.deleteFile.mockImplementationOnce(async (k: string) => {
        rowsSeenByS3 = (await db.select().from(files).where(eq(files.id, id))).length;
        storage.objects.delete(k);
      });

      const result = await safeDeleteFiles(db, { fileIds: [id], storage, userId });

      expect(rowsSeenByS3).toBe(0);
      expect(result.removedS3Keys).toEqual([key]);
      expect(result.failedS3Keys).toEqual([]);
      expect(await db.select().from(chunks).where(eq(chunks.id, chunkId))).toHaveLength(0);
      expect(await db.select().from(fileChunks).where(eq(fileChunks.fileId, id))).toHaveLength(0);
    });

    it('(г) an S3 failure after the commit is logged with the key and does not fail the delete', async () => {
      const key = 'files/fail/a.txt';
      const id = await seedFile({ url: key });
      const s3Error = new Error('S3 is down');
      storage.deleteFile.mockRejectedValueOnce(s3Error);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await safeDeleteFiles(db, { fileIds: [id], storage, userId });

      expect(await fileRow(id)).toBeUndefined();
      expect(result.deletedFiles.map((f) => f.id)).toEqual([id]);
      expect(result.failedS3Keys).toEqual([key]);
      expect(result.removedS3Keys).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toEqual([
        expect.stringContaining('orphan object left'),
        key,
        s3Error,
      ]);
    });

    it('(г) a failed batch is logged with its keys and does not fail the delete', async () => {
      const keyA = 'files/fail/batch-a.txt';
      const keyB = 'files/fail/batch-b.txt';
      const idA = await seedFile({ url: keyA });
      const idB = await seedFile({ url: keyB });
      const s3Error = new Error('S3 is down');
      storage.deleteFiles.mockRejectedValueOnce(s3Error);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await safeDeleteFiles(db, { fileIds: [idA, idB], storage, userId });

      expect(
        await db
          .select()
          .from(files)
          .where(inArray(files.id, [idA, idB])),
      ).toHaveLength(0);
      expect([...result.failedS3Keys].sort()).toEqual([keyA, keyB]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect([...(warn.mock.calls[0]![1] as string[])].sort()).toEqual([keyA, keyB]);
      expect(warn.mock.calls[0]![2]).toBe(s3Error);
    });

    it('reports keys that DeleteObjects rejected in its response body', async () => {
      const keyA = 'files/partial/a.txt';
      const keyB = 'files/partial/b.txt';
      const idA = await seedFile({ url: keyA });
      const idB = await seedFile({ url: keyB });
      storage.deleteFiles.mockResolvedValueOnce({
        Deleted: [{ Key: keyA }],
        Errors: [{ Code: 'AccessDenied', Key: keyB, Message: 'Access Denied' }],
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const result = await safeDeleteFiles(db, { fileIds: [idA, idB], storage, userId });

      expect(result.failedS3Keys).toEqual([keyB]);
      expect(result.removedS3Keys).toEqual([keyA]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![1]).toEqual([keyB]);
    });
  });

  describe('ownership and batches', () => {
    it("deletes only the owner's rows and sends only unreferenced keys to S3 in one batch", async () => {
      const sharedKey = 'files/mix/shared.txt';
      const ownA = await seedFile({ url: 'files/mix/a.txt' });
      const ownB = await seedFile({ url: 'files/mix/b.txt' });
      const ownShared = await seedFile({ url: sharedKey });
      const foreign = await seedFile({ owner: otherUserId, url: 'files/mix/foreign.txt' });
      const foreignShared = await seedFile({ owner: otherUserId, url: sharedKey });

      const result = await safeDeleteFiles(db, {
        fileIds: [ownA, ownB, ownShared, foreign, ownA],
        storage,
        userId,
      });

      expect(result.deletedFiles.map((f) => f.id).sort()).toEqual([ownA, ownB, ownShared].sort());
      expect(await fileRow(foreign)).toBeDefined();
      expect(await fileRow(foreignShared)).toBeDefined();
      expect(storage.deleteFiles).toHaveBeenCalledTimes(1);
      expect([...(storage.deleteFiles.mock.calls[0]![0] as string[])].sort()).toEqual([
        'files/mix/a.txt',
        'files/mix/b.txt',
      ]);
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.objects.has(sharedKey)).toBe(true);
      expect(storage.objects.has('files/mix/foreign.txt')).toBe(true);
    });

    it("does nothing for another user's file or an unknown id", async () => {
      const foreign = await seedFile({ owner: otherUserId, url: 'files/foreign/only.txt' });

      const result = await safeDeleteFiles(db, {
        fileIds: [foreign, 'file_missing'],
        storage,
        userId,
      });

      expect(result).toEqual({ deletedFiles: [], failedS3Keys: [], removedS3Keys: [] });
      expect(await fileRow(foreign)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
    });

    it('returns early for an empty id list', async () => {
      const result = await safeDeleteFiles(db, { fileIds: [], storage, userId });
      expect(result).toEqual({ deletedFiles: [], failedS3Keys: [], removedS3Keys: [] });
      expect(findWorkspaceFileReferences).not.toHaveBeenCalled();
    });
  });

  // Two real connections are needed: PGlite has one, so these run only against the test
  // server database (TEST_SERVER_DB=1 + DATABASE_TEST_URL), never against a live one.
  describe.skipIf(!isServerDB)('race with project registration (two connections)', () => {
    /** Same database, but every transaction stays open until the gate is released. */
    const holdTransactionsOpen = (gate: Promise<void>, onReadyToCommit: () => void) =>
      new Proxy(db, {
        get(target, prop) {
          if (prop === 'transaction') {
            return (run: (tx: any) => Promise<unknown>) =>
              target.transaction(async (tx) => {
                const value = await run(tx);
                onReadyToCommit();
                await gate;
                return value;
              });
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as LobeChatDatabase;

    it('registration commits first: the delete waits on the row lock, then answers conflict and keeps the object', async () => {
      const key = 'uploads/2026-11-24/first-registration.md';
      const id = await seedFile({ url: key });

      const gate = deferred();
      const registrationReady = deferred();
      const heldDb = holdTransactionsOpen(gate.promise, registrationReady.resolve);
      const registration = new ProjectWorkspaceStore(heldDb, userId, storage).registerUploadedFile(
        agentId,
        { fileId: id, kind: 'text', mimeType: 'text/plain', path: 'docs/first.md' },
      );
      await registrationReady.promise;

      let deleteSettled = false;
      const deletion = safeDeleteFiles(db, { fileIds: [id], storage, userId })
        .catch((e) => e)
        .finally(() => {
          deleteSettled = true;
        });

      await sleep(400);
      // the uncommitted registration is invisible, yet the delete must not get past the lock
      expect(deleteSettled).toBe(false);
      expect(storage.deleteFile).not.toHaveBeenCalled();

      gate.resolve();
      const registered = await registration;
      const error = await deletion;

      expect(registered.file.currentFileId).toBe(id);
      expect(error).toBeInstanceOf(FileDeleteConflictError);
      expect(error.reason).toBe('workspace_reference');
      expect(await fileRow(id)).toBeDefined();
      expect(storage.deleteFile).not.toHaveBeenCalled();
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(storage.objects.has(key)).toBe(true);
    });

    it('delete commits first: the registration waits, then reports FILE_NOT_FOUND', async () => {
      const key = 'uploads/2026-11-24/first-delete.md';
      const id = await seedFile({ url: key });

      const gate = deferred();
      const deleteReady = deferred();
      const heldDb = holdTransactionsOpen(gate.promise, deleteReady.resolve);
      const deletion = safeDeleteFiles(heldDb, { fileIds: [id], storage, userId });
      await deleteReady.promise;

      let registrationSettled = false;
      const registration = new ProjectWorkspaceStore(db, userId, storage)
        .registerUploadedFile(agentId, {
          fileId: id,
          kind: 'text',
          mimeType: 'text/plain',
          path: 'docs/late.md',
        })
        .catch((e) => e)
        .finally(() => {
          registrationSettled = true;
        });

      await sleep(400);
      // the row is still visible to the registration, but its foreign key waits for the delete
      expect(registrationSettled).toBe(false);

      gate.resolve();
      const deleted = await deletion;
      const error = await registration;

      expect(deleted.removedS3Keys).toEqual([key]);
      expect(error).toBeInstanceOf(WorkspaceError);
      expect(error.code).toBe('FILE_NOT_FOUND');
      expect(error.httpStatus).toBe(404);
      expect(await fileRow(id)).toBeUndefined();
      expect(
        await db
          .select()
          .from(projectWorkspaceFiles)
          .where(eq(projectWorkspaceFiles.agentId, agentId)),
      ).toHaveLength(0);
    });
  });
});
