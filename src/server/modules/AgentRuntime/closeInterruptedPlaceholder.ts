import { LOADING_FLAT } from '@lobechat/const';
import debug from 'debug';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { messages, messagesFiles } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';

const log = debug('lobe-server:agent-runtime:close-interrupted-placeholder');

const INTERRUPTED_METADATA = { finishReason: 'interrupted', usageReported: false };

/**
 * Any character JS `String.prototype.trim()` would keep: a reasoning text matching it is not blank.
 * `btrim()` strips only plain spaces, so `\n\t` would otherwise count as reasoning. The set is the
 * explicit ECMAScript WhiteSpace + LineTerminator list, not the locale-dependent `[:space:]` (ICU
 * counts U+0085 as space, JS `trim()` keeps it).
 */
const NON_BLANK_CHAR_RE =
  '[^\u0009-\u000D \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]';

/**
 * SQL twin of `isEmptyAssistantPlaceholder` (packages/agent-runtime/src/utils/activeTurn.ts) for a
 * still-loading row: no tools, no reasoning text, no attached images, no error and no recorded
 * finish/usage. A row that already carries any answer content is never rewritten.
 */
const isStillEmptyLoadingPlaceholder = and(
  eq(messages.role, 'assistant'),
  eq(messages.content, LOADING_FLAT),
  isNull(messages.error),
  sql`(${messages.tools} is null or jsonb_typeof(${messages.tools}) <> 'array' or jsonb_array_length(${messages.tools}) = 0)`,
  sql`coalesce(case jsonb_typeof(${messages.reasoning}) when 'string' then ${messages.reasoning} #>> '{}' when 'object' then ${messages.reasoning} ->> 'content' end, '') !~ ${NON_BLANK_CHAR_RE}`,
  sql`coalesce(${messages.metadata} ->> 'finishReason', '') = ''`,
  sql`coalesce(${messages.metadata} ->> 'usageReported', 'false') <> 'true'`,
  sql`not exists (select 1 from ${messagesFiles} where ${messagesFiles.messageId} = ${messages.id})`,
);

/**
 * #bug-104: closes the still-loading assistant placeholder of a step stopped by the user before the
 * answer model wrote anything (Stop during auto-compression), like call_llm's persistInterruptedLLM.
 *
 * One conditional UPDATE in PostgreSQL, never a read-then-write on a message snapshot:
 * - only by the operation's own pre-allocated `assistantMessageId` (no dependency on the size of a
 *   loaded message page). Without it nothing is written: a parent message may have several
 *   assistant children, and the tool-continuation path has no pre-allocated placeholder at all;
 * - only while the row is still an empty `LOADING_FLAT` placeholder of this user (same criteria as
 *   `isEmptyAssistantPlaceholder`), so a concurrently saved answer/reasoning/error is never touched.
 *
 * Returns the ids actually closed. Never throws: a failed close leaves the orphan sweeper as fallback.
 */
export const closeInterruptedPlaceholder = async (params: {
  assistantMessageId?: string;
  db: LobeChatDatabase;
  userId?: string;
}): Promise<string[]> => {
  const { assistantMessageId, db, userId } = params;
  if (!userId || !assistantMessageId) return [];

  try {
    const closed = await db
      .update(messages)
      .set({
        content: '',
        metadata: sql`coalesce(${messages.metadata}, '{}'::jsonb) || ${JSON.stringify(INTERRUPTED_METADATA)}::jsonb`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(messages.id, assistantMessageId),
          eq(messages.userId, userId),
          isStillEmptyLoadingPlaceholder,
        ),
      )
      .returning({ id: messages.id });
    return closed.map((row) => row.id);
  } catch (error) {
    log('failed to close placeholder %s: %O', assistantMessageId, error);
    return [];
  }
};

/**
 * Safety net for the step runner: a compression step that finished successfully (summary already
 * saved) but whose operation turned out to be interrupted right after it (Stop via Redis or after
 * the executor's last signal check) never reaches the follow-up call_llm, so its placeholder has to
 * be closed here. No-op for every other step or when there is no pre-allocated placeholder.
 */
export const closeInterruptedCompressionStep = async (params: {
  db: LobeChatDatabase;
  nextContext?: { payload?: unknown; phase?: string };
  userId?: string;
}): Promise<string[]> => {
  const { db, nextContext, userId } = params;
  if (nextContext?.phase !== 'compression_result') return [];
  const payload = (nextContext.payload ?? {}) as { assistantMessageId?: string };
  if (!payload.assistantMessageId) return [];
  return closeInterruptedPlaceholder({
    assistantMessageId: payload.assistantMessageId,
    db,
    userId,
  });
};
