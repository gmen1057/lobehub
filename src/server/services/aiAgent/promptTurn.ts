import { readPromptTurn } from '@lobechat/context-engine';
import type { MessagePromptTurn } from '@lobechat/types';

import { collectActivatedToolIdsFromMessages } from '../agentRuntime/activatedToolsFromHistory';

/**
 * arckep (01.01.2027): провайдер берёт из кэша только одинаковое начало запроса: инструменты, системное
 * сообщение, переписка. Набор инструментов и временные подсказки движок считает заново на каждое сообщение
 * (выбор на сообщение, ссылка, первый файл, сохранённый код), и любое отличие заново оплачивает всю тему.
 *
 * Поэтому тема помнит, что уже отправлено: сообщение человека хранит в `metadata.promptTurn` то, что впервые
 * понадобилось на нём. Начало запроса (`head`) задаёт первое сообщение, остальное дописывается к своему
 * сообщению и на следующих ходах стоит там же.
 */
export interface LateTool {
  id: string;
  /** Сообщение человека, на котором инструмент понадобился; нет — текущее. */
  messageId?: string;
}

interface HistoryMessage {
  compressedMessages?: ReadonlyArray<HistoryMessage> | null;
  id?: string;
  metadata?: unknown;
  role?: string;
}

const toolsOf = (turn: MessagePromptTurn) => [...(turn.head ?? []), ...(turn.tools ?? [])];

interface SentTurn {
  id?: string;
  turn: MessagePromptTurn;
}

const turnsOf = (history: ReadonlyArray<HistoryMessage>): SentTurn[] =>
  history.flatMap((message): SentTurn[] => {
    if (message?.role === 'compressedGroup') {
      // Сжатые сообщения из запроса ушли вместе со своими местами, но выбранное в них теме ещё нужно.
      const turns = turnsOf(message.compressedMessages ?? []).map(({ turn }) => turn);
      const configured = turns.flatMap((turn) => turn.configured ?? []);
      return [{ turn: { configured, tools: turns.flatMap(toolsOf) } }];
    }
    const turn = message?.role === 'user' ? readPromptTurn(message.metadata) : undefined;
    return turn ? [{ id: message.id, turn }] : [];
  });

/** Всё, что тема уже отправляла модели: доступность каждого инструмента проверяется заново на каждом ходе. */
export const rememberedToolIds = (history: ReadonlyArray<HistoryMessage>): string[] => [
  ...new Set(turnsOf(history).flatMap(({ turn }) => toolsOf(turn))),
];

export const planTurnTools = ({
  configuredToolIds = [],
  enabledToolIds,
  history,
  isAvailable,
}: {
  /** Инструменты из настроек помощника сейчас. Убранный оттуда уходит, выбранный на сообщение остаётся. */
  configuredToolIds?: readonly string[];
  /** Что нужно на этом сообщении, в порядке запроса. */
  enabledToolIds: readonly string[];
  history: ReadonlyArray<HistoryMessage>;
  /** Нет — выключено человеком, удалено или запрещено: такое уходит из запроса сразу, пусть и ценой кэша. */
  isAvailable: (id: string) => boolean;
}): { head: string[]; late: LateTool[]; record?: MessagePromptTurn } => {
  const wasConfigured = new Set<string>();
  let head: string[] | undefined;
  let late: LateTool[] = [];
  for (const { id, turn } of turnsOf(history)) {
    if (turn.head) {
      head = turn.head;
      late = [];
    }
    for (const tool of turn.tools ?? []) late.push({ id: tool, messageId: id });
    for (const tool of turn.configured ?? []) wasConfigured.add(tool);
  }
  const kept = (id: string) =>
    enabledToolIds.includes(id) ||
    (isAvailable(id) && (configuredToolIds.includes(id) || !wasConfigured.has(id)));
  const record = (key: 'head' | 'tools', ids: string[]) => {
    const configured = ids.filter((id) => configuredToolIds.includes(id));
    return ids.length > 0
      ? { record: { [key]: ids, ...(configured.length > 0 ? { configured } : {}) } }
      : {};
  };

  // Новая тема, тема до этой правки или начало сжато в пересказ: прежнего начала у провайдера уже нет.
  if (!head) {
    const next = [...new Set([...enabledToolIds, ...late.map((tool) => tool.id)])].filter(kept);
    return { head: next, late: [], ...record('head', next) };
  }

  // Подключённое самой моделью стоит у своего вызова (activatedToolsFromHistory) и сюда не переезжает.
  const placed = new Set([
    ...head,
    ...late.map((tool) => tool.id),
    ...collectActivatedToolIdsFromMessages(history as any[]),
  ]);
  const fresh = [...new Set(enabledToolIds)].filter((id) => !placed.has(id));

  return {
    head: head.filter(kept),
    late: [...late.filter((tool) => kept(tool.id)), ...fresh.map((id) => ({ id }))],
    ...record('tools', fresh),
  };
};

/**
 * Список «можно подключить» (<available_tools>) стоит перед первым сообщением темы, поэтому тоже не меняется:
 * подключаемое, появившееся позже, называется у своего сообщения.
 */
export const planOfferedTools = ({
  discoverableToolIds,
  history,
  placedToolIds,
}: {
  discoverableToolIds: readonly string[];
  history: ReadonlyArray<HistoryMessage>;
  /** Уже стоят в запросе, подключать их незачем. */
  placedToolIds: readonly string[];
}): { fresh: string[]; offered: string[]; record: MessagePromptTurn } => {
  let offered: string[] | undefined;
  let later: string[] = [];
  for (const { turn } of turnsOf(history)) {
    if (turn.head) {
      offered = turn.offered ?? [];
      later = [];
    }
    later.push(...(turn.offeredLater ?? []));
  }
  if (!offered) {
    return {
      fresh: [],
      offered: [...discoverableToolIds],
      record: discoverableToolIds.length > 0 ? { offered: [...discoverableToolIds] } : {},
    };
  }
  const known = new Set([...offered, ...later, ...placedToolIds]);
  const fresh = discoverableToolIds.filter((id) => !known.has(id));
  return { fresh, offered, record: fresh.length > 0 ? { offeredLater: fresh } : {} };
};

/** Продолжение хода добавляет к тому, что уже записано на его сообщении. */
export const mergePromptTurn = (
  saved: MessagePromptTurn | undefined,
  added: MessagePromptTurn,
): MessagePromptTurn => {
  const tools = [...new Set([...(saved?.tools ?? []), ...(added.tools ?? [])])];
  const configured = [...new Set([...(saved?.configured ?? []), ...(added.configured ?? [])])];
  const offeredLater = [
    ...new Set([...(saved?.offeredLater ?? []), ...(added.offeredLater ?? [])]),
  ];
  const notes = { ...saved?.notes, ...added.notes };
  // Каждый список называет только новое, поэтому прежний остаётся на месте.
  if (saved?.notes?.offeredTools && added.notes?.offeredTools) {
    notes.offeredTools = `${saved.notes.offeredTools}\n\n${added.notes.offeredTools}`;
  }
  return {
    ...saved,
    ...(added.head ? { head: added.head, offered: added.offered } : {}),
    ...(offeredLater.length > 0 ? { offeredLater } : {}),
    ...(configured.length > 0 ? { configured } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(Object.keys(notes).length > 0 ? { notes } : {}),
  };
};

/** Подсказки, которых модель ещё не видела: по каждому ключу сравнивается последний отправленный текст. */
export const planTurnNotes = (
  history: ReadonlyArray<HistoryMessage>,
  notes: Record<string, string | undefined>,
): Record<string, string> | undefined => {
  const sent: Record<string, string> = {};
  for (const { turn } of turnsOf(history)) Object.assign(sent, turn.notes);
  const fresh = Object.entries(notes).filter(
    (entry): entry is [string, string] => !!entry[1] && sent[entry[0]] !== entry[1],
  );
  return fresh.length > 0 ? Object.fromEntries(fresh) : undefined;
};
