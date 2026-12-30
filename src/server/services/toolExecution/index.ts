import {
  ARCKEP_E2B_CONNECTOR_ID,
  ARCKEP_STUDIO_CONNECTOR_PREFIX,
  isArckepPageOpeningTool,
  isArckepPaidStudioTool,
  isArckepUserMcpId,
} from '@lobechat/builtin-tools';
import type { ChatToolPayload } from '@lobechat/types';
import { safeParseJSON } from '@lobechat/utils';
import debug from 'debug';

import { PluginModel } from '@/database/models/plugin';
import { TopicModel } from '@/database/models/topic';
import type { CloudMCPParams, ToolCallContent } from '@/libs/mcp';
import { FileService } from '@/server/services/file';
import {
  contentBlocksToString,
  processContentBlocks,
  replaceMediaBlocksWithText,
} from '@/server/services/mcp/contentProcessor';
import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';
import {
  appendSandboxBridgeTrailer,
  appendTrailerAfterTruncation,
  prepareSandboxBridgeSession,
  runWithSandboxBridgeScope,
  stripAndCommitMcpBlocks,
} from '@/server/services/sandboxWorkspace/bridge';
import { isTransitionGateway } from '@/server/services/transitionGateway';
import {
  DEFAULT_TOOL_RESULT_MAX_LENGTH,
  truncateToolResult,
} from '@/server/utils/truncateToolResult';

import { DiscoverService } from '../discover';
import { MCPService } from '../mcp';
import { buildUserMcpHeaders, getUserMcpGatewayUrl } from '../userMcp/gateway';
import { isolated, markInstanceLost, readyToolNames, storedMcp } from '../userMcp/installation';
import {
  callInstalledTool,
  installEnabled,
  UserMcpInstanceLost,
  UserMcpOutcomeUnknown,
} from '../userMcp/installGateway';
import { getUserMcpCatalog, userMcpTools } from '../userMcp/toolCatalog';
import type { BuiltinToolsExecutor } from './builtin';
import { classifyToolError } from './errorClassification';
import {
  assertMcpConnectionAllowed,
  getOperationMcpManifest,
  getStudioMcpUrl,
  isInternalConnectorUrl,
} from './mcpPolicy';
import { userOwnsTopic } from './topicOwnership';
import {
  ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID,
  ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE,
  ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE,
  gatePaidToolCall,
  getTopicDataGuardStatus,
  type GoogleSheetsConfirmMode,
  isArckepAlwaysConfirmWriteTool,
  isArckepGoogleSheetsWriteTool,
  isGoogleSheetsDestructiveCall,
  markTopicUntrusted,
  normalizeGoogleSheetsConfirmMode,
} from './topicTrust';
import type {
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutionResultResponse,
} from './types';

const log = debug('lobe-server:tool-execution-service');

/** Заголовки шлюза и MCP студии для темы: их выставляет только сервер. */
const TOPIC_HEADERS = new Set(['x-arckep-topic', 'x-arckep-topic-id', 'x-mcp-topic-id']);

// Куда ходят подключения студии mcp-arckep-studio-* (F6): публичный MCP Arckep на этой же машине (служба
// image-studio-public-mcp). Адрес задаёт сервер, не манифест подключения: `getStudioMcpUrl()` (./mcpPolicy,
// ARCKEP_STUDIO_MCP_URL) — он же в белом списке адресов `mcp-arckep-*`.

/** Заголовки безопасности песочницы E2B (интернет и Data Guard): выставляет только сервер. */
const SANDBOX_SECURITY_HEADERS = new Set(['x-arckep-allow-internet', 'x-arckep-data-guard']);

interface ToolExecutionServiceDeps {
  builtinToolsExecutor: BuiltinToolsExecutor;
  mcpService: MCPService;
}

const normalizeExecutionError = (error: unknown, fallbackMessage: string) => {
  const normalized = classifyToolError(error || fallbackMessage);
  const message = fallbackMessage || normalized.message;

  if (error && typeof error === 'object') {
    if (error instanceof Error) {
      return {
        code: normalized.code,
        kind: normalized.kind,
        message: error.message || message,
        name: error.name,
      };
    }

    const plainError = error as Record<string, unknown>;

    return {
      ...plainError,
      code: (plainError.code as string | undefined) || normalized.code,
      kind: normalized.kind,
      message: (plainError.message as string | undefined) || message,
    };
  }

  if (typeof error === 'string') {
    return { code: normalized.code, kind: normalized.kind, message: error };
  }

  return { code: normalized.code, kind: normalized.kind, message };
};

export class ToolExecutionService {
  private builtinToolsExecutor: BuiltinToolsExecutor;
  private mcpService: MCPService;

  constructor({ mcpService, builtinToolsExecutor }: ToolExecutionServiceDeps) {
    this.builtinToolsExecutor = builtinToolsExecutor;
    this.mcpService = mcpService;
  }

  async executeTool(
    payload: ChatToolPayload,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResultResponse> {
    const { identifier } = payload;
    const manifest = context.toolManifestMap?.[identifier] as
      { mcpParams?: { url?: string } } | undefined;
    if (
      String(payload.type) === 'mcp' &&
      (isArckepUserMcpId(identifier) ||
        identifier === ARCKEP_E2B_CONNECTOR_ID ||
        isTransitionGateway(manifest?.mcpParams?.url))
    ) {
      const result = await releaseTransition.optional(
        'sandbox-start',
        () => this.executeAdmitted(payload, context),
        async () => {
          const error = new TransitionClosed();
          return {
            content: error.message,
            error: normalizeExecutionError(error, error.message),
            executionTime: 0,
            success: false,
          };
        },
      );
      // Recovered steps can fail before claim, before we can observe the prior UUID.
      // A new model id must not bypass that uncertainty. Only installed tools use this guard.
      if (!result.success && isArckepUserMcpId(identifier)) {
        context.blockedMcpTools?.add(identifier + '/' + payload.apiName);
      }
      return result;
    }
    return this.executeAdmitted(payload, context);
  }

  private async executeAdmitted(
    payload: ChatToolPayload,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResultResponse> {
    const { identifier, apiName, type } = payload;

    log('Executing tool: %s:%s (type: %s)', identifier, apiName, type);

    const startTime = Date.now();
    try {
      // arckep (19.10.2026, этап 3, п. 3.Д): платные запуски студии в теме с чужим инструментом ждут человека.
      const blocked = await this.gatePaidCall(payload, context);
      if (blocked) {
        return {
          ...blocked,
          error: normalizeExecutionError(blocked.error, blocked.content),
          executionTime: Date.now() - startTime,
        };
      }

      const typeStr = type as string;
      const bridgeScopeContext = {
        agentId: context.agentId,
        dataGuardProtected: context.dataGuardProtected,
        messageId: context.messageId ?? context.parentMessageId,
        parentMessageId: context.parentMessageId,
        serverDB: context.serverDB,
        topicId: context.topicId,
        userId: context.userId,
        workspaceDataGuardReady: context.workspaceDataGuardReady,
      };
      const { result: data, trailer: sandboxBridgeTrailer } = await runWithSandboxBridgeScope(
        bridgeScopeContext,
        async () => {
          if (typeStr === 'mcp') {
            return this.executeMCPTool(payload, context);
          }
          return this.builtinToolsExecutor.execute(payload, context);
        },
      );

      const executionTime = Date.now() - startTime;

      // Truncate result content to prevent context overflow
      // Use agent-specific config if provided, otherwise use default
      // Source readers already return bounded pages with exact cursors. Cutting a page
      // again would silently skip source characters on the next read.
      const truncatedBody =
        identifier === 'arckep-text-file' ||
        identifier === 'arckep-workspace' ||
        (identifier === 'lobe-knowledge-base' && apiName === 'readKnowledge') ||
        (identifier === 'lobe-topic-reference' && apiName === 'getTopicContext') ||
        (identifier === 'lobe-agent-documents' &&
          (apiName === 'readDocument' || apiName === 'readDocumentByFilename'))
          ? data.content
          : truncateToolResult(data.content, context.toolResultMaxLength);

      // Log if content was truncated
      if (truncatedBody !== data.content) {
        const maxLength = context.toolResultMaxLength ?? DEFAULT_TOOL_RESULT_MAX_LENGTH;
        log(
          'Tool result truncated for %s:%s - original: %d chars, truncated: %d chars (limit: %d)',
          identifier,
          apiName,
          data.content.length,
          truncatedBody.length,
          maxLength,
        );
      }

      const finalContent = appendTrailerAfterTruncation(truncatedBody, sandboxBridgeTrailer);

      if (!data.success) {
        return {
          ...data,
          content: finalContent,
          error: normalizeExecutionError(data.error, data.content),
          executionTime,
        };
      }

      return {
        ...data,
        content: finalContent,
        executionTime,
      };

      // Handle MCP and other types (default, standalone, markdown, mcp)
    } catch (error) {
      const executionTime = Date.now() - startTime;
      log('Error executing tool %s:%s: %O', identifier, apiName, error);
      const errorMessage = (error as Error).message;

      return {
        content: truncateToolResult(errorMessage),
        error: normalizeExecutionError(error, errorMessage),
        executionTime,
        success: false,
      };
    }
  }

  /**
   * arckep (19.10.2026, этап 3 «свои инструменты», п. 3.Д; 03.12.2026 — запись в GitHub/GitLab;
   * 14.12.2026 — запись в Google Таблицы с режимом `write_confirm`):
   *  - пишущие инструменты `mcp-arckep-github` / `mcp-arckep-gitlab` (`isArckepAlwaysConfirmWriteTool`)
   *    всегда ждут подтверждения в основном чате (`ARCKEP_CONFIRM`) и fail-closed блокируются без `ARCKEP_CONFIRM`
   *    в фоновых задачах (`cron`), ботах (`bot`), субагентах (`threadId`), без контекста темы/БД и при Data Guard;
   *  - пишущие инструменты `mcp-arckep-google-sheets` (`isArckepGoogleSheetsWriteTool`) всегда блокируются при
   *    Data Guard (независимо от режима), а подтверждение зависит от `settings.write_confirm` пользователя
   *    (`'always'` по умолчанию / `'destructive'` / `'never'`);
   *  - в теме с чужим инструментом (`umcp-*`, метка темы) платные запуски студии и вызовы, открывающие
   *    страницу по адресу (`web_fetch`, чтение страниц, импорт навыка по ссылке), также ждут подтверждения.
   * Повтор того же вызова после «Подтвердить» гасит одобрение и выполняется (см. ./topicTrust).
   */
  private async gatePaidCall(
    payload: ChatToolPayload,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult | undefined> {
    const { identifier, apiName } = payload;
    const alwaysConfirmWrite = isArckepAlwaysConfirmWriteTool(identifier, apiName);
    const sheetsWrite = !alwaysConfirmWrite && isArckepGoogleSheetsWriteTool(identifier, apiName);
    const paidOrPage =
      !alwaysConfirmWrite &&
      !sheetsWrite &&
      (isArckepPaidStudioTool(identifier, apiName) || isArckepPageOpeningTool(identifier, apiName));
    if (!alwaysConfirmWrite && !sheetsWrite && !paidOrPage) {
      return undefined;
    }

    if (alwaysConfirmWrite) {
      const normalizedTrigger = context.trigger?.trim().toLowerCase();
      if (
        Boolean(context.threadId?.trim()) ||
        normalizedTrigger === 'cron' ||
        normalizedTrigger === 'bot'
      ) {
        log(
          'Repo write tool %s:%s blocked in non-interactive context (threadId=%s, trigger=%s)',
          identifier,
          apiName,
          context.threadId ?? '-',
          context.trigger ?? '-',
        );
        return {
          content:
            'Запись в GitHub/GitLab недоступна в фоновых задачах, ботах и подзадачах — выполните действие в основном чате с подтверждением. Вызов НЕ выполнен. Подготовь черновик изменений текстом, чтобы человек мог выполнить его в основном чате.',
          error: {
            code: 'ARCKEP_WRITE_REQUIRES_DIRECT_CHAT',
            message: 'Запись в GitHub/GitLab недоступна в фоновых задачах, ботах и подзадачах',
          },
          success: false,
        };
      }

      if (context.dataGuardProtected) {
        log('Repo write tool %s:%s blocked by Data Guard (context flag)', identifier, apiName);
        return {
          content: ARCKEP_REPO_WRITE_DATA_GUARD_MESSAGE,
          error: {
            code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
            message: 'В чате с защитой данных запись во внешние репозитории отключена',
          },
          success: false,
        };
      }

      if (!context.serverDB || !context.userId || !context.topicId) {
        log(
          'Repo write tool %s:%s blocked: missing context (db=%s, user=%s, topic=%s)',
          identifier,
          apiName,
          Boolean(context.serverDB),
          Boolean(context.userId),
          Boolean(context.topicId),
        );
        return {
          content:
            'Запись в GitHub/GitLab не выполнена: подтверждение сейчас недоступно вне активного чата. Выполните действие в основном чате.',
          error: {
            code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
            message: 'Подтверждение записи сейчас недоступно',
          },
          success: false,
        };
      }
    } else if (sheetsWrite) {
      // 1. Data Guard ВСЕГДА блокирует любую запись в Google Таблицы, даже при write_confirm='never'.
      if (context.dataGuardProtected === true) {
        log(
          'Google Sheets write tool %s:%s blocked by Data Guard (context flag)',
          identifier,
          apiName,
        );
        return {
          content: ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE,
          error: {
            code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
            message: 'В чате с защитой данных запись в Google Таблицы отключена',
          },
          success: false,
        };
      }

      // 2. Режим подтверждения пользователя (fail-closed -> 'always').
      let confirmMode: GoogleSheetsConfirmMode = 'always';
      if (context.serverDB && context.userId) {
        try {
          const plugin = await new PluginModel(context.serverDB, context.userId).findById(
            ARCKEP_GOOGLE_SHEETS_CONNECTOR_ID,
          );
          confirmMode = normalizeGoogleSheetsConfirmMode(
            (plugin?.settings as Record<string, unknown> | undefined)?.write_confirm,
          );
        } catch (error) {
          log('Google Sheets write_confirm lookup failed, fail-closed to always: %O', error);
          confirmMode = 'always';
        }
      }

      // 3. Требуется ли подтверждение для этого вызова?
      const needsConfirm =
        confirmMode === 'never'
          ? false
          : confirmMode === 'destructive'
            ? isGoogleSheetsDestructiveCall(apiName, payload.arguments)
            : true;

      // 4. Подтверждение не требуется — всё равно fail-closed сверяем Data Guard по topics.metadata в БД.
      if (!needsConfirm) {
        if (!context.serverDB || !context.userId || !context.topicId) {
          log(
            'Google Sheets write tool %s:%s blocked (mode=%s): missing context for Data Guard check (db=%s, user=%s, topic=%s)',
            identifier,
            apiName,
            confirmMode,
            Boolean(context.serverDB),
            Boolean(context.userId),
            Boolean(context.topicId),
          );
          return {
            content:
              'Запись в Google Таблицы не выполнена: не удалось проверить режим защиты данных вне активного чата. Выполните действие в своём чате.',
            error: {
              code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
              message: 'Проверка защиты данных сейчас недоступна',
            },
            success: false,
          };
        }
        try {
          const dgStatus = await getTopicDataGuardStatus(
            context.serverDB,
            context.userId,
            context.topicId,
          );
          if (dgStatus === 'protected') {
            log(
              'Google Sheets write tool %s:%s blocked by Data Guard (topics.metadata, mode=%s)',
              identifier,
              apiName,
              confirmMode,
            );
            return {
              content: ARCKEP_SHEETS_WRITE_DATA_GUARD_MESSAGE,
              error: {
                code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
                message: 'В чате с защитой данных запись в Google Таблицы отключена',
              },
              success: false,
            };
          }
          if (dgStatus === 'missing') {
            log(
              'Google Sheets write tool %s:%s blocked (mode=%s): topic missing or not owned',
              identifier,
              apiName,
              confirmMode,
            );
            return {
              content:
                'Запись в Google Таблицы не выполнена: тема чата не найдена или недоступна для проверки защиты данных.',
              error: {
                code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
                message: 'Проверка защиты данных сейчас недоступна',
              },
              success: false,
            };
          }
        } catch (error) {
          log('Google Sheets Data Guard metadata check failed, fail-closed: %O', error);
          return {
            content:
              'Не удалось проверить режим защиты данных чата перед записью в Google Таблицы. Вызов НЕ выполнен. Повторите попытку позже.',
            error: {
              code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
              message: 'Проверка защиты данных сейчас недоступна',
            },
            success: false,
          };
        }
        return undefined;
      }

      // 5. Подтверждение требуется: неинтерактивные контексты блокируются fail-closed без ARCKEP_CONFIRM и записи в БД.
      const normalizedTrigger = context.trigger?.trim().toLowerCase();
      if (
        Boolean(context.threadId?.trim()) ||
        normalizedTrigger === 'cron' ||
        normalizedTrigger === 'bot'
      ) {
        log(
          'Google Sheets write tool %s:%s blocked in non-interactive context (threadId=%s, trigger=%s, mode=%s)',
          identifier,
          apiName,
          context.threadId ?? '-',
          context.trigger ?? '-',
          confirmMode,
        );
        return {
          content:
            'Запись в Google Таблицы требует подтверждения и недоступна в фоновых задачах, ботах и подзадачах. Выполните действие в основном чате или измените режим подтверждения в «Подключения → Google Таблицы». Вызов НЕ выполнен.',
          error: {
            code: 'ARCKEP_WRITE_REQUIRES_DIRECT_CHAT',
            message:
              'Запись в Google Таблицы требует подтверждения и недоступна в фоновых задачах, ботах и подзадачах',
          },
          success: false,
        };
      }

      if (!context.serverDB || !context.userId || !context.topicId) {
        log(
          'Google Sheets write tool %s:%s blocked: missing context (db=%s, user=%s, topic=%s)',
          identifier,
          apiName,
          Boolean(context.serverDB),
          Boolean(context.userId),
          Boolean(context.topicId),
        );
        return {
          content:
            'Запись в Google Таблицы не выполнена: подтверждение сейчас недоступно вне активного чата. Выполните действие в основном чате.',
          error: {
            code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
            message: 'Подтверждение записи сейчас недоступно',
          },
          success: false,
        };
      }
    } else if (!context.serverDB || !context.userId || !context.topicId) {
      return undefined;
    }

    const gate = await gatePaidToolCall(context.serverDB, context.userId, context.topicId, {
      apiName,
      arguments: payload.arguments,
      identifier,
    });
    if (gate.action === 'proceed') return undefined;

    log('Gated tool %s:%s held: %s', identifier, apiName, gate.code);
    // Короткий текст без служебных слов («timeout», «network»…): ошибка не должна попасть под повтор
    // инструмента (errorClassification); полный текст для модели — в content.
    const isWriteGate = alwaysConfirmWrite || sheetsWrite;
    const message =
      gate.code === 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD'
        ? sheetsWrite
          ? 'В чате с защитой данных запись в Google Таблицы отключена'
          : 'В чате с защитой данных запись во внешние репозитории отключена'
        : gate.code === 'ARCKEP_CONFIRMATION_REJECTED'
          ? isWriteGate
            ? 'Человек отказался от записи'
            : 'Человек отказался от запуска'
          : gate.code === 'ARCKEP_CONFIRMATION_REQUIRED'
            ? 'Нужно подтверждение человека'
            : gate.code === 'ARCKEP_CONFIRMATION_UNSUPPORTED'
              ? 'Этот вызов нельзя подтвердить'
              : isWriteGate
                ? 'Подтверждение записи сейчас недоступно'
                : 'Подтверждение сейчас недоступно';
    return { content: gate.content, error: { code: gate.code, message }, success: false };
  }

  /**
   * arckep (план chat-next-redesign, F5, 18.10.2026). Браузерный путь (src/services/mcp.ts) подмешивает
   * данные доступа подключения (settings: X-MCP-Host, пароль и т. д.) в заголовки http-подключения или
   * окружение stdio, а серверный брал только manifest.mcpParams — из нового чата PostgreSQL, MySQL,
   * ClickHouse, amoCRM и Bitrix24 отвечали «не указан хост». Шлюз коннекторов узнаёт человека по
   * X-Arckep-User (как в браузерной песочнице, routers/tools/market.ts): квоты Wordstat и E2B — по людям.
   * Значения настроек в журнал не пишутся. Для stdio-подключений настройки не подмешиваются (это было бы
   * окружение подпроцесса на сервере), для http — только заголовки X-* без управляющих символов.
   */
  private async withUserConnectionParams(
    identifier: string,
    mcpParams: any,
    context: ToolExecutionContext,
    apiName?: string,
  ): Promise<any> {
    // arckep (19.10.2026, этап 3): свои подключения людей `umcp-*` — до всех прочих проверок и без возврата
    // манифеста: ни адрес, ни заголовки из строки базы не используются ни при каких условиях.
    if (isArckepUserMcpId(identifier))
      return this.userMcpConnectionParams(identifier, context, apiName);
    if (!context.serverDB || !context.userId) return mcpParams;
    // Только сетевые подключения: для stdio настройки человека стали бы окружением подпроцесса на
    // сервере (LD_PRELOAD, NODE_OPTIONS, PATH…) — этого не делаем, у студии все подключения по http.
    if (mcpParams?.type !== 'http' && mcpParams?.type !== 'sse') return mcpParams;
    // Подключения студии mcp-arckep-studio-* (план chat-next-redesign, F6; решение владельца 18.10.2026 —
    // без ключей у людей): доверенный путь к MCP Arckep. Вместо ключа человека — служебный токен студии
    // (ARCKEP_INTERNAL_TOKEN, иначе LOBECHAT_BACKEND_KEY = INTERNAL_API_KEY студии) и номер человека;
    // API работает от его имени по скрытому ключу «Чат Arckep». Настройки такого подключения не читаются:
    // человеку в нём нечего заполнять, а чужие заголовки в доверенный запрос не нужны.
    const trusted = identifier.startsWith(ARCKEP_STUDIO_CONNECTOR_PREFIX);
    const settings: Record<string, string> = {};
    let arckepUserId: number | null = null;
    try {
      if (!trusted) {
        const plugin = await new PluginModel(context.serverDB, context.userId).findById(identifier);
        const raw = (plugin?.settings ?? {}) as Record<string, unknown>;
        for (const [key, value] of Object.entries(raw)) {
          // Заголовки шлюза X-MCP-*: имя — только латиница, цифры, дефис и подчёркивание; значение — одна
          // строка без управляющих символов; служебные заголовки транспорта не переопределяются.
          if (!/^X-[\w-]{1,60}$/i.test(key)) continue;
          if (['x-arckep-user', 'x-mcp-user-id'].includes(key.toLowerCase())) continue;
          // Номер темы (песочница E2B) задаёт только сервер, см. ниже.
          if (TOPIC_HEADERS.has(key.toLowerCase())) continue;
          if (SANDBOX_SECURITY_HEADERS.has(key.toLowerCase())) continue;
          if (value === undefined || value === null || value === '') continue;
          const text = String(value)
            .replaceAll(/[\r\n\0]/g, '')
            .slice(0, 8192);
          if (text) settings[key] = text;
        }
      }
      try {
        const { resolveArckepUserId } = await import('./serverRuntimes/arckepStudio');
        arckepUserId = await resolveArckepUserId(context.serverDB, context.userId);
      } catch {
        arckepUserId = null; // аккаунт не из студии — шлюз получит запрос без номера человека
      }
    } catch (error) {
      log('MCP connection settings lookup failed for %s: %O', identifier, error);
      if (!trusted) return mcpParams;
    }
    if (trusted) {
      const token = process.env.ARCKEP_INTERNAL_TOKEN || process.env.LOBECHAT_BACKEND_KEY;
      // Ошибка уходит модели текстом (executeMCPTool), а не в API без доступа: там был бы голый 401.
      if (!token) throw new Error('Подключение студии не настроено: нет служебного токена');
      if (!arckepUserId)
        throw new Error('Подключение студии доступно только аккаунтам студии Arckep');
      log('MCP connection %s: trusted, arckep user %s', identifier, arckepUserId);
      // Адрес и заголовки — только серверные: манифест (в том числе свой плагин человека с таким же
      // префиксом) не решает, куда уйдёт служебный токен. Номер человека тоже выведен сервером, так что
      // чужой манифест с этим префиксом даёт ровно то же, что подключение из каталога.
      const trustedHeaders: Record<string, string> = {
        'Authorization': `Bearer ${token}`,
        'X-Arckep-User': String(arckepUserId),
      };
      const cleanTopicId =
        typeof context.topicId === 'string'
          ? context.topicId
              .replaceAll(/[\r\n\0]/g, '')
              .trim()
              .slice(0, 128)
          : '';
      if (cleanTopicId && (await userOwnsTopic(context.serverDB, context.userId, cleanTopicId))) {
        trustedHeaders['X-Arckep-Topic-Id'] = cleanTopicId;
      }
      return {
        disableStandaloneSse: true,
        headers: trustedHeaders,
        type: 'http',
        url: getStudioMcpUrl(),
      };
    }
    log(
      'MCP connection %s: %d setting(s), arckep user %s',
      identifier,
      Object.keys(settings).length,
      arckepUserId ?? '-',
    );
    // arckep (19.10.2026, этап 3, п. 3.Е): номер человека — только на шлюз и MCP студии. Сторонний адрес (вне
    // безголового режима такие подключения ещё бывают) его не получает: по номеру шлюз считает деньги и квоты.
    // Заголовки номера из манифеста и настроек (любой регистр) отбрасываются: номер задаёт только сервер.
    const headers: Record<string, string> = { ...mcpParams.headers, ...settings };
    for (const key of Object.keys(headers)) {
      if (['x-arckep-user', 'x-mcp-user-id'].includes(key.toLowerCase())) delete headers[key];
    }
    if (arckepUserId && isInternalConnectorUrl(mcpParams.url)) {
      headers['X-Arckep-User'] = String(arckepUserId);
    }
    // arckep (19.10.2026): песочница E2B ключуется номером темы (шлюз: заголовок темы сильнее session_id из
    // аргументов модели — защита от чужой сессии). Номер даёт сервер из контекста операции, и только этому
    // подключению: execute_code из MCP и команды навыков (skillSandbox) одной темы попадают в одну песочницу.
    // Заголовки темы из манифеста и настроек человека отбрасываются у всех подключений.
    for (const key of Object.keys(headers)) {
      if (TOPIC_HEADERS.has(key.toLowerCase())) delete headers[key];
      if (SANDBOX_SECURITY_HEADERS.has(key.toLowerCase())) delete headers[key];
    }
    // Песочница E2B: тема отдаётся шлюзу только вместе с номером человека в студии и только если тема его
    // (номер приходит от клиента, шлюз ему доверяет: заголовок сильнее session_id из аргументов модели).
    // Нет своей темы или человека — вызов отклоняется: откат на session_id, который называет модель, дал бы
    // выбрать чужую песочницу. Ошибка уходит модели текстом (executeMCPTool).
    if (identifier === ARCKEP_E2B_CONNECTOR_ID) {
      let ownedTopic: { id?: string; metadata?: unknown } | undefined;
      if (context.topicId) {
        try {
          ownedTopic = await new TopicModel(context.serverDB, context.userId).findById(
            context.topicId,
          );
        } catch {
          ownedTopic = undefined;
        }
      }
      if (!context.topicId || !arckepUserId || !ownedTopic) {
        throw new Error('Песочница доступна только в своём чате аккаунта студии Arckep.');
      }
      const topicMeta = (ownedTopic.metadata ?? undefined) as Record<string, unknown> | undefined;
      const effectiveDataGuard = Boolean(
        context.dataGuardProtected || topicMeta?.dataGuardProtected === true,
      );
      headers['X-Arckep-Topic'] = context.topicId;
      headers['X-Arckep-Allow-Internet'] =
        !effectiveDataGuard && context.sandboxAllowInternet ? '1' : '0';
      if (effectiveDataGuard) {
        headers['X-Arckep-Data-Guard'] = '1';
      }
    }

    return { ...mcpParams, headers };
  }

  /**
   * arckep (19.10.2026, этап 3 «свои инструменты», п. 3.Б): параметры вызова своего подключения `umcp-*`.
   * Адрес — USER_MCP_GATEWAY_URL из окружения; `sealed` (шифротекст настроек) — из строки ЭТОГО человека
   * (`PluginModel` ограничен userId), расшифровывает его только шлюз; `settings` не читаются. Номер человека
   * в студии выводит сервер из учётной записи. Тема нужна своя (как у песочницы E2B): по ней шлюз и метка
   * «чужой инструмент» (п. 3.Д) — тема помечается здесь, до самого вызова, чтобы платные запуски студии с этого
   * момента ждали подтверждения. Любая ошибка — текст модели (executeMCPTool), вызов на шлюз не уходит.
   */
  private async userMcpConnectionParams(
    identifier: string,
    context: ToolExecutionContext,
    apiName?: string,
  ) {
    if (!context.serverDB || !context.userId) {
      throw new Error('Свой инструмент доступен только в аккаунте студии Arckep.');
    }
    let arckepUserId: number;
    try {
      const { resolveArckepUserId } = await import('./serverRuntimes/arckepStudio');
      arckepUserId = await resolveArckepUserId(context.serverDB, context.userId);
    } catch {
      throw new Error('Свой инструмент доступен только аккаунтам студии Arckep.');
    }
    if (
      !context.topicId ||
      !(await userOwnsTopic(context.serverDB, context.userId, context.topicId))
    ) {
      throw new Error('Свой инструмент работает только в своём чате аккаунта студии Arckep.');
    }

    const db = context.serverDB;
    const plugin = await new PluginModel(db, context.userId).findById(identifier).catch(() => {
      log('user MCP lookup failed for %s', identifier);
      return undefined;
    });
    const stored = storedMcp(plugin?.customParams);
    const sealed = stored?.sealed;
    if (
      !plugin ||
      typeof sealed !== 'string' ||
      !/^enc:v1:[\w-]+$/.test(sealed) ||
      sealed.length > 8000
    ) {
      throw new Error(
        'Подключение не найдено или повреждено: добавьте его заново на экране «Подключения».',
      );
    }

    // Re-read the live manifest even for resumed/scheduled operations with a stale map.
    const useV3 = installEnabled() && stored?.kind !== 'remote';
    const selected = getOperationMcpManifest(identifier, context);
    const catalog = getUserMcpCatalog(selected);
    const describe = catalog && apiName === catalog.describe;
    const current = userMcpTools(plugin.manifest);
    // Only malformed envelopes can reach execution without expansion.
    if (catalog && apiName === catalog.call)
      throw new Error(
        `Use an exact action name and a JSON object string in argumentsJson. Check ${catalog.describe} for the schema.`,
      );
    if (
      catalog ||
      useV3 ||
      stored?.installVersion === 3 ||
      stored?.attempts ||
      isolated(stored?.kind)
    ) {
      const ready = readyToolNames(identifier, plugin.manifest);
      const included = catalog
        ? apiName && catalog.names.includes(apiName)
        : selected?.api?.some((tool) => tool.name === apiName);
      const validKind = isolated(stored?.kind) || (catalog && stored?.kind === 'remote');
      if (
        !validKind ||
        (describe ? !ready.length : !apiName || !included || !ready.includes(apiName)) ||
        (!useV3 && (stored?.installVersion === 3 || stored?.attempts))
      ) {
        throw new Error('Инструмент недоступен. Проверьте установку в «Подключениях».');
      }
    }
    try {
      const marked = await markTopicUntrusted(
        context.serverDB,
        context.userId,
        context.topicId,
        identifier,
      );
      if (!marked) throw new Error('topic not marked');
    } catch (error) {
      log('user MCP: topic mark failed for %s: %O', identifier, error);
      throw new Error(
        'Не удалось отметить чат перед запуском чужого инструмента, повторите вызов.',
        {
          cause: error,
        },
      );
    }

    if (describe) {
      return {
        describeAction: (args: string) => {
          const name = safeParseJSON(args)?.name;
          const tool = catalog.names.includes(name) && current.find((item) => item.name === name);
          if (!tool) throw new Error('Unknown action. Use an exact name from the action list.');
          return JSON.stringify({
            name,
            description: tool.description,
            inputSchema: tool.parameters,
          });
        },
      };
    }
    if (useV3) {
      const input = { arckepUserId, identifier, sealed, topicId: context.topicId };
      return {
        callInstalled: async (payload: ChatToolPayload) => {
          const args = safeParseJSON(payload.arguments);
          const api = current.find((tool) => tool.name === payload.apiName);
          const required = api?.parameters?.required;
          if (
            !args ||
            typeof args !== 'object' ||
            Array.isArray(args) ||
            (Array.isArray(required) &&
              required.some((key) => typeof key === 'string' && !Object.hasOwn(args, key)))
          ) {
            throw new Error('Проверьте параметры инструмента. Действие не отправлено.');
          }
          try {
            return await callInstalledTool(input, {
              args,
              signal: context.signal,
              blockedMcpTools: context.blockedMcpTools,
              id: payload.id,
              name: payload.apiName,
              operationId: context.operationId,
              parentMessageId: context.parentMessageId,
            });
          } catch (error) {
            if (error instanceof UserMcpInstanceLost) {
              try {
                await markInstanceLost(db, plugin);
              } catch {
                throw new Error('Не удалось обновить состояние подключения.');
              }
            }
            throw error;
          }
        },
      };
    }
    log('MCP connection %s: user MCP, arckep user %s', identifier, arckepUserId);
    return {
      headers: buildUserMcpHeaders({
        arckepUserId,
        identifier,
        sealed,
        topicId: context.topicId,
      }),
      type: 'http',
      url: getUserMcpGatewayUrl(),
    };
  }

  /**
   * arckep (19.10.2026): блоки image/audio из ответа MCP-инструмента (например, `get_screenshot` у Figma —
   * `{type: 'image', data: <base64>, mimeType}`) уходят в хранилище через FileService этого пользователя,
   * как в браузерном пути (routers/tools/mcp.ts), и заменяются адресом `${APP_URL}/f/:id` (+ fileId записи).
   * Base64 не остаётся ни в тексте для модели, ни в pluginState, ни в базе. Нет пользователя или базы,
   * либо загрузка упала — блок заменяется строкой «[картинка не сохранена: причина]», инструмент не падает.
   */
  private createMediaProcessor(
    context: ToolExecutionContext,
    identifier?: string,
    effectiveDataGuard = false,
  ) {
    return async (blocks: ToolCallContent[]): Promise<ToolCallContent[]> => {
      // Текстовые ответы (подключения студии, базы данных и т. д.) хранилища не касаются.
      const needsStorage = blocks.some(
        (block) =>
          block.type === 'image' ||
          block.type === 'audio' ||
          (block.type === 'text' && block.text.includes('content_base64')),
      );
      if (!needsStorage) return blocks;

      if (!context.serverDB || !context.userId) {
        return replaceMediaBlocksWithText(blocks, 'нет пользователя или хранилища');
      }

      let fileService: FileService;
      try {
        fileService = new FileService(context.serverDB, context.userId);
      } catch (error) {
        log('FileService is not available for MCP media: %O', error);
        return replaceMediaBlocksWithText(blocks, 'хранилище файлов не настроено');
      }

      return processContentBlocks(blocks, fileService, {
        degradeOnError: true,
        fileImagesAsMedia: identifier === ARCKEP_E2B_CONNECTOR_ID && !effectiveDataGuard,
      });
    };
  }

  private async executeMCPTool(
    payload: ChatToolPayload,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult> {
    const { identifier, apiName, arguments: args } = payload;

    log('Executing MCP tool: %s:%s', identifier, apiName);

    // Get the manifest from context
    const manifest = getOperationMcpManifest(identifier, context);
    if (!manifest) {
      log('Manifest not found for MCP tool: %s', identifier);
      return {
        content: `Manifest not found for tool: ${identifier}`,
        error: {
          code: 'MANIFEST_NOT_FOUND',
          message: `Manifest not found for tool: ${identifier}`,
        },
        success: false,
      };
    }

    // Extract MCP params from manifest (stored in customParams.mcp in LobeTool)
    const mcpParams = (manifest as any).mcpParams;
    if (!mcpParams) {
      log('MCP configuration not found in manifest for: %s ', identifier);
      return {
        content: `MCP configuration not found for tool: ${identifier}, please tell user TRY TO REINSTALL THE MCP PLUGIN`,
        error: {
          code: 'MCP_CONFIG_NOT_FOUND',
          message: `MCP configuration not found for tool: ${identifier}`,
        },
        success: false,
      };
    }

    log(
      'Calling MCP service with params for: %s:%s (type: %s)',
      identifier,
      apiName,
      mcpParams.type,
    );

    // arckep (19.10.2026, этап 3, п. 3.Е): stdio выключен, адреса `mcp-arckep-*` — только из списка, прочие
    // сетевые подключения в безголовом режиме отклоняются (./mcpPolicy). Отказ — текст модели, не повтор.
    try {
      assertMcpConnectionAllowed({ identifier, mcpParams });
    } catch (error) {
      const message = (error as Error).message;
      log('MCP connection %s not allowed: %s', identifier, message);
      return {
        content: message,
        error: { code: 'MCP_CONNECTION_NOT_ALLOWED', message },
        success: false,
      };
    }

    try {
      // Check if this is a cloud MCP endpoint
      if (mcpParams.type === 'cloud') {
        return await this.executeCloudMCPTool(payload, context, mcpParams);
      }

      // For stdio/http/sse types, use standard MCP service
      const rawClientParams = await this.withUserConnectionParams(
        identifier,
        mcpParams,
        context,
        apiName,
      );
      if (isArckepUserMcpId(identifier) && rawClientParams.describeAction)
        return { content: rawClientParams.describeAction(args), success: true };
      const isE2bSandbox = identifier === ARCKEP_E2B_CONNECTOR_ID;
      let effectiveArgsStr = args;
      let clientParams = rawClientParams;
      let mediaProcessor: (blocks: ToolCallContent[]) => Promise<ToolCallContent[]>;

      if (isE2bSandbox) {
        const mcpBridgeContext = {
          agentId: context.agentId,
          dataGuardProtected: context.dataGuardProtected,
          messageId: context.messageId ?? context.parentMessageId,
          parentMessageId: context.parentMessageId,
          serverDB: context.serverDB,
          topicId: context.topicId,
          userId: context.userId,
          workspaceDataGuardReady: context.workspaceDataGuardReady,
        };
        const bridgeSession = await prepareSandboxBridgeSession({
          apiName,
          argsStr: args,
          context: mcpBridgeContext,
        });
        effectiveArgsStr = bridgeSession.argsStr;
        const effectiveDataGuard = Boolean(
          context.dataGuardProtected ||
          rawClientParams?.headers?.['X-Arckep-Data-Guard'] === '1' ||
          bridgeSession.effectiveDataGuard,
        );
        const baseMediaProcessor = this.createMediaProcessor(
          context,
          identifier,
          effectiveDataGuard,
        );

        if (rawClientParams && typeof rawClientParams === 'object') {
          clientParams = {
            ...rawClientParams,
            headers: {
              ...rawClientParams.headers,
              'X-Arckep-Allow-Internet':
                !effectiveDataGuard && context.sandboxAllowInternet ? '1' : '0',
              'X-Arckep-Data-Guard': effectiveDataGuard ? '1' : '0',
            },
          };
        }

        mediaProcessor = async (blocks: ToolCallContent[]) => {
          const { cleanedBlocks, mediaBlocks, receiptFooter } = await stripAndCommitMcpBlocks(
            blocks,
            bridgeSession,
          );
          if (receiptFooter) {
            appendSandboxBridgeTrailer(receiptFooter);
          }
          const processedBlocks = await baseMediaProcessor(cleanedBlocks);
          return mediaBlocks.length > 0 ? [...processedBlocks, ...mediaBlocks] : processedBlocks;
        };
      } else {
        mediaProcessor = this.createMediaProcessor(
          context,
          identifier,
          Boolean(context.dataGuardProtected),
        );
      }

      const result = rawClientParams.callInstalled
        ? await MCPService.processToolCallResult(
            await rawClientParams.callInstalled(payload),
            mediaProcessor,
          )
        : await this.mcpService.callTool({
            argsStr: effectiveArgsStr,
            clientParams,
            processContentBlocks: mediaProcessor,
            toolName: apiName,
          });

      log('MCP tool execution successful for: %s:%s', identifier, apiName);

      // arckep (19.10.2026): модели уходит ТЕКСТ ответа (`result.content`), а не JSON-обёртка
      // `{content, state, success}`: раньше текст повторялся дважды (content + state.content), а картинка
      // — сырым base64 — тоже дважды. Структура ответа (блоки MCP, адреса загруженных картинок) лежит в
      // `state` — это pluginState сообщения, как в браузерном пути (routers/tools/mcp.ts). Для сообщений,
      // сохранённых до правки (обёртка в content), экран студии разворачивает оба вида: studioJob.ts parseJson.
      // success остаётся true даже при isError ответа сервера — иначе сработают повторы инструмента
      // (executeToolWithRetry); текст ошибки модель получает как есть.
      if (typeof result === 'string') return { content: result, success: true };
      return {
        content: typeof result?.content === 'string' ? result.content : JSON.stringify(result),
        state: result?.state && typeof result.state === 'object' ? result.state : undefined,
        success: true,
      };
    } catch (error) {
      log('MCP tool execution failed for %s:%s: %O', identifier, apiName, error);
      return {
        content: (error as Error).message,
        error: {
          code:
            error instanceof UserMcpOutcomeUnknown ? 'MCP_OUTCOME_UNKNOWN' : 'MCP_EXECUTION_ERROR',
          message: (error as Error).message,
        },
        success: false,
      };
    }
  }

  private async executeCloudMCPTool(
    payload: ChatToolPayload,
    context: ToolExecutionContext,

    _mcpParams: CloudMCPParams,
  ): Promise<ToolExecutionResult> {
    const { identifier, apiName, arguments: args } = payload;

    log('Executing Cloud MCP tool: %s:%s via cloud gateway', identifier, apiName);

    try {
      // Create DiscoverService with user context
      const discoverService = new DiscoverService({
        userInfo: context.userId ? { userId: context.userId } : undefined,
      });

      // Parse arguments
      const apiParams = safeParseJSON(args) || {};

      // Call cloud MCP endpoint via Market API
      // Returns CloudGatewayResponse: { content: ToolCallContent[], isError?: boolean }
      const cloudResult = await discoverService.callCloudMcpEndpoint({
        apiParams,
        identifier,
        toolName: apiName,
      });

      const cloudResultBlocks = (cloudResult?.content ?? []) as ToolCallContent[];

      // arckep (19.10.2026): картинки облачных подключений тоже в хранилище, а не base64 в тексте
      // (как в market.callCloudMcpEndpoint браузерного пути; при isError блоки не трогаем).
      const cloudResultContent = cloudResult?.isError
        ? cloudResultBlocks
        : await this.createMediaProcessor(context)(cloudResultBlocks);

      // Convert content blocks to string (same as market router does)
      const content = contentBlocksToString(cloudResultContent);
      const state = { ...cloudResult, content: cloudResultContent };

      log('Cloud MCP tool execution successful for: %s:%s', identifier, apiName);

      return {
        content,
        state,
        success: !cloudResult?.isError,
      };
    } catch (error) {
      log('Cloud MCP tool execution failed for %s:%s: %O', identifier, apiName, error);
      return {
        content: (error as Error).message,
        error: {
          code: 'CLOUD_MCP_EXECUTION_ERROR',
          message: (error as Error).message,
        },
        success: false,
      };
    }
  }
}

export * from './types';
