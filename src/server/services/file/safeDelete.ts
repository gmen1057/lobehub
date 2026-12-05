import type { LobeChatDatabase } from '@lobechat/database';
import { and, asc, eq, inArray } from 'drizzle-orm';

import { serverDBEnv } from '@/config/db';
import { FileModel } from '@/database/models/file';
import type { FileItem } from '@/database/schemas';
import { files, globalFiles } from '@/database/schemas';
import { findWorkspaceFileReferences } from '@/server/services/projectWorkspace';

/**
 * The single place that decides when a `files` row and its S3 object may go away.
 *
 * Rule: the database commits first, the object store follows. An extra object left in S3
 * is acceptable, a lost one is not — so the S3 step runs only after the transaction has
 * committed and only for keys that no `files.url` / `global_files.url` points at anymore.
 */

/** S3 `DeleteObjects` accepts at most 1000 keys per request. */
const S3_DELETE_BATCH_SIZE = 1000;

const PG_FOREIGN_KEY_VIOLATION = '23503';

/** Drizzle wraps driver errors, so the SQLSTATE may sit on the error or on its `cause` chain. */
export const isPgForeignKeyViolation = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    if ((current as { code?: unknown }).code === PG_FOREIGN_KEY_VIOLATION) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
};

export type FileDeleteConflictReason = 'foreign_key' | 'workspace_reference';

/**
 * The file is still referenced and cannot be deleted. Nothing was changed: the transaction
 * rolled back and S3 was not touched.
 */
export class FileDeleteConflictError extends Error {
  readonly fileIds: string[];
  readonly reason: FileDeleteConflictReason;
  readonly sources: string[];

  constructor(params: {
    cause?: unknown;
    fileIds: string[];
    reason: FileDeleteConflictReason;
    sources?: string[];
  }) {
    super(
      params.reason === 'workspace_reference'
        ? 'File is referenced by a project workspace or its revision history and cannot be deleted directly'
        : 'File is still referenced by other records and cannot be deleted',
      { cause: params.cause },
    );
    this.name = 'FileDeleteConflictError';
    this.fileIds = params.fileIds;
    this.reason = params.reason;
    this.sources = params.sources ?? [];
  }
}

export interface SafeDeleteStorage {
  deleteFile: (key: string) => Promise<unknown>;
  deleteFiles: (keys: string[]) => Promise<unknown>;
}

export interface SafeDeleteFilesParams {
  fileIds: string[];
  /**
   * Whether `global_files` rows left without any `files` row are removed too.
   * Defaults to the `REMOVE_GLOBAL_FILE` server setting; a kept `global_files` row keeps its object.
   */
  removeGlobalFile?: boolean;
  storage: SafeDeleteStorage;
  /** Owner of the rows. Only this user's rows are locked and deleted. */
  userId: string;
}

export interface SafeDeleteFilesResult {
  /** Rows that were deleted (empty when none of the ids belong to the owner). */
  deletedFiles: FileItem[];
  /** Keys whose S3 removal failed after the commit; the objects are left behind as orphans. */
  failedS3Keys: string[];
  /** Keys removed from S3: no `files.url` / `global_files.url` pointed at them anymore. */
  removedS3Keys: string[];
}

const uniqueNonEmpty = (values: (string | null | undefined)[]): string[] => [
  ...new Set(values.filter((value): value is string => Boolean(value))),
];

/**
 * Removes objects after the database commit. A failure is logged with the affected keys and
 * never thrown: the rows are already gone, so the worst outcome is an orphan object.
 */
const removeS3ObjectsAfterCommit = async (
  storage: SafeDeleteStorage,
  keys: string[],
): Promise<string[]> => {
  const failedKeys: string[] = [];

  if (keys.length === 1) {
    const key = keys[0]!;
    try {
      await storage.deleteFile(key);
    } catch (error) {
      console.warn(
        '[safeDeleteFiles] S3 delete failed after DB commit, orphan object left:',
        key,
        error,
      );
      failedKeys.push(key);
    }
    return failedKeys;
  }

  for (let offset = 0; offset < keys.length; offset += S3_DELETE_BATCH_SIZE) {
    const batch = keys.slice(offset, offset + S3_DELETE_BATCH_SIZE);
    try {
      const output = (await storage.deleteFiles(batch)) as
        { Errors?: { Code?: string; Key?: string }[] } | null | undefined;
      // `DeleteObjects` reports per-key failures in the response body instead of throwing.
      const rejectedKeys = uniqueNonEmpty((output?.Errors ?? []).map((item) => item.Key));
      if (rejectedKeys.length > 0) {
        console.warn(
          '[safeDeleteFiles] S3 rejected keys after DB commit, orphan objects left:',
          rejectedKeys,
          output?.Errors,
        );
        failedKeys.push(...rejectedKeys);
      }
    } catch (error) {
      console.warn(
        '[safeDeleteFiles] S3 batch delete failed after DB commit, orphan objects left:',
        batch,
        error,
      );
      failedKeys.push(...batch);
    }
  }

  return failedKeys;
};

/**
 * Deletes the owner's `files` rows and, after the commit, the S3 objects nothing points at.
 *
 * One transaction:
 * 1. `SELECT … FOR UPDATE` on the owner's rows. A project registration inserting a row that
 *    references the file holds `FOR KEY SHARE` on it, so the two serialize on this lock.
 * 2. Workspace references are read by a separate statement after the lock, so a registration
 *    that committed while we waited is visible (`READ COMMITTED`).
 * 3. Chunks, then the rows. A reference that still slipped through fails on the foreign key
 *    and rolls everything back.
 * 4. `global_files` rows whose hash has no `files` row left (honouring `REMOVE_GLOBAL_FILE`).
 * 5. The keys no `files.url` / `global_files.url` points at anymore.
 *
 * @throws FileDeleteConflictError when the file is still referenced — nothing changed, S3 untouched.
 */
export const safeDeleteFiles = async (
  db: LobeChatDatabase,
  params: SafeDeleteFilesParams,
): Promise<SafeDeleteFilesResult> => {
  const { storage, userId } = params;
  const removeGlobalFile = params.removeGlobalFile ?? serverDBEnv.REMOVE_GLOBAL_FILE ?? true;
  const requestedIds = uniqueNonEmpty(params.fileIds);

  if (requestedIds.length === 0) return { deletedFiles: [], failedS3Keys: [], removedS3Keys: [] };

  let outcome: { deletedFiles: FileItem[]; orphanKeys: string[] };

  try {
    outcome = await db.transaction(async (tx) => {
      const lockedRows = await tx
        .select()
        .from(files)
        .where(and(inArray(files.id, requestedIds), eq(files.userId, userId)))
        .orderBy(asc(files.id))
        .for('update');

      if (lockedRows.length === 0) return { deletedFiles: [], orphanKeys: [] };

      const lockedIds = lockedRows.map((row) => row.id);

      const references = await findWorkspaceFileReferences(tx, lockedIds);
      if (references.referenced) {
        throw new FileDeleteConflictError({
          fileIds: lockedIds,
          reason: 'workspace_reference',
          sources: references.sources,
        });
      }

      await new FileModel(db, userId).deleteFileChunks(tx as any, lockedIds);

      await tx.delete(files).where(and(inArray(files.id, lockedIds), eq(files.userId, userId)));

      const hashes = uniqueNonEmpty(lockedRows.map((row) => row.fileHash));
      if (removeGlobalFile && hashes.length > 0) {
        // An upload that reuses the hash holds `FOR KEY SHARE` on the `global_files` row, so
        // locking it first makes the "any row left for this hash" read below see that upload.
        await tx
          .select({ hashId: globalFiles.hashId })
          .from(globalFiles)
          .where(inArray(globalFiles.hashId, hashes))
          .orderBy(asc(globalFiles.hashId))
          .for('update');

        const remainingByHash = await tx
          .select({ fileHash: files.fileHash })
          .from(files)
          .where(inArray(files.fileHash, hashes));
        const hashesInUse = new Set(remainingByHash.map((row) => row.fileHash));
        const orphanHashes = hashes.filter((hash) => !hashesInUse.has(hash));

        if (orphanHashes.length > 0) {
          await tx.delete(globalFiles).where(inArray(globalFiles.hashId, orphanHashes));
        }
      }

      // The object goes only when its exact key is not referenced by any row of any user.
      const candidateKeys = uniqueNonEmpty(lockedRows.map((row) => row.url));
      let orphanKeys: string[] = [];
      if (candidateKeys.length > 0) {
        const remainingFileKeys = await tx
          .select({ url: files.url })
          .from(files)
          .where(inArray(files.url, candidateKeys));
        const remainingGlobalKeys = await tx
          .select({ url: globalFiles.url })
          .from(globalFiles)
          .where(inArray(globalFiles.url, candidateKeys));
        const keysInUse = new Set<string>([
          ...remainingFileKeys.map((row) => row.url),
          ...remainingGlobalKeys.map((row) => row.url),
        ]);
        orphanKeys = candidateKeys.filter((key) => !keysInUse.has(key));
      }

      return { deletedFiles: lockedRows, orphanKeys };
    });
  } catch (error) {
    if (error instanceof FileDeleteConflictError) throw error;
    if (isPgForeignKeyViolation(error)) {
      throw new FileDeleteConflictError({
        cause: error,
        fileIds: requestedIds,
        reason: 'foreign_key',
      });
    }
    throw error;
  }

  const failedS3Keys = await removeS3ObjectsAfterCommit(storage, outcome.orphanKeys);
  const failed = new Set(failedS3Keys);

  return {
    deletedFiles: outcome.deletedFiles,
    failedS3Keys,
    removedS3Keys: outcome.orphanKeys.filter((key) => !failed.has(key)),
  };
};
