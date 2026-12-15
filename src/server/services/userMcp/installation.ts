import { createHash } from 'node:crypto';

import { and, eq, isNull, like } from 'drizzle-orm';

import type { InstalledPluginItem, NewInstalledPlugin } from '@/database/schemas';
import { userInstalledPlugins as plugins, users } from '@/database/schemas';
import type { LobeChatDatabase, Transaction } from '@/database/type';
import { releaseTransition } from '@/server/services/releaseTransition';

import type { UserMcpTool } from './gateway';
import {
  buildUserMcpManifest,
  getUserMcpGatewayUrl,
  sanitizeUserMcpTools,
  UserMcpGatewayError,
} from './gateway';
import {
  checkInstallProfile,
  installationTools,
  installEnabled,
  installUnavailable,
} from './installGateway';

const BACKGROUND_MS = 150_000;
const CONNECTION_LIMIT = 10; // Studio USER_MCP_LIMIT, including pending drafts.
const conflict = () => new UserMcpGatewayError('Состояние подключения изменилось', 409);
const missing = () => new UserMcpGatewayError('Подключение не найдено', 404);
const versionOf = (sealed: string) => createHash('sha256').update(sealed, 'utf8').digest('hex');

interface StoredMcp {
  // Retain ids for the lifetime of this connection, including after loss of the VM.
  attempts?: string[];
  display: Record<string, string>;
  installVersion?: 3;
  kind: 'catalog' | 'github' | 'remote';
  pendingSince?: number;
  sealed: string;
}

export interface InstallationRequest {
  attempt_id: string;
  config_version: string;
}

export const storedMcp = (params: unknown) =>
  (params as { arckepUserMcp?: StoredMcp } | null)?.arckepUserMcp;

export const draftMeta = (params: unknown) =>
  (params as { description?: string; title?: string } | null) ?? {};

export const isolated = (kind?: string) => kind === 'catalog' || kind === 'github';

export const readyToolNames = (identifier: string, value: unknown) => {
  const manifest = value as {
    api?: unknown;
    identifier?: unknown;
    mcpParams?: { type?: unknown };
    type?: unknown;
  } | null;
  if (
    manifest?.identifier !== identifier ||
    manifest.type !== 'mcp' ||
    manifest.mcpParams?.type !== 'http'
  )
    return [];
  return sanitizeUserMcpTools(manifest.api).map((tool) => tool.name);
};

const readStored = (row: InstalledPluginItem) => {
  const stored = storedMcp(row.customParams);
  if (stored?.kind === 'remote') throw new UserMcpGatewayError('Для HTTPS установка не нужна', 400);
  if (
    !stored ||
    !isolated(stored.kind) ||
    typeof stored.sealed !== 'string' ||
    stored.sealed.length > 8000 ||
    !/^enc:v1:[\w-]+$/.test(stored.sealed)
  )
    throw conflict();
  return stored;
};

const status = (row: InstalledPluginItem) => {
  const stored = readStored(row);
  const count = readyToolNames(row.identifier, row.manifest).length;
  return {
    attempt_id: stored.attempts?.at(-1) ?? null,
    config_version: versionOf(stored.sealed),
    connection_id: row.identifier,
    kind: stored.kind,
    ready: count > 0,
    tool_count: count,
  };
};

// Drafts and already listed connections compete for the same ten slots.
// Only take the owner lock after any gateway work has finished.
const lockConnectionSlot = async (tx: Transaction, userId: string, identifier: string) => {
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .for('update');
  if (!owner) throw missing();
  const own = await tx
    .select({ identifier: plugins.identifier })
    .from(plugins)
    .where(and(eq(plugins.userId, userId), like(plugins.identifier, 'umcp-%')));
  if (own.some((row) => row.identifier === identifier)) return true;
  if (own.length >= CONNECTION_LIMIT)
    throw new UserMcpGatewayError('Достигнут предел подключений', 409);
  return false;
};

export const saveListedUserMcp = async (
  db: LobeChatDatabase,
  userId: string,
  previous: InstalledPluginItem | undefined,
  params: Pick<
    NewInstalledPlugin,
    'customParams' | 'identifier' | 'manifest' | 'settings' | 'source' | 'type'
  >,
) =>
  db.transaction(async (tx) => {
    const exists = await lockConnectionSlot(tx, userId, params.identifier);
    if (exists !== !!previous) throw conflict();
    // A delayed HTTPS response must never upsert over a newly saved draft.
    const [row] = previous
      ? await tx
          .update(plugins)
          .set(params)
          .where(
            and(
              eq(plugins.userId, userId),
              eq(plugins.identifier, params.identifier),
              eq(plugins.customParams, previous.customParams!),
            ),
          )
          .returning()
      : await tx
          .insert(plugins)
          .values({ ...params, userId })
          .onConflictDoNothing()
          .returning();
    if (!row) throw conflict();
    return row;
  });

export const saveDraft = async (
  db: LobeChatDatabase,
  userId: string,
  input: Pick<StoredMcp, 'display' | 'kind' | 'sealed'> & {
    description: string;
    identifier: string;
    title: string;
  },
) => {
  if (!installEnabled()) throw installUnavailable();
  if (!isolated(input.kind)) throw new UserMcpGatewayError('Для HTTPS установка не нужна', 400);
  const { description, display, identifier, kind, sealed, title } = input;
  const customParams = {
    arckepUserMcp: { display, installVersion: 3, kind, sealed },
    description,
    title,
  };
  return db.transaction(async (tx) => {
    if (await lockConnectionSlot(tx, userId, identifier)) {
      const [existing] = await tx
        .select()
        .from(plugins)
        .where(and(eq(plugins.userId, userId), eq(plugins.identifier, identifier)))
        .for('share');
      if (!existing || existing.manifest) throw conflict();
      const previous = readStored(existing);
      if (previous.installVersion !== 3 || previous.sealed !== sealed || previous.kind !== kind)
        throw conflict();
      return existing;
    }
    const [row] = await tx
      .insert(plugins)
      .values({
        customParams,
        identifier,
        manifest: null,
        settings: {},
        source: 'custom',
        type: 'customPlugin',
        userId,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw conflict();
    return row;
  });
};

const load = async (db: LobeChatDatabase, userId: string, identifier: string) => {
  const [row] = await db
    .select()
    .from(plugins)
    .where(and(eq(plugins.userId, userId), eq(plugins.identifier, identifier)));
  if (!row) throw missing();
  return row;
};

// Compare the whole server snapshot including sealed, attempt, pending marker and manifest.
// A stale reply can neither create a deleted row nor replace a newer installation.
const transition = async (
  db: LobeChatDatabase,
  row: InstalledPluginItem,
  next: StoredMcp,
  tools?: UserMcpTool[],
) => {
  const meta = draftMeta(row.customParams);
  const title = row.manifest?.meta?.title || meta.title || row.identifier;
  const description = row.manifest?.meta?.description || meta.description || '';
  const customParams = {
    arckepUserMcp: next,
    description,
    title,
    ...(tools ? { mcp: { type: 'http' as const, url: getUserMcpGatewayUrl() } } : {}),
  };
  const manifest = tools
    ? buildUserMcpManifest({ description, identifier: row.identifier, title, tools })
    : null;
  const [changed] = await db
    .update(plugins)
    .set({
      customParams,
      manifest: manifest as InstalledPluginItem['manifest'],
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(plugins.userId, row.userId),
        eq(plugins.identifier, row.identifier),
        eq(plugins.customParams, row.customParams!),
        row.manifest ? eq(plugins.manifest, row.manifest) : isNull(plugins.manifest),
      ),
    )
    .returning();
  return changed;
};

export const markInstanceLost = async (db: LobeChatDatabase, row: InstalledPluginItem) => {
  const stored = readStored(row);
  await transition(db, row, {
    ...stored,
    attempts: stored.attempts ?? [],
    pendingSince: undefined,
  });
};

const publish = async (db: LobeChatDatabase, row: InstalledPluginItem, tools: UserMcpTool[]) => {
  const stored = readStored(row);
  if (!stored.pendingSince || !tools.length) throw conflict();
  const updated = await transition(db, row, { ...stored, pendingSince: undefined }, tools);
  if (updated) return status(updated);
  // The read-only gateway lookup and the initial response can race to the same result.
  const current = status(await load(db, row.userId, row.identifier));
  if (
    current.ready &&
    current.attempt_id === stored.attempts?.at(-1) &&
    current.config_version === versionOf(stored.sealed)
  ) {
    return current;
  }
  throw conflict();
};

export const installation = async (
  db: LobeChatDatabase,
  userId: string,
  arckepUserId: number,
  identifier: string,
  request?: InstallationRequest,
) => {
  if (!installEnabled()) throw installUnavailable();
  const row = await load(db, userId, identifier);
  const stored = readStored(row);
  const current = status(row);
  const input = { arckepUserId, identifier, sealed: stored.sealed };
  if (!request) {
    if (!current.ready && current.attempt_id && stored.pendingSince) {
      const tools = await installationTools(input, current.attempt_id, 'result');
      if (tools.length) return publish(db, row, tools);
    }
    return current;
  }

  const attempt = request.attempt_id;
  if (request.config_version !== current.config_version) throw conflict();
  if (current.attempt_id === attempt && current.ready) return current;
  if (current.ready || stored.attempts?.includes(attempt)) throw conflict();
  const now = Date.now();
  if (stored.pendingSince && now - stored.pendingSince < BACKGROUND_MS) throw conflict();

  return releaseTransition.optional(
    'sandbox-start',
    async () => {
      const pending = {
        ...stored,
        attempts: [...(stored.attempts ?? []), attempt],
        pendingSince: now,
      };
      const claimed = await transition(db, row, pending);
      if (!claimed) throw conflict();

      // No database transaction spans the gateway call. Only the CAS winner may dispatch.
      let dispatched = false;
      let tools: UserMcpTool[];
      try {
        await checkInstallProfile();
        dispatched = true;
        tools = await installationTools(input, attempt, 'install');
        if (!tools.length) throw new UserMcpGatewayError('Нет подходящих инструментов', 422);
      } catch (error) {
        // Keep unknown outcomes recoverable through GET /result only.
        if (!dispatched || (error instanceof UserMcpGatewayError && error.status < 500)) {
          await transition(db, claimed, { ...pending, pendingSince: undefined });
        }
        throw error;
      }
      return publish(db, claimed, tools);
    },
    async () => {
      throw installUnavailable();
    },
  );
};
