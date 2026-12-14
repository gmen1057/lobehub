import {
  formatPinnedTaskRulesForLLM,
  prunePinnedTaskRulesForDeletedMessages,
} from '@lobechat/prompts';
import type { ChatTopicMetadata, TopicPinnedTaskRules } from '@lobechat/types';
import debug from 'debug';
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm';

import { messageGroups, messages, topics } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';

const log = debug('lobe-server:pinned-task-rules');

/**
 * Safely loads `topics.metadata.pinnedTaskRules` for a user's topic.
 * Never throws on mock/partial DB instances in unit tests.
 */
export const loadTopicPinnedTaskRules = async (
  db: LobeChatDatabase | undefined,
  userId: string | undefined,
  topicId: string | null | undefined,
): Promise<TopicPinnedTaskRules | undefined> => {
  if (!db || !userId || !topicId || typeof (db as any).select !== 'function') return undefined;
  try {
    const rows = await db
      .select({ metadata: topics.metadata })
      .from(topics)
      .where(and(eq(topics.id, topicId), eq(topics.userId, userId)))
      .limit(1);
    const meta = rows?.[0]?.metadata as ChatTopicMetadata | undefined;
    if (meta?.pinnedTaskRules?.items && meta.pinnedTaskRules.items.length > 0) {
      return meta.pinnedTaskRules;
    }
  } catch (error) {
    log('loadTopicPinnedTaskRules failed for topic %s: %O', topicId, error);
  }
  return undefined;
};

/**
 * Atomically updates `topics.metadata.pinnedTaskRules` via single-statement PostgreSQL
 * `jsonb_set` / `- 'pinnedTaskRules'` so concurrent writes to sibling `topics.metadata` keys
 * (`userMemoryExtractRunState`, `arckepConfirmations`, `workspacePrefixSnapshot`, etc.)
 * are never clobbered by a read-modify-write race.
 */
export const persistTopicPinnedTaskRules = async (
  db: LobeChatDatabase | undefined,
  userId: string | undefined,
  topicId: string | null | undefined,
  nextRules: TopicPinnedTaskRules | undefined,
): Promise<void> => {
  if (!db || !userId || !topicId || typeof (db as any).update !== 'function') return;
  try {
    const metadataExpr =
      nextRules && nextRules.items.length > 0
        ? sql<ChatTopicMetadata>`jsonb_set(
            CASE WHEN jsonb_typeof(${topics.metadata}) = 'object' THEN ${topics.metadata} ELSE '{}'::jsonb END,
            '{pinnedTaskRules}',
            ${JSON.stringify(nextRules)}::jsonb,
            true
          )`
        : sql<ChatTopicMetadata>`(
            CASE WHEN jsonb_typeof(${topics.metadata}) = 'object' THEN ${topics.metadata} ELSE '{}'::jsonb END
          ) - 'pinnedTaskRules'`;

    await db
      .update(topics)
      .set({ metadata: metadataExpr })
      .where(and(eq(topics.id, topicId), eq(topics.userId, userId)));
  } catch (error) {
    log('persistTopicPinnedTaskRules failed for topic %s: %O', topicId, error);
  }
};

/**
 * Prunes any pinned task rules originating from messages being deleted (e.g., Studio rewind),
 * and clears `pinnedTaskRules` completely when the deleted set removes all remaining messages
 * of the topic (e.g., rewinding from the first message of the conversation).
 */
export const pruneTopicPinnedTaskRulesBeforeDelete = async (
  db: LobeChatDatabase | undefined,
  userId: string | undefined,
  messageIds: readonly string[],
): Promise<void> => {
  if (!db || !userId || messageIds.length === 0 || typeof (db as any).select !== 'function') {
    return;
  }

  try {
    const uniqueIds = [...new Set(messageIds.filter(Boolean))];
    if (uniqueIds.length === 0) return;

    const targetRows = await db
      .select({ id: messages.id, topicId: messages.topicId })
      .from(messages)
      .where(and(eq(messages.userId, userId), inArray(messages.id, uniqueIds)));

    if (!Array.isArray(targetRows) || targetRows.length === 0) return;

    const idsByTopic = new Map<string, Set<string>>();
    for (const row of targetRows) {
      if (!row?.topicId || !row?.id) continue;
      let set = idsByTopic.get(row.topicId);
      if (!set) {
        set = new Set<string>();
        idsByTopic.set(row.topicId, set);
      }
      set.add(row.id);
    }

    for (const [topicId, deletedSet] of idsByTopic) {
      const existing = await loadTopicPinnedTaskRules(db, userId, topicId);
      if (!existing) continue;

      // Check if any messages will remain in this topic after deleting `deletedSet`
      let hasRemainingMessages = true;
      try {
        const remaining = await db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.userId, userId),
              eq(messages.topicId, topicId),
              notInArray(messages.id, [...deletedSet]),
            ),
          )
          .limit(1);
        hasRemainingMessages = Array.isArray(remaining) && remaining.length > 0;
      } catch {
        // If mock DB doesn't implement `.limit(1)` on remaining check, fall back to sourceMessageId pruning
        hasRemainingMessages = true;
      }

      if (!hasRemainingMessages) {
        await persistTopicPinnedTaskRules(db, userId, topicId, undefined);
        continue;
      }

      const { changed, next } = prunePinnedTaskRulesForDeletedMessages(existing, deletedSet);
      if (changed) {
        await persistTopicPinnedTaskRules(db, userId, topicId, next);
      }
    }
  } catch (error) {
    log('pruneTopicPinnedTaskRulesBeforeDelete failed: %O', error);
  }
};

/**
 * Loads the active rolling compression summary (from `message_groups` with `type='compression'`)
 * and pinned task rules for `getTopicContext` summary lookups.
 */
export const loadTopicRollingSummaryWithPinnedRules = async (
  db: LobeChatDatabase | undefined,
  userId: string | undefined,
  topicId: string,
  pinnedRules?: TopicPinnedTaskRules,
): Promise<string> => {
  const parts: string[] = [];
  if (pinnedRules?.items?.length) {
    const formattedRules = formatPinnedTaskRulesForLLM(pinnedRules.items);
    if (formattedRules) parts.push(formattedRules);
  }

  if (db && userId && typeof (db as any).select === 'function') {
    try {
      const groups = await db
        .select({ content: messageGroups.content })
        .from(messageGroups)
        .where(
          and(
            eq(messageGroups.userId, userId),
            eq(messageGroups.topicId, topicId),
            eq(messageGroups.type, 'compression'),
          ),
        )
        .orderBy(asc(messageGroups.createdAt), asc(messageGroups.id));

      const rollingSummary = (groups ?? [])
        .map((g) => (typeof g.content === 'string' ? g.content.trim() : ''))
        .filter(Boolean)
        .join('\n\n');
      if (rollingSummary) parts.push(rollingSummary);
    } catch (error) {
      log('loadTopicRollingSummaryWithPinnedRules failed for topic %s: %O', topicId, error);
    }
  }

  return parts.join('\n\n');
};
