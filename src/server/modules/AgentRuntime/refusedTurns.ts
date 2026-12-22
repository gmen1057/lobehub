import type { UIChatMessage } from '@lobechat/types';

/** `metadata.finishReason` of an answer Claude declined (HTTP 200, `stop_reason: "refusal"`). */
export const REFUSAL_FINISH_REASON = 'refusal';

type Turn = UIChatMessage[];

/** A turn starts with a user message and holds everything up to the next one. */
const splitTurns = (messages: readonly UIChatMessage[]): Turn[] => {
  const turns: Turn[] = [];
  for (const message of messages) {
    if (message?.role === 'user' || turns.length === 0) turns.push([message]);
    else turns.at(-1)!.push(message);
  }
  return turns;
};

const isRefused = (turn: Turn, model?: string): boolean =>
  turn.some(
    (message) =>
      (message?.metadata as { finishReason?: string } | null | undefined)?.finishReason ===
        REFUSAL_FINISH_REASON &&
      (model === undefined || message.model === model),
  );

/** What must survive a declined turn: earlier context and project file changes announced only once. */
const keepContext = (turn: Turn): Turn =>
  turn.flatMap((message) => {
    if (message?.role === 'compressedGroup' || message?.role === 'system') return [message];
    const workspaceDelta = (message?.metadata as any)?.workspaceDelta;
    if (message?.role !== 'user' || !workspaceDelta) return [];
    const { createdAt, id, role, updatedAt } = message;
    return [
      {
        content: '',
        createdAt,
        id,
        metadata: { workspaceDelta },
        role,
        updatedAt,
      } as UIChatMessage,
    ];
  });

/**
 * While a declined turn stays in the history, the same Claude model keeps declining what follows,
 * so Anthropic asks to remove it:
 * https://platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
 *
 * Only the prompt changes, the chat keeps showing the turn. Another model still gets the question:
 * the refusal notice suggests switching. Once that model declines as well, the earlier declined turns
 * go too. The last turn is the current question and always stays.
 */
export const withoutRefusedTurns = <T>(
  messages: T[],
  target: { model?: string; provider?: string },
): T[] => {
  if (target.provider !== 'anthropic' || !target.model) return messages;
  const turns = splitTurns(messages as UIChatMessage[]);
  const lastRefused = turns.slice(0, -1).findLastIndex((turn) => isRefused(turn, target.model));
  if (lastRefused < 0) return messages;
  return turns.flatMap((turn, index) =>
    index <= lastRefused && isRefused(turn) ? keepContext(turn) : turn,
  ) as T[];
};

/** Rows of every declined turn: a summary would bring them back for the rest of the chat. */
export const refusedTurnRows = (messages: readonly UIChatMessage[]): Set<UIChatMessage> =>
  new Set(
    splitTurns(messages)
      .filter((turn) => isRefused(turn))
      .flat(),
  );
