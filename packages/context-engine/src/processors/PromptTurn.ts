import type { MessagePromptTurn } from '@lobechat/types';
import debug from 'debug';

import { BaseProcessor } from '../base/BaseProcessor';
import type { PipelineContext, ProcessorOptions } from '../types';

const log = debug('context-engine:processor:PromptTurnProcessor');

const toDate = (value: unknown): Date | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(value as number | string);
  return Number.isFinite(date.getTime()) ? date : undefined;
};

const readIds = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  return value.filter((id): id is string => typeof id === 'string' && id.length > 0);
};

/** Message metadata can be written by any API client: a wrong shape must not break the conversation. */
export const readPromptTurn = (metadata: unknown): MessagePromptTurn | undefined => {
  const turn = (metadata as { promptTurn?: unknown } | null | undefined)?.promptTurn;
  if (!turn || typeof turn !== 'object' || Array.isArray(turn)) return undefined;

  const { configured, head, notes, offered, offeredLater, tools } = turn as Record<string, unknown>;
  return {
    configured: readIds(configured),
    head: readIds(head),
    notes:
      notes && typeof notes === 'object' && !Array.isArray(notes)
        ? Object.fromEntries(
            Object.entries(notes).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1],
            ),
          )
        : undefined,
    offered: readIds(offered),
    offeredLater: readIds(offeredLater),
    tools: readIds(tools),
  };
};

/**
 * arckep: the date shown in the system message is the date of the first user message in the request. Today's
 * date there would change at midnight and re-bill the whole conversation.
 */
export const conversationStartDate = (
  messages: ReadonlyArray<{ createdAt?: unknown; role?: string }>,
): Date => {
  for (const message of messages) {
    const date = message.role === 'user' ? toDate(message.createdAt) : undefined;
    if (date) return date;
  }
  return new Date();
};

export interface PromptTurnConfig {
  /** Day the system message shows. A cut history may start later, then its first message names the day. */
  startedAt?: Date;
  timezone?: string | null;
  /** Instructions of tools that were added after the conversation started, by tool id. */
  toolInstructions?: Record<string, string>;
}

/**
 * Replays what each user message added to the request (`metadata.promptTurn`) and tells the model when the day
 * changes. Everything depends only on the message itself and the ones before it, so sent messages stay as sent.
 */
export class PromptTurnProcessor extends BaseProcessor {
  readonly name = 'PromptTurnProcessor';

  constructor(
    private config: PromptTurnConfig = {},
    options: ProcessorOptions = {},
  ) {
    super(options);
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    const clonedContext = this.cloneContext(context);
    const { startedAt, timezone, toolInstructions = {} } = this.config;
    const day = new Intl.DateTimeFormat('en-US', {
      dateStyle: 'full',
      timeZone: timezone || 'UTC',
    });
    let previousDay = startedAt && day.format(startedAt);

    clonedContext.messages = clonedContext.messages.map((message: any) => {
      // The injected context message is dated now, not by the person.
      if (message.role !== 'user' || message.meta?.systemInjection) return message;

      const blocks: string[] = [];
      const date = toDate(message.createdAt);
      if (date) {
        const current = day.format(date);
        if (previousDay && previousDay !== current)
          blocks.push(`Today's date: ${current}. It replaces the dates above.`);
        previousDay = current;
      }

      const turn = readPromptTurn(message.metadata);
      for (const id of turn?.tools ?? []) {
        if (toolInstructions[id]) blocks.push(toolInstructions[id]);
      }
      blocks.push(...Object.values(turn?.notes ?? {}));
      if (blocks.length === 0) return message;

      log('message %s: %d blocks', message.id, blocks.length);
      return appendToUserMessage(
        message,
        `<system_context>\n${blocks.join('\n\n')}\n</system_context>`,
      );
    });

    return this.markAsExecuted(clonedContext);
  }
}

export const appendToUserMessage = <T extends { content?: unknown }>(
  message: T,
  text: string,
): T =>
  Array.isArray(message.content)
    ? { ...message, content: [...message.content, { text, type: 'text' }] }
    : { ...message, content: [message.content, text].filter(Boolean).join('\n\n') };
