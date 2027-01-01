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
  id?: string;
  plugin?: { identifier?: string | null } | null;
  pluginState?: { activatedTools?: unknown } | null;
  role?: string;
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

/**
 * Идентификаторы инструментов, подключённых шагами активатора в истории темы, без повторов, в порядке
 * первого подключения: и плоские tool-строки, и assistantGroup / supervisor (children[].tools[]) после
 * call_tools_batch.
 *
 * arckep (#bug-377): набор зависит только от истории. Если отцеплять давно не вызывавшиеся инструменты
 * на холодном кэше и возвращать на тёплом, второе сообщение после перерыва заново оплачивает переписку.
 */
export const collectActivatedToolIdsFromMessages = (
  messages: ReadonlyArray<HistoryMessageLike> | undefined,
): string[] => {
  const ids = new Set<string>();
  const collect = (
    activator: string | null | undefined,
    state: { activatedTools?: unknown } | null | undefined,
  ) => {
    if (!activator || !ACTIVATOR_IDENTIFIERS.has(activator)) return;
    for (const id of extractActivatedFromState(state)) ids.add(id);
  };

  for (const message of messages ?? []) {
    if (message?.role === 'tool') collect(message.plugin?.identifier, message.pluginState);

    if (message?.role === 'assistantGroup' || message?.role === 'supervisor') {
      for (const child of message.children ?? []) {
        for (const tool of child?.tools ?? []) {
          collect(tool?.identifier, tool?.result?.state ?? tool?.result?.pluginState);
        }
      }
    }
  }

  return [...ids];
};

/**
 * Записи `activatedStepTools` для новой операции из истории темы, в порядке появления в переписке: он задаёт
 * порядок инструментов у моделей без дозагрузки, и между ходами меняться не должен. Остаются только инструменты с
 * манифестом в наборе операции: отключённые человеком, выключенная память и удалённые подключения
 * манифеста не имеют и не вернутся. Уже включённые сразу (`enabledToolIds`) не дублируются.
 * Форма записи — та же, что пишет RuntimeExecutors после шага activateTools.
 */
export const seedActivatedStepToolsFromHistory = (
  messages: ReadonlyArray<HistoryMessageLike> | undefined,
  toolSet: SeedToolSetLike | undefined,
  /** Понадобившиеся на сообщении человека позже начала темы (aiAgent/promptTurn.ts). */
  lateTools: ReadonlyArray<{ id: string; messageId: string }> = [],
): ActivatedStepTool[] => {
  if (!toolSet?.manifestMap) return [];

  const alreadyEnabled = new Set(toolSet.enabledToolIds ?? []);
  const seededIds = new Set<string>();
  const seeded: ActivatedStepTool[] = [];

  const trySeed = (id: string, afterUserMessageId?: string) => {
    if (alreadyEnabled.has(id) || seededIds.has(id)) return;
    if (id.startsWith(ARCKEP_USER_MCP_PREFIX) && toolSet.disabledToolIds?.includes(id)) return;
    const manifest = toolSet.manifestMap![id];
    if (!manifest) return;

    seededIds.add(id);
    seeded.push({
      activatedAtStep: 0,
      ...(afterUserMessageId ? { afterUserMessageId } : {}),
      id,
      manifest,
      seededFromHistory: true,
      source: 'discovery',
    });
  };

  for (const message of messages ?? []) {
    if (message?.role === 'user') {
      for (const tool of lateTools) {
        if (tool.messageId === message.id) trySeed(tool.id, tool.messageId);
      }
      continue;
    }

    for (const id of collectActivatedToolIdsFromMessages([message])) {
      if (!toolSet.manifestMap[id]) continue;
      trySeed(id);

      // Co-activate topic reference when text-file writer is active so the model can inspect
      // saved/patched code artifacts without an extra activateTools round-trip.
      if (id === TEXT_FILE_TOOL) trySeed(TopicReferenceIdentifier);
    }
  }

  return seeded;
};
