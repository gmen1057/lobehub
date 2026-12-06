/**
 * arckep (06.12.2026): keep user messages byte-stable across the mid-turn refresh from the DB.
 *
 * The first step of an operation renders user messages from memory: the current message keeps
 * attachments in the order they were attached, document text parsed in memory, PDF layouts and
 * page images and continuation data; history messages get the PDF enrichment. After a parallel
 * tool batch the runtime reloads the topic from the DB, where attachments are ordered by
 * `files.createdAt` and the in-memory-only parts are gone. The same user message then renders
 * differently on the next step: Claude re-writes the prompt from that message on, and the model
 * loses what it saw on the first step.
 *
 * User rows do not change while the operation runs, so the refreshed list reuses the exact user
 * objects of the previous state (matched by id). New or unknown user rows come from the DB as is.
 */
export const keepInMemoryUserMessages = <T>(
  refreshed: T[],
  previous: ReadonlyArray<unknown> | undefined,
): T[] => {
  const userById = new Map<string, T>();
  for (const message of previous ?? []) {
    const candidate = message as { id?: unknown; role?: unknown } | null;
    if (candidate?.role === 'user' && typeof candidate.id === 'string' && candidate.id) {
      userById.set(candidate.id, message as T);
    }
  }
  if (userById.size === 0) return refreshed;

  return refreshed.map((message) => {
    const candidate = message as { id?: unknown; role?: unknown } | null;
    if (candidate?.role !== 'user' || typeof candidate.id !== 'string') return message;
    return userById.get(candidate.id) ?? message;
  });
};
