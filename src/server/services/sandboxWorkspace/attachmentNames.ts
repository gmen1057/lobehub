import type { LobeChatDatabase } from '@lobechat/database';
import type { MessageAttachmentRef } from '@lobechat/types';
import { and, asc, eq, sql } from 'drizzle-orm';

import { messages } from '@/database/schemas';

import { attachmentRefFileId, sanitizeTopicRelPath, withNameSuffix } from './manifest';

/**
 * arckep (#bug-383): unique names for the files of a new message, before the model sees them. A name already given
 * in the topic never changes: the later file becomes `report__2.xlsx`, and its note says why. Only the new message
 * is touched, so the provider cache of the earlier conversation stays valid.
 */
export const uniqueAttachmentRefs = (
  earlier: MessageAttachmentRef[],
  added: MessageAttachmentRef[],
  /** Files that really go to the sandbox: pictures embedded in a PDF are only listed. */
  mountedIds: Set<string>,
): MessageAttachmentRef[] => {
  const nameById = new Map<string, string>();
  const used = new Set<string>();
  const take = (ref: MessageAttachmentRef) => {
    used.add(sanitizeTopicRelPath(ref.name));
    const id = attachmentRefFileId(ref.url);
    if (id) nameById.set(id, ref.name);
  };
  for (const ref of earlier) take(ref);

  return added.map((ref) => {
    const id = attachmentRefFileId(ref.url);
    if (!id || !mountedIds.has(id)) return ref;

    const base = sanitizeTopicRelPath(ref.name);
    let name = nameById.get(id) ?? ref.name;
    if (!nameById.has(id) && used.has(base)) {
      let number = 2;
      while (used.has(withNameSuffix(base, `__${number}`))) number += 1;
      name = withNameSuffix(base, `__${number}`);
    }
    if (name === ref.name) {
      take(ref);
      return ref;
    }

    // The message still shows this file as `base` elsewhere (`<file name>`), so say which one it is.
    const which = `это «${base}» из этого сообщения; файл ${base} в песочнице — другой, более ранний`;
    const renamed = { ...ref, name, note: ref.note ? `${ref.note}; ${which}` : which };
    take(renamed);
    return renamed;
  });
};

export const topicAttachmentRefs = async (
  db: LobeChatDatabase,
  userId: string,
  topicId: string,
): Promise<MessageAttachmentRef[]> => {
  const rows = await db
    .select({ refs: sql<unknown>`${messages.metadata}->'attachments'` })
    .from(messages)
    .where(
      and(
        eq(messages.topicId, topicId),
        eq(messages.userId, userId),
        sql`jsonb_typeof(${messages.metadata}->'attachments') = 'array'`,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.id));
  return rows.flatMap((row) => (Array.isArray(row.refs) ? row.refs : []));
};
