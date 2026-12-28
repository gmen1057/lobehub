const RECEIPT = 'ARCKEP_TEXT_FILE_V1\n';
const MAX_TAIL = 4096;
const MAX_HEADER_LINE_CHARS = 24_000;
const COVERAGE_BLOCK_RE = /<coverage>([\s\S]*?)<\/coverage>/;
const WRITER_CALL_RE = /^arckep-text-file____(?:writePart|patchFile)(?:____|$)/;
const PATCH_CALL_RE = /^arckep-text-file____patchFile(?:____|$)/;

const parsePageCursorMeta = (content: string): Record<string, unknown> | null => {
  const nl = content.indexOf('\n');
  const firstLineLen = nl >= 0 ? nl : content.length;
  if (firstLineLen <= MAX_HEADER_LINE_CHARS) {
    const firstLine = content.slice(0, firstLineLen);
    const jsonStart = firstLine.indexOf('{');
    if (jsonStart >= 0) {
      try {
        const parsed = JSON.parse(firstLine.slice(jsonStart));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        /* Fall through to <coverage> block extraction. */
      }
    }
  }

  const coverageMatch = COVERAGE_BLOCK_RE.exec(content.slice(0, MAX_HEADER_LINE_CHARS + 2048));
  if (coverageMatch?.[1]) {
    try {
      const parsed = JSON.parse(coverageMatch[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* Some readers return a formatted page rather than a JSON header. */
    }
  }

  return null;
};

// Only compact a call for which the engine has already returned a successful durable receipt.
// Keep the most recent pair for each file. Preserve all unrelated tool calls, their results and
// intervening assistant prose, including a mixed batch containing both kinds of call.
export function compactWriterContext(messages: any[], requestId?: string): any[] {
  const boundary = requestId
    ? messages.findIndex((m) => m.role === 'user' && m.id === requestId)
    : -1;
  const current = boundary >= 0 ? messages.slice(boundary) : messages;
  const latest = new Map<string, string>();
  const completed = new Map<string, string>();
  const writerCalls = new Set<string>();
  const pageCalls = new Set<string>();
  const oldPages = new Map<string, string>();
  let lastPageId: string | undefined;
  for (const message of current) {
    for (const call of message.tool_calls ?? []) {
      if (WRITER_CALL_RE.test(call.function?.name || '')) writerCalls.add(call.id);
      if (
        /^(?:lobe-topic-reference____getTopicContext|lobe-knowledge-base____readKnowledge|lobe-agent-documents____readDocument(?:ByFilename)?)(?:____|$)/.test(
          call.function?.name || '',
        )
      )
        pageCalls.add(call.id);
    }
    if (
      message.role === 'tool' &&
      pageCalls.has(message.tool_call_id) &&
      typeof message.content === 'string' &&
      message.content.length > MAX_TAIL
    ) {
      // The preceding call already contains the exact document/file IDs and requested offset.
      // Keep cursor and snapshot from the result, never copy arbitrary source into the pointer.
      const cursor: Record<string, unknown> = {};
      const meta = parsePageCursorMeta(message.content);
      if (meta) {
        for (const key of [
          'startOffset',
          'endOffset',
          'nextOffset',
          'totalCharCount',
          'startLine',
          'endLine',
          'nextStartLine',
          'totalLines',
          'snapshot',
          'snapshotAt',
        ])
          if (
            typeof meta[key] === 'number' ||
            meta[key] === null ||
            (typeof meta[key] === 'string' && meta[key].length < 120)
          )
            cursor[key] = meta[key];
      }
      oldPages.set(
        message.tool_call_id,
        'Original source page retained. Repeat the preceding read call to retrieve the exact page. ' +
          JSON.stringify(cursor),
      );
      lastPageId = message.tool_call_id;
    }
    if (
      message.role !== 'tool' ||
      !writerCalls.has(message.tool_call_id) ||
      typeof message.content !== 'string' ||
      !message.content.startsWith(RECEIPT)
    )
      continue;
    try {
      const body = message.content.slice(RECEIPT.length);
      const newlineIndex = body.indexOf('\n');
      const receipt = JSON.parse(newlineIndex >= 0 ? body.slice(0, newlineIndex) : body);
      if (typeof receipt.documentId !== 'string' || !Number.isSafeInteger(receipt.part)) continue;
      latest.set(receipt.documentId, message.tool_call_id);
      completed.set(message.tool_call_id, receipt.documentId);
    } catch {
      /* Incomplete tool output cannot stand in for a confirmed snapshot. */
    }
  }
  const retained = new Set(latest.values());
  return current.flatMap((message) => {
    if (
      message.role === 'tool' &&
      message.tool_call_id !== lastPageId &&
      oldPages.has(message.tool_call_id)
    )
      return [{ ...message, content: oldPages.get(message.tool_call_id) }];
    if (
      message.role === 'tool' &&
      completed.has(message.tool_call_id) &&
      !retained.has(message.tool_call_id)
    )
      return [];
    if (message.role !== 'assistant' || !message.tool_calls?.some((c: any) => completed.has(c.id)))
      return [message];
    const calls = message.tool_calls.flatMap((call: any) => {
      if (!completed.has(call.id)) return [call];
      if (!retained.has(call.id)) return [];
      try {
        const args = JSON.parse(call.function.arguments);
        if (args && typeof args === 'object') {
          // A short call stays whole: a model takes the shortened one as a sample and omits edits too.
          if (
            PATCH_CALL_RE.test(call.function?.name || '') &&
            'edits' in args &&
            call.function.arguments.length > MAX_TAIL
          ) {
            const { edits, ...rest } = args;
            const compactArgs = {
              ...rest,
              _appliedEditsCount: Array.isArray(edits) ? edits.length : 0,
            };
            return [
              {
                ...call,
                function: {
                  ...call.function,
                  arguments: JSON.stringify(compactArgs),
                },
              },
            ];
          }
          if (typeof args.text === 'string' && args.text.length > MAX_TAIL) {
            const { text, ...rest } = args;
            const compactArgs =
              args.final === true
                ? { ...rest, _savedChars: text.length }
                : {
                    ...rest,
                    _continuationTailReadOnly: text.slice(-MAX_TAIL),
                    _savedChars: text.length,
                  };
            return [
              {
                ...call,
                function: {
                  ...call.function,
                  arguments: JSON.stringify(compactArgs),
                },
              },
            ];
          }
        }
      } catch {
        /* The receipt is still authoritative when historical arguments are unavailable. */
      }
      return [call];
    });
    if (!calls.length && !message.content) return [];
    return [{ ...message, tool_calls: calls.length ? calls : undefined }];
  });
}

/**
 * Our estimate from a few real turns (22.12.2026), not a provider limit. A re-sent token is a cache write
 * (1.25x input), a kept one is a cache read (0.05x) per step, i.e. 24 steps of keeping. About 6 steps follow
 * a save, so compaction must remove 24 / 6 = 4 times more than it makes us send again.
 */
const MIN_REMOVED_PER_RESENT = 4;

const sentChars = (messages: any[]) =>
  messages.reduce(
    (sum, m) => sum + JSON.stringify([m.content, m.tool_calls, m.tools, m.children]).length,
    0,
  );

/**
 * Provider prompt caches reuse only an identical request start, so messages that were already sent stay as
 * they are unless compaction pays off or the context no longer fits the model window.
 */
export function compactSentContext(
  messages: any[],
  requestId: string | undefined,
  fitsWindow: boolean,
): any[] {
  const compacted = compactWriterContext(messages, requestId);
  if (!fitsWindow) return compacted;
  const firstChange = compacted.findIndex((message, index) => message !== messages[index]);
  if (firstChange < 0) return messages;
  const resent = sentChars(compacted.slice(firstChange));
  const removed = sentChars(messages.slice(firstChange)) - resent;
  return removed >= resent * MIN_REMOVED_PER_RESENT ? compacted : messages;
}
