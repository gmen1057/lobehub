import { ARCKEP_USER_MCP_PREFIX } from '@lobechat/builtin-tools';
import { DEFAULT_AGENT_CHAT_CONFIG, DEFAULT_AGENT_CONFIG, INBOX_SESSION_ID } from '@lobechat/const';
import { LayersEnum } from '@lobechat/types';
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { AgentModel } from '@/database/models/agent';
import { SessionModel } from '@/database/models/session';
import { UserModel } from '@/database/models/user';
import {
  UserMemoryActivityModel,
  UserMemoryContextModel,
  UserMemoryExperienceModel,
  UserMemoryModel,
  UserMemoryPreferenceModel,
} from '@/database/models/userMemory';
import {
  estimateMemoryRuleTokens,
  MAX_MEMORY_RULES,
  MAX_MEMORY_RULES_TOKENS,
  normalizeMemoryRuleText,
} from '@/database/models/userMemory/preference';
import { AiInfraRepos } from '@/database/repositories/aiInfra';
import { agents, knowledgeBases, userSettings } from '@/database/schemas';
import { getServerGlobalConfig } from '@/server/globalConfig';
import { modelHasBuiltinSearch } from '@/server/modules/AgentRuntime/arckepSearch';
import {
  type ReasoningAuto,
  type ReasoningLevel,
  resolveReasoningAuto,
  resolveReasoningProfile,
} from '@/server/modules/AgentRuntime/reasoningLevels';
import {
  findModelExtendParams,
  resolveServerModelParams,
} from '@/server/modules/AgentRuntime/serverModelParams';
import { AgentService as ServerAgentService } from '@/server/services/agent';
import { findStoredBuiltin } from '@/server/services/agent/builtinProvision';
import { defaultInboxPlugins } from '@/server/services/agent/inboxPlugins';
import { withMemoryBillingRun } from '@/server/services/memory/userMemory/arckepAttemptReceipt';
import {
  runAutoExtract,
  runDailyDigest,
} from '@/server/services/memory/userMemory/arckepAutoExtract';
import { isWorkspaceEnabled } from '@/server/services/projectWorkspace';
import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';
import { resolveArckepUserId } from '@/server/services/toolExecution/serverRuntimes/arckepStudio';
import { UserMcpGatewayError } from '@/server/services/userMcp/gateway';
import type { InstallationRequest } from '@/server/services/userMcp/installation';
import { installation, saveDraft } from '@/server/services/userMcp/installation';
import type { ProviderConfig } from '@/types/user/settings';

import { BaseController } from '../common/base.controller';
import { mcpWrite } from '../middleware/mcpWrite';
import type { UserMcpCreateInput, UserMcpKind } from '../services/plugin.service';
import { PluginService, summarizeConnector } from '../services/plugin.service';

/**
 * arckep: маршруты REST, которых не хватает студийному экрану
 * (план lobechat-engine-studio-chat, Phase 2, D5 — только добавления).
 */
/**
 * Ступени рассуждений для поля ввода студии и что на деле значит «Авто» у модели: тот же расчёт, что у
 * серверного вызова (`reasoningLevels.ts`), с настройками помощника по умолчанию.
 */
const reasoningInfo = async (
  model: string,
  provider: string,
): Promise<{ reasoningAuto: ReasoningAuto | null; reasoningLevels: readonly ReasoningLevel[] }> => {
  const profile = resolveReasoningProfile(
    model,
    provider,
    await findModelExtendParams(model, provider),
  );
  const callParams = await resolveServerModelParams(
    { chatConfig: DEFAULT_AGENT_CHAT_CONFIG, params: {} },
    model,
    provider,
  );
  return {
    reasoningAuto: resolveReasoningAuto(model, provider, callParams) ?? null,
    reasoningLevels: profile?.levels ?? [],
  };
};

/**
 * Память аккаунта из `userSettings.memory`: `enabled` не задано — включена (так читает execAgent);
 * `autoExtract` (автосбор фактов из переписок) не задано — выключен: человек включает его сам.
 */
const memorySettingsOf = (memory: unknown): { autoExtract: boolean; enabled: boolean } => {
  const value = (memory ?? {}) as { autoExtract?: boolean; enabled?: boolean };
  return { autoExtract: value.autoExtract === true, enabled: value.enabled !== false };
};

const CONNECTOR_PREFIX = 'mcp-arckep-';

/**
 * Совпадает ли `agent.plugins` по составу с до-E2 умолчанием `DEFAULT_AGENT_CONFIG.plugins`
 * (`['lobe-user-memory', 'lobe-artifacts', 'arckep-sites']`, 0 `mcp-arckep-*`).
 */
const isPreE2DefaultInboxPlugins = (plugins: unknown): plugins is string[] => {
  if (!Array.isArray(plugins)) return false;
  const legacy = DEFAULT_AGENT_CONFIG.plugins ?? [];
  if (legacy.length === 0 || plugins.length !== legacy.length) return false;
  if (plugins.some((id) => typeof id !== 'string' || id.startsWith(CONNECTOR_PREFIX))) {
    return false;
  }
  const legacySet = new Set(legacy);
  const currentSet = new Set(plugins);
  if (currentSet.size !== legacySet.size) return false;
  for (const id of legacySet) {
    if (!currentSet.has(id)) return false;
  }
  return true;
};

export class ArckepController extends BaseController {
  /**
   * GET /api/v1/agents/inbox
   * Помощник по умолчанию («Arckep Помощник»). Список /agents его не отдаёт (virtual),
   * а для нового пользователя его ещё нет — создаём так же, как это делает веб-интерфейс.
   */
  async getInboxAgent(c: Context): Promise<Response> {
    return mcpWrite(
      c,
      () => this.provisionInbox(c),
      async () => {
        // No first read can create a session, attach defaults or set the marker
        // while writes are closed. Already provisioned inboxes remain usable.
        const db = await this.getDatabase();
        const userId = this.getUserId(c)!;
        const existing = await new SessionModel(db, userId).findByIdOrSlug(INBOX_SESSION_ID);
        const agent = existing && (await findStoredBuiltin(db, userId, INBOX_SESSION_ID));
        if (agent && agent.plugins != null) {
          if (!isPreE2DefaultInboxPlugins(agent.plugins))
            return this.success(c, agent, 'inbox agent');
          const settings = await new UserModel(db, userId).getUserSettings();
          if (
            (settings?.tool as Record<string, unknown> | undefined)?.inboxMcpProvisioned === true
          ) {
            return this.success(c, agent, 'inbox agent');
          }
        }
        return this.error(c, new TransitionClosed().message, 503);
      },
    );
  }

  private async provisionInbox(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;

      // Provision catalog manifests before checking/creating inbox: a failed installation can be retried
      // without creating a half-provisioned inbox, and existing users also receive missing catalog rows.
      await new PluginService(db, userId).ensureCatalogInstalled();

      const sessionModel = new SessionModel(db, userId);
      const existing = await sessionModel.findByIdOrSlug(INBOX_SESSION_ID);
      if (!existing) {
        await new ServerAgentService(db, userId).createInbox();
      }

      const agentModel = new AgentModel(db, userId);
      const agent = await agentModel.getBuiltinAgent(INBOX_SESSION_ID);
      if (!agent) return this.error(c, 'Inbox agent not found', 404);

      if (agent.plugins != null && !isPreE2DefaultInboxPlugins(agent.plugins)) {
        return this.success(c, agent, 'inbox agent');
      }

      // A sibling GET or PATCH /plugins may have completed since getBuiltinAgent.
      // Serialize first-time provisioning, including the marker, and recheck the owner's inbox.
      const inbox = await db.transaction(async (tx) => {
        const lockSettings = () =>
          tx
            .select({ tool: userSettings.tool })
            .from(userSettings)
            .where(eq(userSettings.id, userId))
            .for('update');
        let [settings] = await lockSettings();
        if (!settings) {
          await tx.insert(userSettings).values({ id: userId }).onConflictDoNothing();
          [settings] = await lockSettings();
        }

        const [current] = await tx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.id, agent.id),
              eq(agents.userId, userId),
              eq(agents.slug, INBOX_SESSION_ID),
            ),
          )
          .for('update');
        if (!current || (current.plugins != null && !isPreE2DefaultInboxPlugins(current.plugins))) {
          return current;
        }

        const prevTool =
          settings.tool && typeof settings.tool === 'object' && !Array.isArray(settings.tool)
            ? (settings.tool as Record<string, unknown>)
            : {};
        if (current.plugins != null && prevTool.inboxMcpProvisioned === true) return current;

        const uninstalledSet = new Set(
          Array.isArray(prevTool.uninstalledConnectors) ? prevTool.uninstalledConnectors : [],
        );
        const plugins = [...new Set([...(current.plugins ?? []), ...defaultInboxPlugins()])].filter(
          (id) => !id.startsWith(ARCKEP_USER_MCP_PREFIX) && !uninstalledSet.has(id),
        );
        await new AgentModel(tx, userId).update(current.id, { plugins });
        await new UserModel(tx, userId).updateSetting({
          tool: { ...prevTool, inboxMcpProvisioned: true },
        });
        return { ...current, plugins };
      });

      if (!inbox) return this.error(c, 'Inbox agent not found', 404);
      return this.success(c, inbox, 'inbox agent');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  // ---------------------------------------------------------------- подключения (E2)

  /** Подключения по умолчанию для нового помощника «Arckep Помощник» (ARCKEP_DEFAULT_INBOX_PLUGINS). */
  static defaultInboxPlugins(): string[] {
    return defaultInboxPlugins();
  }

  /** GET /api/v1/plugins — установленные подключения пользователя. */
  async listPlugins(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const pluginService = new PluginService(db, userId);
      await releaseTransition.optional(
        'mcp-rights',
        () => pluginService.ensureCatalogInstalled(),
        async () => [],
      );
      const plugins = await pluginService.listInstalled();
      return this.success(c, { plugins, total: plugins.length }, 'installed plugins');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** GET /api/v1/plugins/catalog — доступные коннекторы с отметкой, установлен ли. */
  async pluginCatalog(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const pluginService = new PluginService(db, userId);
      await releaseTransition.optional(
        'mcp-rights',
        () => pluginService.ensureCatalogInstalled(),
        async () => [],
      );
      const plugins = await pluginService.catalog();
      return this.success(c, { plugins, total: plugins.length }, 'plugin catalog');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** POST /api/v1/plugins/:identifier/install */
  async installPlugin(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const { identifier } = this.getParams<{ identifier: string }>(c);
      const plugin = await new PluginService(db, userId).install(identifier);
      if (!plugin) return this.error(c, 'Plugin not found in catalog', 404);
      return this.success(c, plugin, 'plugin installed');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/plugins/:identifier/internal-settings — сырые настройки подключения для бэкенда студии
   * (проверка соединения и миграция в `enc:v1:`). Строго служебный вход `arckep-service`.
   */
  async getPluginInternalSettings(c: Context): Promise<Response> {
    try {
      if (this.getAuthType(c) !== 'arckep-service') {
        return this.error(c, 'Только служебный вход студии', 403);
      }
      const { identifier } = this.getParams<{ identifier: string }>(c);
      if (identifier.startsWith(ARCKEP_USER_MCP_PREFIX)) {
        return this.error(
          c,
          'У своих подключений нет настроек: удалите подключение и добавьте заново',
          400,
        );
      }
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const data = await new PluginService(db, userId).getInternalSettings(identifier);
      if (!data) {
        return this.error(
          c,
          'У своих подключений нет настроек: удалите подключение и добавьте заново',
          400,
        );
      }
      return this.success(c, data, 'plugin internal settings');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * POST /api/v1/plugins/user-mcp — своё подключение человека (arckep, 19.10.2026, этап 3, п. 3.В).
   * Только служебный вход студии: бэкенд выдал идентификатор и зашифровал настройки, движок зовёт шлюз
   * (до 2 минут), собирает manifest и пишет строку. Ошибка шлюза уходит с его русским текстом и статусом,
   * строка не пишется. Шифротекст `sealed` в ответ не попадает.
   */
  async createUserMcp(c: Context): Promise<Response> {
    try {
      if (this.getAuthType(c) !== 'arckep-service') {
        return this.error(c, 'Только служебный вход студии', 403);
      }
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const body = await this.getBody<{
        description: string;
        display: Record<string, string>;
        identifier: string;
        kind: UserMcpKind;
        sealed: string;
        title: string;
      }>(c);
      const arckepUserId = await resolveArckepUserId(db, userId);
      const connector = await new PluginService(db, userId).createUserMcp({
        ...body,
        arckepUserId,
      });
      return this.success(c, connector, 'user mcp created');
    } catch (error) {
      if (error instanceof UserMcpGatewayError) return this.error(c, error.message, error.status);
      return this.handleError(c, error);
    }
  }

  async userMcpInstallation(c: Context, mode: 'draft' | 'install' | 'status'): Promise<Response> {
    c.header('Cache-Control', 'no-store');
    const userId = this.getUserId(c);
    if (!userId || this.getAuthType(c) !== 'arckep-service') {
      return this.error(c, 'Только служебный вход студии', 403);
    }
    try {
      const db = await this.getDatabase();
      const arckepUserId = await resolveArckepUserId(db, userId);
      if (mode === 'draft') {
        const input = await this.getBody<Omit<UserMcpCreateInput, 'arckepUserId'>>(c);
        const row = await saveDraft(db, userId, input);
        return this.success(c, summarizeConnector(row, true), 'user mcp draft');
      }
      const { identifier } = this.getParams<{ identifier: string }>(c);
      const request = mode === 'install' ? await this.getBody<InstallationRequest>(c) : undefined;
      const state = await installation(db, userId, arckepUserId, identifier, request);
      return this.success(c, state, 'user mcp installation');
    } catch (error) {
      if (error instanceof UserMcpGatewayError) return this.error(c, error.message, error.status);
      // Database errors may include bound JSON values. Never echo or log them here.
      return this.error(c, 'Не удалось получить состояние подключения', 500);
    }
  }

  /** POST /api/v1/plugins/user-mcp/:identifier/refresh — перечитать список инструментов своего подключения. */
  async refreshUserMcp(c: Context): Promise<Response> {
    try {
      if (this.getAuthType(c) !== 'arckep-service') {
        return this.error(c, 'Только служебный вход студии', 403);
      }
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const { identifier } = this.getParams<{ identifier: string }>(c);
      const arckepUserId = await resolveArckepUserId(db, userId);
      const connector = await new PluginService(db, userId).refreshUserMcp(
        identifier,
        arckepUserId,
      );
      if (!connector) return this.error(c, 'Plugin not installed', 404);
      return this.success(c, connector, 'user mcp refreshed');
    } catch (error) {
      if (error instanceof UserMcpGatewayError) return this.error(c, error.message, error.status);
      return this.handleError(c, error);
    }
  }

  /** PATCH /api/v1/plugins/:identifier — настройки подключения. */
  async updatePluginSettings(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const { identifier } = this.getParams<{ identifier: string }>(c);
      // У своих подключений настроек нет: ключи зашифрованы целиком (sealed) — поменять = удалить и добавить.
      if (identifier.startsWith(ARCKEP_USER_MCP_PREFIX)) {
        return this.error(
          c,
          'У своих подключений нет настроек: удалите подключение и добавьте заново',
          400,
        );
      }
      const { settings } = await this.getBody<{ settings: Record<string, unknown> }>(c);
      const plugin = await new PluginService(db, userId).updateSettings(identifier, settings);
      if (!plugin) return this.error(c, 'Plugin not installed', 404);
      return this.success(c, plugin, 'plugin settings updated');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** DELETE /api/v1/plugins/:identifier */
  async uninstallPlugin(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const { identifier } = this.getParams<{ identifier: string }>(c);
      const removed = await new PluginService(db, userId).uninstall(identifier);
      if (!removed) return this.error(c, 'Plugin not installed', 404);
      return this.success(c, { identifier }, 'plugin removed');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/models/runtime
   * Включённые чат-модели движка: встроенный банк моделей + списки из окружения
   * (*_MODEL_LIST) + правки пользователя. Таблица ai_models сама по себе пуста,
   * поэтому обычный /models для студии бесполезен.
   */
  async getRuntimeModels(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;

      const { aiProvider } = await getServerGlobalConfig();
      const repos = new AiInfraRepos(db, userId, aiProvider as Record<string, ProviderConfig>);
      const models = await repos.getEnabledModels(true);

      const chatModels = await Promise.all(
        models
          .filter((item) => item.type === 'chat')
          .map(async (item) => ({
            abilities: item.abilities || {},
            contextWindowTokens: item.contextWindowTokens ?? null,
            displayName: item.displayName || item.id,
            id: item.id,
            // arckep (19.10): есть ли у модели встроенный поиск; нет — чат даёт ей платный «Поиск Arckep».
            nativeSearch: await modelHasBuiltinSearch(item.id, item.providerId),
            providerId: item.providerId,
            ...(item.providerId === 'google' && item.id === 'gemini-helium'
              ? { serviceTiers: true, urlContext: true }
              : {}),
            ...(item.abilities?.reasoning
              ? await reasoningInfo(item.id, item.providerId)
              : { reasoningAuto: null, reasoningLevels: [] }),
          })),
      );

      return this.success(c, { models: chatModels, total: chatModels.length }, 'runtime models');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  private handleRuleError(c: Context, error: unknown): Response {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (code === 'RULE_NOT_FOUND') {
      return this.error(c, code, 404);
    }
    if (
      code === 'RULE_LENGTH_INVALID' ||
      code === 'RULE_DUPLICATE' ||
      code === 'RULE_COUNT_LIMIT' ||
      code === 'RULE_TOKEN_LIMIT'
    ) {
      return this.error(c, code, 400);
    }
    return this.handleError(c, error);
  }

  /**
   * GET /api/v1/memories — память пользователя (все слои или один), постранично.
   * При выборке слоя preference исключаем закреплённые правила (type = 'rule').
   */
  async getMemories(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const query = this.getQuery<{
        layer?: LayersEnum;
        page?: number;
        pageSize?: number;
        q?: string;
      }>(c);

      if ((query.layer ?? LayersEnum.Context) === LayersEnum.Preference) {
        const preferenceModel = new UserMemoryPreferenceModel(db, userId);
        const result = await preferenceModel.queryPreferencesExcludingRules({
          order: 'desc',
          page: query.page ?? 1,
          pageSize: query.pageSize ?? 50,
          q: query.q,
        });
        return this.success(c, result, 'memories');
      }

      const memoryModel = new UserMemoryModel(db, userId);
      const result = await memoryModel.queryMemories({
        layer: query.layer,
        order: 'desc',
        page: query.page ?? 1,
        pageSize: query.pageSize ?? 50,
        q: query.q,
      });

      return this.success(c, result, 'memories');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/memories/rules — закреплённые правила («Мои правила»).
   */
  async getMemoryRules(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const rows = await new UserMemoryPreferenceModel(db, userId).queryRules();
      let usedTokens = 0;
      const items = rows.map((row) => {
        const text = normalizeMemoryRuleText(row.conclusionDirectives ?? '');
        const tokens = estimateMemoryRuleTokens(text);
        usedTokens += tokens;
        return {
          createdAt:
            row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
          id: row.id,
          text,
          tokens,
          updatedAt:
            row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
        };
      });

      return this.success(
        c,
        {
          items,
          maxRules: MAX_MEMORY_RULES,
          maxTokens: MAX_MEMORY_RULES_TOKENS,
          total: items.length,
          usedTokens,
        },
        'memory rules',
      );
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * POST /api/v1/memories/rules — добавить закреплённое правило.
   */
  async createMemoryRule(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const { text } = await this.getBody<{ text: string }>(c);
      const data = await new UserMemoryPreferenceModel(db, userId).createRule(text);
      return this.success(c, data, 'memory rule created');
    } catch (error) {
      return this.handleRuleError(c, error);
    }
  }

  /**
   * PATCH /api/v1/memories/rules/:id — обновить текст закреплённого правила.
   */
  async updateMemoryRule(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const id = c.req.param('id');
      if (!id) return this.error(c, 'Rule id is required', 400);
      const { text } = await this.getBody<{ text: string }>(c);
      const data = await new UserMemoryPreferenceModel(db, userId).updateRule(id, text);
      return this.success(c, data, 'memory rule updated');
    } catch (error) {
      return this.handleRuleError(c, error);
    }
  }

  /**
   * DELETE /api/v1/memories/rules/:id — удалить закреплённое правило.
   */
  async deleteMemoryRule(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const id = c.req.param('id');
      if (!id) return this.error(c, 'Rule id is required', 400);
      await new UserMemoryPreferenceModel(db, userId).deleteRule(id);
      return this.success(c, { id }, 'memory rule deleted');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/memories/settings — память между чатами для всего аккаунта (F7, 19.10).
   * Это `userSettings.memory.enabled` движка: его читает execAgent, когда у помощника нет своего правила;
   * не задано — включена.
   */
  async getMemorySettings(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const settings = await new UserModel(db, this.getUserId(c)!).getUserSettings();
      return this.success(c, memorySettingsOf(settings?.memory), 'memory settings');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * PATCH /api/v1/memories/settings — включить или выключить память для аккаунта и автосбор фактов из
   * переписок (`autoExtract`, 20.10.2026); можно прислать одно поле. Остальные поля `memory` (effort) не трогаются.
   */
  async updateMemorySettings(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const { autoExtract, enabled } = await this.getBody<{
        autoExtract?: boolean;
        enabled?: boolean;
      }>(c);
      const userModel = new UserModel(db, this.getUserId(c)!);
      const settings = await userModel.getUserSettings();
      const current = (settings?.memory as Record<string, unknown> | null | undefined) ?? {};
      const next = {
        ...current,
        ...(enabled !== undefined && { enabled }),
        ...(autoExtract !== undefined && { autoExtract }),
      };
      await userModel.updateSetting({ memory: next });
      return this.success(c, memorySettingsOf(next), 'memory settings updated');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * POST /api/v1/memories/extract — автосбор фактов из затихших переписок человека (20.10.2026). Только служебный
   * вход студии: её цикл зовёт ручку на каждого, у кого включено «Запоминать автоматически» — с 20.10 раз в сутки
   * `mode=digest` (все новые переписки + вся память одним разбором), прежний почасовой режим — `mode=topics`. Память
   * выключена или автосбор не включён — ничего не делаем. Модели и ключ — `MEMORY_USER_MEMORY_*`; токены в ответе (`usage`) студия списывает с человека.
   */
  async extractMemories(c: Context): Promise<Response> {
    try {
      if (this.getAuthType(c) !== 'arckep-service') {
        return this.error(c, 'Только служебный вход студии', 403);
      }
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const body = await this.getBody<{
        billingOperationId?: string;
        days?: number;
        excludeTopicIds?: string[];
        idleMinutes?: number;
        limit?: number;
        mode?: 'digest' | 'topics';
        studioUserId?: number;
      }>(c);
      if (body.billingOperationId && body.studioUserId !== this.getAuthData(c)?.studioUserId) {
        return this.error(c, 'Digest billing owner mismatch', 403);
      }
      const settings = await new UserModel(db, userId).getUserSettings();
      const memory = memorySettingsOf(settings?.memory);
      if (!memory.enabled || !memory.autoExtract) {
        return this.success(c, { skipped: 'disabled', topics: 0 }, 'auto extraction is off');
      }

      if (body.mode === 'digest') {
        const extract = () =>
          runDailyDigest(db, userId, {
            contextLimit: Number(process.env.MEMORY_USER_MEMORY_DIGEST_CONTEXT_LIMIT) || 60_000,
            days: body.days ?? 30,
            ...(body.excludeTopicIds !== undefined && { excludeTopicIds: body.excludeTopicIds }),
            idleMinutes: body.idleMinutes ?? 60,
            maxMemories: Number(process.env.MEMORY_USER_MEMORY_DIGEST_MAX_MEMORIES) || 300,
            maxTopics: body.limit ?? 50,
          });
        const digest =
          body.billingOperationId && body.studioUserId
            ? await withMemoryBillingRun(
                { billingOperationId: body.billingOperationId, userId: body.studioUserId },
                extract,
              )
            : await extract();
        return this.success(c, digest, 'memories extracted (daily digest)');
      }

      const result = await runAutoExtract(db, userId, {
        days: body.days ?? 30,
        ...(body.excludeTopicIds !== undefined && { excludeTopicIds: body.excludeTopicIds }),
        idleMinutes: body.idleMinutes ?? 30,
        limit: body.limit ?? 3,
      });
      return this.success(c, result, 'memories extracted');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * DELETE /api/v1/memories/:id?layer= — удалить одну запись памяти своего пользователя.
   * Слой обязателен: записи разных слоёв лежат в разных таблицах (как в tRPC userMemory.delete*).
   */
  async deleteMemory(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const id = c.req.param('id');
      if (!id) return this.error(c, 'Memory id is required', 400);
      const { layer } = this.getQuery<{ layer: LayersEnum }>(c);

      switch (layer) {
        case LayersEnum.Activity: {
          await new UserMemoryActivityModel(db, userId).delete(id);
          break;
        }
        case LayersEnum.Context: {
          await new UserMemoryContextModel(db, userId).delete(id);
          break;
        }
        case LayersEnum.Experience: {
          await new UserMemoryExperienceModel(db, userId).delete(id);
          break;
        }
        case LayersEnum.Identity: {
          await new UserMemoryModel(db, userId).removeIdentityEntry(id);
          break;
        }
        case LayersEnum.Preference: {
          await new UserMemoryPreferenceModel(db, userId).delete(id);
          break;
        }
        default: {
          return this.error(c, 'Unknown memory layer', 400);
        }
      }

      return this.success(c, { id, layer }, 'memory deleted');
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/agents/:id/knowledge-bases — базы знаний, привязанные к помощнику.
   */
  async getAgentKnowledgeBases(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const agentId = c.req.param('id');
      if (!agentId) return this.error(c, 'Agent id is required', 400);
      const knowledge = await new AgentModel(db, userId).getAgentAssignedKnowledge(agentId);
      const filteredKnowledgeBases = isWorkspaceEnabled()
        ? knowledge.knowledgeBases.filter((kb) => kb?.type !== 'project_workspace')
        : knowledge.knowledgeBases;
      return this.success(
        c,
        { ...knowledge, knowledgeBases: filteredKnowledgeBases },
        'agent knowledge',
      );
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * POST /api/v1/agents/:id/knowledge-bases { knowledgeBaseId, enabled? } — привязать базу знаний.
   * Помощник и база должны принадлежать пользователю (проверяется по userId в запросах модели).
   */
  async linkAgentKnowledgeBase(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const agentId = c.req.param('id');
      if (!agentId) return this.error(c, 'Agent id is required', 400);
      const body = await c.req.json<{ enabled?: boolean; knowledgeBaseId?: string }>();
      const knowledgeBaseId = body?.knowledgeBaseId;
      if (!knowledgeBaseId) return this.error(c, 'knowledgeBaseId is required', 400);

      const agentModel = new AgentModel(db, userId);
      const [agent] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.userId, userId)))
        .limit(1);
      if (!agent) return this.error(c, 'Agent not found', 404);
      const [kb] = await db
        .select({ id: knowledgeBases.id, type: knowledgeBases.type })
        .from(knowledgeBases)
        .where(and(eq(knowledgeBases.id, knowledgeBaseId), eq(knowledgeBases.userId, userId)))
        .limit(1);
      if (!kb) return this.error(c, 'Knowledge base not found', 404);
      if (isWorkspaceEnabled() && kb.type === 'project_workspace') {
        return this.error(
          c,
          'Managed project workspace knowledge base cannot be linked manually',
          409,
        );
      }

      await agentModel.deleteAgentKnowledgeBase(agentId, knowledgeBaseId);
      await agentModel.createAgentKnowledgeBase(agentId, knowledgeBaseId, body?.enabled ?? true);
      return this.success(
        c,
        { agentId, enabled: body?.enabled ?? true, knowledgeBaseId },
        'linked',
      );
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * DELETE /api/v1/agents/:id/knowledge-bases/:kbId — отвязать базу знаний.
   */
  async unlinkAgentKnowledgeBase(c: Context): Promise<Response> {
    try {
      const db = await this.getDatabase();
      const userId = this.getUserId(c)!;
      const agentId = c.req.param('id');
      const knowledgeBaseId = c.req.param('kbId');
      if (!agentId || !knowledgeBaseId) {
        return this.error(c, 'agentId and kbId are required', 400);
      }
      const [kb] = await db
        .select({ id: knowledgeBases.id, type: knowledgeBases.type })
        .from(knowledgeBases)
        .where(and(eq(knowledgeBases.id, knowledgeBaseId), eq(knowledgeBases.userId, userId)))
        .limit(1);
      if (isWorkspaceEnabled() && kb?.type === 'project_workspace') {
        return this.error(
          c,
          'Managed project workspace knowledge base cannot be unlinked manually',
          409,
        );
      }
      await new AgentModel(db, userId).deleteAgentKnowledgeBase(agentId, knowledgeBaseId);
      return this.success(c, { agentId, knowledgeBaseId }, 'unlinked');
    } catch (error) {
      return this.handleError(c, error);
    }
  }
}
