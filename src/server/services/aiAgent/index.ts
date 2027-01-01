import type { AgentRuntimeContext, AgentState } from '@lobechat/agent-runtime';
import { BUILTIN_AGENT_SLUGS, getAgentRuntimeConfig } from '@lobechat/builtin-agents';
import { builtinSkills } from '@lobechat/builtin-skills';
import { LobeActivatorIdentifier, systemPromptHeadless } from '@lobechat/builtin-tool-activator';
import { AgentDocumentsIdentifier } from '@lobechat/builtin-tool-agent-documents';
import { ArckepLayoutIdentifier } from '@lobechat/builtin-tool-arckep-layout';
import { ArckepStudioIdentifier } from '@lobechat/builtin-tool-arckep-studio';
import { CronManifest } from '@lobechat/builtin-tool-cron';
import {
  KnowledgeBaseApiName,
  KnowledgeBaseIdentifier,
} from '@lobechat/builtin-tool-knowledge-base';
import { LocalSystemManifest } from '@lobechat/builtin-tool-local-system';
import { MessageToolIdentifier } from '@lobechat/builtin-tool-message';
import { PageAgentIdentifier } from '@lobechat/builtin-tool-page-agent';
import {
  type DeviceAttachment,
  generateSystemPrompt,
  RemoteDeviceManifest,
} from '@lobechat/builtin-tool-remote-device';
import {
  ArckepConnectorsIdentifier,
  ArckepSkillsIdentifier,
  SkillsIdentifier,
} from '@lobechat/builtin-tool-skills';
import { TopicReferenceIdentifier } from '@lobechat/builtin-tool-topic-reference';
import {
  ARCKEP_STUDIO_CONNECTOR_PREFIX,
  arckepLazyToolIds,
  buildReadOnlyProjectWorkspaceManifest,
  builtinTools,
  isArckepLazyMcpConnectorId,
  isArckepUserMcpId,
  manualModeExcludeToolIds,
  PROJECT_WORKSPACE_TOOL,
  ProjectWorkspaceManifest,
  TEXT_FILE_TOOL,
} from '@lobechat/builtin-tools';
import { LOADING_FLAT } from '@lobechat/const';
import type { LobeToolManifest, ToolSource } from '@lobechat/context-engine';
import { generateToolsFromManifest, readPromptTurn, SkillEngine } from '@lobechat/context-engine';
import type { LobeChatDatabase } from '@lobechat/database';
import { resolveTopicCacheTtlMs } from '@lobechat/model-runtime';
import { availableToolsPrompts, FILE_PREVIEW_CHARS, type LayoutInfo } from '@lobechat/prompts';
import type {
  ChatTopicBotContext,
  ExecAgentParams,
  ExecAgentResult,
  ExecGroupAgentParams,
  ExecGroupAgentResult,
  ExecSubAgentTaskParams,
  ExecSubAgentTaskResult,
  MessageAttachmentRef,
  MessagePromptTurn,
  SecurityBlacklistConfig,
  UserInterventionConfig,
} from '@lobechat/types';
import { ThreadStatus, ThreadType } from '@lobechat/types';
import { nanoid } from '@lobechat/utils';
import debug from 'debug';
import { and, eq, isNull } from 'drizzle-orm';
import mime from 'mime';

import { AgentModel } from '@/database/models/agent';
import { AgentCronJobModel } from '@/database/models/agentCronJob';
import { AgentSkillModel } from '@/database/models/agentSkill';
import { AiModelModel } from '@/database/models/aiModel';
import { FileModel } from '@/database/models/file';
import { MessageModel } from '@/database/models/message';
import { PluginModel } from '@/database/models/plugin';
import { ThreadModel } from '@/database/models/thread';
import { TopicModel } from '@/database/models/topic';
import { projectWorkspaceFiles } from '@/database/schemas';
import { filterUserSkills, shouldEnableBuiltinSkill } from '@/helpers/skillFilters';
import { isTrustedClientEnabled } from '@/libs/trusted-client';
import {
  hasReadyLinkConnector,
  resolveArckepLinkConnectors,
} from '@/server/modules/AgentRuntime/arckepLinkConnectors';
import {
  ARCKEP_WEB_SEARCH_CONNECTOR,
  buildPageReadingManifest,
  offersArckepPageReading,
  offersArckepSearchChoice,
  prefersArckepSearchOnSchedule,
  resolveArckepSearchPluginIds,
  resolveServerEnabledSearch,
} from '@/server/modules/AgentRuntime/arckepSearch';
import { resolveCompressionModelConfig } from '@/server/modules/AgentRuntime/compressionThresholds';
import { assertDeepSeekDocumentsGuardCompatible } from '@/server/modules/AgentRuntime/deepseekDocumentGuard';
import { checkOfficeFile, officeOnlyTypes } from '@/server/modules/AgentRuntime/officeOriginals';
import {
  discoverableToolIds,
  toToolDiscoveryMeta,
} from '@/server/modules/AgentRuntime/toolDiscovery';
import {
  createServerAgentToolsEngine,
  type EvalContext,
  type ServerAgentToolsContext,
} from '@/server/modules/Mecha';
import { isArckepHeadlessTools } from '@/server/modules/Mecha/AgentToolsEngine';
import { AgentService } from '@/server/services/agent';
import { AgentDocumentsService } from '@/server/services/agentDocuments';
import type { AgentRuntimeServiceOptions } from '@/server/services/agentRuntime';
import { AgentRuntimeService } from '@/server/services/agentRuntime';
import { getAbortError, isAbortError, throwIfAborted } from '@/server/services/agentRuntime/abort';
import { type AgentHook } from '@/server/services/agentRuntime/hooks/types';
import { type StepLifecycleCallbacks } from '@/server/services/agentRuntime/types';
import { isArckepChatCron } from '@/server/services/arckepCron/flags';
import { buildScheduledRunPrompt } from '@/server/services/arckepCron/prompt';
import {
  hasGraphicalWorkspaceFilesInIndexBlock,
  isLayoutCheckEnabled,
  needsLayoutTool,
} from '@/server/services/arckepLayout/enable';
import { DocumentService } from '@/server/services/document';
import { FileService } from '@/server/services/file';
import { KlavisService } from '@/server/services/klavis';
import { MarketService } from '@/server/services/market';
import type { ResolvedTopicWorkspaceSnapshot } from '@/server/services/projectWorkspace';
import {
  computeWorkspaceDataGuardState,
  estimateWorkspaceTokens,
  hasEverHadAgentsMd,
  isWorkspaceEnabled,
  resolveTopicWorkspaceSnapshot,
} from '@/server/services/projectWorkspace';
import {
  topicAttachmentRefs,
  uniqueAttachmentRefs,
} from '@/server/services/sandboxWorkspace/attachmentNames';
import { CONTINUATION_CONTEXT } from '@/server/services/textFiles/diagnostics';
import { editedSourcesRule, TextFileStore } from '@/server/services/textFiles/store';
import { deviceProxy } from '@/server/services/toolExecution/deviceProxy';
import {
  allowsAnySite,
  isTopicUntrusted,
  markTopicIfUserMcp,
} from '@/server/services/toolExecution/topicTrust';
import { loadTopicPinnedTaskRules } from '@/server/services/topic/pinnedTaskRules';
import { isChunkingUnsupported } from '@/utils/isChunkingUnsupported';

import { topicHasCodeArtifacts } from '../topicContext/codeArtifacts';
import { fileAddress } from './fileAddress';
import { ingestAttachment, type IngestedImage } from './ingestAttachment';
import { modelHasVision } from './modelVision';
import {
  isPdfMime,
  PDF_PAGES_PENDING_NOTE,
  PDF_PREP_VERSION,
  pdfPrepareOptions,
  PdfPrepareService,
  type PdfPrepImage,
  type PdfPrepPage,
  type PdfPrepRecord,
} from './pdfPrepare';
import {
  type LateTool,
  mergePromptTurn,
  planOfferedTools,
  planTurnNotes,
  planTurnTools,
  rememberedToolIds,
} from './promptTurn';
import { getDeferredToolIds } from './toolDeferral';
import { assertTopicAccess } from './topicAccess';
import { loadUserContextSettings, loadUserMemory } from './userContext';

const log = debug('lobe-server:ai-agent-service');

// arckep (28.11.2026): 100 steps ≈ 50 LLM+tool rounds before soft forceFinish pause + «Продолжить».
export const DEFAULT_CHAT_MAX_STEPS = 100;
export const LONG_CONTEXT_CACHE_TTL_THRESHOLD_TOKENS = 30_000;
export const IMAGE_TOKEN_ESTIMATE = 1_600; // Matches IMAGE_TOKEN_ESTIMATE in model-runtime resolveCacheTTL.ts

// Inline data URIs (base64 images/files) must not count as prompt text: a single
// screenshot can otherwise add hundreds of thousands of fake tokens and trigger
// the Anthropic 1h cache upgrade.
const INLINE_BASE64_DATA_URI_RE = /data:[^\s"']*?;base64,[A-Za-z0-9+/=]+/g;
const neutralizeInlineBase64 = (text: string): string =>
  text.replaceAll(INLINE_BASE64_DATA_URI_RE, '[inline-base64]');

interface FileAttachmentContentLike {
  content?: string | null;
}

interface MessageAttachmentContainerLike {
  compressedMessages?: ReadonlyArray<MessageAttachmentContainerLike> | null;
  fileList?: ReadonlyArray<FileAttachmentContentLike> | null;
}

const hasTruncatedFile = (
  fileList: ReadonlyArray<FileAttachmentContentLike> | null | undefined,
): boolean =>
  Boolean(
    fileList?.some(
      (file) => typeof file?.content === 'string' && file.content.length > FILE_PREVIEW_CHARS,
    ),
  );

/**
 * arckep (ENG-4): возвращает true, если среди вложений нового сообщения или истории темы
 * (включая сжатые группы `compressedMessages`) есть текстовый файл длиннее `FILE_PREVIEW_CHARS`
 * (8 000 знаков), превью которого будет обрезано с подсказкой вызвать `readKnowledge`.
 * Картинки (`imageList`, `content == null`) и короткие файлы `<= 8K` дают `false`.
 */
export const hasTruncatedFileAttachments = (params: {
  fileList?: ReadonlyArray<FileAttachmentContentLike> | null;
  historyMessages?: ReadonlyArray<MessageAttachmentContainerLike> | null;
}): boolean => {
  if (hasTruncatedFile(params.fileList)) return true;

  const stack: ReadonlyArray<MessageAttachmentContainerLike>[] = params.historyMessages
    ? [params.historyMessages]
    : [];
  while (stack.length > 0) {
    const batch = stack.pop()!;
    for (const message of batch) {
      if (hasTruncatedFile(message?.fileList)) return true;
      if (Array.isArray(message?.compressedMessages) && message.compressedMessages.length > 0) {
        stack.push(message.compressedMessages);
      }
    }
  }
  return false;
};

/**
 * arckep (ENG-4): возвращает свежую копию манифеста `lobe-knowledge-base` только с `readKnowledge`
 * (без `searchKnowledgeBase` в `api` и `systemRole`), когда у агента 0 включённых баз знаний,
 * но в теме есть обрезанные вложения `> 8K`. Исходный синглтон `KnowledgeBaseManifest` не мутируется.
 */
export const buildReadOnlyKnowledgeBaseManifest = (
  manifest: LobeToolManifest,
): LobeToolManifest => {
  const readOnlyApi = manifest.api.filter((api) => api.name === KnowledgeBaseApiName.readKnowledge);
  if (readOnlyApi.length === 0 || readOnlyApi.length === manifest.api.length) {
    return manifest;
  }

  const systemRole = manifest.systemRole
    ? manifest.systemRole
        .split('\n')
        .filter((line) => !line.includes(KnowledgeBaseApiName.searchKnowledgeBase))
        .join('\n')
    : manifest.systemRole;

  return {
    ...manifest,
    api: readOnlyApi,
    systemRole,
  };
};

/** Боты и встроенные помощники (кроме inbox) сохраняют свой набор: инструменты помощника грузятся с первого шага. */
const keepsOwnToolSetFor = (slug: string | null | undefined, isBotConversation: boolean): boolean =>
  isBotConversation ||
  (Boolean(slug) &&
    (Object.values(BUILTIN_AGENT_SLUGS) as string[]).includes(slug!) &&
    slug !== BUILTIN_AGENT_SLUGS.inbox);

/**
 * Подпись картинки для модели (идёт в <image name="…"> блока <files_info>). У кусков — что картинка резалась
 * сверху вниз и сколько частей, чтобы модель читала их подряд, а не как отдельные изображения.
 */
const imagePartAlt = (name: string, image: Pick<IngestedImage, 'index' | 'total'>) =>
  image.total === 1
    ? name
    : `${name} — часть ${image.index} из ${image.total} (изображение разрезано на ${image.total} частей сверху вниз, читай по порядку)`;

/** Что нужно знать, чтобы разобрать PDF вложения (processPdf). */
interface PdfJob {
  fileId: string;
  fileService: FileService;
  model: string;
  name: string;
  provider: string;
}

/** Вшитая картинка PDF → строка списка вложений (с местом на странице, если оно известно). */
const embeddedImageRef = (pdfName: string, image: PdfPrepImage): MessageAttachmentRef => ({
  height: image.height,
  mime: image.mime,
  name: `картинка ${image.index} из ${pdfName}`,
  note: image.place
    ? `стр. ${image.page}, на странице x${Math.round(image.place.x)} y${Math.round(image.place.y)} ${Math.round(image.place.w)}×${Math.round(image.place.h)} пт`
    : `стр. ${image.page}`,
  url: fileAddress(image.fileId),
  width: image.width,
});

/**
 * arckep (19.10.2026): описание макета PDF для модели — данные блока `<layout>` (packages/prompts/.../layout.ts) из
 * записи подготовки: вырезки получают устойчивые адреса файлов человека. Нужно только модели в запрос: текст
 * описания собирается при каждом ходе и в metadata сообщения не сохраняется.
 */
const pdfLayoutInfo = (
  name: string,
  record: PdfPrepRecord,
  /** У модели есть картинки страниц (модель со зрением): без них в описании сказано «верстай только по этому описанию» */
  pageImages: boolean,
): LayoutInfo | undefined => {
  if (!record.layout || record.layout.pages.length === 0) return undefined;
  return {
    file: name,
    pageCount: record.pageCount,
    pageImages,
    pages: record.layout.pages.map((page) => ({
      ...page,
      crops: page.crops.map((crop) => ({
        h: crop.h,
        kind: crop.kind,
        url: fileAddress(crop.fileId),
        w: crop.w,
        x: crop.x,
        y: crop.y,
      })),
    })),
  };
};

const pdfPageAlt = (
  name: string,
  image: { fromPt?: number; index: number; page: number; toPt?: number; total: number },
  pageCount: number,
  renderedPages: number,
) => {
  const page = `${name} — страница ${image.page} из ${pageCount}`;
  const more =
    renderedPages < pageCount && image.page === renderedPages
      ? `; нарисованы только первые ${renderedPages} стр., остальное — в тексте файла`
      : '';
  // где кусок на странице (в точках страницы, как координаты в описании макета)
  const span =
    image.fromPt !== undefined && image.toPt !== undefined
      ? ` (y ${image.fromPt}–${image.toPt} в точках страницы)`
      : '';
  return image.total === 1
    ? `${page}${more}`
    : `${page}, часть ${image.index} из ${image.total}${span} (страница разрезана на ${image.total} частей сверху вниз, читай по порядку)${more}`;
};

/**
 * Format error for storage in thread metadata
 * Handles Error objects which don't serialize properly with JSON.stringify
 */
function formatErrorForMetadata(error: unknown): Record<string, any> | undefined {
  if (!error) return undefined;

  // Handle Error objects
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
    };
  }

  // Handle objects with message property (like ChatMessageError)
  if (typeof error === 'object' && 'message' in error) {
    return error as Record<string, any>;
  }

  // Fallback: wrap in object
  return { message: String(error) };
}

/**
 * Internal params for execAgent with step lifecycle callbacks
 * This extends the public ExecAgentParams with server-side only options
 */
interface InternalExecAgentParams extends ExecAgentParams {
  /** Additional plugin IDs to inject (e.g., task tool during task execution) */
  additionalPluginIds?: string[];
  /** Bot context for topic metadata (platform, applicationId, platformThreadId) */
  botContext?: ChatTopicBotContext;
  /** Bot platform context for injecting platform capabilities (e.g. markdown support) */
  botPlatformContext?: any;
  /** arckep: поля chatConfig помощника поверх сохранённых — на один вызов (поиск, рассуждения) */
  chatConfigOverride?: Record<string, unknown>;
  /** Cron job ID that triggered this execution (if trigger is 'cron') */
  cronJobId?: string;
  deepseekDocumentIds?: string[];
  deepseekDocuments?: Array<{ id: string; filename: string; purpose: string; expires_at?: number }>;
  /** Disable all tools (no plugins, no system manifests). Useful for eval/benchmark scenarios. */
  disableTools?: boolean;
  /** Discord context for injecting channel/guild info into agent system message */
  discordContext?: any;
  /** Eval context for injecting environment prompts into system message */
  evalContext?: EvalContext;
  /** arckep: инструменты помощника, выключенные на этот вызов */
  excludePluginIds?: string[];
  /** External files to upload to S3 and attach to the user message */
  files?: Array<{
    /** Pre-downloaded buffer (from adapter/platform layer) */
    buffer?: Buffer;
    /** arckep: уже загруженный файл пользователя (REST) — без повторной загрузки в S3 */
    fileId?: string;
    officeOriginal?: boolean;
    mimeType?: string;
    name?: string;
    size?: number;
    /** External URL — fetched if no buffer provided */
    url?: string;
  }>;
  /** Client-side function tools from Response API — injected into LLM with source='client' */
  functionTools?: Array<{ description?: string; name: string; parameters?: Record<string, any> }>;
  geminiServiceTier?: 'flex' | 'priority';
  /** External lifecycle hooks (auto-adapt to local/production mode) */
  hooks?: AgentHook[];
  /** Initial step count offset for resumed operations (accumulated from previous runs) */
  initialStepCount?: number;
  /** Maximum steps for the agent operation */
  maxSteps?: number;
  /** arckep: параметры вызова модели (temperature, top_p) поверх params помощника — на один вызов */
  paramsOverride?: Record<string, unknown>;
  /** Parent message ID to continue from. Only takes effect when resume is true */
  parentMessageId?: string;
  queueRetries?: number;
  queueRetryDelay?: string;
  /** Whether to continue execution from an existing persisted message */
  resume?: boolean;
  /** Optional security blacklist override (e.g. [] for headless REST runs) */
  securityBlacklist?: SecurityBlacklistConfig;
  /** Abort startup before the agent runtime operation is created */
  signal?: AbortSignal;
  /**
   * Whether the LLM call should use streaming.
   * Defaults to true. Set to false for non-streaming scenarios (e.g., bot integrations).
   */
  stream?: boolean;
  /** arckep: персонажи человека в этом сообщении: ссылка из текста, карточка и файл с картинкой */
  studioCharacters?: Array<{
    card: string;
    character_id: number;
    file_id?: string | null;
    look_id: number;
    tag: string;
  }>;
  studioCodeFileContinueId?: string;
  /** Only set by the authenticated Studio chat streaming route. */
  studioTextFilesEnabled?: boolean;
  studioUrlContext?: boolean;
  studioWebChat?: boolean;
  /** Task ID that triggered this execution (if trigger is 'task') */
  taskId?: string;
  /**
   * Custom title for the topic.
   * When provided (including empty string), overrides the default prompt-based title.
   * When undefined, falls back to prompt.slice(0, 50).
   */
  title?: string;
  /** Topic creation trigger source ('cron' | 'chat' | 'api' | 'task') */
  trigger?: string;
  /**
   * User intervention configuration
   * Use { approvalMode: 'headless' } for async tasks that should never wait for human approval
   */
  userInterventionConfig?: UserInterventionConfig;
}

/**
 * AI Agent Service
 *
 * Encapsulates agent execution logic that can be triggered via:
 * - tRPC router (aiAgent.execAgent)
 * - REST API endpoint (/api/agent)
 * - Cron jobs / scheduled tasks
 */
export class AiAgentService {
  private readonly userId: string;
  private readonly db: LobeChatDatabase;
  private readonly agentDocumentsService: AgentDocumentsService;
  private readonly agentModel: AgentModel;
  private readonly agentService: AgentService;
  private readonly messageModel: MessageModel;
  private readonly pluginModel: PluginModel;
  private readonly threadModel: ThreadModel;
  private readonly topicModel: TopicModel;
  private readonly agentRuntimeService: AgentRuntimeService;
  private readonly marketService: MarketService;
  private readonly klavisService: KlavisService;

  constructor(
    db: LobeChatDatabase,
    userId: string,
    options?: { runtimeOptions?: AgentRuntimeServiceOptions },
  ) {
    this.userId = userId;
    this.db = db;
    this.agentDocumentsService = new AgentDocumentsService(db, userId);
    this.agentModel = new AgentModel(db, userId);
    this.agentService = new AgentService(db, userId);
    this.messageModel = new MessageModel(db, userId);
    this.pluginModel = new PluginModel(db, userId);
    this.threadModel = new ThreadModel(db, userId);
    this.topicModel = new TopicModel(db, userId);
    this.agentRuntimeService = new AgentRuntimeService(db, userId, options?.runtimeOptions);
    this.marketService = new MarketService({ userInfo: { userId } });
    this.klavisService = new KlavisService({ db, userId });
  }

  /**
   * arckep (19.10.2026): есть ли у модели зрение — та же проверка, что при вызове модели
   * (RuntimeExecutors, isCanUseVision): встроенный список моделей, неизвестная модель — со зрением.
   */
  private modelHasVision(model: string, provider: string): Promise<boolean> {
    return modelHasVision(model, provider);
  }

  /**
   * arckep (19.10.2026): вложение PDF → (а) страницы картинками для модели со зрением (до 10 страниц, не больше
   * 16 картинок, высокие страницы режутся на куски — pdfPages.ts): они прикрепляются к сообщению рядом с самим
   * PDF, текстовый слой (documents) остаётся как был; (б) вшитые в PDF картинки файлами человека (pdfImages.ts):
   * к сообщению не прикрепляются, а попадают в список вложений с адресами — модель вставляет их в HTML.
   *
   * Рисует не этот метод: страницы и картинки готовятся в фоне при загрузке файла (pdfPrepare.ts), результат лежит
   * в записи файла. Здесь — забрать готовое, подождав не дольше ARCKEP_PDF_PREPARE_WAIT_MS (45 с); не успело —
   * `pending`: модель получает только текстовый слой с пометкой «страницы ещё рисуются», без ошибки.
   * Выключатели: ARCKEP_PDF_PAGE_IMAGES=0 и ARCKEP_PDF_EMBEDDED_IMAGES=0. Любая неудача — пусто (только текст).
   */
  private async processPdf(options: PdfJob): Promise<{
    images: MessageAttachmentRef[];
    layout?: LayoutInfo;
    pages: Array<{ alt: string; id: string; url: string }>;
    pending: boolean;
  }> {
    const { fileId, fileService, model, name, provider } = options;
    const result: Awaited<ReturnType<AiAgentService['processPdf']>> = {
      images: [],
      pages: [],
      pending: false,
    };
    const settings = pdfPrepareOptions();
    if (!settings.pageImages && !settings.embeddedImages) return result;

    try {
      const withVision = settings.pageImages && (await this.modelHasVision(model, provider));
      // описание макета считается вместе со страницами и нужно всем моделям, в том числе без зрения
      const wantLayout = settings.pageImages && settings.layout;
      if (!withVision && !settings.embeddedImages && !wantLayout) return result;

      const { pending, record } = await PdfPrepareService.forUser(this.db, this.userId).waitFor(
        fileId,
        settings.waitMs,
      );
      // страницы нужны только модели со зрением: ей и говорим, что они ещё рисуются
      result.pending = pending && withVision && !record?.pages;
      if (!record) return result;

      if (withVision) result.pages = await this.pdfPageImages(fileService, name, record);
      if (settings.embeddedImages) {
        result.images = (record.images ?? []).map((image) => embeddedImageRef(name, image));
      }
      // описание макета — всем моделям: у модели без зрения это единственный способ «увидеть» макет (числа и
      // адреса вырезок); картинки страниц по-прежнему только модели со зрением
      if (wantLayout) result.layout = pdfLayoutInfo(name, record, withVision);
    } catch (error) {
      log('execAgent: pdf processing failed for %s: %O', name, error);
    }

    return result;
  }

  /** Страницы подготовленного PDF → картинки сообщения (подпись, адрес копии). */
  private async pdfPageImages(
    fileService: FileService,
    name: string,
    record: PdfPrepRecord,
  ): Promise<Array<{ alt: string; id: string; url: string }>> {
    const pages: Array<{ alt: string; id: string; url: string }> = [];
    for (const page of record.pages ?? ([] as PdfPrepPage[])) {
      pages.push({
        alt: pdfPageAlt(name, page, record.pageCount ?? 0, record.renderedPages ?? 0),
        id: page.fileId,
        url: await fileService.getFullFileUrl(page.key),
      });
    }
    return pages;
  }

  /**
   * arckep (19.10.2026): история подхватывает подготовленное позже. Если страницы PDF дорисовались уже после
   * того, как сообщение с файлом ушло к модели (она получила только текст), то на следующем ходе они берутся из
   * записи файла — в память, без записи в базу: к картинкам сообщения добавляются страницы, из пометки на строке
   * PDF убирается «ещё рисуются», в список добавляются вшитые картинки. Ничего не готово или сбой — история
   * остаётся как была.
   */
  private async enrichHistoryWithPdf(
    historyMessages: any[],
    model: string,
    provider: string,
    fileService: FileService,
  ) {
    const settings = pdfPrepareOptions();
    if (!settings.pageImages && !settings.embeddedImages) return;

    const pdfIds = new Set<string>();
    for (const message of historyMessages) {
      if (message.role !== 'user') continue;
      for (const file of message.fileList ?? []) {
        if (isPdfMime(file.fileType, file.name)) pdfIds.add(file.id);
      }
    }
    if (pdfIds.size === 0) return;

    const records = await PdfPrepareService.forUser(this.db, this.userId).peek([...pdfIds]);
    if (records.size === 0) return;
    const withVision = settings.pageImages && (await this.modelHasVision(model, provider));

    for (const message of historyMessages) {
      if (message.role !== 'user') continue;
      for (const file of message.fileList ?? []) {
        const record = records.get(file.id);
        if (!record || record.version !== PDF_PREP_VERSION) continue;

        // страницы: у сообщения их нет совсем (рисовались позже) — добавляем все
        const have = new Set((message.imageList ?? []).map((image: { id: string }) => image.id));
        const pages = record.pages ?? [];
        if (withVision && pages.length > 0 && pages.every((page) => !have.has(page.fileId))) {
          message.imageList = [
            ...(message.imageList ?? []),
            ...(await this.pdfPageImages(fileService, file.name, record)),
          ];
        }

        // описание макета: только в память этого хода (в базу не пишется); сообщение могло уйти до его готовности
        const layout =
          settings.pageImages && settings.layout
            ? pdfLayoutInfo(file.name, record, withVision)
            : undefined;
        if (layout) {
          const known = Array.isArray(message.metadata?.layouts) ? message.metadata.layouts : [];
          if (!known.some((item: LayoutInfo) => item.file === layout.file)) {
            message.metadata = { ...message.metadata, layouts: [...known, layout] };
          }
        }

        // список вложений: пометка «ещё рисуются» снимается, вшитые картинки добавляются
        const attachments = message.metadata?.attachments;
        if (Array.isArray(attachments)) {
          const address = fileAddress(file.id);
          const known = new Set(attachments.map((item: MessageAttachmentRef) => item.url));
          const added = settings.embeddedImages
            ? (record.images ?? [])
                .map((image) => embeddedImageRef(file.name, image))
                .filter((item) => !known.has(item.url))
            : [];
          const pagesReady = record.status === 'done' || pages.length > 0;
          message.metadata = {
            ...message.metadata,
            attachments: [
              ...attachments.map((item: MessageAttachmentRef) =>
                pagesReady && item.url === address && item.note?.startsWith(PDF_PAGES_PENDING_NOTE)
                  ? {
                      ...item,
                      note:
                        item.note.slice(PDF_PAGES_PENDING_NOTE.length).replace(/^; /, '') ||
                        undefined,
                    }
                  : item,
              ),
              ...added,
            ],
          };
        }
      }
    }
  }

  /**
   * arckep (19.10.2026): запись файла человека по адресу из хранилища (картинка пришла ссылкой на файл,
   * который человек уже загрузил): так находим оригинал, чей устойчивый адрес /chat/f/<id>/ получит модель.
   * Чужие файлы и внешние адреса не находятся.
   */
  private async findOwnFileByUrl(
    fileService: FileService,
    url: string | undefined,
  ): Promise<{ fileType?: string; id: string; name?: string } | undefined> {
    if (!url) return undefined;
    try {
      const key = await fileService.getKeyFromFullUrl(url);
      if (!key) return undefined;
      const model = new FileModel(this.db, this.userId);
      // в адресе ключ может быть закодирован (кириллица в имени), в базе он без кодирования
      const row = (await model.findByKey(key)) ?? (await model.findByKey(decodeURIComponent(key)));
      return row
        ? { fileType: row.fileType ?? undefined, id: row.id, name: row.name ?? undefined }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * arckep (план chat-next-redesign, E1): разобрать документ (PDF, Word, текст) сразу после
   * загрузки, чтобы его текст попал в `documents` и дальше — в контекст модели
   * (`fileList[].content`, процессор MessageContent). Браузерный чат делает это при загрузке;
   * серверный путь раньше не разбирал, и документы до модели не доходили. Ошибка разбора не
   * останавливает отправку — файл просто уйдёт без текста, как раньше.
   */
  private async parseDocumentQuietly(
    fileId: string,
    mimeType: string | undefined,
  ): Promise<string | undefined> {
    if (mimeType && isChunkingUnsupported(mimeType)) return undefined;
    try {
      const document = await new DocumentService(this.db, this.userId).parseFile(fileId);
      log('execAgent: parsed document %s (%d chars)', fileId, document?.content?.length ?? 0);
      return document?.content ?? undefined;
    } catch (error) {
      log('execAgent: failed to parse document %s: %O', fileId, error);
      return undefined;
    }
  }

  /**
   * arckep (19.10.2026): тема от клиента должна быть этого человека, иначе TopicNotFoundError (HTTP 404
   * «Тема не найдена»). См. topicAccess.ts. Публичный: ResponsesService проверяет тему до начала потока.
   */
  async assertTopicAccess(
    topicId: string,
    options: { allowMissing?: boolean } = {},
  ): Promise<void> {
    await assertTopicAccess({
      allowMissing: options.allowMissing,
      topicId,
      topicModel: this.topicModel,
      userId: this.userId,
    });
  }

  /**
   * Execute agent with just a prompt
   *
   * This is a simplified API that requires agent identifier (id or slug) and prompt.
   * All necessary data (agent config, tools, messages) will be fetched from the database.
   *
   * Architecture:
   * execAgent({ agentId | slug, prompt })
   *   → AgentModel.getAgentConfig(idOrSlug)
   *   → ServerMechaModule.AgentToolsEngine(config)
   *   → ServerMechaModule.ContextEngineering(input, config, messages)
   *   → AgentRuntimeService.createOperation(...)
   */
  async execAgent(params: InternalExecAgentParams): Promise<ExecAgentResult> {
    const {
      additionalPluginIds,
      agentId,
      slug,
      prompt,
      appContext,
      autoStart = true,
      botContext,
      deviceId: requestedDeviceId,
      botPlatformContext,
      discordContext,
      existingMessageIds = [],
      deepseekDocumentIds,
      deepseekDocuments,
      studioCharacters,
      files,
      functionTools,
      hooks,
      instructions,
      model: modelOverride,
      provider: providerOverride,
      chatConfigOverride,
      excludePluginIds,
      paramsOverride,
      stream,
      studioTextFilesEnabled,
      studioCodeFileContinueId,
      geminiServiceTier,
      studioWebChat,
      title,
      trigger,
      cronJobId,
      taskId,
      evalContext,
      maxSteps,
      initialStepCount,
      securityBlacklist,
      signal,
      userInterventionConfig,
      queueRetries,
      queueRetryDelay,
      parentMessageId,
      resume,
    } = params;

    // Validate that either agentId or slug is provided
    if (!agentId && !slug) {
      throw new Error('Either agentId or slug must be provided');
    }

    // Determine the identifier to use (agentId takes precedence)
    const identifier = agentId || slug!;

    // arckep (19.10.2026, задачи помощника по расписанию): запуск по расписанию идёт без человека в чате —
    // пояснение уходит в системный контекст (после роли помощника), а сообщение пользователя остаётся
    // ровно текстом задачи.
    let effectiveEvalContext = evalContext;
    if (trigger === 'cron') {
      let cronJob: Awaited<ReturnType<AgentCronJobModel['findById']>> = null;
      if (cronJobId) {
        try {
          cronJob = await new AgentCronJobModel(this.db, this.userId).findById(cronJobId);
        } catch (error) {
          log('execAgent: failed to load cron job %s: %O', cronJobId, error);
        }
      }
      const scheduledPrompt = buildScheduledRunPrompt({
        cronPattern: cronJob?.cronPattern,
        name: cronJob?.name,
        timezone: cronJob?.timezone,
      });
      effectiveEvalContext = {
        ...evalContext,
        envPrompt: [evalContext?.envPrompt, scheduledPrompt].filter(Boolean).join('\n\n'),
      };
    }

    log('execAgent: identifier=%s, prompt=%s', identifier, prompt.slice(0, 50));

    const assistantMessageRef: { current?: string } = {};
    const updateAbortedAssistantMessage = async (errorMessage: string) => {
      if (!assistantMessageRef.current) return;

      try {
        await this.messageModel.update(assistantMessageRef.current, {
          content: '',
          error: {
            body: {
              detail: errorMessage,
            },
            message: errorMessage,
            type: 'ServerAgentRuntimeError',
          },
        });
      } catch (error) {
        log(
          'execAgent: failed to update aborted assistant message %s: %O',
          assistantMessageRef.current,
          error,
        );
      }
    };
    const throwIfExecutionAborted = async (stage: string) => {
      if (!signal?.aborted) return;

      const error = getAbortError(signal, `Agent execution aborted during ${stage}`);
      await updateAbortedAssistantMessage(error.message);
      throw error;
    };

    throwIfAborted(signal, 'Agent execution aborted before startup');

    // 1. Get agent configuration with default config merged (supports both id and slug)
    const agentConfig = await this.agentService.getAgentConfig(identifier);
    if (!agentConfig) {
      throw new Error(`Agent not found: ${identifier}`);
    }

    // Use actual agent ID from config for subsequent operations
    const resolvedAgentId = agentConfig.id;

    // Apply per-call model/provider overrides (e.g. from task.config)
    if (modelOverride) agentConfig.model = modelOverride;
    if (providerOverride) agentConfig.provider = providerOverride;
    // arckep (chat-next-redesign, E1): настройки одного вызова поверх помощника (REST `/responses`)
    if (chatConfigOverride && Object.keys(chatConfigOverride).length > 0) {
      agentConfig.chatConfig = { ...agentConfig.chatConfig, ...chatConfigOverride } as any;
    }
    if (paramsOverride && Object.keys(paramsOverride).length > 0) {
      agentConfig.params = { ...agentConfig.params, ...paramsOverride } as any;
    }
    // arckep (19.10.2026): запуск по расписанию ищет «Поиском Arckep» (0,10 ₽), а не платным встроенным поиском
    // модели (см. prefersArckepSearchOnSchedule). Подключение человек удалил — остаётся встроенный, как было.
    if (
      trigger === 'cron' &&
      prefersArckepSearchOnSchedule(agentConfig, agentConfig.provider, agentConfig.model)
    ) {
      let hasArckepSearch = false;
      try {
        hasArckepSearch = !!(await this.pluginModel.findById(ARCKEP_WEB_SEARCH_CONNECTOR));
      } catch (error) {
        log('execAgent: failed to look up %s: %O', ARCKEP_WEB_SEARCH_CONNECTOR, error);
      }
      if (hasArckepSearch) {
        agentConfig.chatConfig = { ...agentConfig.chatConfig, useModelBuiltinSearch: false } as any;
      }
    }

    log(
      'execAgent: got agent config for %s (id: %s), model: %s, provider: %s',
      identifier,
      resolvedAgentId,
      agentConfig.model,
      agentConfig.provider,
    );

    const workspaceEnabled = isWorkspaceEnabled();
    const agentSlug = agentConfig.slug;
    const builtinSlugs = Object.values(BUILTIN_AGENT_SLUGS) as string[];
    const isBuiltinAgent =
      Boolean(agentSlug && builtinSlugs.includes(agentSlug)) || agentConfig.virtual === true;
    const projectDataGuardEnabled = Boolean((agentConfig.chatConfig as any)?.dataGuardProtected);
    const dataGuardProtected = Boolean(
      projectDataGuardEnabled || (agentConfig.chatConfig as any)?.deepseekDataGuardProtected,
    );
    if (
      params.studioUrlContext &&
      (!studioWebChat ||
        params.geminiServiceTier ||
        dataGuardProtected ||
        !prompt ||
        files?.length ||
        agentConfig.model !== 'gemini-helium' ||
        agentConfig.provider !== 'google')
    ) {
      throw new Error('URL context requires a single unprotected Helium text message');
    }
    if (projectDataGuardEnabled) {
      agentConfig.chatConfig = {
        ...agentConfig.chatConfig,
        deepseekDataGuardProtected: true,
      } as any;
    }
    const useDynamicSystemAppend = workspaceEnabled && !isBuiltinAgent;
    const dynamicSystemAppendParts: string[] = [];

    // Protect DB systemRole & legacy knowledge/files BEFORE merging builtin runtime config (R2-1, R2-2, B-4)
    if (dataGuardProtected && !isBuiltinAgent) {
      agentConfig.systemRole = '';
      agentConfig.files = [];
      agentConfig.knowledgeBases = projectDataGuardEnabled
        ? (agentConfig.knowledgeBases ?? []).filter(
            (kb: { type?: string | null }) => kb?.type === 'project_workspace',
          )
        : [];
    } else if (workspaceEnabled && !isBuiltinAgent) {
      const migratedToAgentsMd = await hasEverHadAgentsMd(this.db, this.userId, resolvedAgentId);
      if (migratedToAgentsMd) {
        agentConfig.systemRole = '';
      }
    }

    // 2. Merge builtin agent runtime config (systemRole, plugins)
    // The DB only stores persist config. Runtime config (e.g. inbox systemRole) is generated dynamically.
    if (agentSlug && builtinSlugs.includes(agentSlug)) {
      const runtimeConfig = getAgentRuntimeConfig(agentSlug, {
        model: agentConfig.model,
        plugins: agentConfig.plugins ?? [],
      });
      if (runtimeConfig) {
        // Runtime systemRole takes effect only if DB has no user-customized systemRole
        if (!agentConfig.systemRole && runtimeConfig.systemRole) {
          agentConfig.systemRole = runtimeConfig.systemRole;
          log('execAgent: merged builtin agent runtime systemRole for slug=%s', agentSlug);
        }
        // Runtime plugins merged (runtime plugins take priority if provided)
        if (runtimeConfig.plugins && runtimeConfig.plugins.length > 0) {
          agentConfig.plugins = runtimeConfig.plugins;
          log('execAgent: merged builtin agent runtime plugins for slug=%s', agentSlug);
        }
      }
    }

    await throwIfExecutionAborted('agent configuration');

    // 2.5. Append additional instructions (dynamic in workspace mode, static legacy otherwise)
    if (instructions) {
      if (useDynamicSystemAppend) {
        dynamicSystemAppendParts.push(instructions);
      } else {
        agentConfig.systemRole = agentConfig.systemRole
          ? `${agentConfig.systemRole}\n\n${instructions}`
          : instructions;
      }
      log('execAgent: appended additional instructions to systemRole');
    }
    if (studioWebChat) {
      const filenameRule =
        'When delivering inline fenced source instead of using a file writer, put the filename after the language in the Markdown code fence (for example: vba Module1.bas). Keep the filename when revising the same file. Never emit <lobeArtifact> tags with /chat/code-artifact/ links — the server saves long fenced code blocks automatically.';
      agentConfig.systemRole = [agentConfig.systemRole, filenameRule].filter(Boolean).join('\n\n');
    }

    let resumeParentMessage;

    if (resume) {
      if (!parentMessageId) {
        throw new Error('parentMessageId is required when resume is true');
      }

      if (!appContext) {
        throw new Error('appContext is required when resume is true');
      }

      if (!appContext.topicId) {
        throw new Error('appContext.topicId is required when resume is true');
      }

      resumeParentMessage = await this.messageModel.findById(parentMessageId);

      if (!resumeParentMessage) {
        throw new Error(`Parent message not found: ${parentMessageId}`);
      }

      if (resumeParentMessage.topicId !== appContext.topicId) {
        throw new Error('appContext.topicId does not match parent message');
      }

      if (
        resumeParentMessage.threadId &&
        resumeParentMessage.threadId !== (appContext.threadId ?? undefined)
      ) {
        throw new Error('appContext.threadId does not match parent message');
      }

      if (resumeParentMessage.sessionId && resumeParentMessage.sessionId !== appContext.sessionId) {
        throw new Error('appContext.sessionId does not match parent message');
      }
    }

    // 3. Handle topic creation: if no topicId provided, create a new topic; otherwise reuse existing
    let topicId = appContext?.topicId;
    const topicBoundDeviceId = requestedDeviceId;
    if (!topicId) {
      if (resume) {
        throw new Error('Resume mode requires the parent message to belong to a topic');
      }

      // Prepare metadata with cronJobId, taskId, botContext, and bound device if provided
      const metadata =
        cronJobId || taskId || botContext || requestedDeviceId
          ? {
              bot: botContext,
              boundDeviceId: requestedDeviceId,
              cronJobId: cronJobId || undefined,
              taskId: taskId || undefined,
            }
          : undefined;

      const newTopic = await this.topicModel.create({
        agentId: resolvedAgentId,
        metadata,
        title:
          title !== undefined ? title : prompt.slice(0, 50) + (prompt.length > 50 ? '...' : ''),
        trigger,
      });
      topicId = newTopic.id;
      log(
        'execAgent: created new topic %s with trigger %s, cronJobId %s',
        topicId,
        trigger || 'default',
        cronJobId || 'none',
      );
    } else {
      // arckep (19.10.2026): тема от клиента должна быть этого человека (чужая или несуществующая — 404
      // «Тема не найдена», сообщения не пишутся). Боты берут номер из состояния ветки и сами лечат удалённую
      // тему по внешнему ключу — им несуществующая тема проходит как раньше, чужая не проходит.
      await this.assertTopicAccess(topicId, {
        allowMissing: Boolean(botContext || botPlatformContext || discordContext),
      });
      log('execAgent: reusing existing topic %s', topicId);
    }

    await throwIfExecutionAborted('topic setup');

    // Extract model and provider from agent config
    const model = agentConfig.model!;
    const provider = agentConfig.provider!;
    const officeFileIds =
      files?.flatMap((file) => (file.officeOriginal && file.fileId ? [file.fileId] : [])) ?? [];
    if (officeFileIds.length) {
      if (
        !studioWebChat ||
        model !== 'gemini-helium' ||
        provider !== 'google' ||
        dataGuardProtected ||
        (chatConfigOverride as any)?.deepseekDataGuardProtected ||
        new Set(officeFileIds).size !== officeFileIds.length
      )
        throw new Error('Office originals unavailable');
      for (const id of officeFileIds) {
        const file = files?.find((f) => f.fileId === id);
        checkOfficeFile({ ...file, fileType: file?.mimeType });
      }
    }
    if (
      files?.some(
        (f) =>
          f.fileId &&
          officeOnlyTypes.includes(f.mimeType ?? '') &&
          !officeFileIds.includes(f.fileId),
      )
    )
      throw new Error('Original document mode required');
    const parsedDocumentRefs = deepseekDocuments?.filter((document) =>
      deepseekDocumentIds?.includes(document.id),
    );
    if (deepseekDocumentIds?.length && (provider !== 'deepseek' || model !== 'deepseek-flash'))
      throw new Error('DeepSeek document input requires direct deepseek-flash');
    if (
      (deepseekDocumentIds?.length ?? 0) > 20 ||
      deepseekDocumentIds?.some((id) => !id.startsWith('arkdoc_'))
    )
      throw new Error('Invalid DeepSeek document handles');

    // arckep (30.12.2026, #bug-406): встроенный поиск DeepSeek открывает страницы сам, у провайдера, мимо
    // подтверждения человеком (topicTrust.ts). В чате с чужим инструментом (тема помечена или `umcp-*` включён с
    // первого шага) его заменяет «Поиск Arckep», 0,10 ₽ за успешный вызов: решение владельца 30.12.2026. Подключения
    // у человека нет или оно выключено на это сообщение — остаётся встроенный, как было.
    // #bug-410: человек разрешил любые сайты — встроенный поиск остаётся, а `web_fetch` включён с первого шага: им
    // помощник уже пользовался в теме, и повтор вызова после согласия с инструментом «по требованию» был бы отклонён.
    let keepsPageReading = false;
    if (
      provider === 'deepseek' &&
      !excludePluginIds?.includes(ARCKEP_WEB_SEARCH_CONNECTOR) &&
      (await resolveServerEnabledSearch(agentConfig, model, provider))
    ) {
      const ownToolSet =
        agentConfig.chatConfig?.skillActivateMode === 'manual' ||
        keepsOwnToolSetFor(agentConfig.slug, !!(botContext || discordContext));
      const firstStepIds = [
        ...(additionalPluginIds ?? []),
        // в обычном режиме свои инструменты помощника подключаются по требованию и тему помечают тогда же
        ...(ownToolSet ? (agentConfig.plugins ?? []) : []),
      ];
      const hasUserMcp = firstStepIds.some(
        (id) => isArckepUserMcpId(id) && !excludePluginIds?.includes(id),
      );
      const webPlugin =
        (hasUserMcp || (await isTopicUntrusted(this.db, this.userId, topicId))) &&
        (await this.pluginModel.findById(ARCKEP_WEB_SEARCH_CONNECTOR));
      if (webPlugin) {
        if (allowsAnySite(webPlugin.settings) && !(botContext || discordContext)) {
          keepsPageReading =
            !firstStepIds.includes(ARCKEP_WEB_SEARCH_CONNECTOR) &&
            !agentConfig.plugins?.includes(ARCKEP_WEB_SEARCH_CONNECTOR) &&
            (await offersArckepPageReading(agentConfig, model, provider));
        } else {
          agentConfig.chatConfig = {
            ...agentConfig.chatConfig,
            useModelBuiltinSearch: false,
          } as any;
        }
      }
    }

    // arckep (19.10.2026): модели без встроенного поиска (OpenRouter, DeepSeek) получают платный «Поиск Arckep»
    // сразу, а не по activateTools: модель сама решает, звать ли его, и платит человек по 0,10 ₽ за вызов.
    const arckepSearchPluginIds = await resolveArckepSearchPluginIds(agentConfig, model, provider);
    const pickedPluginIds = [
      ...(additionalPluginIds || []),
      ...arckepSearchPluginIds,
      ...(keepsPageReading ? [ARCKEP_WEB_SEARCH_CONNECTOR] : []),
    ];

    // 4. Fetch user settings (memory config + timezone)
    const { globalMemoryEnabled, userTimezone } = await loadUserContextSettings(
      this.db,
      this.userId,
      agentConfig.chatConfig?.memory?.enabled,
    );
    log(
      'execAgent: globalMemoryEnabled=%s, timezone=%s',
      globalMemoryEnabled,
      userTimezone ?? 'default',
    );

    // 11. (загрузка истории). Use postProcessUrl to resolve S3 keys in imageList to publicly accessible URLs,
    // matching the frontend flow in aiChatService.getMessagesAndTopics.
    // arckep (19.10.2026): определена до сборки инструментов и выполняется не больше одного раза — историю темы
    // читает ещё и правило ссылок на сервисы (arckepLinkConnectors: «а теперь сверстай» без ссылки).
    const fileService = new FileService(this.db, this.userId);
    const postProcessUrl = (path: string | null) => fileService.getFullFileUrl(path);
    let continuationReceipt: Awaited<ReturnType<TextFileStore['resume']>>['receipt'] | undefined;
    let historyMessagesPromise: Promise<any[]> | undefined;
    const loadHistoryMessages = (): Promise<any[]> => {
      if (continuationReceipt) return Promise.resolve([]);
      historyMessagesPromise ??= (async () => {
        let loaded: any[] = [];
        if (existingMessageIds.length > 0) {
          loaded = await this.messageModel.query(
            {
              sessionId: appContext?.sessionId,
              threadId: appContext?.threadId,
              topicId: appContext?.topicId ?? undefined,
            },
            { postProcessUrl },
          );
          const idSet = new Set(existingMessageIds);
          loaded = loaded.filter((msg) => idSet.has(msg.id));
        } else if (appContext?.topicId) {
          // Follow-up message in existing topic: load all history for context
          loaded = await this.messageModel.query(
            {
              sessionId: appContext?.sessionId,
              threadId: appContext?.threadId,
              topicId: appContext?.topicId,
            },
            { postProcessUrl },
          );
        }
        return loaded;
      })();
      return historyMessagesPromise;
    };

    // arckep: при ограничении истории начало запроса сдвигается на каждом ходе, закреплять в нём нечего.
    const loadTurnHistory = async (): Promise<any[]> =>
      agentConfig.chatConfig?.enableHistoryCount ? [] : loadHistoryMessages();

    // 5. Tool discovery — short-circuit when disableTools is set
    let tools: any[] | undefined;
    let toolsResult: {
      enabledToolIds: string[];
      tools?: any[] | undefined;
      enabledManifests?: any[] | undefined;
    } = {
      enabledToolIds: [],
      tools: undefined,
      enabledManifests: undefined,
    };
    let lateTools: LateTool[] = [];
    let offeredToolIds: string[] | undefined;
    let turnTools: MessagePromptTurn | undefined;
    /** Подсказки этого хода. В системное сообщение им нельзя: оно стоит в начале запроса (promptTurn.ts). */
    const turnNotes: Record<string, string> = {};
    let disabledToolIds: string[] = [];
    const toolManifestMap: Record<string, any> = {};
    const toolSourceMap: Record<string, ToolSource> = {};
    let onlineDevices: DeviceAttachment[] = [];
    let activeDeviceId: string | undefined;
    let hasAgentDocuments = false;
    let hasEnabledKnowledgeBases = false;
    const isBotConversation = !!(botContext || discordContext);

    // These are needed outside the tools block (for agent management context, skill engine, etc.)
    let lobehubSkillManifests: LobeToolManifest[] = [];
    let klavisManifests: LobeToolManifest[] = [];
    // arckep (chat-next-redesign, E1): инструменты, выключенные на этот вызов, убираются и из
    // набора помощника, и из итогового списка для движка инструментов
    const excludedPluginIds = new Set(excludePluginIds ?? []);
    // model-bank is needed both for tool support check and model metadata
    const { LOBE_DEFAULT_MODEL_LIST } = await import('model-bank');

    // 5b. Get model abilities from model-bank for function calling support check
    const isModelSupportToolUse = (m: string, p: string) => {
      const info = LOBE_DEFAULT_MODEL_LIST.find((item) => item.id === m && item.providerId === p);
      return info?.abilities?.functionCall ?? true;
    };

    let continueDocumentId = studioCodeFileContinueId;
    let continuationData: string | undefined;
    const supportsTextFile =
      studioTextFilesEnabled === true &&
      studioWebChat === true &&
      !isBotConversation &&
      !params.disableTools &&
      !(agentConfig.chatConfig as any)?.deepseekDataGuardProtected &&
      isModelSupportToolUse(model, provider) &&
      !excludedPluginIds.has(TEXT_FILE_TOOL);
    if (supportsTextFile) {
      if (
        !continueDocumentId &&
        appContext?.topicId &&
        /^(?:продолжи(?:ть|те)?|продолжай|continue)[.!]?$/iu.test((prompt ?? '').trim())
      ) {
        const drafts = (await new TextFileStore(this.db, this.userId, topicId).list()).filter(
          (file) => file.status === 'draft',
        );
        if (drafts.length === 1) continueDocumentId = drafts[0].documentId;
      }
      if (continueDocumentId) {
        const { originalRequest, receipt, tail } = await new TextFileStore(
          this.db,
          this.userId,
          topicId,
        ).resume(continueDocumentId);
        continuationReceipt = receipt;
        continuationData = JSON.stringify({ fileName: receipt.fileName, originalRequest, tail });
        const resumeRule =
          'Continue this saved file at part ' +
          (receipt.part + 1) +
          ' using documentId ' +
          receipt.documentId +
          '. The current message includes the original request when available, filename and exact tail as quoted data. For earlier details retrieve getTopicContext mode="archive"; for more source use mode="code_artifacts" with fileId ' +
          receipt.fileId +
          ' in topic ' +
          topicId +
          '.';
        if (useDynamicSystemAppend) {
          dynamicSystemAppendParts.push(resumeRule);
        } else {
          agentConfig.systemRole = [agentConfig.systemRole, resumeRule]
            .filter(Boolean)
            .join('\n\n');
        }
      }
    } else if (studioCodeFileContinueId) {
      throw new Error('File continuation unavailable for this conversation.');
    }
    const isManualMode = agentConfig.chatConfig?.skillActivateMode === 'manual';
    const enableTextFile =
      supportsTextFile &&
      (!!continuationReceipt || (!isManualMode && !excludedPluginIds.has(LobeActivatorIdentifier)));
    if (!enableTextFile) excludedPluginIds.add(TEXT_FILE_TOOL);
    const dropExcluded = (ids: string[]) => ids.filter((id) => !excludedPluginIds.has(id));
    let agentPlugins: string[] = dropExcluded([
      ...(agentConfig?.plugins ?? []),
      ...pickedPluginIds,
      ...(enableTextFile ? [TEXT_FILE_TOOL] : []),
    ]);

    // 11. Get existing messages if provided
    // arckep (19.10.2026 / ENG-4): загрузка истории и разбор вложений текущего сообщения выполняются
    // до сборки инструментов, чтобы знать, есть ли в теме обрезанные (> FILE_PREVIEW_CHARS) документы
    // для автоподключения readKnowledge без лишнего шага activateTools.
    const historyMessages: any[] = await loadHistoryMessages();
    assertDeepSeekDocumentsGuardCompatible(
      !!(agentConfig.chatConfig as any)?.deepseekDataGuardProtected,
      historyMessages,
      deepseekDocumentIds,
    );

    let workspaceDataGuardReady = false;
    if (workspaceEnabled && !isBuiltinAgent && dataGuardProtected) {
      try {
        const dgState = await computeWorkspaceDataGuardState({
          agentChatConfig:
            (agentConfig.chatConfig as unknown as Record<string, unknown> | null | undefined) ?? {},
          agentId: resolvedAgentId,
          db: this.db,
          requestDataGuardProtected: dataGuardProtected,
          userId: this.userId,
        });
        workspaceDataGuardReady = dgState.workspaceDataGuardReady;
      } catch (error) {
        log('execAgent: computeWorkspaceDataGuardState failed, failing closed: %O', error);
        workspaceDataGuardReady = false;
      }
    }
    if (workspaceDataGuardReady) {
      agentConfig.chatConfig = {
        ...agentConfig.chatConfig,
        __workspaceDataGuardReady: true,
      } as any;
    }

    const workspaceActive =
      workspaceEnabled && !isBuiltinAgent && (!dataGuardProtected || workspaceDataGuardReady);
    if (!workspaceActive && dataGuardProtected && !isBuiltinAgent) {
      agentConfig.knowledgeBases = [];
    }
    let workspaceSnapshot: ResolvedTopicWorkspaceSnapshot | undefined;
    if (workspaceActive) {
      const isIsolatedThread = Boolean(appContext?.threadId);
      const hasEmptyHistory = historyMessages.length === 0;
      const compressedGroupMsg = historyMessages.findLast(
        (msg: any) => msg?.role === 'compressedGroup',
      );
      const compressionSignature = compressedGroupMsg
        ? `${compressedGroupMsg.id}:${new Date(
            compressedGroupMsg.updatedAt ?? compressedGroupMsg.createdAt ?? 0,
          ).toISOString()}`
        : null;

      type SnapshotResolveCallParams = Parameters<typeof resolveTopicWorkspaceSnapshot>[0] & {
        forceRebuild?: boolean;
      };
      const snapshotParams: SnapshotResolveCallParams = isIsolatedThread
        ? {
            agentId: resolvedAgentId,
            compressionSignature,
            db: this.db,
            persist: false,
            topicId: undefined,
            userId: this.userId,
          }
        : {
            agentId: resolvedAgentId,
            compressionSignature,
            db: this.db,
            forceRebuild: hasEmptyHistory,
            persist: !resume && Boolean(topicId),
            topicId,
            userId: this.userId,
          };
      workspaceSnapshot = await resolveTopicWorkspaceSnapshot(snapshotParams);

      const hasManagedWorkspaceKb = Boolean(
        agentConfig.knowledgeBases?.some(
          (kb: { enabled?: boolean | null; type?: string | null }) =>
            kb?.enabled === true && kb?.type === 'project_workspace',
        ),
      );
      if (hasManagedWorkspaceKb) {
        let hasWorkspaceRagFiles = false;
        if (workspaceSnapshot.activeFilesCount > 0) {
          if (typeof (this.db as any)?.select === 'function') {
            try {
              const [ragRow] = await this.db
                .select({ id: projectWorkspaceFiles.id })
                .from(projectWorkspaceFiles)
                .where(
                  and(
                    eq(projectWorkspaceFiles.userId, this.userId),
                    eq(projectWorkspaceFiles.agentId, resolvedAgentId),
                    isNull(projectWorkspaceFiles.deletedAt),
                    eq(projectWorkspaceFiles.ragEnabled, true),
                  ),
                )
                .limit(1);
              hasWorkspaceRagFiles = Boolean(ragRow);
            } catch {
              hasWorkspaceRagFiles = workspaceSnapshot.documentFilesCount > 0;
            }
          } else {
            hasWorkspaceRagFiles = workspaceSnapshot.documentFilesCount > 0;
          }
        }
        if (!hasWorkspaceRagFiles) {
          agentConfig.knowledgeBases = (agentConfig.knowledgeBases ?? []).filter(
            (kb: { type?: string | null }) => kb?.type !== 'project_workspace',
          );
        }
      }
    }

    await throwIfExecutionAborted('message history loading');

    // 12. Upload external files to S3 and collect file IDs
    let fileIds: string[] | undefined;
    let imageList: Array<{ alt: string; id: string; url: string }> | undefined;
    // arckep (chat-next-redesign, E1): документы текущего сообщения с текстом — для MessageContent
    // (история берёт их из базы через documents, а текущее сообщение собирается здесь в памяти)
    let fileList:
      | Array<{
          content?: string;
          fileType: string;
          id: string;
          name: string;
          size: number;
          url: string;
        }>
      | undefined;
    // arckep (19.10.2026): оригиналы вложений с устойчивыми адресами — модель вставляет их в HTML-предпросмотр
    // или качает в песочнице. Сохраняется в metadata user-сообщения (живёт в истории), в текст человека не попадает.
    const attachmentRefs: MessageAttachmentRef[] = [];
    // One entry per user file. PDF pages and slices of a tall image share their parent's tag.
    const mentioned = /(?<![\p{L}\p{N}_.@])@(?:Фото|Видео|Аудио|Файл)\d+(?![\p{L}\p{N}_])/u.test(
      prompt,
    );
    const studioFiles: { ids: string[]; name?: string; source?: string; tag: string }[] = [];
    const counts = { Аудио: 0, Видео: 0, Файл: 0, Фото: 0 };
    // arckep (19.10.2026): описание макета PDF — только в сообщение для модели (в памяти), в базу не пишется
    const pdfLayouts: LayoutInfo[] = [];

    // PDF: страницы картинками (для модели со зрением) идут сообщению, вшитые картинки — только в список вложений;
    // строка самого PDF получает пометку, если страницы ещё рисуются
    const attachPdf = async (pdf: PdfJob, ref: MessageAttachmentRef) => {
      const processed = await this.processPdf(pdf);
      for (const page of processed.pages) {
        fileIds!.push(page.id);
        imageList!.push(page);
      }
      attachmentRefs.push(
        processed.pending ? { ...ref, note: PDF_PAGES_PENDING_NOTE } : ref,
        ...processed.images,
      );
      if (processed.layout) pdfLayouts.push(processed.layout);
    };

    if (files && files.length > 0) {
      fileIds = [];
      imageList = [];
      fileList = [];

      for (const file of files) {
        await throwIfExecutionAborted('file upload');

        const mimeType = file.mimeType || (file.name ? mime.getType(file.name) : null) || undefined;
        const firstPart = fileIds.length;
        let source: string | undefined;
        let sourceName: string | undefined;
        let image = false;
        try {
          // arckep (chat-next-redesign, E1): файл пользователя из REST — без повторной загрузки
          if (file.fileId) {
            fileIds.push(file.fileId);
            const name = file.name || (mimeType?.startsWith('image/') ? 'image' : 'file');
            if (mimeType?.startsWith('image/') && mimeType !== 'image/svg+xml') {
              if (file.url) {
                image = true;
                imageList.push({ alt: file.name || 'image', id: file.fileId, url: file.url });
                attachmentRefs.push({ mime: mimeType, name, url: fileAddress(file.fileId) });
              }
            } else {
              fileList.push({
                content: officeFileIds.includes(file.fileId)
                  ? undefined
                  : await this.parseDocumentQuietly(file.fileId, mimeType),
                fileType: mimeType ?? 'application/octet-stream',
                id: file.fileId,
                name: file.name || 'file',
                size: file.size ?? 0,
                url: file.url ?? '',
              });
              const ref = { mime: mimeType, name, url: fileAddress(file.fileId) };
              if (mimeType === 'application/pdf') {
                await attachPdf(
                  {
                    fileId: file.fileId,
                    fileService,
                    model,
                    name: file.name || 'file.pdf',
                    provider,
                  },
                  ref,
                );
              } else {
                attachmentRefs.push(ref);
              }
            }
            continue;
          }

          const result = await ingestAttachment(file, fileService, this.userId);

          if (result.isImage) {
            image = true;
            // Длинная картинка пришла кусками (imageSlicing.ts): все куски сообщению, по порядку сверху вниз
            const parts = result.images?.length
              ? result.images
              : [
                  {
                    fileId: result.fileId,
                    height: 0,
                    index: 1,
                    mimeType: mimeType ?? 'image/png',
                    name: file.name || 'image',
                    resolvedUrl: result.resolvedUrl,
                    total: 1,
                    width: 0,
                  },
                ];
            for (const image of parts) {
              fileIds.push(image.fileId);
              imageList.push({
                alt: imagePartAlt(file.name || 'image', image),
                id: image.fileId,
                url: image.resolvedUrl,
              });
            }

            // В списке — ОРИГИНАЛ: файл человека по присланному адресу; нет такого, а сохранённая копия — те же байты,
            // тогда она сама; иначе (внешняя картинка, ужатая или разрезанная) — сохранённые куски с пометкой «копия»
            const own = await this.findOwnFileByUrl(fileService, file.url);
            if (own) {
              source = own.id;
              sourceName = own.name || file.name || 'image';
              attachmentRefs.push({
                height: result.source?.height,
                mime: own.fileType ?? mimeType,
                name: own.name || file.name || 'image',
                url: fileAddress(own.id),
                width: result.source?.width,
              });
            } else if (result.unchanged) {
              attachmentRefs.push({
                height: result.source?.height,
                mime: mimeType,
                name: file.name || 'image',
                url: fileAddress(result.fileId),
                width: result.source?.width,
              });
            } else {
              for (const image of parts) {
                attachmentRefs.push({
                  height: image.height || undefined,
                  mime: image.mimeType,
                  name: image.name,
                  note: 'копия, оригинал не сохранён',
                  url: fileAddress(image.fileId),
                  width: image.width || undefined,
                });
              }
            }
          } else {
            fileIds.push(result.fileId);
            fileList.push({
              content: await this.parseDocumentQuietly(result.fileId, mimeType),
              fileType: mimeType ?? 'application/octet-stream',
              id: result.fileId,
              name: file.name || 'file',
              size: file.size ?? 0,
              url: result.resolvedUrl || file.url || '',
            });
            const ref = {
              mime: mimeType,
              name: file.name || 'file',
              url: fileAddress(result.fileId),
            };
            if (mimeType === 'application/pdf') {
              await attachPdf(
                {
                  fileId: result.fileId,
                  fileService,
                  model,
                  name: file.name || 'file.pdf',
                  provider,
                },
                ref,
              );
            } else {
              attachmentRefs.push(ref);
            }
          }
        } catch (error) {
          if (mentioned) throw error;
          log('execAgent: failed to ingest file %s: %O', file.name || file.url, error);
        } finally {
          // Editing a plain message can introduce its first mention after a reload.
          if (fileIds.length > firstPart) {
            const kind = image
              ? 'Фото'
              : mimeType?.startsWith('audio/')
                ? 'Аудио'
                : mimeType?.startsWith('video/')
                  ? 'Видео'
                  : 'Файл';
            studioFiles.push({
              ids: fileIds.slice(firstPart),
              name: sourceName,
              source,
              // Картинка персонажа зовётся его именем и номера «@Фото» не занимает. Чат студии шлёт картинки
              // адресом: номер исходного файла тогда известен только после разбора (`source`).
              tag:
                studioCharacters?.find(
                  (item) =>
                    item.file_id && (item.file_id === file.fileId || item.file_id === source),
                )?.tag ?? '@' + kind + ++counts[kind],
            });
          }
        }
      }

      if (fileIds.length > 0) {
        log('execAgent: uploaded %d files to S3', fileIds.length);
      }
      if (imageList.length === 0) imageList = undefined;
      if (fileList.length === 0) fileList = undefined;

      // arckep (#bug-383): different files with one name get different names in the list and in the sandbox
      if (attachmentRefs.length > 0) {
        try {
          const mounted = new Set([
            ...fileIds,
            ...studioFiles.flatMap((group) => (group.source ? [group.source] : [])),
          ]);
          const earlier = await topicAttachmentRefs(this.db, this.userId, topicId);
          attachmentRefs.splice(
            0,
            attachmentRefs.length,
            ...uniqueAttachmentRefs(earlier, attachmentRefs, mounted),
          );
        } catch (error) {
          log('execAgent: failed to check attachment names: %O', error);
        }
      }
    }

    if (params.disableTools) {
      log('execAgent: tools disabled by disableTools flag, skipping all tool discovery');
    } else {
      // 5a. Get installed plugins from database
      const installedPlugins = await this.pluginModel.query();
      log('execAgent: got %d installed plugins', installedPlugins.length);

      // arckep (19.10.2026): ссылка на Figma (и другие узнаваемые ссылки, arckepLinkConnectors.ts) в ПОСЛЕДНЕМ
      // сообщении человека. Подключение установлено и с токеном — включаем его сразу, как «Поиск Arckep»: схемы
      // инструментов в первом шаге, без activateTools (раньше модель отвечала «не могу открыть Figma» и звала
      // инструменты только после просьбы проверить ещё раз). Подключения нет или токен не вставлен — на этот ход
      // одна строка в системной подсказке «подключите…». Место — здесь, а не в браузере и не в подсказке
      // активатора: только тут известны и установленные подключения, и `disabled_tools` запроса. Боты не
      // трогаем: там ссылку присылает посторонний, а токен — владельца бота.
      // Следующие ходы темы: ссылка в последних сообщениях человека или прежние вызовы подключения в истории
      // включают его снова — «подключённое помнится в теме» (seedActivatedStepToolsFromHistory) знает только шаги
      // activateTools, а включённое здесь сразу их не оставляет. История читается лишь у людей с настроенным
      // подключением из таблицы ссылок и тем же одним запросом, что нужен сборке сообщений.
      if (!isBotConversation) {
        const linkHistory = hasReadyLinkConnector(installedPlugins)
          ? await loadHistoryMessages()
          : undefined;
        const linkConnectors = resolveArckepLinkConnectors({
          excludePluginIds,
          history: linkHistory,
          installedPlugins,
          prompt,
        });
        if (linkConnectors.activate.length > 0) {
          pickedPluginIds.push(...linkConnectors.activate);
          agentPlugins = dropExcluded([...new Set([...agentPlugins, ...linkConnectors.activate])]);
          log('execAgent: link connectors activated: %O', linkConnectors.activate);
        }
        if (linkConnectors.setupHints.length > 0) {
          turnNotes.linkSetup = linkConnectors.setupHints.join('\n\n');
          log('execAgent: link connector setup hint added (%d)', linkConnectors.setupHints.length);
        }
      }

      // arckep (19.10.2026): сверка письма с макетом и правки артефакта кусками (`arckep-layout`). Включается сразу,
      // а не по требованию (схема ≈ 0,5 тыс. токенов), когда в теме есть PDF (макет) или HTML-артефакт: модель
      // пишет письмо один раз и зовёт `checkLayout`, а круги правки движок крутит сам, вне переписки. Боты не
      // трогаем: им нечем показывать артефакт. История читается тем же одним запросом, что нужен сборке сообщений.
      if (
        !isBotConversation &&
        isLayoutCheckEnabled() &&
        !excludedPluginIds.has(ArckepLayoutIdentifier)
      ) {
        const layoutHistory = await loadHistoryMessages();
        const isManualArtifacts =
          !excludedPluginIds.has('lobe-artifacts') &&
          ((agentConfig.chatConfig?.skillActivateMode === 'manual' &&
            agentPlugins.includes('lobe-artifacts')) ||
            pickedPluginIds.includes('lobe-artifacts'));
        const hasEagerWorkspaceTextFiles =
          workspaceActive &&
          !excludedPluginIds.has(PROJECT_WORKSPACE_TOOL) &&
          (workspaceSnapshot?.unpinnedCount ?? 0) > 0 &&
          (workspaceSnapshot?.textFilesCount ?? 0) > 0;
        const hasGraphicalWorkspace =
          hasEagerWorkspaceTextFiles &&
          (workspaceSnapshot?.hasGraphicalWorkspace ??
            hasGraphicalWorkspaceFilesInIndexBlock(workspaceSnapshot?.indexBlock));
        if (
          needsLayoutTool({
            files,
            hasGraphicalWorkspace,
            history: layoutHistory,
            isManualArtifacts,
          })
        ) {
          pickedPluginIds.push(ArckepLayoutIdentifier);
          agentPlugins = dropExcluded([...new Set([...agentPlugins, ArckepLayoutIdentifier])]);
          log(
            'execAgent: arckep-layout activated (PDF mockup, visual artifact, or graphical workspace)',
          );
        }
      }

      // 5c. Fetch LobeHub Skills manifests — gated behind trusted-client / market API key.
      // Without credentials this would call market.lobehub.com on every message and log
      // "Missing bearer token" errors. We don't expose LobeHub marketplace at all (arckep
      // fork strips it from the UI), so skip the fetch entirely when not configured.
      if (isTrustedClientEnabled() || process.env.MARKET_API_KEY) {
        try {
          lobehubSkillManifests = await this.marketService.getLobehubSkillManifests();
        } catch (error) {
          log('execAgent: failed to fetch lobehub skill manifests: %O', error);
        }
      }
      log('execAgent: got %d lobehub skill manifests', lobehubSkillManifests.length);

      // 5d. Fetch Klavis tool manifests from database
      try {
        klavisManifests = await this.klavisService.getKlavisManifests();
      } catch (error) {
        log('execAgent: failed to fetch klavis manifests: %O', error);
      }
      log('execAgent: got %d klavis manifests', klavisManifests.length);

      await throwIfExecutionAborted('tool discovery');

      // 5e. Create tools using Server AgentToolsEngine
      hasEnabledKnowledgeBases =
        agentConfig.knowledgeBases?.some(
          (kb: { enabled?: boolean | null }) => kb.enabled === true,
        ) ?? false;

      if ((!workspaceEnabled && !dataGuardProtected) || isBuiltinAgent) {
        try {
          const docs = await this.agentDocumentsService.getAgentDocuments(resolvedAgentId);
          hasAgentDocuments = docs.length > 0;
        } catch {
          // Agent documents check is non-critical
        }
      }

      log('execAgent: isBotConversation=%s', isBotConversation);

      // Build device context for ToolsEngine enableChecker
      const gatewayConfigured = deviceProxy.isConfigured;
      const agentBoundDeviceId = agentConfig.agencyConfig?.boundDeviceId;
      const boundDeviceId = topicBoundDeviceId || agentBoundDeviceId;
      if (gatewayConfigured) {
        try {
          onlineDevices = await deviceProxy.queryDeviceList(this.userId);
          log('execAgent: found %d online device(s)', onlineDevices.length);
        } catch (error) {
          log('execAgent: failed to query device list: %O', error);
        }
      }
      const deviceOnline = onlineDevices.length > 0;

      const toolsContext: ServerAgentToolsContext = {
        installedPlugins,
        isModelSupportToolUse,
      };

      // Keep exact code reachable even if the visible history was compressed.
      const canReadTopicCode =
        studioWebChat &&
        !!appContext?.topicId &&
        isModelSupportToolUse(model, provider) &&
        !excludedPluginIds.has(TopicReferenceIdentifier);
      let hasSavedCode = false;
      if (canReadTopicCode) {
        try {
          hasSavedCode = await topicHasCodeArtifacts(this.db, this.userId, topicId);
        } catch (error) {
          log('execAgent: could not find saved code versions: %O', error);
        }
      }
      const hasCompressedHistory =
        canReadTopicCode &&
        (await loadHistoryMessages()).some((message) => message.role === 'compressedGroup');
      if (hasSavedCode || hasCompressedHistory) {
        pickedPluginIds.push(TopicReferenceIdentifier);
        turnNotes.savedCode = hasSavedCode
          ? `Saved code versions are available for this topic. When continuing or editing earlier code, call getTopicContext with topicId=${JSON.stringify(topicId)} and mode="code_artifacts". Select the requested version from the list, then read its source using its fileId and follow nextOffset until you have the needed code. Use the exact source when editing. If the desired code has no saved version, look it up in the original archive.`
          : `When asked to continue or edit code from compressed history, retrieve the exact original with getTopicContext and topicId=${JSON.stringify(topicId)}, mode="archive" before writing changes.`;
      }
      if (hasSavedCode && enableTextFile && !continuationReceipt) {
        try {
          const store = new TextFileStore(this.db, this.userId, topicId);
          const sources = await store.listEditedSources();
          if (sources.length > 0) {
            turnNotes.editedSources = editedSourcesRule(topicId, sources);
          }
        } catch (error) {
          log('execAgent: could not list edited source files: %O', error);
        }
      }
      const enableProjectWorkspace =
        workspaceActive && !excludedPluginIds.has(PROJECT_WORKSPACE_TOOL);
      const hasTopicReference =
        /refer_topic/.test(prompt ?? '') || hasSavedCode || hasCompressedHistory;
      agentPlugins = [
        ...new Set([
          ...agentPlugins,
          ...(enableProjectWorkspace ? [PROJECT_WORKSPACE_TOOL] : []),
          ...(hasTopicReference ? ['lobe-topic-reference'] : []),
          ...(isBotConversation ? [MessageToolIdentifier] : []),
        ]),
      ];

      // Derive activeDeviceId from device context:
      // 1. If this run explicitly requested a device and that device is online, use it
      // 2. Otherwise, if the current topic has a bound device and it is online, use that
      // 3. Otherwise, fall back to the agent-level bound device when it is online
      // 4. Otherwise, in IM/Bot scenarios, auto-activate only when exactly one device is online
      activeDeviceId = boundDeviceId
        ? onlineDevices.some((device) => device.deviceId === boundDeviceId)
          ? boundDeviceId
          : undefined
        : (discordContext || botContext) && onlineDevices.length === 1
          ? onlineDevices[0].deviceId
          : undefined;

      const turnHistory = await loadTurnHistory();
      // Отправленное теме раньше проходит те же проверки, что и включённое сейчас (память, устройство и прочее).
      const sentToolIds = rememberedToolIds(turnHistory);
      const toolsEngine = createServerAgentToolsEngine(toolsContext, {
        additionalManifests: [...lobehubSkillManifests, ...klavisManifests],
        agentConfig: {
          chatConfig: agentConfig.chatConfig ?? undefined,
          plugins: sentToolIds.length > 0 ? [...agentPlugins, ...sentToolIds] : agentPlugins,
        },
        deviceContext: gatewayConfigured
          ? {
              autoActivated: activeDeviceId ? true : undefined,
              boundDeviceId,
              deviceOnline,
              gatewayConfigured: true,
            }
          : undefined,
        globalMemoryEnabled,
        hasAgentDocuments,
        hasEnabledKnowledgeBases,
        isBotConversation,
        model,
        provider,
      });

      // 5f. Generate tools and manifest map
      //
      // arckep (план chat-next-redesign, F5, 18.10.2026): в серверном пути, как и в браузерном чате
      // (streamingExecutor.ts, arckepLazyToolIds), тяжёлые инструменты не грузятся с первого шага —
      // они только перечислены в <available_tools>, и модель подключает их activateTools (разбор
      // docs/external/chat-next-tools-review-2026-10-18.md: 28 тыс. токенов описаний на каждом шаге).
      // Инструменты, выбранные на сообщение (additionalPluginIds), включаются сразу. lobe-page-agent без
      // открытой страницы бесполезен — в серверном пути его нет; lobe-message — только у ботов, lobe-cron —
      // у ботов и (ARCKEP_CHAT_CRON=1) в обычном чате.
      // Боты и встроенные помощники (кроме inbox) сохраняют свой набор, как в браузере.
      const keepsOwnToolSet = keepsOwnToolSetFor(agentConfig.slug, isBotConversation);
      // arckep (19.10.2026, задачи по расписанию): lobe-cron в обычном чате — за ARCKEP_CHAT_CRON=1 (тогда он
      // «ленивый», см. arckepLazyToolIds). Внутри запуска по расписанию (trigger 'cron') скрыт всегда:
      // задача не плодит задачи. У ботов, как и раньше, виден.
      const hideCron = trigger === 'cron' || (!isBotConversation && !isArckepChatCron());
      const restHiddenToolIds = [
        PageAgentIdentifier,
        ...(isBotConversation ? [] : [MessageToolIdentifier]),
        ...(hideCron ? [CronManifest.identifier] : []),
      ];
      const pickedToolIds = new Set(pickedPluginIds);
      // Подключения студии mcp-arckep-studio-* (F6) — по требованию, как и встроенные тяжёлые инструменты.
      // Подключения студии откладываются и у ботов (F7, 19.10): их 51 инструмент сразу — это десятки тысяч
      // токенов на каждое сообщение, а помощник по умолчанию с ботом — тот же, что и в чате студии.
      const studioConnectorIds = (agentConfig.plugins || []).filter((id) =>
        id.startsWith(ARCKEP_STUDIO_CONNECTOR_PREFIX),
      );
      // arckep (19.10.2026, постоянная нагрузка): к ленивым прибавляются остальные подключения MCP человека
      // (кроме E2B — ARCKEP_EAGER_MCP_TOOL_IDS), а база знаний и ссылки на темы — только по делу.
      // Статистика за 60 дней: Wordstat вызывали 1 раз (грузился сразу у 284 помощников), ссылки на темы —
      // 2 раза; без включённых баз знаний KB-инструмент впустую занимал первый шаг. Боты и встроенные
      // помощники (keepsOwnToolSet) сохраняют свой набор, как и раньше. В ручном режиме навыков активатор
      // выключен — подключить отложенное нечем, поэтому новые категории остаются в первом шаге.
      const defersLightweight = !keepsOwnToolSet && !isManualMode;
      const lazyMcpConnectorIds = defersLightweight
        ? (agentConfig.plugins || []).filter(isArckepLazyMcpConnectorId)
        : [];
      const hasTruncatedAttachments = hasTruncatedFileAttachments({
        fileList: resume ? undefined : fileList,
        historyMessages,
      });
      const lazyOnDemandToolIds = defersLightweight
        ? [
            ...(hasEnabledKnowledgeBases || hasTruncatedAttachments
              ? []
              : [KnowledgeBaseIdentifier]),
            ...(hasTopicReference ? [] : [TopicReferenceIdentifier]),
          ]
        : [];
      // arckep (19.10.2026): у модели с платным встроенным поиском «Поиск Arckep» — вторым, по требованию: модель
      // сама выбирает, каким искать (offersArckepSearchChoice). Не установлен у человека — манифеста нет, не
      // предлагается.
      if (defersLightweight && (await offersArckepSearchChoice(agentConfig, model, provider))) {
        lazyOnDemandToolIds.push(ARCKEP_WEB_SEARCH_CONNECTOR);
      }
      // arckep (30.12.2026, #bug-406): Flash со встроенным поиском получает по требованию только чтение страниц.
      // Человек сам включил «Поиск Arckep» помощнику или на сообщение — остаётся полный набор.
      if (
        keepsPageReading ||
        (defersLightweight &&
          !pickedToolIds.has(ARCKEP_WEB_SEARCH_CONNECTOR) &&
          !agentConfig.plugins?.includes(ARCKEP_WEB_SEARCH_CONNECTOR) &&
          (await offersArckepPageReading(agentConfig, model, provider)))
      ) {
        const webManifest = toolsEngine.getPluginManifest(ARCKEP_WEB_SEARCH_CONNECTOR);
        const pageManifest = webManifest && buildPageReadingManifest(webManifest);
        if (pageManifest) {
          toolsEngine.addPluginManifest(pageManifest);
          if (!keepsPageReading) lazyOnDemandToolIds.push(ARCKEP_WEB_SEARCH_CONNECTOR);
        }
      }
      // Прежняя встроенная «Студия» (arckep-studio) заменена подключениями mcp-arckep-studio-*: если они
      // у помощника есть, старую не предлагаем вовсе — иначе у модели два набора инструментов для картинок
      // и устаревший estimateImage → createImage. Без подключений остаётся запасным путём.
      const hideLegacyStudio =
        !keepsOwnToolSet &&
        studioConnectorIds.length > 0 &&
        !pickedToolIds.has(ArckepStudioIdentifier);
      const hideLegacyAgentDocs = (workspaceEnabled || dataGuardProtected) && !isBuiltinAgent;
      const hideProjectWorkspace = !workspaceActive;
      const hiddenToolIds = [
        ...restHiddenToolIds,
        ...excludedPluginIds,
        ...(hideLegacyStudio ? [ArckepStudioIdentifier] : []),
        ...(hideLegacyAgentDocs ? [AgentDocumentsIdentifier] : []),
        ...(hideProjectWorkspace ? [PROJECT_WORKSPACE_TOOL] : []),
      ];
      disabledToolIds = [...new Set(hiddenToolIds)];
      // arckep (19.10.2026): инструменты навыков (lobe-skills) не в постоянной части запроса. Манифест лежит в
      // карте, чтобы `activateSkill` мог подключить инструменты вместе с навыком, у которого есть справочники
      // или скрипты; в <available_tools> они не перечисляются (buildToolDiscoveryConfig).
      // «Мои навыки» (arckep-skills — сохранить навык по просьбе человека) в <available_tools> есть, но
      // тоже по требованию; ботам он не нужен.
      // «Подключения» (arckep-connectors, 19.10.2026, этап 3 — поиск подключения для человека, карточка «Подключить»)
      // — там же и тоже по требованию; ботам карточки показать негде.
      const skillToolIds = isArckepHeadlessTools()
        ? [
            SkillsIdentifier,
            ...(keepsOwnToolSet ? [] : [ArckepSkillsIdentifier, ArckepConnectorsIdentifier]),
          ]
        : [];
      const lazyToolIds = getDeferredToolIds({
        candidates: keepsOwnToolSet
          ? [...studioConnectorIds, ...skillToolIds]
          : [
              ...arckepLazyToolIds,
              ...studioConnectorIds,
              ...lazyMcpConnectorIds,
              ...lazyOnDemandToolIds,
              ...skillToolIds,
            ],
        configuredToolIds: dropExcluded(agentConfig.plugins || []),
        hiddenToolIds,
        isManualMode,
        pickedToolIds,
      });

      // Only a scoped, committed continuation gets the writer on step one.
      // Saved agent plugins and tools picked by a client must follow the same discovery path.
      if (enableTextFile && !continuationReceipt) lazyToolIds.push(TEXT_FILE_TOOL);
      if (
        enableProjectWorkspace &&
        (workspaceSnapshot?.unpinnedCount ?? 0) === 0 &&
        !isManualMode &&
        !pickedToolIds.has(PROJECT_WORKSPACE_TOOL) &&
        !continuationReceipt &&
        !lazyToolIds.includes(PROJECT_WORKSPACE_TOOL)
      ) {
        lazyToolIds.push(PROJECT_WORKSPACE_TOOL);
      }

      const pluginIds = dropExcluded([
        ...(agentConfig.plugins || []),
        ...pickedPluginIds,
        ...(enableProjectWorkspace ? [PROJECT_WORKSPACE_TOOL] : []),
        LocalSystemManifest.identifier,
        RemoteDeviceManifest.identifier,
        ...(isBotConversation ? [MessageToolIdentifier] : []),
      ]).filter((id) => !hiddenToolIds.includes(id));
      log('execAgent: agent configured plugins: %O', pluginIds);

      const eagerToolIds = pluginIds.filter((id) => !lazyToolIds.includes(id));
      const excludeDefaultToolIds = [
        ...(isManualMode ? manualModeExcludeToolIds : []),
        ...lazyToolIds,
        ...hiddenToolIds,
      ];

      const useReadOnlyKnowledgeBase =
        defersLightweight &&
        !continuationReceipt &&
        !hasEnabledKnowledgeBases &&
        hasTruncatedAttachments &&
        !pickedToolIds.has(KnowledgeBaseIdentifier) &&
        !excludedPluginIds.has(KnowledgeBaseIdentifier);
      if (
        useReadOnlyKnowledgeBase &&
        typeof toolsEngine.getPluginManifest === 'function' &&
        typeof toolsEngine.addPluginManifest === 'function'
      ) {
        const kbManifest = toolsEngine.getPluginManifest(KnowledgeBaseIdentifier);
        if (kbManifest) {
          toolsEngine.addPluginManifest(buildReadOnlyKnowledgeBaseManifest(kbManifest));
        }
      }

      const useReadOnlyProjectWorkspace =
        enableProjectWorkspace &&
        !continuationReceipt &&
        (workspaceSnapshot?.unpinnedCount ?? 0) > 0 &&
        (workspaceSnapshot?.textFilesCount ?? 0) === 0 &&
        (workspaceSnapshot?.documentFilesCount ?? 0) > 0;
      if (useReadOnlyProjectWorkspace && typeof toolsEngine.addPluginManifest === 'function') {
        const wsManifest =
          typeof toolsEngine.getPluginManifest === 'function'
            ? (toolsEngine.getPluginManifest(PROJECT_WORKSPACE_TOOL) ?? ProjectWorkspaceManifest)
            : ProjectWorkspaceManifest;
        toolsEngine.addPluginManifest(buildReadOnlyProjectWorkspaceManifest(wsManifest as any));
      }

      toolsResult = toolsEngine.generateToolsDetailed({
        excludeDefaultToolIds: excludeDefaultToolIds.length > 0 ? excludeDefaultToolIds : undefined,
        model,
        provider,
        ...(continuationReceipt ? { skipDefaultTools: true } : {}),
        toolIds: continuationReceipt
          ? dropExcluded([TEXT_FILE_TOOL, TopicReferenceIdentifier])
          : eagerToolIds,
      });

      // arckep: начало запроса задаёт первое сообщение темы, остальное дописывается к своему (promptTurn.ts).
      const neededToolIds = toolsResult.enabledToolIds;
      const plansTurn = !continuationReceipt && isModelSupportToolUse(model, provider);
      if (plansTurn) {
        const allowed = new Set(
          sentToolIds.length > 0
            ? toolsEngine.generateToolsDetailed({
                model,
                provider,
                skipDefaultTools: true,
                toolIds: sentToolIds,
              }).enabledToolIds
            : [],
        );
        const plan = planTurnTools({
          configuredToolIds: agentConfig.plugins ?? [],
          enabledToolIds: neededToolIds,
          history: turnHistory,
          isAvailable: (id) =>
            allowed.has(id) &&
            !hiddenToolIds.includes(id) &&
            !(isManualMode && manualModeExcludeToolIds.includes(id)) &&
            // платный поиск человек выключает переключателем: остаётся, только если предлагается и сейчас
            !(id === ARCKEP_WEB_SEARCH_CONNECTOR && !lazyToolIds.includes(id)),
        });
        if (plan.late.length > 0 || plan.head.join() !== neededToolIds.join()) {
          // Описания нужны всем: подключённое самой моделью восстановится из истории по карте манифестов.
          const enabled = new Map(toolsResult.enabledManifests?.map((m) => [m.identifier, m]));
          const manifestsOf = (ids: string[]) =>
            ids.flatMap((id) => enabled.get(id) ?? toolsEngine.getPluginManifest?.(id) ?? []);
          const head = manifestsOf(plan.head);
          toolsResult = {
            enabledManifests: [
              ...new Set([
                ...enabled.values(),
                ...head,
                ...manifestsOf(plan.late.map((tool) => tool.id)),
              ]),
            ],
            enabledToolIds: head.map((m) => m.identifier),
            tools: head.flatMap((m) => generateToolsFromManifest(m)),
          };
        }
        lateTools = plan.late;
        turnTools = plan.record;
      }
      tools = toolsResult.tools;

      log('execAgent: enabled tool ids: %O (lazy: %O)', toolsResult.enabledToolIds, lazyToolIds);

      // arckep (19.10.2026, этап 3, п. 3.Д): свой инструмент человека (`umcp-*`), включённый сразу (выбран на
      // сообщение), несёт чужие описания в первый же шаг — тема помечается до ответа модели. Вернувшийся из истории —
      // тоже: у ветки темы история скопирована, а пометки нет.
      await markTopicIfUserMcp(this.db, this.userId, topicId, [
        ...new Set([
          ...neededToolIds,
          ...toolsResult.enabledToolIds,
          ...lateTools.map((tool) => tool.id),
        ]),
      ]);

      const enabledManifests = toolsResult.enabledManifests ?? [];
      enabledManifests.forEach((manifest) => {
        toolManifestMap[manifest.identifier] = manifest;
      });
      if (useReadOnlyProjectWorkspace) {
        // Step 0 tools keep only listProjectFiles + readProjectFile, while manifestMap retains
        // the full 6-tool manifest so activateTools(['arckep-workspace']) unlocks writeProjectFile.
        toolManifestMap[PROJECT_WORKSPACE_TOOL] = ProjectWorkspaceManifest as any;
      }

      // Ленивые инструменты — в карту манифестов: активатор перечисляет их в <available_tools> и
      // подключает по activateTools; в tools первого шага их нет. Инструмент памяти при выключенной
      // памяти не предлагается вовсе (как и раньше, когда он не попадал в tools).
      if (!continuationReceipt) {
        for (const id of lazyToolIds) {
          if (toolManifestMap[id]) continue;
          // выключенное человеком на это сообщение не предлагается и не возвращается из истории темы
          if (excludedPluginIds.has(id)) continue;
          if (id === 'lobe-user-memory' && !globalMemoryEnabled) continue;
          const manifest =
            typeof toolsEngine.getPluginManifest === 'function'
              ? (toolsEngine.getPluginManifest(id) ??
                (id === PROJECT_WORKSPACE_TOOL ? (ProjectWorkspaceManifest as any) : undefined))
              : id === PROJECT_WORKSPACE_TOOL
                ? (ProjectWorkspaceManifest as any)
                : undefined;
          if (manifest) toolManifestMap[id] = manifest;
        }
      }

      // arckep: манифест `arckep-layout` кладётся в карту операции (но скрыт из `<available_tools>`),
      // чтобы `activateSkill({ name: 'Artifacts' })` на первом ходе создания HTML-артефакта мог подключить
      // `writeArtifact` / `editArtifact` / `checkLayout` в `activatedStepTools`.
      if (
        !isBotConversation &&
        isLayoutCheckEnabled() &&
        !excludedPluginIds.has(ArckepLayoutIdentifier) &&
        (!excludedPluginIds.has('lobe-artifacts') || enableProjectWorkspace) &&
        !toolManifestMap[ArckepLayoutIdentifier] &&
        typeof toolsEngine.getPluginManifest === 'function'
      ) {
        const layoutManifest = toolsEngine.getPluginManifest(ArckepLayoutIdentifier);
        if (layoutManifest) {
          toolManifestMap[ArckepLayoutIdentifier] = layoutManifest;
        }
      }

      const lateToolIds = lateTools.map((tool) => tool.id);
      if (
        plansTurn &&
        [...toolsResult.enabledToolIds, ...lateToolIds].includes(LobeActivatorIdentifier)
      ) {
        const offers = planOfferedTools({
          discoverableToolIds: discoverableToolIds(
            { disabledToolIds, manifestMap: toolManifestMap },
            toolsResult.enabledToolIds,
          ),
          history: turnHistory,
          placedToolIds: lateToolIds,
        });
        offeredToolIds = offers.offered;
        turnTools = { ...turnTools, ...offers.record };
        if (offers.fresh.length > 0) {
          turnNotes.offeredTools = availableToolsPrompts(
            offers.fresh.map((id) => toToolDiscoveryMeta(id, toolManifestMap[id])),
          );
        }
      }

      for (const manifest of lobehubSkillManifests) {
        toolSourceMap[manifest.identifier] = 'lobehubSkill';
      }
      for (const manifest of klavisManifests) {
        toolSourceMap[manifest.identifier] = 'klavis';
      }

      log(
        'execAgent: generated %d tools, %d lobehub skills, %d klavis tools',
        tools?.length ?? 0,
        lobehubSkillManifests.length,
        klavisManifests.length,
      );
    }

    // Inject client function tools from Response API
    const CLIENT_FN_IDENTIFIER = 'lobe-client-fn';
    if (functionTools?.length) {
      for (const ft of functionTools) {
        tools?.push({
          function: {
            description: ft.description,
            name: `${CLIENT_FN_IDENTIFIER}____${ft.name}`,
            parameters: ft.parameters,
          },
          type: 'function',
        });
      }
      toolSourceMap[CLIENT_FN_IDENTIFIER] = 'client';
      toolManifestMap[CLIENT_FN_IDENTIFIER] = {
        api: functionTools.map((ft) => ({
          description: ft.description ?? '',
          name: ft.name,
          parameters: ft.parameters ?? {},
        })),
        identifier: CLIENT_FN_IDENTIFIER,
        meta: { title: 'Client Functions' },
        type: 'default',
      };
      toolsResult.enabledToolIds.push(CLIENT_FN_IDENTIFIER);
    }

    // Override RemoteDevice manifest's systemRole with dynamic device list prompt
    // The manifest is already included/excluded by ToolsEngine enableChecker
    if (toolManifestMap[RemoteDeviceManifest.identifier]) {
      toolManifestMap[RemoteDeviceManifest.identifier] = {
        ...toolManifestMap[RemoteDeviceManifest.identifier],
        systemRole: generateSystemPrompt(onlineDevices),
      };
    }

    // arckep (19.10.2026): в движке без интерфейса (ARCKEP_HEADLESS_TOOLS=1) магазина навыков нет —
    // промпт активатора без блока skill_store_discovery и строк SKILL-FIRST / «search the Skill
    // Marketplace first», иначе модель просит подключить скрытый lobe-skill-store. Браузерный путь
    // собирает манифесты сам и этого не касается.
    if (isArckepHeadlessTools() && toolManifestMap[LobeActivatorIdentifier]) {
      toolManifestMap[LobeActivatorIdentifier] = {
        ...toolManifestMap[LobeActivatorIdentifier],
        systemRole: systemPromptHeadless,
      };
    }

    // 9.4. Fetch device system info for placeholder variable replacement
    let deviceSystemInfo: Record<string, string> = {};
    if (activeDeviceId) {
      try {
        const systemInfo = await deviceProxy.queryDeviceSystemInfo(this.userId, activeDeviceId);
        if (systemInfo) {
          const activeDevice = onlineDevices.find((d) => d.deviceId === activeDeviceId);
          deviceSystemInfo = {
            arch: systemInfo.arch,
            desktopPath: systemInfo.desktopPath,
            documentsPath: systemInfo.documentsPath,
            downloadsPath: systemInfo.downloadsPath,
            homePath: systemInfo.homePath,
            hostname: activeDevice?.hostname ?? 'unknown',
            musicPath: systemInfo.musicPath,
            picturesPath: systemInfo.picturesPath,
            platform: activeDevice?.platform ?? 'unknown',
            userDataPath: systemInfo.userDataPath,
            videosPath: systemInfo.videosPath,
            workingDirectory: systemInfo.workingDirectory,
          };
          log('execAgent: fetched device system info for %s', activeDeviceId);
        }
      } catch (error) {
        log('execAgent: failed to fetch device system info: %O', error);
      }
    }

    // 9.5. Build Agent Management context if agent-management tool is enabled
    const isAgentManagementEnabled = toolsResult.enabledToolIds?.includes('lobe-agent-management');
    let agentManagementContext;
    if (isAgentManagementEnabled) {
      // Query user's enabled models from database
      const aiModelModel = new AiModelModel(this.db, this.userId);
      const allUserModels = await aiModelModel.getAllModels();

      // Filter only enabled chat models and group by provider
      const providerMap = new Map<
        string,
        {
          id: string;
          models: Array<{ abilities?: any; description?: string; id: string; name: string }>;
          name: string;
        }
      >();

      for (const userModel of allUserModels) {
        // Only include enabled chat models
        if (!userModel.enabled || userModel.type !== 'chat') continue;

        // Get model info from LOBE_DEFAULT_MODEL_LIST for full metadata
        const modelInfo = LOBE_DEFAULT_MODEL_LIST.find(
          (m) => m.id === userModel.id && m.providerId === userModel.providerId,
        );

        if (!providerMap.has(userModel.providerId)) {
          providerMap.set(userModel.providerId, {
            id: userModel.providerId,
            models: [],
            name: userModel.providerId, // TODO: Map to friendly provider name
          });
        }

        const provider = providerMap.get(userModel.providerId)!;
        provider.models.push({
          abilities: userModel.abilities || modelInfo?.abilities,
          description: modelInfo?.description,
          id: userModel.id,
          name: userModel.displayName || modelInfo?.displayName || userModel.id,
        });
      }

      // Build availablePlugins from all plugin sources
      // Exclude only truly internal tools (agent-management itself, agent-builder, page-agent)
      const INTERNAL_TOOLS = new Set([
        'lobe-agent-management', // Don't show agent-management in its own context
        'lobe-agent-builder', // Used for editing current agent, not for creating new agents
        'lobe-group-agent-builder', // Used for editing current group, not for creating new agents
        'lobe-page-agent', // Page-editor specific tool
      ]);

      const availablePlugins = [
        // All builtin tools (including hidden ones like web-browsing, cloud-sandbox)
        ...builtinTools
          .filter((tool) => !INTERNAL_TOOLS.has(tool.identifier))
          .map((tool) => ({
            description: tool.manifest.meta?.description,
            identifier: tool.identifier,
            name: tool.manifest.meta?.title || tool.identifier,
            type: 'builtin' as const,
          })),
        // Lobehub Skills
        ...lobehubSkillManifests.map((manifest) => ({
          description: manifest.meta?.description,
          identifier: manifest.identifier,
          name: manifest.meta?.title || manifest.identifier,
          type: 'lobehub-skill' as const,
        })),
        // Klavis tools
        ...klavisManifests.map((manifest) => ({
          description: manifest.meta?.description,
          identifier: manifest.identifier,
          name: manifest.meta?.title || manifest.identifier,
          type: 'klavis' as const,
        })),
      ];

      agentManagementContext = {
        availablePlugins,
        // Limit to first 5 providers to avoid context bloat
        availableProviders: Array.from(providerMap.values()).slice(0, 5),
      };

      log(
        'execAgent: built agentManagementContext with %d providers and %d plugins',
        agentManagementContext.availableProviders.length,
        agentManagementContext.availablePlugins.length,
      );
    }

    await throwIfExecutionAborted('tool preparation');

    if (
      Boolean(
        (chatConfigOverride as { deepseekDataGuardProtected?: boolean } | undefined)
          ?.deepseekDataGuardProtected ||
        (agentConfig.chatConfig as { deepseekDataGuardProtected?: boolean } | undefined)
          ?.deepseekDataGuardProtected,
      ) &&
      topicId
    ) {
      try {
        const [{ and, eq, sql }, { topics }] = await Promise.all([
          import('drizzle-orm'),
          import('@/database/schemas'),
        ]);
        await this.db
          .update(topics)
          .set({
            metadata: sql`jsonb_set(CASE WHEN jsonb_typeof(${topics.metadata}) = 'object' THEN ${topics.metadata} ELSE '{}'::jsonb END, '{dataGuardProtected}', 'true'::jsonb, true)`,
          })
          .where(and(eq(topics.id, topicId), eq(topics.userId, this.userId)));
      } catch (error) {
        log('execAgent: failed to mark topic %s as dataGuardProtected: %O', topicId, error);
      }
    }

    const userMemory = await loadUserMemory(
      this.db,
      this.userId,
      globalMemoryEnabled &&
        agentConfig.chatConfig?.memory?.enabled !== false &&
        !excludedPluginIds.has('lobe-user-memory'),
    );

    // arckep (19.10.2026): страницы и картинки PDF, подготовленные уже после отправки старого сообщения
    try {
      await this.enrichHistoryWithPdf(historyMessages, model, provider, fileService);
    } catch (error) {
      log('execAgent: history pdf enrichment failed: %O', error);
    }

    await throwIfExecutionAborted('message creation');

    // 13. Create user message in database
    // Include threadId if provided (for SubAgent task execution in isolated Thread)
    const workspaceDelta =
      !resume && workspaceSnapshot?.workspaceDelta ? workspaceSnapshot.workspaceDelta : undefined;
    const dynamicSystemAppend =
      useDynamicSystemAppend && dynamicSystemAppendParts.length > 0
        ? dynamicSystemAppendParts.filter(Boolean).join('\n\n')
        : undefined;

    const notes = continuationReceipt
      ? turnNotes
      : planTurnNotes(await loadTurnHistory(), turnNotes);
    const promptTurn: MessagePromptTurn | undefined =
      (turnTools && Object.keys(turnTools).length > 0) || (notes && Object.keys(notes).length > 0)
        ? { ...turnTools, ...(notes ? { notes } : {}) }
        : undefined;

    const userMessageRecord = resume
      ? undefined
      : await this.messageModel.create({
          agentId: resolvedAgentId,
          content: prompt,
          files: fileIds,
          metadata:
            attachmentRefs.length > 0 ||
            deepseekDocumentIds?.length ||
            studioCharacters?.length ||
            promptTurn ||
            workspaceDelta
              ? {
                  ...(promptTurn ? { promptTurn } : {}),
                  ...(studioCharacters?.length ? { studioCharacters } : {}),
                  ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
                  ...(officeFileIds.length ? { officeFileIds } : {}),
                  ...(studioFiles.length ? { studioFiles } : {}),
                  ...(deepseekDocumentIds?.length
                    ? {
                        deepseek_document_ids: deepseekDocumentIds,
                        ...(parsedDocumentRefs?.length
                          ? { deepseek_documents: parsedDocumentRefs }
                          : {}),
                      }
                    : {}),
                  ...(workspaceDelta ? { workspaceDelta } : {}),
                }
              : undefined,
          role: 'user',
          threadId: appContext?.threadId ?? undefined,
          topicId,
        });
    if (userMessageRecord) {
      log('execAgent: created user message %s', userMessageRecord.id);
    }

    // Продолжение хода своего сообщения не создаёт: добавленное принадлежит последнему сообщению человека.
    const resumedMessage = resume
      ? historyMessages.findLast((message) => message.role === 'user')
      : undefined;
    if (resumedMessage && promptTurn) {
      const merged = mergePromptTurn(readPromptTurn(resumedMessage.metadata), promptTurn);
      resumedMessage.metadata = { ...resumedMessage.metadata, promptTurn: merged };
      try {
        await this.messageModel.updateMetadata(resumedMessage.id, { promptTurn: merged });
      } catch (error) {
        log('execAgent: could not save prompt turn of %s: %O', resumedMessage.id, error);
      }
    }
    const turnMessageId = userMessageRecord?.id ?? resumedMessage?.id;

    // 14. Create assistant message placeholder in database
    // Include threadId if provided (for SubAgent task execution in isolated Thread)
    const assistantMessageRecord = await this.messageModel.create({
      agentId: resolvedAgentId,
      content: LOADING_FLAT,
      model,
      parentId: parentMessageId ?? userMessageRecord?.id,
      provider,
      role: 'assistant',
      threadId: appContext?.threadId ?? undefined,
      topicId,
    });
    log('execAgent: created assistant message %s', assistantMessageRecord.id);
    assistantMessageRef.current = assistantMessageRecord.id;

    // Create user message object for processing (include imageList for vision models)
    const userMessage = {
      content: continuationData ? (prompt ?? '') + CONTINUATION_CONTEXT + continuationData : prompt,
      createdAt: userMessageRecord?.createdAt,
      fileList,
      id: userMessageRecord?.id,
      imageList,
      metadata:
        attachmentRefs.length > 0 ||
        pdfLayouts.length > 0 ||
        deepseekDocumentIds?.length ||
        studioCharacters?.length ||
        promptTurn ||
        workspaceDelta ||
        (fileIds && fileIds.length > 1)
          ? {
              ...(promptTurn ? { promptTurn } : {}),
              ...(studioCharacters?.length ? { studioCharacters } : {}),
              ...(deepseekDocumentIds?.length
                ? {
                    deepseek_document_ids: deepseekDocumentIds,
                    ...(parsedDocumentRefs?.length
                      ? { deepseek_documents: parsedDocumentRefs }
                      : {}),
                  }
                : {}),
              ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
              ...(officeFileIds.length ? { officeFileIds } : {}),
              ...(studioFiles.length ? { studioFiles } : {}),
              ...(fileIds && fileIds.length > 1 ? { attachmentOrder: fileIds } : {}),
              ...(pdfLayouts.length > 0 ? { layouts: pdfLayouts } : {}),
              ...(workspaceDelta ? { workspaceDelta } : {}),
            }
          : undefined,
      role: 'user' as const,
    };

    // Combine history messages with user message
    const allMessages = resume ? historyMessages : [...historyMessages, userMessage];

    log('execAgent: prepared evalContext for executor');

    await throwIfExecutionAborted('operation preparation');

    // 15. Generate operation ID: agt_{timestamp}_{agentId}_{topicId}_{random}
    const timestamp = Date.now();
    const operationId = `op_${timestamp}_${resolvedAgentId}_${topicId}_${nanoid(8)}`;

    const isAnthropicFamily = provider === 'anthropic' || model.toLowerCase().includes('claude');
    let estimatedAnthropicInputTokens: number | undefined;
    if (isAnthropicFamily) {
      let estimatedInputTokens =
        (workspaceSnapshot?.pinnedTokens ?? 0) +
        (workspaceSnapshot?.indexBlock
          ? estimateWorkspaceTokens(neutralizeInlineBase64(workspaceSnapshot.indexBlock))
          : 0) +
        (agentConfig.systemRole
          ? estimateWorkspaceTokens(neutralizeInlineBase64(agentConfig.systemRole))
          : 0) +
        (dynamicSystemAppend
          ? estimateWorkspaceTokens(neutralizeInlineBase64(dynamicSystemAppend))
          : 0) +
        (tools?.length
          ? estimateWorkspaceTokens(neutralizeInlineBase64(JSON.stringify(tools)))
          : 0);

      for (const m of allMessages) {
        if (estimatedInputTokens >= LONG_CONTEXT_CACHE_TTL_THRESHOLD_TOKENS) break;
        if (!m) continue;
        let contentImageCount = 0;
        if (typeof m.content === 'string') {
          if (m.content) {
            estimatedInputTokens += estimateWorkspaceTokens(neutralizeInlineBase64(m.content));
          }
        } else if (Array.isArray(m.content)) {
          for (const part of m.content) {
            if (!part || typeof part !== 'object') continue;
            const rawType = typeof part.type === 'string' ? part.type.toLowerCase() : '';
            if (rawType === 'image_url' || rawType === 'image' || rawType === 'input_image') {
              estimatedInputTokens += IMAGE_TOKEN_ESTIMATE;
              contentImageCount += 1;
            } else if (typeof part.text === 'string' && part.text) {
              estimatedInputTokens += estimateWorkspaceTokens(neutralizeInlineBase64(part.text));
            } else if (typeof part.thinking === 'string' && part.thinking) {
              estimatedInputTokens += estimateWorkspaceTokens(
                neutralizeInlineBase64(part.thinking),
              );
            } else {
              estimatedInputTokens += estimateWorkspaceTokens(
                neutralizeInlineBase64(JSON.stringify(part)),
              );
            }
          }
        } else if (m.content) {
          estimatedInputTokens += estimateWorkspaceTokens(
            neutralizeInlineBase64(JSON.stringify(m.content)),
          );
        }
        if (contentImageCount === 0 && Array.isArray(m.imageList) && m.imageList.length > 0) {
          estimatedInputTokens += m.imageList.length * IMAGE_TOKEN_ESTIMATE;
        }
        if (Array.isArray(m.fileList)) {
          for (const f of m.fileList) {
            if (typeof f?.content === 'string' && f.content) {
              estimatedInputTokens += estimateWorkspaceTokens(
                neutralizeInlineBase64(f.content.slice(0, FILE_PREVIEW_CHARS)),
              );
            }
          }
        }
        if (Array.isArray(m.tools)) {
          estimatedInputTokens += estimateWorkspaceTokens(
            neutralizeInlineBase64(JSON.stringify(m.tools)),
          );
        }
      }
      estimatedAnthropicInputTokens = estimatedInputTokens;
    }
    const topicCacheTtlMs = resolveTopicCacheTtlMs({
      estimatedInputTokens: estimatedAnthropicInputTokens,
      messages: allMessages as any,
      model,
      provider,
      tools,
    });
    const priorMessages = resume ? historyMessages.slice(0, -1) : historyMessages;
    let lastActivityMs = 0;
    for (const m of priorMessages) {
      if (!m || m.role === 'system' || m.content === LOADING_FLAT) continue;
      const rawTs = m.updatedAt ?? m.createdAt;
      if (rawTs === undefined || rawTs === null) continue;
      const ms = new Date(rawTs).getTime();
      if (Number.isFinite(ms) && ms > lastActivityMs) {
        lastActivityMs = ms;
      }
    }
    const rawCurrentTurnTs = resume
      ? (historyMessages.at(-1)?.createdAt ?? historyMessages.at(-1)?.updatedAt)
      : userMessageRecord?.createdAt;
    const parsedCurrentTurnMs =
      rawCurrentTurnTs !== undefined && rawCurrentTurnTs !== null
        ? new Date(rawCurrentTurnTs).getTime()
        : Number.NaN;
    const currentTurnReferenceMs =
      Number.isFinite(parsedCurrentTurnMs) && parsedCurrentTurnMs > 0
        ? parsedCurrentTurnMs
        : timestamp;
    const topicCacheWarm =
      lastActivityMs > 0 &&
      currentTurnReferenceMs >= lastActivityMs &&
      currentTurnReferenceMs - lastActivityMs < topicCacheTtlMs;

    // 16. Create initial context
    const initialContext: AgentRuntimeContext = {
      payload: {
        // Pass assistant message ID so agent runtime knows which message to update
        assistantMessageId: assistantMessageRecord.id,
        isFirstMessage: true,
        message: resume ? [{ content: '' }] : [{ content: prompt }],
        // Pass user message ID as parentMessageId for reference
        parentMessageId: parentMessageId ?? userMessageRecord?.id ?? '',
        // Include tools for initial LLM call
        tools,
      },
      phase: 'user_input' as const,
      session: {
        messageCount: allMessages.length,
        sessionId: operationId,
        status: 'idle' as const,
        stepCount: 0,
      },
    };

    // 17. Log final operation parameters summary
    log(
      'execAgent: creating operation %s with params: model=%s, provider=%s, tools=%d, messages=%d, manifests=%d',
      operationId,
      model,
      provider,
      tools?.length ?? 0,
      allMessages.length,
      Object.keys(toolManifestMap).length,
    );

    // 18. Build OperationSkillSet via SkillEngine
    // Combines builtin skills + user DB skills, filters by platform via enableChecker,
    // and pairs with agent's enabled plugin IDs for downstream SkillResolver consumption.
    let operationSkillSet;
    try {
      const builtinMetas = builtinSkills.map((s) => ({
        content: s.content,
        description: s.description,
        identifier: s.identifier,
        name: s.name,
      }));
      const skillModel = new AgentSkillModel(this.db, this.userId);
      const { data: dbSkills } = await skillModel.findAll();
      const dbMetas = filterUserSkills(dbSkills).map((s) => ({
        description: s.description ?? '',
        identifier: s.identifier,
        name: s.name,
      }));

      const skillEngine = new SkillEngine({
        enableChecker: (skill) => shouldEnableBuiltinSkill(skill.identifier),
        skills: [...builtinMetas, ...dbMetas],
      });
      // arckep (21.10.2026): навыки из agentConfig.plugins (например, lobe-artifacts на 317 помощниках)
      // не разворачиваем в системный промпт каждого сообщения (~2,6 тыс. токенов), они остаются в
      // <available_skills> и подгружаются по требованию через activateSkill либо при явном выборе на сообщение.
      operationSkillSet = skillEngine.generate(dropExcluded(additionalPluginIds ?? []));
    } catch (error) {
      log('execAgent: failed to build operationSkillSet: %O', error);
    }

    const topicPinnedRules = await loadTopicPinnedTaskRules(this.db, this.userId, topicId);

    // 19. Create operation using AgentRuntimeService
    log(
      'execAgent: creating operation %s — agentDocuments=%d, knowledgeBases=%s, tools=%d, skills=%d',
      operationId,
      hasAgentDocuments ? 'yes' : 0,
      hasEnabledKnowledgeBases,
      tools?.length ?? 0,
      operationSkillSet?.skills?.length ?? 0,
    );

    // Wrap in try-catch to handle operation startup failures (e.g., QStash unavailable)
    // If createOperation fails, we still have valid messages that need error info
    try {
      const result = await this.agentRuntimeService.createOperation({
        activeDeviceId,
        agentConfig,
        deviceSystemInfo: Object.keys(deviceSystemInfo).length > 0 ? deviceSystemInfo : undefined,
        userTimezone,
        appContext: {
          agentId: resolvedAgentId,
          ...(dynamicSystemAppend ? { dynamicSystemAppend } : {}),
          groupId: appContext?.groupId,
          studioTextFileRequestId: enableTextFile ? userMessageRecord?.id : undefined,
          studioTextFileContinueId: continueDocumentId,
          studioTextFileEnabled: enableTextFile,
          studioTextFileCheckpoint: continuationReceipt && {
            documentId: continuationReceipt.documentId,
            part: continuationReceipt.part,
            status: continuationReceipt.status,
          },
          geminiServiceTier,
          studioWebChat,
          ...(params.studioUrlContext ? { studioUrlPrompt: prompt } : {}),
          taskId,
          threadId: appContext?.threadId,
          topicCacheTtlMs,
          topicCacheWarm,
          topicId,
          ...(topicPinnedRules ? { topicPinnedRules } : {}),
          trigger,
          ...(estimatedAnthropicInputTokens !== undefined
            ? { cacheTTLEstimatedInputTokens: estimatedAnthropicInputTokens }
            : {}),
          ...(workspaceActive ? { workspaceActive: true } : {}),
          workspaceIndexBlock:
            workspaceActive && workspaceSnapshot?.indexBlock
              ? workspaceSnapshot.indexBlock
              : undefined,
          workspaceRulesBlock:
            workspaceActive && workspaceSnapshot?.rulesBlock
              ? workspaceSnapshot.rulesBlock
              : undefined,
        },
        autoStart,
        botPlatformContext,
        discordContext,
        evalContext: effectiveEvalContext,
        initialContext,
        initialMessages: allMessages,
        initialStepCount,
        maxSteps: maxSteps ?? DEFAULT_CHAT_MAX_STEPS,
        modelRuntimeConfig: {
          compressionModel: resolveCompressionModelConfig({ agentConfig }),
          model,
          provider,
        },
        hooks,
        operationId,
        securityBlacklist,
        signal,
        queueRetries,
        queueRetryDelay,
        stream,
        toolSet: {
          disabledToolIds,
          enabledToolIds: toolsResult.enabledToolIds,
          manifestMap: toolManifestMap,
          offeredToolIds,
          sourceMap: toolSourceMap,
          tools,
        },
        lateTools: lateTools.flatMap(({ id, messageId = turnMessageId }) =>
          messageId ? [{ id, messageId }] : [],
        ),
        operationSkillSet,
        userId: this.userId,
        userInterventionConfig,
        userMemory,
      });

      log('execAgent: created operation %s (autoStarted: %s)', operationId, result.autoStarted);

      return {
        agentId: resolvedAgentId,
        assistantMessageId: assistantMessageRecord.id,
        autoStarted: result.autoStarted,
        createdAt: new Date().toISOString(),
        message: 'Agent operation created successfully',
        messageId: result.messageId,
        operationId,
        status: 'created',
        success: true,
        timestamp: new Date().toISOString(),
        topicId,
        userMessageId: userMessageRecord?.id ?? parentMessageId ?? '',
      };
    } catch (error) {
      if (isAbortError(error)) {
        await updateAbortedAssistantMessage(error.message);
        log('execAgent: createOperation aborted for %s: %s', operationId, error.message);
        throw error;
      }

      // Operation startup failed (e.g., QStash queue service unavailable)
      // Update assistant message with error so user can see what went wrong
      const errorMessage = error instanceof Error ? error.message : 'Unknown error starting agent';
      log(
        'execAgent: createOperation failed, updating assistant message with error: %s',
        errorMessage,
      );

      await this.messageModel.update(assistantMessageRecord.id, {
        content: '',
        error: {
          body: {
            detail: errorMessage,
          },
          message: errorMessage,
          type: 'ServerAgentRuntimeError', // ServiceUnavailable - agent runtime service unavailable
        },
      });

      // Return result with error status - messages are valid but agent didn't start
      return {
        agentId: resolvedAgentId,
        assistantMessageId: assistantMessageRecord.id,
        autoStarted: false,
        createdAt: new Date().toISOString(),
        error: errorMessage,
        message: 'Agent operation failed to start',
        operationId,
        status: 'error',
        success: false,
        timestamp: new Date().toISOString(),
        topicId,
        userMessageId: userMessageRecord?.id ?? parentMessageId ?? '',
      };
    }
  }

  /**
   * Execute Group Agent (Supervisor) in a single call
   *
   * This method handles Group-specific logic (topic with groupId) and delegates
   * the core agent execution to execAgent.
   *
   * Flow:
   * 1. Create topic with groupId (if needed)
   * 2. Delegate to execAgent for the rest
   */
  async execGroupAgent(params: ExecGroupAgentParams): Promise<ExecGroupAgentResult> {
    const { agentId, groupId, message, topicId: inputTopicId, newTopic } = params;

    log(
      'execGroupAgent: agentId=%s, groupId=%s, message=%s',
      agentId,
      groupId,
      message.slice(0, 50),
    );

    // 1. Create topic with groupId if needed
    let topicId = inputTopicId;
    let isCreateNewTopic = false;

    // Create new topic when:
    // - newTopic is explicitly provided, OR
    // - no topicId is provided (default behavior for group chat)
    if (newTopic || !inputTopicId) {
      const topicTitle =
        newTopic?.title || message.slice(0, 50) + (message.length > 50 ? '...' : '');
      const topicItem = await this.topicModel.create({
        agentId,
        groupId,
        messages: newTopic?.topicMessageIds,
        title: topicTitle,
        // Note: execGroupAgent doesn't have trigger param yet, defaults to null
      });
      topicId = topicItem.id;
      isCreateNewTopic = true;
      log('execGroupAgent: created new topic %s with groupId %s', topicId, groupId);
    }

    // 2. Delegate to execAgent with groupId in appContext
    const result = await this.execAgent({
      agentId,
      appContext: { groupId, topicId },
      autoStart: true,
      prompt: message,
    });

    log(
      'execGroupAgent: delegated to execAgent, operationId=%s, success=%s',
      result.operationId,
      result.success,
    );

    return {
      assistantMessageId: result.assistantMessageId,
      error: result.error,
      isCreateNewTopic,
      operationId: result.operationId,
      success: result.success,
      topicId: result.topicId,
      userMessageId: result.userMessageId,
    };
  }

  /**
   * Execute SubAgent task (supports both Group and Single Agent mode)
   *
   * This method is called by Supervisor (Group mode) or Agent (Single mode)
   * to delegate tasks to SubAgents. Each task runs in an isolated Thread context.
   *
   * - Group mode: pass groupId, Thread will be associated with the Group
   * - Single Agent mode: omit groupId, Thread will only be associated with the Agent
   *
   * Flow:
   * 1. Create Thread (type='isolation', status='processing')
   * 2. Delegate to execAgent with threadId in appContext
   * 3. Store operationId in Thread metadata
   */
  async execSubAgentTask(params: ExecSubAgentTaskParams): Promise<ExecSubAgentTaskResult> {
    const { groupId, topicId, parentMessageId, agentId, instruction, title } = params;

    log(
      'execSubAgentTask: agentId=%s, groupId=%s, topicId=%s, instruction=%s',
      agentId,
      groupId,
      topicId,
      instruction.slice(0, 50),
    );

    // 1. Create Thread for isolated task execution
    const thread = await this.threadModel.create({
      agentId,
      groupId,
      sourceMessageId: parentMessageId,
      title,
      topicId,
      type: ThreadType.Isolation,
    });

    if (!thread) {
      throw new Error('Failed to create thread for task execution');
    }

    log('execSubAgentTask: created thread %s', thread.id);

    // 2. Update Thread status to processing with startedAt timestamp
    const startedAt = new Date().toISOString();
    await this.threadModel.update(thread.id, {
      metadata: { startedAt },
      status: ThreadStatus.Processing,
    });

    // 3. Create hooks for updating Thread metadata and task message
    const threadHooks = this.createThreadHooks(thread.id, startedAt, parentMessageId);

    // 4. Delegate to execAgent with threadId in appContext and hooks
    // The instruction will be created as user message in the Thread
    // Use headless mode to skip human approval in async task execution
    const result = await this.execAgent({
      agentId,
      appContext: { groupId, threadId: thread.id, topicId },
      autoStart: true,
      hooks: threadHooks,
      prompt: instruction,
      userInterventionConfig: { approvalMode: 'headless' },
    });

    log(
      'execSubAgentTask: delegated to execAgent, operationId=%s, success=%s',
      result.operationId,
      result.success,
    );

    // 5. Store operationId in Thread metadata
    await this.threadModel.update(thread.id, {
      metadata: { operationId: result.operationId, startedAt },
    });

    // 6. If operation failed to start, update thread status
    if (!result.success) {
      const completedAt = new Date().toISOString();
      await this.threadModel.update(thread.id, {
        metadata: {
          completedAt,
          duration: Date.now() - new Date(startedAt).getTime(),
          error: result.error,
          operationId: result.operationId,
          startedAt,
        },
        status: ThreadStatus.Failed,
      });
    }

    return {
      assistantMessageId: result.assistantMessageId,
      error: result.error,
      operationId: result.operationId,
      success: result.success ?? false,
      threadId: thread.id,
    };
  }

  /**
   * Create step lifecycle callbacks for updating Thread metadata
   * These callbacks accumulate metrics during execution and update Thread on completion
   *
   * @param threadId - The Thread ID to update
   * @param startedAt - The start time ISO string
   * @param sourceMessageId - The task message ID (sourceMessageId from Thread) to update with summary
   */
  private createThreadMetadataCallbacks(
    threadId: string,
    startedAt: string,
    sourceMessageId: string,
  ): StepLifecycleCallbacks {
    // Accumulator for tracking metrics across steps
    let accumulatedToolCalls = 0;

    return {
      onAfterStep: async ({ state, stepResult }) => {
        // Count tool calls from this step
        const toolCallsInStep = stepResult?.events?.filter(
          (e: { type: string }) => e.type === 'tool_call',
        )?.length;
        if (toolCallsInStep) {
          accumulatedToolCalls += toolCallsInStep;
        }

        // Update Thread metadata with current progress
        try {
          await this.threadModel.update(threadId, {
            metadata: {
              operationId: state.operationId,
              startedAt,
              totalMessages: state.messages?.length ?? 0,
              totalTokens: this.calculateTotalTokens(state.usage),
              totalToolCalls: accumulatedToolCalls,
            },
          });
          log(
            'execSubAgentTask: updated thread %s metadata after step %d',
            threadId,
            state.stepCount,
          );
        } catch (error) {
          log('execSubAgentTask: failed to update thread metadata: %O', error);
        }
      },

      onComplete: async ({ finalState, reason }) => {
        const completedAt = new Date().toISOString();
        const duration = Date.now() - new Date(startedAt).getTime();

        // Determine thread status based on completion reason
        let status: ThreadStatus;
        switch (reason) {
          case 'done': {
            status = ThreadStatus.Completed;
            break;
          }
          case 'error': {
            status = ThreadStatus.Failed;
            break;
          }
          case 'interrupted': {
            status = ThreadStatus.Cancel;
            break;
          }
          case 'waiting_for_human': {
            status = ThreadStatus.InReview;
            break;
          }
          default: {
            status = ThreadStatus.Completed;
          }
        }

        // Log error when task fails
        if (reason === 'error' && finalState.error) {
          console.error('execSubAgentTask: task failed for thread %s:', threadId, finalState.error);
        }

        try {
          // Extract summary from last assistant message and update task message content
          const lastAssistantMessage = finalState.messages
            ?.slice()
            .reverse()
            .find((m: { role: string }) => m.role === 'assistant');

          if (lastAssistantMessage?.content) {
            await this.messageModel.update(sourceMessageId, {
              content: lastAssistantMessage.content,
            });
            log('execSubAgentTask: updated task message %s with summary', sourceMessageId);
          }

          // Format error for proper serialization (Error objects don't serialize with JSON.stringify)
          const formattedError = formatErrorForMetadata(finalState.error);

          // Update Thread metadata
          await this.threadModel.update(threadId, {
            metadata: {
              completedAt,
              duration,
              error: formattedError,
              operationId: finalState.operationId,
              startedAt,
              totalCost: finalState.cost?.total,
              totalMessages: finalState.messages?.length ?? 0,
              totalTokens: this.calculateTotalTokens(finalState.usage),
              totalToolCalls: accumulatedToolCalls,
            },
            status,
          });

          log(
            'execSubAgentTask: thread %s completed with status %s, reason: %s',
            threadId,
            status,
            reason,
          );
        } catch (error) {
          console.error('execSubAgentTask: failed to update thread on completion: %O', error);
        }
      },
    };
  }

  /**
   * Create hooks for tracking Thread metadata updates during SubAgent execution.
   * Replaces the legacy createThreadMetadataCallbacks with the hooks system.
   */
  private createThreadHooks(
    threadId: string,
    startedAt: string,
    sourceMessageId: string,
  ): AgentHook[] {
    let accumulatedToolCalls = 0;

    return [
      {
        handler: async (event) => {
          const state = event.finalState;
          if (!state) return;

          // Count tool calls from step result
          const stepToolCalls = state.session?.toolCalls || 0;
          if (stepToolCalls > accumulatedToolCalls) {
            accumulatedToolCalls = stepToolCalls;
          }

          try {
            await this.threadModel.update(threadId, {
              metadata: {
                operationId: event.operationId,
                startedAt,
                totalMessages: state.messages?.length ?? 0,
                totalTokens: this.calculateTotalTokens(state.usage),
                totalToolCalls: accumulatedToolCalls,
              },
            });
          } catch (error) {
            log('Thread hook afterStep: failed to update metadata: %O', error);
          }
        },
        id: 'thread-metadata-update',
        type: 'afterStep' as const,
      },
      {
        handler: async (event) => {
          const finalState = event.finalState;
          if (!finalState) return;

          const completedAt = new Date().toISOString();
          const duration = Date.now() - new Date(startedAt).getTime();

          // Map completion reason to ThreadStatus
          let status: ThreadStatus;
          switch (event.reason) {
            case 'done': {
              status = ThreadStatus.Completed;
              break;
            }
            case 'error': {
              status = ThreadStatus.Failed;
              break;
            }
            case 'interrupted': {
              status = ThreadStatus.Cancel;
              break;
            }
            case 'waiting_for_human': {
              status = ThreadStatus.InReview;
              break;
            }
            default: {
              status = ThreadStatus.Completed;
            }
          }

          if (event.reason === 'error' && finalState.error) {
            console.error(
              'Thread hook onComplete: task failed for thread %s:',
              threadId,
              finalState.error,
            );
          }

          try {
            // Update task message with summary
            const lastAssistantMessage = finalState.messages
              ?.slice()
              .reverse()
              .find((m: { role: string }) => m.role === 'assistant');

            if (lastAssistantMessage?.content) {
              await this.messageModel.update(sourceMessageId, {
                content: lastAssistantMessage.content,
              });
            }

            const formattedError = formatErrorForMetadata(finalState.error);

            await this.threadModel.update(threadId, {
              metadata: {
                completedAt,
                duration,
                error: formattedError,
                operationId: finalState.operationId,
                startedAt,
                totalCost: finalState.cost?.total,
                totalMessages: finalState.messages?.length ?? 0,
                totalTokens: this.calculateTotalTokens(finalState.usage),
                totalToolCalls: accumulatedToolCalls,
              },
              status,
            });

            log(
              'Thread hook onComplete: thread %s status=%s reason=%s',
              threadId,
              status,
              event.reason,
            );
          } catch (error) {
            console.error('Thread hook onComplete: failed to update: %O', error);
          }
        },
        id: 'thread-completion',
        type: 'onComplete' as const,
      },
    ];
  }

  /**
   * Calculate total tokens from AgentState usage object
   * AgentState.usage is of type Usage from @lobechat/agent-runtime
   */
  private calculateTotalTokens(usage?: AgentState['usage']): number | undefined {
    if (!usage) return undefined;
    return usage.llm?.tokens?.total;
  }

  /**
   * Interrupt a running task
   *
   * This method interrupts a SubAgent task by threadId or operationId.
   * It updates both operation status and Thread status to cancelled state.
   */
  async interruptTask(params: {
    operationId?: string;
    threadId?: string;
  }): Promise<{ operationId?: string; success: boolean; threadId?: string }> {
    const { threadId, operationId } = params;

    log('interruptTask: threadId=%s, operationId=%s', threadId, operationId);

    // 1. Get operationId and thread
    let resolvedOperationId = operationId;
    let thread;

    if (threadId) {
      thread = await this.threadModel.findById(threadId);
      if (!thread) {
        throw new Error('Thread not found');
      }
      resolvedOperationId = resolvedOperationId || thread.metadata?.operationId;
    }

    if (!resolvedOperationId) {
      throw new Error('Operation ID not found');
    }

    // 2. Interrupt the runtime operation first. Only mark the thread cancelled
    // after the runtime acknowledges the interrupt to avoid unlocking a live task.
    const interrupted = await this.agentRuntimeService.interruptOperation(resolvedOperationId);
    log(
      'interruptTask: interruptOperation=%s for operationId=%s',
      interrupted,
      resolvedOperationId,
    );

    if (!interrupted) {
      const alreadyCancelled = thread?.status === ThreadStatus.Cancel;

      return {
        operationId: resolvedOperationId,
        success: alreadyCancelled,
        threadId: thread?.id,
      };
    }

    // 3. Update Thread status to cancel
    if (thread) {
      await this.threadModel.update(thread.id, {
        metadata: {
          ...thread.metadata,
          completedAt: new Date().toISOString(),
        },
        status: ThreadStatus.Cancel,
      });
    }

    return {
      operationId: resolvedOperationId,
      success: true,
      threadId: thread?.id,
    };
  }
}
