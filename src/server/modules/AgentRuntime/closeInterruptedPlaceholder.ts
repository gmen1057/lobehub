import { LOADING_FLAT } from '@lobechat/const';
import debug from 'debug';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { messages } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';

const log = debug('lobe-server:agent-runtime:close-interrupted-placeholder');

const INTERRUPTED_METADATA = { finishReason: 'interrupted', usageReported: false };

/**
 * #bug-104: closes the still-loading assistant placeholder of a step stopped by the user before the
 * answer model wrote anything (Stop during auto-compression), like call_llm's persistInterruptedLLM.
 *
 * One conditional UPDATE in PostgreSQL, never a read-then-write on a message snapshot:
 * - by the known `assistantMessageId` (no dependency on the size of a loaded message page);
 * - without it, by this turn's `parentMessageId` inside the topic;
 * - only while the row is still an empty `LOADING_FLAT` placeholder of this user without error, so a
 *   concurrently saved answer/error is never overwritten (same CAS guard as the orphan sweeper).
 *
 * Returns the ids actually closed. Never throws: a failed close leaves the orphan sweeper as fallback.
 */
export const closeInterruptedPlaceholder = async (params: {
  assistantMessageId?: string;
  db: LobeChatDatabase;
  parentMessageId?: string;
  topicId?: string;
  userId?: string;
}): Promise<string[]> => {
  const { assistantMessageId, db, parentMessageId, topicId, userId } = params;
  if (!userId) return [];

  const target = assistantMessageId
    ? eq(messages.id, assistantMessageId)
    : parentMessageId && topicId
      ? and(eq(messages.parentId, parentMessageId), eq(messages.topicId, topicId))
      : undefined;
  if (!target) return [];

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
          target,
          eq(messages.userId, userId),
          eq(messages.role, 'assistant'),
          eq(messages.content, LOADING_FLAT),
          isNull(messages.error),
        ),
      )
      .returning({ id: messages.id });
    return closed.map((row) => row.id);
  } catch (error) {
    log('failed to close placeholder %s: %O', assistantMessageId ?? parentMessageId, error);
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
  topicId?: string;
  userId?: string;
}): Promise<string[]> => {
  const { db, nextContext, topicId, userId } = params;
  if (nextContext?.phase !== 'compression_result') return [];
  const payload = (nextContext.payload ?? {}) as { assistantMessageId?: string };
  if (!payload.assistantMessageId) return [];
  return closeInterruptedPlaceholder({
    assistantMessageId: payload.assistantMessageId,
    db,
    topicId,
    userId,
  });
};
