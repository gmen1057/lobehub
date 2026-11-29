import type Anthropic from '@anthropic-ai/sdk';

import type { OpenAIChatMessage, UserMessageContentPart } from '../../types';

type InputBlock = UserMessageContentPart | Anthropic.Messages.ContentBlockParam;

const MAX_HISTORICAL_IMAGES = 6;
const STEP = 4;
const OMITTED_IMAGE_TEXT =
  '[Изображение убрано из контекста: лимит провайдера на размер картинок в длинном чате. ' +
  'Нужный референс прикрепите заново в новом сообщении или начните новый чат.]';

function countImages(parts: InputBlock[]): number {
  let count = 0;
  for (const part of parts) {
    if (part.type === 'image_url' || part.type === 'image') count++;
    if (part.type === 'tool_result' && Array.isArray(part.content))
      count += countImages(part.content);
  }
  return count;
}

// A user-role Anthropic tool_result continues the turn that requested the tool.
// The current user message and everything following it bypass the history budget.
export function limitHistoricalImages(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
  const current = messages.findLastIndex(
    ({ role, content }) =>
      role === 'user' &&
      !(
        Array.isArray(content) &&
        content.length &&
        (content as InputBlock[]).every((b) => b.type === 'tool_result')
      ),
  );
  const historyEnd = current < 0 ? messages.length : current;
  let total = 0;
  for (let i = 0; i < historyEnd; i++) {
    const { content } = messages[i];
    if (Array.isArray(content)) total += countImages(content);
  }
  if (total <= MAX_HISTORICAL_IMAGES) return messages;

  // Drop from the start in whole groups. Across an append within a group,
  // the previous messages remain byte-for-byte stable for prefix caching.
  let toDrop = Math.ceil((total - MAX_HISTORICAL_IMAGES) / STEP) * STEP;
  const omit = (parts: InputBlock[]): InputBlock[] =>
    parts.map((part) => {
      if (!toDrop) return part;
      if (part.type === 'tool_result' && Array.isArray(part.content)) {
        return { ...part, content: omit(part.content) as typeof part.content };
      }
      if (part.type !== 'image_url' && part.type !== 'image') return part;
      toDrop--;
      return {
        ...('cache_control' in part ? { cache_control: part.cache_control } : {}),
        text: OMITTED_IMAGE_TEXT,
        type: 'text',
      };
    });
  const result = [...messages];
  for (let i = 0; i < historyEnd && toDrop; i++) {
    const message = messages[i];
    if (Array.isArray(message.content)) {
      result[i] = { ...message, content: omit(message.content) as UserMessageContentPart[] };
    }
  }
  return result;
}
