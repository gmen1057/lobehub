import { createHash } from 'node:crypto';

import {
  ARCKEP_CONFIRM_MARKER,
  ARCKEP_STUDIO_CONNECTOR_PREFIX,
  isArckepPageOpeningTool,
  isArckepUserMcpId,
} from '@lobechat/builtin-tools';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { messagePlugins, messages, topics, userInstalledPlugins } from '@/database/schemas';
import type { LobeChatDatabase, Transaction } from '@/database/type';

/**
 * arckep (19.10.2026, этап 3 «свои инструменты», п. 3.Д): метка темы «в ней работает чужой инструмент» и
 * подтверждение человеком платных запусков студии в такой теме. Всё хранится в `topics.metadata`:
 *
 *   arckepUntrusted:     { since, identifier }
 *   arckepConfirmations: { [id]: { id, tool, identifier, argsHash, status, createdAt, decidedAt?, sites? } }
 *   arckepApprovedSites: { [имя узла]: когда одобрен } — отдельно от запросов: те живут не дольше суток
 *
 * Обновления — один UPDATE на `jsonb_set` по строке темы (а не «прочитал, слил, записал», как
 * `TopicModel.updateMetadata`): два параллельных вызова не теряют записи друг друга. Переходы состояния
 * запроса идут сравнением с прежним значением (`swapConfirmation`): выигрывает один.
 *
 * Идентификатор запроса детерминирован — `cfm_` + хеш (подключение, инструмент, sha256 аргументов): на один
 * вызов не бывает двух живых запросов, повторный вызов находит тот же. Живёт запрос 15 минут: ожидающий — от
 * создания, решённый — от решения.
 */

export const CONFIRMATION_TTL_MS = 15 * 60 * 1000;
/** Старше этого (от создания или решения) записи убираются при следующем запросе */
const CONFIRMATION_KEEP_MS = 24 * 60 * 60 * 1000;
const SUMMARY_LIMIT = 300;
/**
 * Сводка записи в репозиторий длиннее обычной: человек должен видеть, ЧТО уходит в GitHub/GitLab
 * (начало текста и его полный размер), а не только адрес. Студия режет `summary` карточки на 600 знаках.
 */
const REPO_WRITE_SUMMARY_LIMIT = 560;

export const ARCKEP_GITHUB_CONNECTOR_ID = 'mcp-arckep-github';
export const ARCKEP_GITLAB_CONNECTOR_ID = 'mcp-arckep-gitlab';
export const ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID = 'mcp-arckep-google-sheets';

const GITHUB_READ_ONLY_TOOLS = new Set([
  'get_file_or_tree',
  'get_issue_or_pr',
  'list_issues_and_prs',
  'list_repos',
  'list_workflow_runs',
  'ping',
  'search_code',
  'whoami',
]);

const GITLAB_READ_ONLY_TOOLS = new Set([
  'get_file_or_tree',
  'get_issue_or_mr',
  'list_issues_and_mrs',
  'list_pipelines',
  'list_projects',
  'ping',
  'search_project',
  'whoami',
]);

export const GOOGLE_SHEETS_READ_ONLY_TOOLS = new Set([
  'list_sheets',
  'ping',
  'read_sheet',
  'search_sheet',
  'whoami',
]);

/**
 * arckep (03.12.2026): fail-closed предикат пишущих инструментов GitHub/GitLab.
 * Без подтверждения пропускаются только явно перечисленные инструменты чтения (+ `ping`);
 * любой другой инструмент (включая все 5 пишущих, новые, неизвестные или пустое имя) требует `ARCKEP_CONFIRM`.
 * Чтение и запись этих коннекторов не помечают тему `arckepUntrusted`.
 */
export const isArckepAlwaysConfirmWriteTool = (identifier?: string, apiName?: string): boolean => {
  if (identifier === ARCKEP_GITHUB_CONNECTOR_ID) {
    return typeof apiName !== 'string' || !GITHUB_READ_ONLY_TOOLS.has(apiName);
  }
  if (identifier === ARCKEP_GITLAB_CONNECTOR_ID) {
    return typeof apiName !== 'string' || !GITLAB_READ_ONLY_TOOLS.has(apiName);
  }
  return false;
};

/**
 * arckep (14.12.2026): fail-closed предикат пишущих инструментов Google Таблиц.
 * Без проверки режима подтверждения пропускаются только 5 явно перечисленных read-only инструментов;
 * любой другой инструмент (включая будущие, неизвестные или пустое имя) считается записью.
 * Чтение и запись Google Таблиц не помечают тему `arckepUntrusted`.
 */
export const isArckepGoogleSheetsWriteTool = (identifier?: string, apiName?: string): boolean =>
  identifier === ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID &&
  (typeof apiName !== 'string' || !GOOGLE_SHEETS_READ_ONLY_TOOLS.has(apiName));

export type GoogleSheetsConfirmMode = 'always' | 'destructive' | 'never';

/**
 * Режим подтверждения записи в Google Таблицы из `user_installed_plugins.settings.write_confirm`.
 * Любое отсутствующее или неизвестное значение fail-closed сводится к `'always'`.
 */
export const normalizeGoogleSheetsConfirmMode = (raw: unknown): GoogleSheetsConfirmMode => {
  if (typeof raw !== 'string') return 'always';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'always' || normalized === 'destructive' || normalized === 'never') {
    return normalized;
  }
  return 'always';
};

export const ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE =
  'В чате с защитой данных запись во внешние репозитории отключена, чтобы маскированные данные не попали в коммит или задачу. Вызов НЕ выполнен. Подготовь текст изменений в ответе, чтобы человек скопировал его вручную, или предложи отключить защиту данных в новом чате.';

export const ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE =
  'В чате с защитой данных запись в Google Таблицы отключена, чтобы маскированные данные не попали в таблицу. Вызов НЕ выполнен. Подготовь данные текстом в ответе, чтобы человек перенёс их вручную, или предложи отключить защиту данных в новом чате.';

export type ConfirmationStatus = 'approved' | 'consumed' | 'pending' | 'rejected';

export interface TopicConfirmation {
  argsHash: string;
  createdAt: string;
  decidedAt?: string;
  id: string;
  identifier: string;
  /** Чтение страниц (#bug-406): сайты запроса. Одобрение разрешает их до конца темы. */
  sites?: string[];
  status: ConfirmationStatus;
  tool: string;
}

interface TopicMetadataShape {
  arckepApprovedSites?: Record<string, string>;
  arckepConfirmations?: Record<string, TopicConfirmation>;
  arckepUntrusted?: { identifier?: string; since?: string };
  dataGuardProtected?: boolean;
  deepseekDataGuardProtected?: boolean;
}

/** metadata как объект: пустая или не-объект (JSON null) читается как `{}`. */
// Функция, а не константа: схема читается при вызове, а не при импорте модуля (тесты маршрутов подменяют её).
const baseMetadata = () =>
  sql`(CASE WHEN jsonb_typeof(${topics.metadata}) = 'object' THEN ${topics.metadata} ELSE '{}'::jsonb END)`;

const topicWhere = (userId: string, topicId: string) =>
  and(eq(topics.id, topicId), eq(topics.userId, userId));

const readMetadata = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
): Promise<TopicMetadataShape | undefined> => {
  const [row] = await db
    .select({ metadata: topics.metadata })
    .from(topics)
    .where(topicWhere(userId, topicId))
    .limit(1);
  if (!row) return undefined;
  const metadata = row.metadata as unknown;
  return metadata && typeof metadata === 'object' ? (metadata as TopicMetadataShape) : {};
};

export type TopicDataGuardStatus = 'missing' | 'protected' | 'unprotected';

/**
 * Статус защиты данных (Data Guard) темы в `topics.metadata`:
 *  - `'protected'` — включён `dataGuardProtected` или `deepseekDataGuardProtected`;
 *  - `'unprotected'` — тема найдена и принадлежит пользователю, Data Guard выключен;
 *  - `'missing'` — тема не найдена или принадлежит другому пользователю (fail-closed!).
 */
export const getTopicDataGuardStatus = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
): Promise<TopicDataGuardStatus> => {
  const metadata = await readMetadata(db, userId, topicId);
  if (!metadata) return 'missing';
  return metadata.dataGuardProtected === true || metadata.deepseekDataGuardProtected === true
    ? 'protected'
    : 'unprotected';
};

/** Включена ли в `topics.metadata` защита данных (Data Guard) — для проверки даже без подтверждения. */
export const isTopicDataGuardProtected = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
): Promise<boolean> => (await getTopicDataGuardStatus(db, userId, topicId)) === 'protected';

/**
 * Пометить тему: в ней работает чужой инструмент. Первая метка остаётся (`since`, `identifier` не
 * перезаписываются). Возвращает false, если темы нет или она не этого человека. `updated_at` не трогаем —
 * тема не должна всплывать в списке.
 */
export const markTopicUntrusted = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  identifier: string,
): Promise<boolean> => {
  const fresh = JSON.stringify({ identifier, since: new Date().toISOString() });
  const rows = await db
    .update(topics)
    .set({
      metadata: sql`jsonb_set(${baseMetadata()}, '{arckepUntrusted}', COALESCE(${baseMetadata()}->'arckepUntrusted', ${fresh}::jsonb), true)`,
    })
    .where(topicWhere(userId, topicId))
    .returning({ id: topics.id });
  return rows.length > 0;
};

/**
 * Описания и схемы инструментов чужого сервера попадают к модели уже при подключении инструмента (шаг
 * `activateTools` или включение на сообщение), а не только при вызове, — и могут содержать чужие указания.
 * Поэтому тема помечается, как только среди подключённых инструментов есть свой `umcp-*`. Отказ закрывающий:
 * не удалось пометить — исключение, и инструмент не подключается (activateTools вернёт ошибку модели, execAgent
 * не начнёт ответ): без метки платный запуск по чужому указанию прошёл бы без подтверждения. Нет базы, человека
 * или темы — помечать нечего (и платных запусков в такой операции нет), это не отказ.
 */
export const markTopicIfUserMcp = async (
  db: LobeChatDatabase | undefined,
  userId: string | undefined,
  topicId: string | undefined,
  identifiers: readonly string[],
): Promise<void> => {
  const identifier = identifiers.find((id) => isArckepUserMcpId(id));
  if (!identifier || !db || !userId || !topicId) return;
  try {
    if (!(await markTopicUntrusted(db, userId, topicId, identifier))) {
      throw new Error('topic not found');
    }
  } catch (error) {
    console.error('[arckep] marking topic for user MCP failed:', error);
    throw new Error('Не удалось подготовить чат к чужому инструменту, повторите.', {
      cause: error,
    });
  }
};

/**
 * В теме работает чужой инструмент? Два источника: метка в metadata темы и история темы — вызов `umcp-*`, шаг
 * `activateTools`, подключивший такой инструмент (`pluginState.activatedTools`), или выбор его на сообщение. История страхует от потери
 * метки: другие записи metadata (разбор памяти) перезаписывают объект целиком по снимку, и метка могла пропасть.
 * Платные вызовы редкие, лишний запрос по теме им не мешает.
 */
export const isTopicUntrusted = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
): Promise<boolean> => {
  const metadata = await readMetadata(db, userId, topicId);
  if (metadata?.arckepUntrusted) return true;

  const [used] = await db
    .select({ id: messagePlugins.id })
    .from(messagePlugins)
    .innerJoin(messages, eq(messages.id, messagePlugins.id))
    .where(
      and(
        eq(messages.topicId, topicId),
        eq(messages.userId, userId),
        sql`(${messagePlugins.identifier} LIKE 'umcp-%' OR (${messagePlugins.identifier} IN ('lobe-activator', 'lobe-tools') AND jsonb_path_exists(${messagePlugins.state}, '$.activatedTools[*] ? (@.identifier like_regex "^umcp-")')))`,
      ),
    )
    .limit(1);
  if (used) return true;

  // Ветка темы копирует переписку без пометки, а выбранный на сообщение инструмент возвращается из неё (promptTurn.ts).
  const [replayed] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.topicId, topicId),
        eq(messages.userId, userId),
        sql`(jsonb_path_exists(${messages.metadata}, '$.promptTurn.head[*] ? (@ starts with "umcp-")') OR jsonb_path_exists(${messages.metadata}, '$.promptTurn.tools[*] ? (@ starts with "umcp-")'))`,
      ),
    )
    .limit(1);
  return Boolean(replayed);
};

// ---------------------------------------------------------------- запросы подтверждения

/** Канонический JSON: ключи по алфавиту на всех уровнях, массивы как есть. */
export const canonicalJson = (value: unknown): string => {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map((entry) => normalize(entry));
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.keys(item as Record<string, unknown>)
          .sort()
          .map((key) => [key, normalize((item as Record<string, unknown>)[key])]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value ?? {}));
};

/** sha256 канонического JSON аргументов; нечитаемые аргументы (не JSON) хешируются как есть. */
export const hashToolArguments = (rawArguments: unknown): string => {
  let parsed: unknown = rawArguments;
  if (typeof rawArguments === 'string') {
    try {
      parsed = rawArguments.trim() ? JSON.parse(rawArguments) : {};
    } catch {
      return createHash('sha256').update(`raw:${rawArguments}`).digest('hex');
    }
  }
  return createHash('sha256').update(canonicalJson(parsed)).digest('hex');
};

export const confirmationIdFor = (identifier: string, tool: string, argsHash: string): string =>
  `cfm_${createHash('sha256').update(`${identifier}\n${tool}\n${argsHash}`).digest('hex').slice(0, 20)}`;

const isoMs = (value?: string): number => {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** Запрос ещё действует: не использован, не старше 15 минут (от создания или от решения). */
export const isConfirmationLive = (entry: TopicConfirmation, now = Date.now()): boolean =>
  entry.status !== 'consumed' &&
  now - isoMs(entry.decidedAt ?? entry.createdAt) < CONFIRMATION_TTL_MS;

export const readConfirmation = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  id: string,
): Promise<TopicConfirmation | null> => {
  const metadata = await readMetadata(db, userId, topicId);
  const entry = metadata?.arckepConfirmations?.[id];
  return entry && typeof entry === 'object' ? entry : null;
};

/**
 * Заменить запрос `id` с `prev` на `next`, если он за это время не менялся (`prev === null` — записи ещё нет).
 * Один UPDATE: сравнение и запись под одной блокировкой строки, проигравший получает false и перечитывает.
 * Заодно убираются записи старше суток, а сайты одобренного чтения страниц записываются в `arckepApprovedSites`.
 */
export const swapConfirmation = async (
  db: LobeChatDatabase | Transaction,
  userId: string,
  topicId: string,
  id: string,
  prev: TopicConfirmation | null,
  next: TopicConfirmation,
): Promise<boolean> => {
  const cutoff = new Date(Date.now() - CONFIRMATION_KEEP_MS).toISOString();
  const prevJson = prev ? JSON.stringify(prev) : null;
  const nextJson = JSON.stringify(next);
  const pruned = sql`COALESCE((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(COALESCE(${baseMetadata()}->'arckepConfirmations', '{}'::jsonb)) AS e WHERE COALESCE(e.value->>'decidedAt', e.value->>'createdAt') > ${cutoff}), '{}'::jsonb)`;
  const withConfirmation = sql`jsonb_set(jsonb_set(${baseMetadata()}, '{arckepConfirmations}', ${pruned}, true), ARRAY['arckepConfirmations', ${id}::text], ${nextJson}::jsonb, true)`;
  const approvedSites =
    next.status === 'approved' && next.sites?.length
      ? JSON.stringify(
          Object.fromEntries(next.sites.map((site) => [site, next.decidedAt ?? next.createdAt])),
        )
      : undefined;
  const rows = await db
    .update(topics)
    .set({
      metadata: approvedSites
        ? sql`jsonb_set(${withConfirmation}, '{arckepApprovedSites}', COALESCE(${baseMetadata()}->'arckepApprovedSites', '{}'::jsonb) || ${approvedSites}::jsonb, true)`
        : withConfirmation,
    })
    .where(
      and(
        topicWhere(userId, topicId),
        sql`(${baseMetadata()}->'arckepConfirmations'->${id}::text) IS NOT DISTINCT FROM ${prevJson}::jsonb`,
      ),
    )
    .returning({ id: topics.id });
  return rows.length > 0;
};

export type ConfirmationAction = 'approve' | 'approve_any_site' | 'reject';

export type ConfirmationDecision =
  | { ok: true; status: 'approved' | 'rejected' }
  | { message: string; ok: false; status: 400 | 404 | 409 | 410 };

/** Настройка «любые сайты» лежит у «Поиска Arckep» этого человека, поэтому действует во всех его чатах. */
const PAGE_ACCESS_PLUGIN = `${ARCKEP_STUDIO_CONNECTOR_PREFIX}web`;

/**
 * arckep (#bug-410, решение владельца 30.12.2026): человек разрешил открывать любые сайты без карточки. Нет
 * настройки или значение незнакомое — спрашивать.
 */
export const allowsAnySite = (settings: unknown): boolean =>
  isRecord(settings) && settings.page_access === 'any';

const pageAccessWhere = (userId: string) =>
  and(
    eq(userInstalledPlugins.userId, userId),
    eq(userInstalledPlugins.identifier, PAGE_ACCESS_PLUGIN),
  );

/**
 * Включить или выключить «любые сайты». Решает только человек: кнопкой на карточке или выключателем в
 * «Подключениях». false — «Поиск Arckep» у него не установлен, хранить настройку негде.
 */
export const setPageAccess = async (
  db: LobeChatDatabase | Transaction,
  userId: string,
  anySite: boolean,
): Promise<boolean> => {
  const { settings, updatedAt } = userInstalledPlugins;
  const patch = JSON.stringify({ page_access: anySite ? 'any' : 'ask' });
  const rows = await db
    .update(userInstalledPlugins)
    .set({
      settings: sql`(CASE WHEN jsonb_typeof(${settings}) = 'object' THEN ${settings} ELSE '{}'::jsonb END) || ${patch}::jsonb`,
      // Каталог для новых людей берётся из самой свежей строки среди всех (latestCatalogRows): настройка одного
      // человека не должна делать его описание подключения образцом.
      updatedAt: sql`${updatedAt}`,
    })
    .where(pageAccessWhere(userId))
    .returning({ identifier: userInstalledPlugins.identifier });
  return rows.length > 0;
};

class PageAccessMissing extends Error {}

// Не 409: запрос остаётся ждать, человек ещё может разрешить этот сайт
const PAGE_ACCESS_MISSING: ConfirmationDecision = {
  message: '«Поиск Arckep» не подключён: разрешить любые сайты нельзя',
  ok: false,
  status: 400,
};

/**
 * Решение человека по запросу (REST `POST /api/v1/arckep/topics/:topicId/confirmations/:id`). Проверку
 * владельца темы делает вызывающий; здесь все запросы всё равно ограничены `user_id` темы. Повторное то же
 * решение — не ошибка (двойной щелчок), другое решение по уже решённому — 409. `approve_any_site` (#bug-410)
 * одобряет открытие страницы и включает «любые сайты».
 */
export const decideConfirmation = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  id: string,
  action: ConfirmationAction,
): Promise<ConfirmationDecision> => {
  const wanted = action === 'reject' ? 'rejected' : 'approved';
  const anySite = action === 'approve_any_site';

  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await readConfirmation(db, userId, topicId, id);
    if (!entry) return { message: 'Запрос подтверждения не найден', ok: false, status: 404 };
    if (entry.status === 'consumed') {
      return { message: 'Этот запуск уже выполнен', ok: false, status: 409 };
    }
    if (!isConfirmationLive(entry)) {
      return {
        message: 'Запрос устарел (больше 15 минут). Повторите действие в чате',
        ok: false,
        status: 410,
      };
    }
    // `sites` есть только у чтения страниц: платный запуск, запись в сервис и установку навыка так не одобрить.
    if (anySite && !entry.sites?.length) {
      return {
        message: 'Любые сайты разрешаются только при открытии страницы',
        ok: false,
        status: 400,
      };
    }
    if (entry.status !== 'pending') {
      if (entry.status !== wanted) {
        return { message: 'По этому запросу уже принято решение', ok: false, status: 409 };
      }
      if (anySite && !(await setPageAccess(db, userId, true))) return PAGE_ACCESS_MISSING;
      return { ok: true, status: wanted };
    }
    const next: TopicConfirmation = {
      ...entry,
      decidedAt: new Date().toISOString(),
      status: wanted,
    };
    if (!anySite) {
      if (await swapConfirmation(db, userId, topicId, id, entry, next)) {
        return { ok: true, status: wanted };
      }
      continue;
    }
    // Одобрение и настройка — одной транзакцией: не бывает включённой настройки без одобрения и наоборот.
    try {
      const saved = await db.transaction(async (tx) => {
        if (!(await swapConfirmation(tx, userId, topicId, id, entry, next))) return false;
        if (!(await setPageAccess(tx, userId, true))) throw new PageAccessMissing();
        return true;
      });
      if (saved) return { ok: true, status: wanted };
    } catch (error) {
      if (error instanceof PageAccessMissing) return PAGE_ACCESS_MISSING;
      throw error;
    }
    // кто-то изменил запрос между чтением и записью — читаем заново
  }
  return { message: 'Запрос изменился, повторите', ok: false, status: 409 };
};

// ---------------------------------------------------------------- ворота платных запусков

export interface GateToolCall {
  apiName: string;
  /** Аргументы вызова как пришли от модели (JSON-строка) */
  arguments: unknown;
  identifier: string;
}

export type GateResult =
  /** выполнять: тема своя без чужих инструментов либо одобрение найдено и погашено */
  | { action: 'proceed' }
  /** не выполнять: текст уходит модели */
  | { action: 'blocked'; code: string; content: string };

const oneLine = (value: string, limit: number) =>
  value.replaceAll(/\s+/g, ' ').trim().slice(0, limit);

const scalar = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim()
    ? oneLine(value, 140)
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const firstOf = (args: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const found = scalar(args[key]);
    if (found) return { key, value: found };
  }
  return undefined;
};

/** Поля рядом с `request`, которые MCP студии исполняет и которые важны человеку. */
const STUDIO_OUTER_KEYS = new Map([
  ['create_higgsfield_genjutsu', ['kind']],
  ['create_transcription', ['filename', 'content_type']],
  ['revise_document', ['document_id']],
  ['revise_presentation', ['presentation_id']],
]);

/**
 * Что на деле исполнит MCP студии (#bug-402): параметры запуска лежат в `request` (объектом, иногда JSON-строкой), а
 * незнакомые поля рядом с ним он молча отбрасывает. Их на карточке быть не должно: человек подтвердил бы одно, а
 * запустилось другое. Без `request` MCP собирает его из верхнего уровня сам — показываем аргументы как есть.
 */
const studioRunArguments = (
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> => {
  if (!Object.hasOwn(args, 'request')) return args;
  let request = args.request;
  if (typeof request === 'string') {
    try {
      request = JSON.parse(request);
    } catch {
      // не JSON — ниже покажем строку как есть
    }
  }
  if (!isRecord(request)) return { request: args.request };
  // При расшифровке по ссылке MCP не использует параметры загрузки файла.
  if (tool === 'create_transcription' && request.media_url) return request;
  const outer = (STUDIO_OUTER_KEYS.get(tool) ?? []).filter((key) => Object.hasOwn(args, key));
  return { ...Object.fromEntries(outer.map((key) => [key, args[key]])), ...request };
};

/**
 * Человеческое описание вызова для карточки подтверждения: инструмент и главное из аргументов (промпт,
 * модель, длительность), до 300 знаков. Аргументы пишет модель — текст идёт на экран человеку как есть, без
 * переводов строк; разметка не нужна, это строка.
 */
export const summarizeToolCall = (tool: string, rawArguments: unknown, identifier = ''): string => {
  let args: Record<string, unknown> = {};
  if (typeof rawArguments === 'string') {
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
    } catch {
      // нечитаемые аргументы — описание без них
    }
  } else if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    args = rawArguments as Record<string, unknown>;
  }
  if (identifier.startsWith(ARCKEP_STUDIO_CONNECTOR_PREFIX)) args = studioRunArguments(tool, args);

  const used = new Set<string>();
  const parts: string[] = [tool];
  const take = (keys: string[], format: (value: string) => string) => {
    const found = firstOf(args, keys);
    if (!found) return;
    used.add(found.key);
    parts.push(format(found.value));
  };
  take(
    ['prompt', 'text', 'input', 'query', 'message', 'description', 'brief'],
    (value) => `«${value}»`,
  );
  take(['model', 'model_id'], (value) => `модель ${value}`);
  take(['duration', 'duration_seconds', 'seconds'], (value) => `${value} с`);
  take(['resolution', 'aspect_ratio'], (value) => value);
  take(['num_images', 'count', 'n'], (value) => `${value} шт.`);
  for (const key of Object.keys(args)) {
    if (parts.length >= 8) break;
    if (used.has(key)) continue;
    const value = scalar(args[key]);
    if (value) parts.push(`${key}: ${value.slice(0, 40)}`);
  }
  return oneLine(parts.join(', '), SUMMARY_LIMIT);
};

const PAGE_ADDRESS_LIMIT = 5;

/** Какие аргументы допустимы у вызовов, открывающих адрес: только сами адреса — всё показанное и есть всё хешируемое. */
const pageArgumentKey = (apiName: string) => (apiName === 'crawlMultiPages' ? 'urls' : 'url');

export type PageCallDescription =
  | { ok: false; reason: string }
  /** `hosts` — имена узлов всех адресов вызова, как их разобрал `URL` */
  | { hosts: string[]; ok: true; summary: string };

/**
 * Описание вызова, открывающего страницу: «Открыть страницу <адрес>». Человек подтверждает то, что видит, поэтому
 * показывается ВСЁ и ничего не усекается: только допустимые аргументы (`url`, у `crawlMultiPages` — `urls`; любое
 * другое поле — отказ), адреса `http(s)` без логина и пароля, не больше 5, итоговая строка не длиннее 300 знаков.
 * Не получилось — `ok: false`: подтверждение не создаётся, вызов не выполняется. Адрес показывается в
 * канонической записи (`URL.href`: имя узла в punycode, как его откроет загрузчик), а не в том виде, как его
 * написала модель, — похожие символы в имени узла не маскируют чужой адрес.
 */
export const describePageCall = (apiName: string, rawArguments: unknown): PageCallDescription => {
  let args: unknown = rawArguments;
  if (typeof rawArguments === 'string') {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return { ok: false, reason: 'параметры не читаются' };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: 'параметры не читаются' };
  }
  let record = args as Record<string, unknown>;
  // `web_fetch` MCP студии приходит как `{request: {url}}`. Раскрывается только точная обёртка: поле рядом с
  // `request` или внутри него остаётся лишним и даёт отказ ниже (#bug-402).
  if (apiName === 'web_fetch' && Object.keys(record).length === 1 && isRecord(record.request)) {
    record = record.request;
  }
  const key = pageArgumentKey(apiName);
  if (Object.keys(record).some((name) => name !== key)) {
    return { ok: false, reason: 'в параметрах есть что-то кроме адреса' };
  }

  const raw = key === 'urls' ? record.urls : [record.url];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PAGE_ADDRESS_LIMIT) {
    return { ok: false, reason: `нужно от 1 до ${PAGE_ADDRESS_LIMIT} адресов` };
  }

  const addresses: string[] = [];
  const hosts: string[] = [];
  for (const item of raw) {
    const address = typeof item === 'string' ? item.trim() : '';
    // Сервис чтения получает исходный URL. URL.href удаляет управляющие символы и сворачивает
    // сегменты пути перед «..», поэтому часть переданных данных была бы невидима на карточке.
    if (
      apiName === 'web_fetch' &&
      (/[\t\n\r]/.test(address) ||
        /[/\\](?:\.|%2e){2}(?:[/\\]|$)/i.test(address.split(/[?#]/, 1)[0]))
    ) {
      return { ok: false, reason: 'адрес не читается' };
    }
    let parsed: URL;
    try {
      parsed = new URL(address);
    } catch {
      return { ok: false, reason: 'адрес не читается' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'адрес не http и не https' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: 'в адресе есть логин или пароль' };
    }
    addresses.push(parsed.href);
    hosts.push(parsed.hostname);
  }

  const summary = `${addresses.length === 1 ? 'Открыть страницу' : 'Открыть страницы'} ${addresses.join(', ')}`;
  if (summary.length > SUMMARY_LIMIT) return { ok: false, reason: 'адрес слишком длинный' };
  return { hosts, ok: true, summary };
};

// ---------------------------------------------------------------- сайты, разрешённые человеком (#bug-406)

/** Только чтение страницы. `saveSkillFromUrl` тоже открывает адрес, но ставит навык — он спрашивает всегда. */
const PAGE_READING_TOOLS = new Set(['crawlMultiPages', 'crawlSinglePage', 'web_fetch']);

/** `www.` не различаем, остальные поддомены — другие сайты. */
const siteOf = (hostname: string) => hostname.replace(/^www\./, '');

const TEXT_SEPARATORS = /[\s"'`<>()[\]{}«»„“”|\\]+|[,;:](?=https?:\/\/)/iu;
/** Адрес без схемы: «example.com», «пример.рф/страница». Почта («info@example.com») не подходит. */
const BARE_ADDRESS = /^[\p{L}\p{N}][\p{L}\p{N}.-]*\.\p{L}{2,}(?=[/?#:]|$)/u;
/** «README.md», «main.py» — файлы, хотя такие доменные зоны есть. Со схемой или `www.` это уже сайт. */
const FILE_NAME = /^(?!www\.)[^/?#:]+\.(?:cc|md|mov|pl|ps|py|rs|sh|so|tf|zip)$/i;

/** Сайты, которые назвал текст: по одному имени узла на адрес, адреса внутри чужих параметров не считаются. */
export const sitesNamedIn = (text: string): Set<string> => {
  const sites = new Set<string>();
  for (const piece of text.split(TEXT_SEPARATORS)) {
    const address = piece.replace(/^[*_~,;:!?•—–-]+/, '').replace(/[*_~.,;:!?…—–-]+$/, '');
    const hasScheme = /^https?:\/\//i.test(address);
    if (!hasScheme && (!BARE_ADDRESS.test(address) || FILE_NAME.test(address))) continue;
    try {
      const url = new URL(hasScheme ? address : `http://${address}`);
      if (!url.username && !url.password) sites.add(siteOf(url.hostname));
    } catch {
      // не адрес
    }
  }
  return sites;
};

/**
 * Сообщения с ролью `user`, текст которых написал не человек: ответ инструмента (`buildToolResultPrompt` в
 * responses.service.ts) и кнопка «Продолжить» у файла — его имя придумала модель (codeFileContinuePrompt в студии).
 */
const NOT_WRITTEN_BY_PERSON = /^(?:Tool call \S+ returned: |Продолжить файл «.*»$)/s;

/**
 * Все ли сайты вызова человек назвал в этой теме, одобрил в ней или разрешил любые (#bug-410). `offersAnySite` —
 * карточка может предложить «любые сайты». Считается только его текст: основная ветка
 * (в ветках `threadId` роль `user` несёт и задание помощнику, его пишет модель) и только обычная тема — в запусках
 * по расписанию и задачах текст мог составить помощник, у ботов пишут посторонние.
 */
const arePageSitesAllowed = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  sites: readonly string[],
): Promise<{ allowed: boolean; offersAnySite: boolean }> => {
  let offersAnySite = false;
  const result = (allowed: boolean) => ({ allowed, offersAnySite });
  const [topic] = await db
    .select({ metadata: topics.metadata, trigger: topics.trigger })
    .from(topics)
    .where(topicWhere(userId, topicId))
    .limit(1);
  if (!topic) return result(false);

  const approved = (topic.metadata as TopicMetadataShape | null)?.arckepApprovedSites ?? {};
  const unknown = new Set(sites.filter((site) => !Object.hasOwn(approved, site)));
  if (unknown.size === 0) return result(true);
  // «Любые сайты» не действуют в темах ботов: туда пишут посторонние.
  if (topic.trigger !== 'bot') {
    const [plugin] = await db
      .select({ settings: userInstalledPlugins.settings })
      .from(userInstalledPlugins)
      .where(pageAccessWhere(userId))
      .limit(1);
    if (allowsAnySite(plugin?.settings)) return result(true);
    offersAnySite = Boolean(plugin);
  }
  if (topic.trigger && topic.trigger !== 'chat') return result(false);

  const written = await db
    .select({ content: messages.content })
    .from(messages)
    .where(
      and(
        eq(messages.topicId, topicId),
        eq(messages.userId, userId),
        eq(messages.role, 'user'),
        isNull(messages.threadId),
      ),
    );
  for (const { content } of written) {
    if (!content || NOT_WRITTEN_BY_PERSON.test(content)) continue;
    for (const site of sitesNamedIn(content)) unknown.delete(site);
    if (unknown.size === 0) return result(true);
  }
  return result(false);
};

const cleanField = (value: unknown, limit: number): string | undefined =>
  typeof value === 'string' && value.trim()
    ? oneLine(value, limit)
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : undefined;

const parseToolArgsObject = (
  rawArguments: unknown,
): { args: Record<string, unknown>; ok: true } | { ok: false } => {
  if (rawArguments === undefined || rawArguments === null) {
    return { args: {}, ok: true };
  }
  if (typeof rawArguments === 'string') {
    if (!rawArguments.trim()) return { args: {}, ok: true };
    try {
      const parsed = JSON.parse(rawArguments);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { args: parsed as Record<string, unknown>, ok: true };
      }
    } catch {
      return { ok: false };
    }
    return { ok: false };
  }
  if (typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return { args: rawArguments as Record<string, unknown>, ok: true };
  }
  return { ok: false };
};

const isCiWorkflowPath = (rawPath: string): boolean => {
  const normalized = rawPath
    .replaceAll('\\', '/')
    .trim()
    .replace(/^(\.\/|\/)+/, '')
    .toLowerCase();
  return (
    normalized === '.github/workflows' ||
    normalized.startsWith('.github/workflows/') ||
    normalized.includes('/.github/workflows/') ||
    normalized === '.gitlab-ci.yml' ||
    normalized === '.gitlab-ci.yaml' ||
    normalized.endsWith('/.gitlab-ci.yml') ||
    normalized.endsWith('/.gitlab-ci.yaml')
  );
};

/**
 * Начало длинного текста для карточки подтверждения. Обрезанный текст помечается полным размером ПЕРЕД цитатой,
 * чтобы пометка не потерялась при общей обрезке сводки: человек видит, что подтверждает текст целиком не прочитав.
 */
const previewText = (value: unknown, limit: number): string | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const flat = value.replaceAll(/\s+/g, ' ').trim();
  if (flat.length <= limit) return `«${flat}»`;
  return `(всего знаков: ${value.length}) «${flat.slice(0, limit)}…»`;
};

/**
 * Человеческое описание пишущего вызова GitHub/GitLab для карточки `ARCKEP_CONFIRM` (до 560 знаков).
 * Целевые координаты (репозиторий/проект, ветка или `head -> base` / `source_branch -> target_branch`,
 * путь файла с пометкой `[CI workflow]` для `.github/workflows/` и `.gitlab-ci.yml`, номер/заголовок)
 * всегда ставятся в самом начале с жёсткими лимитами, чтобы длинный `content` или `message` никогда не
 * вытеснил адрес записи за границу сводки. Затем — начало текста комментария/описания и содержимого файла
 * с полным размером, чтобы подтверждение не было «вслепую».
 */
export const summarizeRepoWriteCall = (
  identifier: string,
  apiName: string,
  rawArguments: unknown,
): string => {
  const parsed = parseToolArgsObject(rawArguments);
  const args = parsed.ok ? parsed.args : {};
  const parts: string[] = [];
  const used = new Set<string>(['content']);

  const repoOrProject = cleanField(args.repo, 80) ?? cleanField(args.project, 80);
  if (repoOrProject) {
    parts.push(repoOrProject);
    used.add('repo');
    used.add('project');
  }

  const head = cleanField(args.head, 45);
  const base = cleanField(args.base, 45);
  const sourceBranch = cleanField(args.source_branch, 45);
  const targetBranch = cleanField(args.target_branch, 45);
  const branch = cleanField(args.branch, 60);
  const fromRef = cleanField(args.from_ref, 40) ?? cleanField(args.ref, 40);

  if (head && base) {
    parts.push(`${head} -> ${base}`);
    used.add('head');
    used.add('base');
  } else if (sourceBranch && targetBranch) {
    parts.push(`${sourceBranch} -> ${targetBranch}`);
    used.add('source_branch');
    used.add('target_branch');
  } else if (branch) {
    parts.push(fromRef ? `ветка ${branch} (от ${fromRef})` : `ветка ${branch}`);
    used.add('branch');
    used.add('from_ref');
    used.add('ref');
  } else {
    for (const key of ['head', 'base', 'source_branch', 'target_branch', 'from_ref', 'ref']) {
      const val = cleanField(args[key], 45);
      if (val) {
        parts.push(`${key}: ${val}`);
        used.add(key);
      }
    }
  }

  const rawPath = typeof args.path === 'string' ? args.path : '';
  const path = cleanField(args.path, 90);
  if (path) {
    parts.push(`файл ${path}${isCiWorkflowPath(rawPath) ? ' [CI workflow]' : ''}`);
    used.add('path');
  }

  const number = cleanField(args.number, 20);
  const iid = cleanField(args.iid, 20);
  const kind = cleanField(args.kind, 20)?.toLowerCase();
  if (number) {
    parts.push(`#${number}`);
    used.add('number');
  } else if (iid) {
    const prefix = kind === 'mr' ? 'MR !' : kind === 'issue' ? 'Issue #' : '#';
    parts.push(`${prefix}${iid}`);
    used.add('iid');
    used.add('kind');
  }

  const title = cleanField(args.title, 80);
  if (title) {
    parts.push(`«${title}»`);
    used.add('title');
  }

  if (args.draft === true) {
    parts.push('черновик');
    used.add('draft');
  }

  const commitMessage = cleanField(args.message, 100) ?? cleanField(args.commit_message, 100);
  if (commitMessage) {
    parts.push(`коммит «${commitMessage}»`);
    used.add('message');
    used.add('commit_message');
  }

  if (Array.isArray(args.labels)) {
    const labels = args.labels
      .map((item) => cleanField(item, 24))
      .filter((item): item is string => Boolean(item));
    if (labels.length > 0) {
      parts.push(`метки: ${oneLine(labels.join(', '), 40)}`);
      used.add('labels');
    }
  } else {
    const labelsText = cleanField(args.labels, 40);
    if (labelsText) {
      parts.push(`метки: ${labelsText}`);
      used.add('labels');
    }
  }

  const body = previewText(args.body, 200) ?? previewText(args.description, 200);
  if (body) {
    parts.push(body);
    used.add('body');
    used.add('description');
  }

  if (typeof args.content === 'string') {
    const lines =
      args.content.length === 0 ? 0 : args.content.replace(/\n$/, '').split('\n').length;
    const preview = previewText(args.content, 120);
    parts.push(
      preview
        ? `содержимое (строк: ${lines}, знаков: ${args.content.length}): ${preview.replace(/^\(всего знаков: \d+\) /, '')}`
        : 'пустой файл',
    );
  }

  for (const key of Object.keys(args)) {
    if (parts.length >= 8) break;
    if (used.has(key)) continue;
    const value = cleanField(args[key], 40);
    if (value) parts.push(`${key}: ${value}`);
  }

  if (parts.length === 0) {
    return oneLine(`${identifier}/${apiName || 'unknown'}`, REPO_WRITE_SUMMARY_LIMIT);
  }
  return oneLine(parts.join(', '), REPO_WRITE_SUMMARY_LIMIT);
};

const SHEETS_SAFE_MANAGE_SHEET_ACTIONS = new Set(['add', 'duplicate', 'rename']);
const SHEETS_SAFE_MANAGE_ROWS_COLS_ACTIONS = new Set([
  'auto_resize',
  'format_cells',
  'freeze',
  'insert_columns',
  'insert_rows',
]);
const FORMULA_CELL_RE =
  /^\s*(?:=|@\s*[a-z_][\w.]*\s*\(|[+-]\s*(?:=|[a-z_][\w.]*\s*\(|\(|[a-z]{1,3}\d))/i;
const NETWORK_FORMULA_RE =
  /^\s*(?:=\s*|[+-]\s*(?:=\s*)?|@\s*)(?:IMPORTDATA|IMPORTXML|IMPORTHTML|IMPORTFEED|IMPORTRANGE|IMAGE|WEBSERVICE|HYPERLINK)\b/i;

const isSafePrimitiveCell = (cell: unknown): boolean =>
  cell === null ||
  cell === undefined ||
  typeof cell === 'string' ||
  typeof cell === 'number' ||
  typeof cell === 'boolean';

const matrixHasFormulaOrMalformed = (matrix: unknown): boolean => {
  if (!Array.isArray(matrix)) return true;
  for (const row of matrix) {
    if (!Array.isArray(row)) return true;
    for (const cell of row) {
      if (!isSafePrimitiveCell(cell)) return true;
      if (typeof cell === 'string' && FORMULA_CELL_RE.test(cell)) return true;
    }
  }
  return false;
};

/**
 * arckep (14.12.2026): fail-closed классификатор опасных вызовов Google Таблиц для режима `write_confirm='destructive'`.
 * Возвращает `true` (требует подтверждения) для:
 *  - нечитаемых аргументов или неизвестных инструментов;
 *  - `clear_range`;
 *  - `manage_sheet` с `action !== 'add' | 'rename' | 'duplicate'` (включая `delete`);
 *  - `manage_rows_cols` с `action !== 'insert_rows' | 'insert_columns' | 'freeze' | 'auto_resize' | 'format_cells'`
 *    (включая `delete_rows` и `delete_columns`);
 *  - `append_rows` / `update_cells`, если любая ячейка в `values` или `updates[*].values` начинается с `=`
 *    (формула) либо массивы значений отсутствуют/невалидны.
 */
export const isGoogleSheetsDestructiveCall = (apiName: string, rawArguments: unknown): boolean => {
  const parsed = parseToolArgsObject(rawArguments);
  if (!parsed.ok) return true;
  const { args } = parsed;

  if (apiName === 'clear_range') return true;

  if (apiName === 'manage_sheet') {
    return typeof args.action !== 'string' || !SHEETS_SAFE_MANAGE_SHEET_ACTIONS.has(args.action);
  }

  if (apiName === 'manage_rows_cols') {
    return (
      typeof args.action !== 'string' || !SHEETS_SAFE_MANAGE_ROWS_COLS_ACTIONS.has(args.action)
    );
  }

  if (apiName === 'append_rows') {
    if (matrixHasFormulaOrMalformed(args.values)) return true;
    if (args.updates !== undefined) {
      if (!Array.isArray(args.updates)) return true;
      for (const item of args.updates) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        if (matrixHasFormulaOrMalformed((item as Record<string, unknown>).values)) return true;
      }
    }
    return false;
  }

  if (apiName === 'update_cells') {
    const hasValues = args.values !== undefined;
    const hasUpdates = args.updates !== undefined;
    if (!hasValues && !hasUpdates) return true;
    if (hasValues && matrixHasFormulaOrMalformed(args.values)) return true;
    if (hasUpdates) {
      if (!Array.isArray(args.updates)) return true;
      for (const item of args.updates) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        if (matrixHasFormulaOrMalformed((item as Record<string, unknown>).values)) return true;
      }
    }
    return false;
  }

  return true;
};

const extractSpreadsheetId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const urlMatch = trimmed.match(/\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)/);
  if (urlMatch?.[1]) return oneLine(urlMatch[1], 64);
  return oneLine(trimmed, 64);
};

interface SheetsMatrixStats {
  cellCount: number;
  firstFormula?: string;
  firstNetworkFormula?: string;
  hasNetworkFormula: boolean;
  hasOtherFormula: boolean;
  previewRows: string[];
  rowCount: number;
}

const formatCellPreview = (cell: unknown): string => {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'string') return oneLine(cell, 32);
  if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
  try {
    return oneLine(JSON.stringify(cell), 32);
  } catch {
    return '?';
  }
};

const collectSheetsMatrixStats = (matrices: unknown[]): SheetsMatrixStats => {
  const stats: SheetsMatrixStats = {
    cellCount: 0,
    hasNetworkFormula: false,
    hasOtherFormula: false,
    previewRows: [],
    rowCount: 0,
  };
  for (const matrix of matrices) {
    if (!Array.isArray(matrix)) continue;
    for (const row of matrix) {
      if (!Array.isArray(row)) continue;
      stats.rowCount += 1;
      stats.cellCount += row.length;
      if (stats.previewRows.length < 3) {
        const rendered = row.slice(0, 5).map(formatCellPreview).join(' | ');
        const suffix = row.length > 5 ? ' | …' : '';
        stats.previewRows.push(`«${rendered}${suffix}»`);
      }
      for (const cell of row) {
        if (typeof cell === 'string' && FORMULA_CELL_RE.test(cell)) {
          if (NETWORK_FORMULA_RE.test(cell)) {
            stats.hasNetworkFormula = true;
            if (!stats.firstNetworkFormula) stats.firstNetworkFormula = oneLine(cell, 70);
          } else {
            stats.hasOtherFormula = true;
            if (!stats.firstFormula) stats.firstFormula = oneLine(cell, 70);
          }
        }
      }
    }
  }
  return stats;
};

const formatRangeList = (ranges: string[]): string => {
  if (ranges.length === 1) return `диапазон ${oneLine(ranges[0], 80)}`;
  const shown = ranges.slice(0, 4).join(', ');
  const tail = ranges.length > 4 ? ` (+${ranges.length - 4})` : '';
  return `диапазоны ${oneLine(`${shown}${tail}`, 120)}`;
};

/**
 * arckep (14.12.2026): человеческое описание пишущего вызова Google Таблиц для карточки `ARCKEP_CONFIRM`
 * (до 560 знаков, одна строка). Целевые координаты (`таблица <id>`, `лист`, `диапазон`) и явные теги риска
 * (`[УДАЛЕНИЕ ЛИСТА]`, `[УДАЛЕНИЕ СТРОК]`, `[УДАЛЕНИЕ СТОЛБЦОВ]`, `[ОЧИСТКА]`, `[СЕТЕВАЯ ФОРМУЛА!]`, `[ФОРМУЛЫ]`)
 * всегда ставятся перед превью данных, чтобы длинный массив ячеек не вытеснил ни адрес записи, ни предупреждение.
 */
export const summarizeSheetsWriteCall = (apiName: string, rawArguments: unknown): string => {
  const parsed = parseToolArgsObject(rawArguments);
  const args = parsed.ok ? parsed.args : {};
  const parts: string[] = [];
  const action = typeof args.action === 'string' ? args.action.trim() : '';

  // 1. Целевые координаты (всегда первыми, с жёсткими лимитами)
  const spreadsheetId =
    extractSpreadsheetId(args.spreadsheet_id) ?? extractSpreadsheetId(args.spreadsheet_url);
  if (spreadsheetId) {
    parts.push(`таблица ${spreadsheetId}`);
  }

  const explicitSheetTitle =
    cleanField(args.sheet_title, 60) ??
    cleanField(args.sheet_name, 60) ??
    cleanField(args.sheet, 60);
  const sheetId = cleanField(args.sheet_id, 24);
  const sheetTitle =
    explicitSheetTitle ??
    (apiName === 'manage_sheet' && action !== 'rename' && !(action === 'duplicate' && sheetId)
      ? cleanField(args.title, 60)
      : undefined);

  if (sheetTitle) {
    parts.push(`лист «${sheetTitle}»`);
  } else if (sheetId) {
    parts.push(`лист #${sheetId}`);
  }

  const rangeList: string[] = [];
  const singleRange = cleanField(args.range, 80);
  if (singleRange) rangeList.push(singleRange);
  if (Array.isArray(args.ranges)) {
    for (const item of args.ranges) {
      const cleaned = cleanField(item, 50);
      if (cleaned) rangeList.push(cleaned);
    }
  }
  if (Array.isArray(args.updates)) {
    for (const item of args.updates) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const cleaned = cleanField((item as Record<string, unknown>).range, 50);
      if (cleaned) rangeList.push(cleaned);
    }
  }
  if (rangeList.length > 0) {
    parts.push(formatRangeList(rangeList));
  }

  // 2. Собираем статистику по матрицам значений (для тегов формул, счётчиков и превью)
  const matrices: unknown[] = [];
  if (args.values !== undefined) matrices.push(args.values);
  if (Array.isArray(args.updates)) {
    for (const item of args.updates) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const vals = (item as Record<string, unknown>).values;
        if (vals !== undefined) matrices.push(vals);
      }
    }
  }
  const matrixStats = collectSheetsMatrixStats(matrices);

  // 3. Явные теги риска ДО названия действия и превью
  if (apiName === 'manage_sheet' && action === 'delete') {
    parts.push('[УДАЛЕНИЕ ЛИСТА]');
  } else if (apiName === 'manage_rows_cols' && action === 'delete_rows') {
    parts.push('[УДАЛЕНИЕ СТРОК]');
  } else if (apiName === 'manage_rows_cols' && action === 'delete_columns') {
    parts.push('[УДАЛЕНИЕ СТОЛБЦОВ]');
  } else if (apiName === 'clear_range') {
    parts.push('[ОЧИСТКА]');
  }
  if (matrixStats.hasNetworkFormula) {
    parts.push('[СЕТЕВАЯ ФОРМУЛА!]');
  }
  if (matrixStats.hasOtherFormula) {
    parts.push('[ФОРМУЛЫ]');
  }

  // 4. Действие, объём и компактное превью
  const newTitle =
    cleanField(args.new_title, 60) ??
    (apiName === 'manage_sheet' &&
    (action === 'rename' || (action === 'duplicate' && (explicitSheetTitle || sheetId)))
      ? cleanField(args.title, 60)
      : undefined);

  if (apiName === 'append_rows') {
    parts.push(
      `добавление строк (строк: ${matrixStats.rowCount}, ячеек: ${matrixStats.cellCount})`,
    );
  } else if (apiName === 'update_cells') {
    const batchCount = Array.isArray(args.updates) ? args.updates.length : 0;
    const actionLabel =
      batchCount > 1 ? `пакетное обновление (${batchCount} диапазонов)` : 'обновление ячеек';
    parts.push(`${actionLabel} (строк: ${matrixStats.rowCount}, ячеек: ${matrixStats.cellCount})`);
  } else if (apiName === 'clear_range') {
    parts.push('очистка диапазона');
  } else if (apiName === 'manage_sheet') {
    const labelMap: Record<string, string> = {
      add: 'создание листа',
      delete: 'удаление листа',
      duplicate: newTitle ? `дублирование листа → «${newTitle}»` : 'дублирование листа',
      rename: newTitle ? `переименование листа → «${newTitle}»` : 'переименование листа',
    };
    parts.push(labelMap[action] ?? `управление листом (${cleanField(action, 40) ?? 'неизвестно'})`);
  } else if (apiName === 'manage_rows_cols') {
    const labelMap: Record<string, string> = {
      auto_resize: 'автоподбор ширины',
      delete_columns: 'удаление столбцов',
      delete_rows: 'удаление строк',
      format_cells: 'форматирование ячеек',
      freeze: 'закрепление области',
      insert_columns: 'вставка столбцов',
      insert_rows: 'вставка строк',
    };
    parts.push(
      labelMap[action] ?? `изменение строк/столбцов (${cleanField(action, 40) ?? 'неизвестно'})`,
    );

    const isCols =
      action === 'delete_columns' ||
      action === 'insert_columns' ||
      action === 'auto_resize' ||
      (typeof args.dimension === 'string' && args.dimension.toUpperCase() === 'COLUMNS');
    const dimLabel = isCols ? 'столбцы' : 'строки';

    const startIndex = cleanField(args.start_index, 16);
    const endIndex = cleanField(args.end_index, 16);
    const startRow = cleanField(args.start_row, 16);
    const endRow = cleanField(args.end_row, 16);
    const startCol = cleanField(args.start_column, 16) ?? cleanField(args.start_col, 16);
    const endCol = cleanField(args.end_column, 16) ?? cleanField(args.end_col, 16);
    const startGeneric = cleanField(args.start, 16);
    const endGeneric = cleanField(args.end, 16);
    const indexVal = cleanField(args.index, 16);
    const countVal = cleanField(args.count, 16);

    if (startIndex && endIndex) {
      parts.push(`${dimLabel} ${startIndex}..${endIndex}`);
    } else if (startRow && endRow) {
      parts.push(`строки ${startRow}..${endRow}`);
    } else if (startRow) {
      parts.push(`со строки ${startRow}`);
    } else if (startCol && endCol) {
      parts.push(`столбцы ${startCol}..${endCol}`);
    } else if (startCol) {
      parts.push(action === 'auto_resize' ? `столбец ${startCol}` : `со столбца ${startCol}`);
    } else if (startGeneric && endGeneric) {
      parts.push(`${dimLabel} ${startGeneric}..${endGeneric}`);
    } else if ((startIndex ?? indexVal) && countVal) {
      parts.push(`${dimLabel} с ${startIndex ?? indexVal} (${countVal} шт.)`);
    } else if (startIndex ?? indexVal) {
      parts.push(`${dimLabel} с ${startIndex ?? indexVal}`);
    } else if (countVal) {
      parts.push(`${countVal} шт.`);
    }

    if (action === 'freeze') {
      const frozenRows = cleanField(args.frozen_rows, 16) ?? cleanField(args.rows, 16);
      const frozenCols =
        cleanField(args.frozen_columns, 16) ??
        cleanField(args.frozen_cols, 16) ??
        cleanField(args.columns, 16) ??
        cleanField(args.cols, 16);
      if (frozenRows) parts.push(`строк: ${frozenRows}`);
      if (frozenCols) parts.push(`столбцов: ${frozenCols}`);
    }
    if (action === 'format_cells') {
      const styleParts: string[] = [];
      if (args.bold === true) styleParts.push('жирный');
      else if (args.bold === false) styleParts.push('не жирный');
      if (args.italic === true) styleParts.push('курсив');
      else if (args.italic === false) styleParts.push('без курсива');
      const fontSize = cleanField(args.font_size, 12);
      if (fontSize) styleParts.push(`шрифт ${fontSize} pt`);
      const textColor = cleanField(args.text_color, 20);
      if (textColor) styleParts.push(`текст ${textColor}`);
      const bgColor = cleanField(args.background_color, 20);
      if (bgColor) styleParts.push(`фон ${bgColor}`);
      const hAlign = cleanField(args.horizontal_align, 20);
      if (hAlign) styleParts.push(`выравнивание ${hAlign}`);
      const numType = cleanField(args.number_format_type, 24);
      const numPattern = cleanField(args.number_format_pattern, 32);
      if (numType && numPattern) {
        styleParts.push(`формат ${numType} (${numPattern})`);
      } else if (numType) {
        styleParts.push(`формат ${numType}`);
      } else if (numPattern) {
        styleParts.push(`формат ${numPattern}`);
      }
      const wrapStrategy = cleanField(args.wrap_strategy, 24);
      if (wrapStrategy) styleParts.push(`перенос ${wrapStrategy}`);

      if (styleParts.length > 0) {
        parts.push(oneLine(styleParts.join(', '), 160));
      } else if (args.format && typeof args.format === 'object' && !Array.isArray(args.format)) {
        const formatKeys = Object.keys(args.format as Record<string, unknown>);
        if (formatKeys.length > 0) {
          parts.push(`формат: ${oneLine(formatKeys.join(', '), 60)}`);
        }
      }
    }
  } else {
    parts.push(`${ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID}/${apiName || 'unknown'}`);
  }

  if (matrixStats.previewRows.length > 0) {
    const rawPreview = matrixStats.previewRows.join(', ');
    const clipped =
      rawPreview.length > 140
        ? `${oneLine(rawPreview, 139)}…`
        : matrixStats.rowCount > matrixStats.previewRows.length
          ? `${rawPreview}…`
          : rawPreview;
    parts.push(`данные: ${clipped}`);

    const highlightedFormula = matrixStats.firstNetworkFormula ?? matrixStats.firstFormula;
    if (highlightedFormula && !clipped.includes(highlightedFormula.slice(0, 20))) {
      parts.push(`формула: «${highlightedFormula}»`);
    }
  }

  if (parts.length === 0) {
    return oneLine(
      `${ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID}/${apiName || 'unknown'}`,
      REPO_WRITE_SUMMARY_LIMIT,
    );
  }
  return oneLine(parts.join(', '), REPO_WRITE_SUMMARY_LIMIT);
};

type ConfirmationKind = 'page' | 'paid' | 'repo_write' | 'sheets_write';

const repoServiceLabel = (identifier: string): string =>
  identifier === ARCKEP_GITHUB_CONNECTOR_ID
    ? 'GitHub'
    : identifier === ARCKEP_GITLAB_CONNECTOR_ID
      ? 'GitLab'
      : 'внешний репозиторий';

const needConfirmationText = (
  entry: TopicConfirmation,
  summary: string,
  kind: ConfirmationKind,
  offersAnySite = false,
) => {
  const headline =
    kind === 'repo_write'
      ? `Нужно подтверждение человека: «${entry.tool}» записывает изменения в ${repoServiceLabel(entry.identifier)}. Вызов НЕ выполнен.`
      : kind === 'sheets_write'
        ? `Нужно подтверждение человека: «${entry.tool}» изменяет данные в Google Таблицах. Вызов НЕ выполнен.`
        : kind === 'page'
          ? `Нужно подтверждение человека: «${entry.tool}» открывает страницу, а в этой теме работает чужой инструмент. Вызов НЕ выполнен.`
          : `Нужно подтверждение человека: «${entry.tool}» — платный запуск, а в этой теме работает чужой инструмент. Вызов НЕ выполнен.`;
  const instruction =
    kind === 'repo_write' || kind === 'sheets_write'
      ? 'Скажи человеку одной фразой, что нужно нажать «Подтвердить», дождись его ответа («Подтверждаю запуск») и повтори вызов с теми же параметрами.'
      : kind === 'page'
        ? 'Скажи человеку одной фразой, что нужно ответить на карточке, дождись его ответа и повтори вызов с теми же параметрами.'
        : 'Скажи человеку одной фразой, что нужно нажать «Подтвердить», дождись его ответа и повтори вызов с теми же параметрами.';
  return [
    headline,
    instruction,
    `${ARCKEP_CONFIRM_MARKER} ${JSON.stringify({ id: entry.id, summary, tool: entry.tool, ...(offersAnySite && { anySite: true }) })}`,
  ].join('\n');
};

const rejectedText = (entry: TopicConfirmation, kind: ConfirmationKind) =>
  kind === 'repo_write'
    ? `Человек отказался от записи в ${repoServiceLabel(entry.identifier)} («${entry.tool}»). Вызов НЕ выполнен. Не повторяй его с теми же параметрами, спроси человека, что делать дальше.`
    : kind === 'sheets_write'
      ? `Человек отказался от записи в Google Таблицы («${entry.tool}»). Вызов НЕ выполнен. Не повторяй его с теми же параметрами, спроси человека, что делать дальше.`
      : `Человек отказался от запуска «${entry.tool}». Вызов НЕ выполнен. Не повторяй его с теми же параметрами, спроси человека, что делать дальше.`;

/**
 * Ворота подтверждения человеком:
 *  - для пишущих инструментов GitHub/GitLab (`isArckepAlwaysConfirmWriteTool`) и Google Таблиц
 *    (`isArckepGoogleSheetsWriteTool`) — в ЛЮБОЙ теме (без пометки `arckepUntrusted` и с обязательной
 *    блокировкой при Data Guard);
 *  - в теме с чужим инструментом (п. 3.Д) — для платных запусков студии и вызовов, открывающих адрес
 *    (`isArckepPageOpeningTool`). Тема без метки — сразу `proceed`.
 * Иначе:
 *  1. одобренный живой запрос на тот же инструмент и те же аргументы гасится (один вызов) → `proceed`;
 *  2. отклонённый (в пределах 15 минут) — отказ;
 *  3. чтение страниц, все сайты которого человек назвал или одобрил в этой теме либо разрешил любые
 *     (`arePageSitesAllowed`) → `proceed`;
 *  4. ожидающий — модель снова получает просьбу подождать человека;
 *  5. иначе создаётся новый ожидающий запрос.
 * Сбой базы — отказ, а не «выполнить»: без проверки вызов не пропускаем.
 */
export const gatePaidToolCall = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  call: GateToolCall,
): Promise<GateResult> => {
  const alwaysConfirmWrite = isArckepAlwaysConfirmWriteTool(call.identifier, call.apiName);
  const sheetsWrite =
    !alwaysConfirmWrite && isArckepGoogleSheetsWriteTool(call.identifier, call.apiName);
  const opensPage =
    !alwaysConfirmWrite && !sheetsWrite && isArckepPageOpeningTool(call.identifier, call.apiName);
  const kind: ConfirmationKind = alwaysConfirmWrite
    ? 'repo_write'
    : sheetsWrite
      ? 'sheets_write'
      : opensPage
        ? 'page'
        : 'paid';
  const tool =
    alwaysConfirmWrite || sheetsWrite ? `${call.identifier}/${call.apiName}` : call.apiName;
  const argsHash = hashToolArguments(call.arguments);
  const id = confirmationIdFor(call.identifier, tool, argsHash);

  try {
    if (alwaysConfirmWrite || sheetsWrite) {
      const metadata = await readMetadata(db, userId, topicId);
      if (!metadata) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
          content: sheetsWrite
            ? 'Запись в Google Таблицы не выполнена: тема чата не найдена или недоступна для подтверждения.'
            : 'Запись в GitHub/GitLab не выполнена: тема чата не найдена или недоступна для подтверждения.',
        };
      }
      if (metadata.dataGuardProtected === true || metadata.deepseekDataGuardProtected === true) {
        return {
          action: 'blocked',
          code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
          content: sheetsWrite
            ? ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE
            : ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE,
        };
      }
    } else if (!(await isTopicUntrusted(db, userId, topicId))) {
      return { action: 'proceed' };
    }

    // Открытие адреса: подтверждается только то, что можно показать человеку целиком (describePageCall).
    // Запись в репозиторий / Google Таблицы: аргументы должны читаться как JSON-объект, целевые координаты — в начале summary.
    let summary = '';
    let sites: string[] | undefined;
    if (opensPage) {
      const page = describePageCall(call.apiName, call.arguments);
      if (!page.ok) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
          content: `Вызов «${tool}» НЕ выполнен: человеку нельзя показать, что именно открывается (${page.reason}). Не повторяй его в таком виде. Если человеку нужна эта страница, назови адрес в ответе — пусть откроет сам.`,
        };
      }
      summary = page.summary;
      if (PAGE_READING_TOOLS.has(call.apiName)) sites = [...new Set(page.hosts.map(siteOf))];
    } else if (alwaysConfirmWrite) {
      const parsedArgs = parseToolArgsObject(call.arguments);
      if (!parsedArgs.ok) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
          content: `Вызов «${tool}» НЕ выполнен: параметры записи не читаются как JSON-объект, поэтому человеку нельзя показать целевой репозиторий и изменения. Исправь аргументы и повтори.`,
        };
      }
      summary = summarizeRepoWriteCall(call.identifier, call.apiName, parsedArgs.args);
    } else if (sheetsWrite) {
      const parsedArgs = parseToolArgsObject(call.arguments);
      if (!parsedArgs.ok) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
          content: `Вызов «${tool}» НЕ выполнен: параметры записи не читаются как JSON-объект, поэтому человеку нельзя показать целевую таблицу и изменения. Исправь аргументы и повтори.`,
        };
      }
      summary = summarizeSheetsWriteCall(call.apiName, parsedArgs.args);
    } else {
      summary = summarizeToolCall(tool, call.arguments, call.identifier);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = await readConfirmation(db, userId, topicId, id);
      const live = entry && isConfirmationLive(entry);

      if (live) {
        if (entry.status === 'approved') {
          const consumed: TopicConfirmation = { ...entry, status: 'consumed' };
          if (await swapConfirmation(db, userId, topicId, id, entry, consumed)) {
            return { action: 'proceed' };
          }
          continue; // другой вызов погасил раньше — перечитаем
        }
        if (entry.status === 'rejected') {
          return {
            action: 'blocked',
            code: 'ARCKEP_CONFIRMATION_REJECTED',
            content: rejectedText(entry, kind),
          };
        }
      }

      let offersAnySite = false;
      if (sites) {
        // Список не прочитался — спрашиваем человека, а не выполняем.
        const access = await arePageSitesAllowed(db, userId, topicId, sites).catch((error) => {
          console.error('[arckep] reading allowed sites failed:', error);
          return { allowed: false, offersAnySite: false };
        });
        if (access.allowed) return { action: 'proceed' };
        offersAnySite = access.offersAnySite;
      }

      if (live) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_REQUIRED',
          content: needConfirmationText(entry, summary, kind, offersAnySite),
        };
      }

      const fresh: TopicConfirmation = {
        argsHash,
        createdAt: new Date().toISOString(),
        id,
        identifier: call.identifier,
        ...(sites && { sites }),
        status: 'pending',
        tool,
      };
      if (await swapConfirmation(db, userId, topicId, id, entry, fresh)) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_REQUIRED',
          content: needConfirmationText(fresh, summary, kind, offersAnySite),
        };
      }
    }
  } catch (error) {
    console.error('[arckep] confirmation gate failed:', error);
  }
  return {
    action: 'blocked',
    code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
    content:
      kind === 'repo_write'
        ? 'Не удалось проверить подтверждение записи в репозиторий. Вызов НЕ выполнен. Скажи человеку, что запись не удалась, и предложи повторить позже.'
        : kind === 'sheets_write'
          ? 'Не удалось проверить подтверждение записи в Google Таблицы. Вызов НЕ выполнен. Скажи человеку, что запись не удалась, и предложи повторить позже.'
          : 'Не удалось проверить подтверждение платного запуска. Вызов НЕ выполнен. Скажи человеку, что запуск не удался, и предложи повторить позже.',
  };
};
