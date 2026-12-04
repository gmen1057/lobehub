import { createHash } from 'node:crypto';

import {
  ARCKEP_CONFIRM_MARKER,
  isArckepPageOpeningTool,
  isArckepUserMcpId,
} from '@lobechat/builtin-tools';
import { and, eq, sql } from 'drizzle-orm';

import { messagePlugins, messages, topics } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';

/**
 * arckep (19.10.2026, этап 3 «свои инструменты», п. 3.Д): метка темы «в ней работает чужой инструмент» и
 * подтверждение человеком платных запусков студии в такой теме. Всё хранится в `topics.metadata`:
 *
 *   arckepUntrusted:     { since, identifier }
 *   arckepConfirmations: { [id]: { id, tool, identifier, argsHash, status, createdAt, decidedAt? } }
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

export const ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE =
  'В чате с защитой данных запись во внешние репозитории отключена, чтобы маскированные данные не попали в коммит или задачу. Вызов НЕ выполнен. Подготовь текст изменений в ответе, чтобы человек скопировал его вручную, или предложи отключить защиту данных в новом чате.';

export type ConfirmationStatus = 'approved' | 'consumed' | 'pending' | 'rejected';

export interface TopicConfirmation {
  argsHash: string;
  createdAt: string;
  decidedAt?: string;
  id: string;
  identifier: string;
  status: ConfirmationStatus;
  tool: string;
}

interface TopicMetadataShape {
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
 * В теме работает чужой инструмент? Два источника: метка в metadata темы и история темы — вызов `umcp-*` или шаг
 * `activateTools`, подключивший такой инструмент (`pluginState.activatedTools`). История страхует от потери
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
  return Boolean(used);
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
 * Заодно убираются записи старше суток.
 */
export const swapConfirmation = async (
  db: LobeChatDatabase,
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
  const rows = await db
    .update(topics)
    .set({
      metadata: sql`jsonb_set(jsonb_set(${baseMetadata()}, '{arckepConfirmations}', ${pruned}, true), ARRAY['arckepConfirmations', ${id}::text], ${nextJson}::jsonb, true)`,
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

export type ConfirmationDecision =
  | { ok: true; status: 'approved' | 'rejected' }
  | { message: string; ok: false; status: 404 | 409 | 410 };

/**
 * Решение человека по запросу (REST `POST /api/v1/arckep/topics/:topicId/confirmations/:id`). Проверку
 * владельца темы делает вызывающий; здесь все запросы всё равно ограничены `user_id` темы. Повторное то же
 * решение — не ошибка (двойной щелчок), другое решение по уже решённому — 409.
 */
export const decideConfirmation = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  id: string,
  action: 'approve' | 'reject',
): Promise<ConfirmationDecision> => {
  const wanted = action === 'approve' ? 'approved' : 'rejected';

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
    if (entry.status !== 'pending') {
      if (entry.status === wanted) return { ok: true, status: wanted };
      return { message: 'По этому запросу уже принято решение', ok: false, status: 409 };
    }
    const next: TopicConfirmation = {
      ...entry,
      decidedAt: new Date().toISOString(),
      status: wanted,
    };
    if (await swapConfirmation(db, userId, topicId, id, entry, next)) {
      return { ok: true, status: wanted };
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

const firstOf = (args: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const found = scalar(args[key]);
    if (found) return { key, value: found };
  }
  return undefined;
};

/**
 * Человеческое описание вызова для карточки подтверждения: инструмент и главное из аргументов (промпт,
 * модель, длительность), до 300 знаков. Аргументы пишет модель — текст идёт на экран человеку как есть, без
 * переводов строк; разметка не нужна, это строка.
 */
export const summarizeToolCall = (tool: string, rawArguments: unknown): string => {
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

  const used = new Set<string>();
  const parts: string[] = [tool];
  const take = (keys: string[], format: (value: string) => string) => {
    const found = firstOf(args, keys);
    if (!found) return;
    used.add(found.key);
    parts.push(format(found.value));
  };
  take(['prompt', 'text', 'input', 'query', 'message', 'description'], (value) => `«${value}»`);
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

export type PageCallDescription = { ok: false; reason: string } | { ok: true; summary: string };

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
  const record = args as Record<string, unknown>;
  const key = pageArgumentKey(apiName);
  if (Object.keys(record).some((name) => name !== key)) {
    return { ok: false, reason: 'в параметрах есть что-то кроме адреса' };
  }

  const raw = key === 'urls' ? record.urls : [record.url];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PAGE_ADDRESS_LIMIT) {
    return { ok: false, reason: `нужно от 1 до ${PAGE_ADDRESS_LIMIT} адресов` };
  }

  const addresses: string[] = [];
  for (const item of raw) {
    let parsed: URL;
    try {
      parsed = new URL(typeof item === 'string' ? item.trim() : '');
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
  }

  const summary = `${addresses.length === 1 ? 'Открыть страницу' : 'Открыть страницы'} ${addresses.join(', ')}`;
  if (summary.length > SUMMARY_LIMIT) return { ok: false, reason: 'адрес слишком длинный' };
  return { ok: true, summary };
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

type ConfirmationKind = 'page' | 'paid' | 'repo_write';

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
) => {
  const headline =
    kind === 'repo_write'
      ? `Нужно подтверждение человека: «${entry.tool}» записывает изменения в ${repoServiceLabel(entry.identifier)}. Вызов НЕ выполнен.`
      : kind === 'page'
        ? `Нужно подтверждение человека: «${entry.tool}» открывает страницу, а в этой теме работает чужой инструмент. Вызов НЕ выполнен.`
        : `Нужно подтверждение человека: «${entry.tool}» — платный запуск, а в этой теме работает чужой инструмент. Вызов НЕ выполнен.`;
  const instruction =
    kind === 'repo_write'
      ? 'Скажи человеку одной фразой, что нужно нажать «Подтвердить», дождись его ответа («Подтверждаю запуск») и повтори вызов с теми же параметрами.'
      : 'Скажи человеку одной фразой, что нужно нажать «Подтвердить», дождись его ответа и повтори вызов с теми же параметрами.';
  return [
    headline,
    instruction,
    `${ARCKEP_CONFIRM_MARKER} ${JSON.stringify({ id: entry.id, summary, tool: entry.tool })}`,
  ].join('\n');
};

const rejectedText = (entry: TopicConfirmation, alwaysConfirmWrite: boolean) =>
  alwaysConfirmWrite
    ? `Человек отказался от записи в ${repoServiceLabel(entry.identifier)} («${entry.tool}»). Вызов НЕ выполнен. Не повторяй его с теми же параметрами, спроси человека, что делать дальше.`
    : `Человек отказался от запуска «${entry.tool}». Вызов НЕ выполнен. Не повторяй его с теми же параметрами, спроси человека, что делать дальше.`;

/**
 * Ворота подтверждения человеком:
 *  - для пишущих инструментов GitHub/GitLab (`isArckepAlwaysConfirmWriteTool`) — в ЛЮБОЙ теме (без пометки
 *    `arckepUntrusted` и с обязательной блокировкой при Data Guard);
 *  - в теме с чужим инструментом (п. 3.Д) — для платных запусков студии и вызовов, открывающих адрес
 *    (`isArckepPageOpeningTool`). Тема без метки — сразу `proceed`.
 * Иначе:
 *  1. одобренный живой запрос на тот же инструмент и те же аргументы гасится (один вызов) → `proceed`;
 *  2. ожидающий — модель снова получает просьбу подождать человека;
 *  3. отклонённый (в пределах 15 минут) — отказ;
 *  4. иначе создаётся новый ожидающий запрос.
 * Сбой базы — отказ, а не «выполнить»: без проверки вызов не пропускаем.
 */
export const gatePaidToolCall = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
  call: GateToolCall,
): Promise<GateResult> => {
  const alwaysConfirmWrite = isArckepAlwaysConfirmWriteTool(call.identifier, call.apiName);
  const opensPage = !alwaysConfirmWrite && isArckepPageOpeningTool(call.identifier, call.apiName);
  const kind: ConfirmationKind = alwaysConfirmWrite ? 'repo_write' : opensPage ? 'page' : 'paid';
  const tool = alwaysConfirmWrite ? `${call.identifier}/${call.apiName}` : call.apiName;
  const argsHash = hashToolArguments(call.arguments);
  const id = confirmationIdFor(call.identifier, tool, argsHash);

  try {
    if (alwaysConfirmWrite) {
      const metadata = await readMetadata(db, userId, topicId);
      if (!metadata) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
          content:
            'Запись в GitHub/GitLab не выполнена: тема чата не найдена или недоступна для подтверждения.',
        };
      }
      if (metadata.dataGuardProtected === true || metadata.deepseekDataGuardProtected === true) {
        return {
          action: 'blocked',
          code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
          content: ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE,
        };
      }
    } else if (!(await isTopicUntrusted(db, userId, topicId))) {
      return { action: 'proceed' };
    }

    // Открытие адреса: подтверждается только то, что можно показать человеку целиком (describePageCall).
    // Запись в репозиторий: аргументы должны читаться как JSON-объект, целевые координаты — в начале summary.
    let summary = '';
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
    } else {
      summary = summarizeToolCall(tool, call.arguments);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = await readConfirmation(db, userId, topicId, id);

      if (entry && isConfirmationLive(entry)) {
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
            content: rejectedText(entry, alwaysConfirmWrite),
          };
        }
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_REQUIRED',
          content: needConfirmationText(entry, summary, kind),
        };
      }

      const fresh: TopicConfirmation = {
        argsHash,
        createdAt: new Date().toISOString(),
        id,
        identifier: call.identifier,
        status: 'pending',
        tool,
      };
      if (await swapConfirmation(db, userId, topicId, id, entry, fresh)) {
        return {
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_REQUIRED',
          content: needConfirmationText(fresh, summary, kind),
        };
      }
    }
  } catch (error) {
    console.error('[arckep] confirmation gate failed:', error);
  }
  return {
    action: 'blocked',
    code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
    content: alwaysConfirmWrite
      ? 'Не удалось проверить подтверждение записи в репозиторий. Вызов НЕ выполнен. Скажи человеку, что запись не удалась, и предложи повторить позже.'
      : 'Не удалось проверить подтверждение платного запуска. Вызов НЕ выполнен. Скажи человеку, что запуск не удался, и предложи повторить позже.',
  };
};
