import { createHash } from 'node:crypto';

import { and, eq, isNull, like, lt, sql } from 'drizzle-orm';

import type { InstalledPluginItem, NewInstalledPlugin } from '@/database/schemas';
import {
  asyncTasks,
  MCP_LIST_RESERVATION,
  userInstalledPlugins as plugins,
  users,
} from '@/database/schemas';
import type { LobeChatDatabase, Transaction } from '@/database/type';
import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';

import type { UserMcpHeadersInput, UserMcpTool } from './gateway';
import {
  buildUserMcpHeaders,
  buildUserMcpManifest,
  getUserMcpGatewayUrl,
  listUserMcpTools,
  sanitizeUserMcpTools,
  USER_MCP_CREATE_TIMEOUT_MS,
  UserMcpGatewayError,
} from './gateway';
import {
  checkInstallProfile,
  installationTools,
  installEnabled,
  installUnavailable,
} from './installGateway';
import { userMcpTools } from './toolCatalog';

const BACKGROUND_MS = 280_000;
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
  return sanitizeUserMcpTools(userMcpTools(manifest)).map((tool) => tool.name);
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

// Even a list sent at the end of the engine deadline may continue on G0.
const RESERVATION_MS = USER_MCP_CREATE_TIMEOUT_MS + BACKGROUND_MS;
const reservations = (userId: string) =>
  and(eq(asyncTasks.userId, userId), eq(asyncTasks.type, MCP_LIST_RESERVATION));

// Serialize only admission and publication, never gateway I/O.
const lockConnectionSlot = async (
  tx: Transaction,
  userId: string,
  identifier: string,
  reservation?: string,
) => {
  const [owner] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .for('update');
  if (!owner) throw missing();
  const scope = reservations(userId);
  await tx
    .delete(asyncTasks)
    .where(
      and(
        scope,
        lt(
          asyncTasks.createdAt,
          sql`clock_timestamp() - ${RESERVATION_MS}::integer * interval '1 millisecond'`,
        ),
      ),
    );
  const pendingId = sql<string>`${asyncTasks.metadata} ->> 'identifier'`;
  if (reservation) {
    // Consume only this attempt, atomically with saving the manifest.
    const [claimed] = await tx
      .delete(asyncTasks)
      .where(and(scope, eq(asyncTasks.id, reservation), eq(pendingId, identifier)))
      .returning({ id: asyncTasks.id });
    if (!claimed) throw conflict();
  }
  const own = await tx
    .select({ identifier: plugins.identifier })
    .from(plugins)
    .where(and(eq(plugins.userId, userId), like(plugins.identifier, 'umcp-%')));
  if (own.some((row) => row.identifier === identifier)) return true;
  const pending = await tx.select({ identifier: pendingId }).from(asyncTasks).where(scope);
  if (pending.some((row) => row.identifier === identifier)) throw conflict();
  if (own.length + pending.length >= CONNECTION_LIMIT)
    throw new UserMcpGatewayError('Достигнут предел подключений', 409);
  return false;
};

export const listForCreation = async (
  db: LobeChatDatabase,
  userId: string,
  input: UserMcpHeadersInput,
  existing: InstalledPluginItem | undefined,
) => {
  const { arckepUserId, identifier, sealed } = input;
  const headers = buildUserMcpHeaders({ arckepUserId, identifier, sealed });
  const list = async (reservation?: string, dispatchDeadline?: number) => {
    try {
      const tools = await listUserMcpTools({ dispatchDeadline, headers });
      if (!tools.length)
        throw new UserMcpGatewayError(
          'Сервер не отдал ни одного подходящего инструмента',
          422,
          true,
        );
      return { reservation, tools };
    } catch (error) {
      // On disconnect, crash or unknown outcome, keep the slot until the deadline.
      if (reservation && error instanceof UserMcpGatewayError && error.definitive)
        await db
          .delete(asyncTasks)
          .where(and(reservations(userId), eq(asyncTasks.id, reservation)));
      throw error;
    }
  };
  if (existing || installEnabled()) return list();
  return releaseTransition.optional(
    'sandbox-start',
    async () => {
      const { reservation, dispatchDeadline } = await db.transaction(async (tx) => {
        if (await lockConnectionSlot(tx, userId, identifier)) throw conflict();
        const deadline = performance.now() + USER_MCP_CREATE_TIMEOUT_MS;
        const [row] = await tx
          .insert(asyncTasks)
          .values({
            createdAt: sql`clock_timestamp()`,
            metadata: { identifier },
            type: MCP_LIST_RESERVATION,
            userId,
          })
          .returning({ id: asyncTasks.id });
        return { dispatchDeadline: deadline, reservation: row.id };
      });
      return list(reservation, dispatchDeadline);
    },
    async () => {
      throw new UserMcpGatewayError(new TransitionClosed().message, 503);
    },
  );
};

export const saveListedUserMcp = async (
  db: LobeChatDatabase,
  userId: string,
  previous: InstalledPluginItem | undefined,
  reservation: string | undefined,
  params: Pick<
    NewInstalledPlugin,
    'customParams' | 'identifier' | 'manifest' | 'settings' | 'source' | 'type'
  >,
) =>
  db.transaction(async (tx) => {
    const exists = await lockConnectionSlot(tx, userId, params.identifier, reservation);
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
