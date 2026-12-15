import { ARCKEP_USER_MCP_PREFIX, isArckepUserMcpId } from '@lobechat/builtin-tools';
import type { UserToolConfig } from '@lobechat/types';
import { and, desc, eq, like } from 'drizzle-orm';

import { PluginModel } from '@/database/models/plugin';
import { UserModel } from '@/database/models/user';
import { userInstalledPlugins } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import {
  buildUserMcpHeaders,
  buildUserMcpManifest,
  getUserMcpGatewayUrl,
  listUserMcpTools,
  UserMcpGatewayError,
} from '@/server/services/userMcp/gateway';
import {
  draftMeta,
  isolated,
  readyToolNames,
  saveListedUserMcp,
  storedMcp,
} from '@/server/services/userMcp/installation';
import { installEnabled } from '@/server/services/userMcp/installGateway';

/**
 * arckep (план chat-next-redesign, E2): подключения (MCP-коннекторы `mcp-arckep-*`) по REST.
 *
 * Раньше подключения ставились только SQL-скриптами (`/opt/mcp-connectors/scripts`) всем
 * пользователям разом, а новый пользователь оставался без них. Каталог — свежая запись каждого
 * коннектора среди всех пользователей (их и обновляют те же скрипты); установка копирует
 * manifest и customParams себе, настройки (ключи, адреса) у каждого свои.
 */

export const ARCKEP_CONNECTOR_PREFIX = 'mcp-arckep-';

/**
 * Белые списки настроек коннекторов (UX-7D): наружу уходят только несекретные поля из `PUBLIC_SETTING_KEYS`,
 * а секреты из `SECRET_SETTING_KEYS` никогда не возвращаются и сохраняются при частичном PATCH.
 */
export const PUBLIC_SETTING_KEYS = new Set([
  'X-MCP-Host',
  'X-MCP-Port',
  'X-MCP-Database',
  'X-MCP-User',
  'write_confirm',
]);
export const SECRET_SETTING_KEYS = new Set(['X-MCP-Password']);

const SINGLE_SECRET_CONNECTOR_IDS = new Set(['mcp-arckep-figma', 'mcp-arckep-github']);

export interface ConnectorSummary {
  description: string;
  identifier: string;
  installed: boolean;
  /** Несекретные сохранённые настройки текущего пользователя (только `PUBLIC_SETTING_KEYS`) */
  publicSettings: Record<string, string | number>;
  /** Сохранён ли секрет (`X-MCP-Password` — открытый или `enc:v1:...`), само значение наружу не отдаётся */
  secretFilled: boolean;
  /** Пользователь что-то сохранил в настройках (ключ, адрес) — для коннекторов, которым это нужно */
  settingsFilled: boolean;
  title: string;
  tools: string[];
  type: string;
  /**
   * arckep (19.10.2026, этап 3): только у своих подключений `umcp-*` — вид и то, что показать человеку (хост
   * ссылки, ключ сервера каталога, `owner/repo`). Шифротекст настроек (`sealed`) наружу не отдаётся никогда.
   */
  userMcp?: { display: Record<string, string>; kind: string };
}

export const USER_MCP_KINDS = ['remote', 'catalog', 'github'] as const;
export type UserMcpKind = (typeof USER_MCP_KINDS)[number];

export interface UserMcpCreateInput {
  /** Номер человека в студии (по нему шлюз считает деньги и квоты) */
  arckepUserId: number;
  description: string;
  display: Record<string, string>;
  identifier: string;
  kind: UserMcpKind;
  /** Шифротекст `enc:v1:…` настроек: расшифровывает только шлюз */
  sealed: string;
  title: string;
}

/** `display` и `kind` из customParams.arckepUserMcp — только строки; ничего другого (и `sealed`) не берётся. */
const pickUserMcp = (customParams: unknown): ConnectorSummary['userMcp'] | undefined => {
  const stored = (customParams as { arckepUserMcp?: { display?: unknown; kind?: unknown } } | null)
    ?.arckepUserMcp;
  if (!stored || typeof stored !== 'object') return undefined;
  const display: Record<string, string> = {};
  const key = stored.kind === 'github' ? 'repo' : stored.kind === 'catalog' ? 'server' : 'host';
  if (stored.display && typeof stored.display === 'object') {
    const value = (stored.display as Record<string, unknown>)[key];
    if (typeof value === 'string' && !value.includes('enc:v1:')) display[key] = value;
  }
  return { display, kind: typeof stored.kind === 'string' ? stored.kind : '' };
};

interface ConnectorRow {
  customParams?: unknown;
  identifier: string;
  manifest?: unknown;
  settings?: unknown;
  source?: string | null;
  type?: string | null;
}

const pickPublicSettings = (settings: Record<string, unknown>): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!PUBLIC_SETTING_KEYS.has(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      const cleaned = value.trim();
      if (cleaned.length > 0 && !cleaned.startsWith('enc:v1:')) {
        out[key] = cleaned;
      }
    }
  }
  return out;
};

const hasSecretFilled = (settings: Record<string, unknown>): boolean => {
  for (const key of SECRET_SETTING_KEYS) {
    const value = settings[key];
    if (typeof value === 'string' && value.trim().length > 0) return true;
  }
  return false;
};

export const summarizeConnector = (row: ConnectorRow, installed: boolean): ConnectorSummary => {
  const manifest = (row.manifest ?? {}) as { api?: unknown; meta?: Record<string, unknown> };
  const personal = isolated(storedMcp(row.customParams)?.kind) && isArckepUserMcpId(row.identifier);
  const meta = manifest.meta ?? (personal ? draftMeta(row.customParams) : {});
  const api = Array.isArray(manifest.api) ? manifest.api : [];
  const isUserMcp =
    isArckepUserMcpId(row.identifier) || row.identifier.startsWith(ARCKEP_USER_MCP_PREFIX);
  // Настройки читаем строго для установленного готового подключения текущего пользователя:
  // неустановленные строки каталога и `umcp-*` (у которых секреты в `sealed`) никогда не светят настройками.
  const settings =
    installed && !isUserMcp && row.settings && typeof row.settings === 'object'
      ? (row.settings as Record<string, unknown>)
      : {};
  const userMcp = isUserMcp ? pickUserMcp(row.customParams) : undefined;
  const names = personal ? readyToolNames(row.identifier, manifest) : undefined;
  return {
    description: typeof meta.description === 'string' ? meta.description : '',
    identifier: row.identifier,
    installed: installed && (!names || names.length > 0),
    publicSettings: pickPublicSettings(settings),
    secretFilled: hasSecretFilled(settings),
    settingsFilled: Object.keys(settings).length > 0,
    title: typeof meta.title === 'string' && meta.title ? meta.title : row.identifier,
    tools:
      names ??
      api
        .map((item) => (item && typeof item === 'object' ? (item as { name?: unknown }).name : ''))
        .filter((name): name is string => typeof name === 'string' && name.length > 0),
    type: row.type ?? 'customPlugin',
    ...(userMcp ? { userMcp } : {}),
  };
};

export interface PluginInternalSettings {
  identifier: string;
  installed: boolean;
  settings: Record<string, unknown>;
}

export const readUserToolConfig = (tool: unknown): UserToolConfig & Record<string, unknown> =>
  tool && typeof tool === 'object' && !Array.isArray(tool)
    ? (tool as UserToolConfig & Record<string, unknown>)
    : {};

export const readUninstalledConnectors = (tool: unknown): string[] => {
  const raw = readUserToolConfig(tool).uninstalledConnectors;
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string' && id.length > 0))];
};

export class PluginService {
  private pluginModel: PluginModel;
  private userModel: UserModel;

  constructor(
    private db: LobeChatDatabase,
    private userId: string,
  ) {
    this.pluginModel = new PluginModel(db, userId);
    this.userModel = new UserModel(db, userId);
  }

  async listInstalled(): Promise<ConnectorSummary[]> {
    const rows = await this.pluginModel.query();
    return rows
      .map((row) => summarizeConnector(row as ConnectorRow, true))
      .filter((row) => row.installed);
  }

  async catalog(): Promise<ConnectorSummary[]> {
    const [latest, installed] = await Promise.all([
      this.latestCatalogRows(),
      this.pluginModel.query(),
    ]);
    const installedById = new Map(installed.map((row) => [row.identifier, row]));
    // В каталог входят свои подключения, в том числе черновики (installed: false,
    // с `userMcp`): по этому ответу экран «Подключения» студии строит список и считает предел «10 своих».
    // Строки читаются через PluginModel человека, чужих здесь не бывает; в общем каталоге (`latestCatalogRows`)
    // их тоже нет — он собирается только по префиксу `mcp-arckep-`.
    const own = installed
      .filter((row) => isArckepUserMcpId(row.identifier))
      .map((row) => summarizeConnector({ ...(row as ConnectorRow), settings: null }, true));
    return [
      ...latest.map((row) => {
        const mineRow = installedById.get(row.identifier);
        return summarizeConnector(
          { ...row, settings: mineRow?.settings ?? null },
          Boolean(mineRow),
        );
      }),
      ...own,
    ];
  }

  async install(identifier: string): Promise<ConnectorSummary | null> {
    if (identifier.startsWith(ARCKEP_USER_MCP_PREFIX)) return null;
    const row = (await this.latestCatalogRows()).find((item) => item.identifier === identifier);
    if (!row) return null;
    const existing = await this.pluginModel.findById(identifier);
    const created = await this.pluginModel.create({
      customParams: row.customParams as never,
      identifier,
      manifest: row.manifest as never,
      settings: existing?.settings ?? {},
      source: row.source ?? 'custom',
      type: (row.type as 'plugin' | 'customPlugin') ?? 'customPlugin',
    });
    const settings = await this.userModel.getUserSettings();
    const prevTool = readUserToolConfig(settings?.tool);
    const prevUninstalled = readUninstalledConnectors(prevTool);
    if (prevUninstalled.includes(identifier)) {
      await this.userModel.updateSetting({
        tool: {
          ...prevTool,
          uninstalledConnectors: prevUninstalled.filter((id) => id !== identifier),
        },
      });
    }
    return summarizeConnector(created as ConnectorRow, true);
  }

  async getInternalSettings(identifier: string): Promise<PluginInternalSettings | null> {
    if (isArckepUserMcpId(identifier) || identifier.startsWith(ARCKEP_USER_MCP_PREFIX)) {
      return null;
    }
    const existing = await this.pluginModel.findById(identifier);
    return {
      identifier,
      installed: Boolean(existing),
      settings:
        existing?.settings &&
        typeof existing.settings === 'object' &&
        !Array.isArray(existing.settings)
          ? (existing.settings as Record<string, unknown>)
          : {},
    };
  }

  async updateSettings(
    identifier: string,
    settings: Record<string, unknown>,
  ): Promise<ConnectorSummary | null> {
    const existing = await this.pluginModel.findById(identifier);
    if (!existing) return null;
    const prevSettings =
      existing.settings &&
      typeof existing.settings === 'object' &&
      !Array.isArray(existing.settings)
        ? (existing.settings as Record<string, unknown>)
        : {};
    const singleSecretOnly = SINGLE_SECRET_CONNECTOR_IDS.has(identifier);
    const nextSettings: Record<string, unknown> = singleSecretOnly
      ? {}
      : { ...prevSettings, ...settings };

    // Explicit null on any custom key removes it from stored settings
    if (!singleSecretOnly) {
      for (const [k, v] of Object.entries(settings)) {
        if (v === null) delete nextSettings[k];
      }
    }

    // Canonicalize case-insensitive PUBLIC_SETTING_KEYS and support explicit removal via null / empty string
    for (const pubKey of PUBLIC_SETTING_KEYS) {
      const pubLower = pubKey.toLowerCase();
      let hasIncoming = false;
      let incomingVal: unknown;
      for (const [k, v] of Object.entries(settings)) {
        if (k.toLowerCase() === pubLower) {
          if (!hasIncoming || k === pubKey) incomingVal = v;
          hasIncoming = true;
          if (k !== pubKey) delete nextSettings[k];
        }
      }
      let prevVal: unknown = prevSettings[pubKey];
      for (const [k, v] of Object.entries(prevSettings)) {
        if (k !== pubKey && k.toLowerCase() === pubLower) {
          if (prevVal === undefined) prevVal = v;
          delete nextSettings[k];
        }
      }
      if (singleSecretOnly) {
        delete nextSettings[pubKey];
        continue;
      }
      if (hasIncoming) {
        const clearRequested =
          incomingVal === null ||
          (typeof incomingVal === 'string' && incomingVal.trim().length === 0);
        if (clearRequested) {
          delete nextSettings[pubKey];
        } else {
          nextSettings[pubKey] = incomingVal;
        }
      } else if (
        prevVal !== undefined &&
        prevVal !== null &&
        !(typeof prevVal === 'string' && prevVal.trim().length === 0)
      ) {
        nextSettings[pubKey] = prevVal;
      } else {
        delete nextSettings[pubKey];
      }
    }

    for (const secretKey of SECRET_SETTING_KEYS) {
      const secretLower = secretKey.toLowerCase();
      // Убираем дубликаты в другом регистре (и во входящем запросе, и в старых сохранённых настройках)
      let incoming: unknown = settings[secretKey];
      for (const [k, v] of Object.entries(settings)) {
        if (k !== secretKey && k.toLowerCase() === secretLower) {
          if (incoming === undefined) incoming = v;
          delete nextSettings[k];
        }
      }
      let prevSecret: unknown = prevSettings[secretKey];
      for (const [k, v] of Object.entries(prevSettings)) {
        if (k !== secretKey && k.toLowerCase() === secretLower) {
          if (prevSecret === undefined) prevSecret = v;
          delete nextSettings[k];
        }
      }
      // Любой нестроковый или пустой/пробельный секрет (включая false / 0 / null) считаем пустым,
      // чтобы не затереть сохранённый пароль.
      const incomingEmpty = typeof incoming !== 'string' || incoming.trim().length === 0;
      if (incomingEmpty) {
        if (typeof prevSecret === 'string' && prevSecret.trim().length > 0) {
          // Сохраняем прежний секрет нетронутым (совместимо с plaintext и с `enc:v1:...`).
          nextSettings[secretKey] = prevSecret;
        } else {
          delete nextSettings[secretKey];
        }
      } else {
        nextSettings[secretKey] = incoming;
      }
    }
    await this.pluginModel.update(identifier, { settings: nextSettings });
    return summarizeConnector({ ...(existing as ConnectorRow), settings: nextSettings }, true);
  }

  /**
   * arckep (19.10.2026, этап 3, п. 3.В): добавить своё подключение. Шлюз получает `initialize` → `tools/list`
   * с заголовками п. 3.Б (номер человека, идентификатор, шифротекст настроек); ответ (вплоть до 2 минут — шлюз
   * может поднимать песочницу) становится manifest. Ошибка шлюза — `UserMcpGatewayError` с русским текстом,
   * строка не пишется. Строка: `customParams = {mcp: {type: 'http', url}, arckepUserMcp: {kind, sealed, display}}`.
   */
  async createUserMcp(input: UserMcpCreateInput): Promise<ConnectorSummary> {
    if (isolated(input.kind) && installEnabled()) {
      throw new UserMcpGatewayError('Нужно подтверждение установки', 409);
    }
    const existing = await this.pluginModel.findById(input.identifier);
    const previous = storedMcp(existing?.customParams);
    if (
      previous?.installVersion === 3 ||
      previous?.attempts ||
      (existing && previous?.kind !== input.kind)
    ) {
      throw new UserMcpGatewayError('Состояние подключения изменилось', 409);
    }
    const tools = await listUserMcpTools({
      headers: buildUserMcpHeaders({
        arckepUserId: input.arckepUserId,
        identifier: input.identifier,
        sealed: input.sealed,
      }),
    });
    if (tools.length === 0) {
      throw new UserMcpGatewayError('Сервер не отдал ни одного подходящего инструмента', 422);
    }
    const url = getUserMcpGatewayUrl();
    const row = await saveListedUserMcp(this.db, this.userId, existing, {
      customParams: {
        arckepUserMcp: { display: input.display, kind: input.kind, sealed: input.sealed },
        mcp: { type: 'http', url },
      } as never,
      identifier: input.identifier,
      manifest: buildUserMcpManifest({
        description: input.description,
        identifier: input.identifier,
        title: input.title,
        tools,
        url,
      }) as never,
      settings: {},
      source: 'custom',
      type: 'customPlugin',
    });
    return summarizeConnector(row as ConnectorRow, true);
  }

  /** Перечитать `tools/list` своего подключения и обновить manifest; название и описание остаются. */
  async refreshUserMcp(identifier: string, arckepUserId: number): Promise<ConnectorSummary | null> {
    if (!isArckepUserMcpId(identifier)) return null;
    const existing = await this.pluginModel.findById(identifier);
    if (!existing) return null;
    const stored = storedMcp(existing.customParams);
    if (
      stored?.installVersion === 3 ||
      stored?.attempts ||
      (installEnabled() && stored?.kind !== 'remote')
    ) {
      throw new UserMcpGatewayError('Нужно подтверждение установки', 409);
    }
    const sealed = stored?.sealed;
    if (typeof sealed !== 'string' || !sealed.startsWith('enc:v1:')) {
      throw new UserMcpGatewayError('Подключение повреждено: удалите его и добавьте заново', 409);
    }
    const tools = await listUserMcpTools({
      // refresh: шлюз держит tools/list в кэше 10 минут и без заголовка вернул бы старый список
      headers: buildUserMcpHeaders({ arckepUserId, identifier, refresh: true, sealed }),
    });
    if (tools.length === 0) {
      throw new UserMcpGatewayError('Сервер не отдал ни одного подходящего инструмента', 422);
    }
    const meta = (
      (existing.manifest ?? {}) as { meta?: { description?: unknown; title?: unknown } }
    ).meta;
    const manifest = buildUserMcpManifest({
      description: typeof meta?.description === 'string' ? meta.description : '',
      identifier,
      title: typeof meta?.title === 'string' && meta.title ? meta.title : identifier,
      tools,
    });
    await this.pluginModel.update(identifier, { manifest: manifest as never });
    return summarizeConnector({ ...(existing as ConnectorRow), manifest }, true);
  }

  async uninstall(identifier: string): Promise<boolean> {
    const existing = await this.pluginModel.findById(identifier);
    if (!existing) return false;
    await this.pluginModel.delete(identifier);
    if (identifier.startsWith(ARCKEP_CONNECTOR_PREFIX) && !isArckepUserMcpId(identifier)) {
      const settings = await this.userModel.getUserSettings();
      const prevTool = readUserToolConfig(settings?.tool);
      const prevUninstalled = readUninstalledConnectors(prevTool);
      if (!prevUninstalled.includes(identifier)) {
        await this.userModel.updateSetting({
          tool: {
            ...prevTool,
            uninstalledConnectors: [...prevUninstalled, identifier],
          },
        });
      }
    }
    return true;
  }

  /**
   * Идемпотентно доустанавливает дефолтные коннекторы `mcp-arckep-*` из каталога:
   * - fast-path: 0 записей в БД, если всё нужное уже установлено;
   * - `ON CONFLICT DO NOTHING` вместо `PluginModel.create` (`onConflictDoUpdate`), чтобы гонки никогда
   *   не затирали `settings` (включая `enc:v1:` и открытый текст);
   * - не переустанавливает коннекторы из `userSettings.tool.uninstalledConnectors` и не трогает `umcp-*`.
   */
  async ensureCatalogInstalled(): Promise<string[]> {
    const [catalogRows, installedIds, settings] = await Promise.all([
      this.latestCatalogRows(),
      this.installedConnectorIds(),
      this.userModel.getUserSettings(),
    ]);
    const installedSet = new Set(installedIds);
    const uninstalledSet = new Set(readUninstalledConnectors(settings?.tool));
    const missingRows = catalogRows.filter(
      (row) => !installedSet.has(row.identifier) && !uninstalledSet.has(row.identifier),
    );
    if (missingRows.length === 0) return [];

    await this.db
      .insert(userInstalledPlugins)
      .values(
        missingRows.map((row) => ({
          customParams: row.customParams as never,
          identifier: row.identifier,
          manifest: row.manifest as never,
          settings: {},
          source: row.source ?? 'custom',
          type: (row.type as 'plugin' | 'customPlugin') ?? 'customPlugin',
          userId: this.userId,
        })),
      )
      .onConflictDoNothing({
        target: [userInstalledPlugins.identifier, userInstalledPlugins.userId],
      });

    return missingRows.map((row) => row.identifier);
  }

  /** Новому пользователю — весь каталог (делегирует в идемпотентный `ensureCatalogInstalled`). */
  async installCatalog(): Promise<string[]> {
    return this.ensureCatalogInstalled();
  }

  /** Установленные у `this.userId` идентификаторы коннекторов `mcp-arckep-%` (без `umcp-*`). */
  async installedConnectorIds(): Promise<string[]> {
    const rows = await this.db
      .select({ identifier: userInstalledPlugins.identifier })
      .from(userInstalledPlugins)
      .where(
        and(
          eq(userInstalledPlugins.userId, this.userId),
          like(userInstalledPlugins.identifier, `${ARCKEP_CONNECTOR_PREFIX}%`),
        ),
      );
    return rows.map((row) => row.identifier);
  }

  /** Свежая запись каждого коннектора среди всех пользователей — каталог. */
  async latestCatalogRows(): Promise<ConnectorRow[]> {
    return this.db
      .selectDistinctOn([userInstalledPlugins.identifier], {
        customParams: userInstalledPlugins.customParams,
        identifier: userInstalledPlugins.identifier,
        manifest: userInstalledPlugins.manifest,
        source: userInstalledPlugins.source,
        type: userInstalledPlugins.type,
      })
      .from(userInstalledPlugins)
      .where(like(userInstalledPlugins.identifier, `${ARCKEP_CONNECTOR_PREFIX}%`))
      .orderBy(userInstalledPlugins.identifier, desc(userInstalledPlugins.updatedAt));
  }
}
