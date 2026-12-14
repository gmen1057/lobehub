import { createHash, randomUUID } from 'node:crypto';

import { LOADING_FLAT } from '@lobechat/const';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';

import { files, messages, messagesFiles, topics } from '@/database/schemas';
import type { LobeChatDatabase, Transaction } from '@/database/type';

const reasonSchema = z.enum(['budget_exhausted', 'budget_limit']);
const id = z.string().regex(/^[\w-]{1,64}$/);
const runSchema = z.object({
  assistantMessageId: id.min(8),
  runId: z.string().uuid(),
  topicId: id,
});
export const budgetCommitSchema = runSchema
  .extend({
    lastSeq: z.number().int().nonnegative(),
    reason: reasonSchema,
    text: z.string(),
  })
  .strict();

type Run = z.infer<typeof runSchema>;
type Delivery = z.infer<typeof budgetCommitSchema>;
type Reason = Delivery['reason'];
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

const statusSchema = z.object({
  last_seq: z.number().int().nonnegative().optional(),
  run_id: z.string().uuid(),
  status: z.union([reasonSchema, z.enum(['untracked', 'pending', 'completed'])]),
});

async function status(run: Run, userId: string) {
  const token = process.env.LOBECHAT_BACKEND_KEY;
  if (!token) return;
  const url = new URL(
    '/api/billing-proxy/budget-status',
    process.env.IMAGE_STUDIO_API_URL || 'http://127.0.0.1:8202',
  );
  url.search = new URLSearchParams({
    assistant_message_id: run.assistantMessageId,
    run_id: run.runId,
    topic_id: run.topicId,
  }).toString();
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      headers: { 'X-Arckep-Token': token, 'X-User-Id': userId },
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return;
    const reply = statusSchema.safeParse(await response.json());
    if (reply.success && reply.data.run_id === run.runId) return reply.data;
  } catch {
    // A missing preflight means legacy mode. Losing status AFTER admission
    // is different: no new paid attempt until Studio knows the outcome.
  }
}

export async function beginBudgetRun(
  db: LobeChatDatabase,
  userId: string | undefined,
  topicId: string | undefined,
  assistantMessageId: string,
  provider: string,
  model: string,
  parentId?: string,
  previousRunId?: string,
) {
  if (!db || !userId || !process.env.LOBECHAT_BACKEND_KEY) return;
  const proxy = process.env[provider.toUpperCase() + '_PROXY_URL'];
  if (!proxy || !proxy.includes('/api/billing-proxy/')) return;
  const parsed = runSchema.safeParse({ assistantMessageId, runId: randomUUID(), topicId });
  if (!parsed.success) return;
  const run = parsed.data;
  if ((await status(run, userId))?.status !== 'untracked') return;
  try {
    await bindBudgetRun(db, userId, run, model, parentId, previousRunId);
  } catch (error) {
    console.warn(
      '[budget] Cannot bind assistant, using legacy mode',
      error instanceof BudgetConflict ? 'conflict' : 'database error',
    );
    return;
  }
  return run;
}

const normalStops = new Set([
  'stop',
  'STOP',
  'end_turn',
  'stop_sequence',
  'completed',
  'tool_calls',
  'tool_use',
  'function_call',
]);

export async function resolveBudgetStop(
  run: Run,
  userId: string,
  stream: { failed: boolean; signal?: AbortSignal; stopReason?: string },
) {
  const result = await status(run, userId);
  const authoritative = reasonSchema.safeParse(result?.status);
  if (authoritative.data) return { lastSeq: result?.last_seq ?? 0, reason: authoritative.data };
  // Check after the lookup: the user can cancel while Studio is responding.
  if (stream.signal?.aborted) return;
  const marker = reasonSchema.safeParse(stream.stopReason);
  if (marker.data) return { lastSeq: result?.last_seq ?? 0, reason: marker.data };
  if (!stream.failed && normalStops.has(stream.stopReason ?? '')) return;
  if (!result || result.status === 'pending') return 'pending';
}

export class BudgetConflict extends Error {}

const bindingSchema = z.object({
  digest: z.string(),
  lastSeq: z.number().optional(),
  model: z.string(),
  orphanedAt: z.number().optional(),
  parentId: z.string(),
  runId: z.string(),
  suffixLength: z.number().int().nonnegative().optional(),
  topicId: z.string(),
  version: z.number(),
});

async function lockAssistant(tx: Transaction, userId: string, run: Run) {
  const [topic] = await tx
    .select({ id: topics.id })
    .from(topics)
    .where(and(eq(topics.id, run.topicId), eq(topics.userId, userId)))
    .for('share');
  if (!topic) throw new BudgetConflict();
  const scope = and(eq(messages.topicId, run.topicId), eq(messages.userId, userId));
  const [row] = await tx
    .select()
    .from(messages)
    .where(and(scope, eq(messages.id, run.assistantMessageId), eq(messages.role, 'assistant')))
    .for('update');
  if (!row?.parentId) throw new BudgetConflict();
  const [parent] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(and(scope, eq(messages.id, row.parentId)))
    .for('share');
  if (!parent || parent.id === row.id) throw new BudgetConflict();
  return { metadata: (row.metadata ?? {}) as Record<string, unknown>, parentId: parent.id, row };
}

export async function bindBudgetRun(
  db: LobeChatDatabase,
  userId: string,
  run: Run,
  model: string,
  expectedParentId?: string,
  previousRunId?: string,
) {
  await db.transaction(async (tx) => {
    const { row, metadata, parentId } = await lockAssistant(tx, userId, run);
    // A retry may replace only its own unchanged, still empty placeholder.
    const previous = bindingSchema.safeParse(metadata.arckepBudget).data;
    const canBind = previousRunId
      ? previous?.runId === previousRunId &&
        previous.lastSeq === undefined &&
        previous.parentId === parentId &&
        previous.topicId === run.topicId &&
        previous.model === model &&
        previous.version === row.updatedAt.getTime() &&
        previous.digest === digest(row.content ?? '')
      : !metadata.arckepBudget;
    if (
      (expectedParentId && parentId !== expectedParentId) ||
      !canBind ||
      metadata.finishReason ||
      metadata.usageReported ||
      row.error ||
      row.reasoning ||
      row.tools ||
      row.editorData ||
      (row.content && row.content !== LOADING_FLAT)
    )
      throw new BudgetConflict();
    const [attachment] = await tx
      .select({ id: messagesFiles.fileId })
      .from(messagesFiles)
      .where(eq(messagesFiles.messageId, row.id))
      .limit(1);
    if (attachment) throw new BudgetConflict();
    const updatedAt = new Date();
    await tx
      .update(messages)
      .set({
        metadata: {
          ...metadata,
          arckepBudget: {
            digest: digest(row.content ?? ''),
            model,
            parentId,
            runId: run.runId,
            topicId: run.topicId,
            version: updatedAt.getTime(),
          },
        },
        updatedAt,
      })
      .where(eq(messages.id, row.id));
  });
}

function separateNotice(text: string) {
  if (/^\s*(?:\[|\{)/.test(text)) return true;
  // Keep the original bytes, including code. Never append a service footer
  // inside a truncated artifact where it could become part of its payload.
  let artifactOpen = false;
  for (const [tag] of text.matchAll(/<lobeArtifact\b|<\/lobeArtifact\s*>/gi)) {
    artifactOpen = tag[1] !== '/';
  }
  if (artifactOpen) return true;
  let fence = '';
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!mark) continue;
    if (!fence) fence = mark;
    else if (mark.startsWith(fence) && line.trim() === mark) fence = '';
  }
  return Boolean(fence);
}

export function budgetContent(text: string, reason: Reason | 'pending', multimodal = false) {
  const notice =
    reason === 'pending'
      ? 'Сохраняем ответ.'
      : !text.trim()
        ? reason === 'budget_limit'
          ? 'Модель исчерпала лимит расходов на этот запрос до начала ответа.'
          : 'На балансе не хватило средств для этой задачи на выбранной модели. Пополните счёт или выберите модель полегче.'
        : reason === 'budget_limit'
          ? 'Ответ дошёл до лимита расходов на этот запрос. Сохранили готовую часть.'
          : 'На продолжение не хватило средств. Сохранили готовую часть ответа.';
  const separate = multimodal || separateNotice(text);
  const suffix = separate ? '' : (text ? '\n\n---\n\n' : '') + notice;
  return { content: text + suffix, notice: separate ? notice : undefined, suffix };
}

// Never identify a service footer by matching a phrase written by the model.
export function budgetPromptMessage<T>(message: T): T {
  if (!message) return message;
  const { role, content, metadata } = message as {
    role?: string;
    content?: unknown;
    metadata?: Record<string, unknown>;
  };
  if (role !== 'assistant' || typeof content !== 'string' || !metadata?.arckepBudget)
    return message;
  const binding = bindingSchema.safeParse(metadata.arckepBudget).data;
  if (!binding || digest(content) !== binding.digest) return message;
  const { arckepBudget: _binding, budgetNotice: _notice, ...promptMetadata } = metadata;
  return {
    ...message,
    content: binding.suffixLength ? content.slice(0, -binding.suffixLength) : content,
    metadata: promptMetadata,
  };
}

interface Extras {
  imageIds?: string[];
  multimodal?: boolean;
  usage?: Record<string, unknown>;
}

// Both local completion and Studio recovery modify only the pre-bound row.
// Version and hash comparisons run under the same row lock as the write.
export async function commitBudget(
  db: LobeChatDatabase,
  userId: string,
  input: Delivery,
  extras: Extras = {},
) {
  return db.transaction(async (tx) => {
    const { row, metadata, parentId } = await lockAssistant(tx, userId, input);
    const binding = bindingSchema.safeParse(metadata.arckepBudget).data;
    if (!binding) throw new BudgetConflict();
    const existing = row.content ?? '';
    const error = row.error as { body?: { code?: string; reason?: string } } | null;
    const reaped =
      binding.orphanedAt === row.updatedAt.getTime() &&
      binding.lastSeq === undefined &&
      row.content === '' &&
      error?.body?.code === 'ProviderStreamInterrupted' &&
      error.body.reason === 'orphan_loading_placeholder';
    if (
      binding.runId !== input.runId ||
      binding.parentId !== parentId ||
      binding.topicId !== input.topicId ||
      (!reaped && (row.error || binding.version !== row.updatedAt.getTime())) ||
      binding.digest !== digest(reaped ? LOADING_FLAT : existing) ||
      row.editorData ||
      row.tools
    )
      throw new BudgetConflict();

    const { content, notice, suffix } = budgetContent(input.text, input.reason, extras.multimodal);
    if (binding.lastSeq !== undefined) {
      if (metadata.finishReason !== input.reason) throw new BudgetConflict();
      if (content === existing && input.lastSeq <= binding.lastSeq) return existing;
      if (
        metadata.isMultimodal ||
        input.lastSeq < binding.lastSeq ||
        !content.startsWith(existing.slice(0, existing.length - (binding.suffixLength ?? 0)))
      ) {
        throw new BudgetConflict();
      }
    } else if (metadata.finishReason || (existing && existing !== LOADING_FLAT))
      throw new BudgetConflict();

    const updatedAt = new Date();
    const [saved] = await tx
      .update(messages)
      .set({
        content,
        error: null,
        metadata: {
          ...metadata,
          ...extras.usage,
          arckepBudget: {
            ...binding,
            digest: digest(content),
            lastSeq: input.lastSeq,
            orphanedAt: undefined,
            suffixLength: suffix.length,
            version: updatedAt.getTime(),
          },
          budgetNotice: notice,
          finishReason: input.reason,
          ...(extras.multimodal ? { isMultimodal: true } : {}),
        },
        tools: null,
        updatedAt,
      })
      .where(and(eq(messages.id, row.id), eq(messages.updatedAt, row.updatedAt)))
      .returning({ id: messages.id });
    if (!saved) throw new BudgetConflict();
    if (extras.imageIds?.length) {
      const ids = [...new Set(extras.imageIds)];
      const owned = await tx
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.userId, userId), inArray(files.id, ids)));
      if (owned.length !== ids.length) throw new BudgetConflict();
      await tx
        .insert(messagesFiles)
        .values(ids.map((fileId) => ({ fileId, messageId: row.id, userId })))
        .onConflictDoNothing();
    }
    return content;
  });
}
