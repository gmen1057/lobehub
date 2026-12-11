import type { OpenAIChatMessage } from '@lobechat/types';
import { z } from 'zod';

import {
  InputFileContentSchema,
  InputImageContentSchema,
  InputTextContentSchema,
} from './responses.type';

const id = z.string().trim().min(1);
const jobId = z.string().regex(/^[\w-]{1,160}$/);
const parts = z.array(
  z.discriminatedUnion('type', [
    InputTextContentSchema,
    InputFileContentSchema.pick({ type: true }).extend({ file_id: id }).strict(),
    InputImageContentSchema.extend({ image_url: z.string().url().startsWith('https://') }),
  ]),
);
const content = z.union([z.string(), parts]);
const input = z.union([
  content,
  z
    .tuple([
      z.object({
        content,
        role: z.literal('user'),
        type: z.literal('message'),
      }),
    ])
    .transform(([item]) => item.content),
]);

export const BackgroundPrepareSchema = z
  .object({
    agentId: id.optional(),
    dataGuardProtected: z.boolean().optional(),
    disabledTools: z
      .array(z.string().regex(/^[\w.:-]{1,100}$/))
      .max(40)
      .optional(),
    expectedTopicVersion: id.optional(),
    fileIds: z.array(id).default([]),
    input,
    instructions: z.string().optional(),
    jobId,
    model: id,
    params: z.record(z.string(), z.unknown()).optional(),
    preview: z.boolean().default(false),
    provider: id,
    sessionId: id.optional(),
    topicId: id.optional(),
  })
  .strict()
  .refine((body) => body.agentId || body.sessionId);

export const BackgroundCommitSchema = z
  .object({
    agentId: id,
    error: z.union([z.string(), z.record(z.string(), z.unknown())]).nullish(),
    finishReason: z.string().nullish(),
    jobId,
    model: id,
    provider: id,
    status: z.enum(['completed', 'incomplete', 'cancelled', 'failed']),
    text: z.string(),
    topicId: id,
    usage: z.record(z.string(), z.unknown()).nullish(),
    userMessageId: id,
  })
  .strict();

export type BackgroundPrepare = z.infer<typeof BackgroundPrepareSchema>;
export type BackgroundCommit = z.infer<typeof BackgroundCommitSchema>;

export interface PreparedTurn {
  agentId: string;
  attachments: { fileId: string; mimeType?: string; name?: string; size?: number; url: string }[];
  instructions: string;
  messages: OpenAIChatMessage[];
  model: string;
  params: Record<string, unknown>;
  provider: string;
  topicId: string | null;
  topicVersion: string;
  userMessageId: string | null;
}

export type CommittedTurn =
  { status: 'topic_deleted' } | { assistantMessageId: string; status: 'committed' };
