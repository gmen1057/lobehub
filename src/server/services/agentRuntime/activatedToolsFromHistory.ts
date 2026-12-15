import { LobeActivatorIdentifier } from '@lobechat/builtin-tool-activator';
import { TopicReferenceIdentifier } from '@lobechat/builtin-tool-topic-reference';
import {
  ARCKEP_USER_MCP_PREFIX,
  PROJECT_WORKSPACE_TOOL,
  TEXT_FILE_TOOL,
} from '@lobechat/builtin-tools';
import type { ActivatedStepTool, LobeToolManifest } from '@lobechat/context-engine';

/**
 * arckep (19.10.2026): подключённое остаётся подключённым в пределах темы.
 *
 * Тяжёлые инструменты в серверном пути грузятся по требованию: модель подключает их шагом
 * `activateTools`, и они живут в `state.activatedStepTools` ровно одной операции. Следующее сообщение
 * темы — новая операция, и без восстановления модель заново платила бы за шаг подключения (полная
 * переписка + промах кэша, потому что меняется список функций). Браузерный чат собирает подключённое
 * из истории (selectActivatedToolIdsFromMessages) — здесь то же самое для серверной операции.
 */

/** Инструменты-активаторы, чьи ответы несут `pluginState.activatedTools` (старое имя — `lobe-tools`). */
const ACTIVATOR_IDENTIFIERS = new Set<string>([
  LobeActivatorIdentifier,
  'lobe-tools',
  PROJECT_WORKSPACE_TOOL,
]);

/**
 * arckep (21.10.2026): сколько последних ходов человека (включая текущий запрос в конце initialMessages,
 * то есть 3 завершённых хода + текущий) инструмент держится подключённым без новых вызовов. Если за
 * последние 3 хода человек перешёл к другой задаче и инструмент ни разу не подключался и не вызывался,
 * его тяжёлая схема автоматически отцепляется.
 */
export const RECENT_ACTIVE_TOOL_USER_MESSAGES = 4;

export interface ActivatedToolsHistoryOptions {
  /** Keep tools attached while the provider prompt cache is warm. */
  topicCacheWarm?: boolean;
}

interface HistoryToolLike {
  id?: string | null;
  identifier?: string | null;
  result?: {
    pluginState?: { activatedTools?: unknown } | null;
    state?: { activatedTools?: unknown } | null;
  } | null;
}

interface HistoryChildLike {
  tools?: HistoryToolLike[] | null;
}

interface HistoryMessageLike {
  children?: HistoryChildLike[] | null;
  content?: unknown;
  plugin?: { identifier?: string | null } | null;
  pluginState?: { activatedTools?: unknown } | null;
  role?: string;
  tools?: ReadonlyArray<{ identifier?: string | null }> | null;
}

/** Набор инструментов операции в той части, что нужна восстановлению (подходит и серверному типу). */
interface SeedToolSetLike {
  disabledToolIds?: readonly string[];
  enabledToolIds?: string[];
  manifestMap?: Record<string, LobeToolManifest>;
}

const extractActivatedFromState = (
  state: { activatedTools?: unknown } | null | undefined,
): string[] => {
  const activated = state?.activatedTools;
  if (!Array.isArray(activated)) return [];

  const result: string[] = [];
  for (const tool of activated as Array<{ identifier?: unknown }>) {
    if (typeof tool?.identifier === 'string' && tool.identifier) result.push(tool.identifier);
  }
  return result;
};

interface ActivationHit {
  id: string;
  index: number;
}

/**
 * Extract activations from both flat tool rows and the assistantGroup /
 * supervisor shape written by call_tools_batch (children[].tools[]).
 */
const extractActivationsFromMessage = (
  message: HistoryMessageLike | undefined,
  index: number,
): ActivationHit[] => {
  const hits: ActivationHit[] = [];

  if (message?.role === 'tool') {
    const activator = message.plugin?.identifier;
    if (activator && ACTIVATOR_IDENTIFIERS.has(activator)) {
      for (const id of extractActivatedFromState(message.pluginState)) {
        hits.push({ id, index });
      }
    }
  }

  if (
    (message?.role === 'assistantGroup' || message?.role === 'supervisor') &&
    Array.isArray(message.children)
  ) {
    for (const child of message.children) {
      for (const tool of child?.tools ?? []) {
        if (typeof tool?.identifier !== 'string' || !ACTIVATOR_IDENTIFIERS.has(tool.identifier)) {
          continue;
        }
        const state = tool.result?.state ?? tool.result?.pluginState;
        for (const id of extractActivatedFromState(state)) {
          hits.push({ id, index });
        }
      }
    }
  }

  return hits;
};

const isCompressedSummaryContent = (content: unknown): boolean => {
  if (typeof content === 'string') {
    return content.startsWith('<compressed_history_summary>');
  }
  if (Array.isArray(content)) {
    return content.some(
      (part: any) =>
        part?.type === 'text' &&
        typeof part.text === 'string' &&
        part.text.startsWith('<compressed_history_summary>'),
    );
  }
  return false;
};

const findLastCompressionIndex = (messages: ReadonlyArray<HistoryMessageLike>): number => {
  let last = -1;
  for (const [index, message] of messages.entries()) {
    if (message?.role === 'compressedGroup' || isCompressedSummaryContent(message?.content)) {
      last = index;
    }
  }
  return last;
};

/**
 * Идентификаторы инструментов, подключённых шагами активатора в истории темы, без повторов, в порядке
 * первого подключения. Если в истории больше RECENT_ACTIVE_TOOL_USER_MESSAGES сообщений человека,
 * остаются только инструменты, которые подключались или вызывались в окне последних ходов.
 */
export const collectActivatedToolIdsFromMessages = (
  messages: ReadonlyArray<HistoryMessageLike> | undefined,
  options?: ActivatedToolsHistoryOptions,
): string[] => {
  const list = messages ?? [];
  const ids = new Set<string>();
  const lastActivationIndex = new Map<string, number>();

  for (const [index, message] of list.entries()) {
    for (const hit of extractActivationsFromMessage(message, index)) {
      ids.add(hit.id);
      lastActivationIndex.set(hit.id, hit.index);
    }
  }

  if (ids.size === 0) return [];

  const warm = options?.topicCacheWarm === true;
  const lastCompressionIndex = findLastCompressionIndex(list);

  // A warm provider cache makes detaching tools counterproductive: removing a
  // schema changes the prefix and invalidates the very cache we are preserving.
  // Keep everything attached until the cache goes cold or history is compressed.
  if (warm && lastCompressionIndex < 0) {
    return [...ids];
  }

  const userIndices: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role === 'user') userIndices.push(i);
  }

  if (userIndices.length <= RECENT_ACTIVE_TOOL_USER_MESSAGES) {
    return [...ids];
  }

  const recentStart = userIndices[userIndices.length - RECENT_ACTIVE_TOOL_USER_MESSAGES];
  const recentActive = new Set<string>();
  for (let i = recentStart; i < list.length; i++) {
    const msg = list[i];
    for (const hit of extractActivationsFromMessage(msg, i)) {
      recentActive.add(hit.id);
    }
    if (
      msg?.role === 'tool' &&
      typeof msg.plugin?.identifier === 'string' &&
      msg.plugin.identifier
    ) {
      recentActive.add(msg.plugin.identifier);
    }
    if (msg?.role === 'assistant' && Array.isArray(msg.tools)) {
      for (const tool of msg.tools) {
        if (typeof tool?.identifier === 'string' && tool.identifier) {
          recentActive.add(tool.identifier);
        }
      }
    }
    if (
      (msg?.role === 'assistantGroup' || msg?.role === 'supervisor') &&
      Array.isArray(msg.children)
    ) {
      for (const child of msg.children) {
        for (const tool of child?.tools ?? []) {
          if (typeof tool?.identifier === 'string' && tool.identifier) {
            recentActive.add(tool.identifier);
          }
        }
      }
    }
  }

  return [...ids].filter((id) => {
    // Compression invalidates the prefix only for tools activated before it.
    // Tools activated afterwards on a warm streak must stay attached.
    if (warm && lastCompressionIndex >= 0) {
      const activationIndex = lastActivationIndex.get(id) ?? -1;
      if (activationIndex > lastCompressionIndex) return true;
    }
    return recentActive.has(id);
  });
};

/**
 * Записи `activatedStepTools` для новой операции из истории темы. Остаются только инструменты с
 * манифестом в наборе операции: отключённые человеком, выключенная память и удалённые подключения
 * манифеста не имеют и не вернутся. Уже включённые сразу (`enabledToolIds`) не дублируются.
 * Форма записи — та же, что пишет RuntimeExecutors после шага activateTools.
 */
export const seedActivatedStepToolsFromHistory = (
  messages: ReadonlyArray<HistoryMessageLike> | undefined,
  toolSet: SeedToolSetLike | undefined,
  options?: ActivatedToolsHistoryOptions,
): ActivatedStepTool[] => {
  if (!toolSet?.manifestMap) return [];

  const alreadyEnabled = new Set(toolSet.enabledToolIds ?? []);
  const seededIds = new Set<string>();
  const seeded: ActivatedStepTool[] = [];

  const trySeed = (id: string) => {
    if (alreadyEnabled.has(id) || seededIds.has(id)) return;
    if (id.startsWith(ARCKEP_USER_MCP_PREFIX) && toolSet.disabledToolIds?.includes(id)) return;
    const manifest = toolSet.manifestMap![id];
    if (!manifest) return;

    seededIds.add(id);
    seeded.push({
      activatedAtStep: 0,
      id,
      manifest,
      seededFromHistory: true,
      source: 'discovery',
    });
  };

  for (const id of collectActivatedToolIdsFromMessages(messages, options)) {
    const manifest = toolSet.manifestMap[id];
    if (!manifest) continue;

    trySeed(id);

    // Co-activate topic reference when text-file writer is active so the model can inspect
    // saved/patched code artifacts without an extra activateTools round-trip.
    if (id === TEXT_FILE_TOOL) {
      trySeed(TopicReferenceIdentifier);
    }
  }

  return seeded;
};
