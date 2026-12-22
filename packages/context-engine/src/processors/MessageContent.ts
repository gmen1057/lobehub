import { allocateFilePreviewLimits, filesPrompts } from '@lobechat/prompts';
import type { MessageContentPart } from '@lobechat/types';
import { imageUrlToBase64 } from '@lobechat/utils/imageToBase64';
import { parseDataUri } from '@lobechat/utils/uriParser';
import { isDesktopLocalStaticServerUrl } from '@lobechat/utils/url';
import debug from 'debug';

import { BaseProcessor } from '../base/BaseProcessor';
import type { FileContextConfig as EngineFileContext } from '../engine/messages/types';
import type { PipelineContext, ProcessorOptions } from '../types';

declare module '../types' {
  interface PipelineContextMetadataOverrides {
    assistantMessagesProcessed?: number;
    messageContentProcessed?: number;
    userMessagesProcessed?: number;
  }
}

const log = debug('context-engine:processor:MessageContentProcessor');

/**
 * Deserialize content string to message content parts
 * Returns null if content is not valid JSON array of parts
 */
const deserializeParts = (content: string): MessageContentPart[] | null => {
  try {
    const parsed = JSON.parse(content);
    // Validate it's an array with valid part structure
    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]?.type) {
      return parsed as MessageContentPart[];
    }
  } catch {
    // Not JSON, treat as plain text
  }
  return null;
};

export interface FileContextConfig {
  /** Whether to enable file context injection */
  enabled?: boolean;
  /** Whether to include file URLs in file context prompts */
  includeFileUrl?: boolean;
  studioVideo?: EngineFileContext['studioVideo'];
}

export interface WorkspaceDeltaItem {
  action: string;
  path: string;
  prevRevision?: number;
  revision?: number;
}

export type WorkspaceDeltaPayload =
  | string
  | {
      items?: WorkspaceDeltaItem[];
      rulesBlock?: string;
      summary?: string;
    };

const stripDeltaInlineControls = (raw: string): string => {
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === '\r' || ch === '\n' || ch === '\t' || ch === '<' || ch === '>') {
      out += ' ';
      continue;
    }
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      continue;
    }
    out += ch;
  }
  return out
    .replaceAll(/\p{Cf}/gu, '')
    .replaceAll(/\s+/g, ' ')
    .trim();
};

const escapeClosingWorkspaceUpdatesTag = (raw: string): string =>
  raw.replaceAll(/<\/\s*workspace_updates\s*>/gi, '&lt;/workspace_updates&gt;');

/**
 * Deterministically formats a persisted `message.metadata.workspaceDelta` into a
 * `<workspace_updates trust="untrusted_workspace_data">` block (or `null` when empty).
 */
export const formatWorkspaceUpdates = (delta: unknown): string | null => {
  if (delta === null || delta === undefined) return null;

  if (typeof delta === 'string') {
    const trimmed = delta.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('<workspace_updates')) {
      return trimmed;
    }
    return `<workspace_updates trust="untrusted_workspace_data">\n${escapeClosingWorkspaceUpdatesTag(trimmed)}\n</workspace_updates>`;
  }

  if (typeof delta === 'object' && !Array.isArray(delta)) {
    const record = delta as Record<string, unknown>;
    const summaryRaw = typeof record.summary === 'string' ? record.summary.trim() : '';
    const summary = summaryRaw ? escapeClosingWorkspaceUpdatesTag(summaryRaw) : '';
    const itemsRaw = Array.isArray(record.items) ? record.items : [];
    const itemLines: string[] = [];

    for (const item of itemsRaw) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const cleanPath = typeof entry.path === 'string' ? stripDeltaInlineControls(entry.path) : '';
      if (!cleanPath) continue;
      const cleanAction =
        typeof entry.action === 'string' && stripDeltaInlineControls(entry.action)
          ? stripDeltaInlineControls(entry.action)
          : 'updated';

      const prevRev =
        typeof entry.prevRevision === 'number' && Number.isFinite(entry.prevRevision)
          ? Math.floor(entry.prevRevision)
          : undefined;
      const rev =
        typeof entry.revision === 'number' && Number.isFinite(entry.revision)
          ? Math.floor(entry.revision)
          : undefined;

      let revSuffix = '';
      if (prevRev !== undefined && rev !== undefined) {
        revSuffix = ` (v${prevRev} -> v${rev})`;
      } else if (rev !== undefined) {
        revSuffix = ` (v${rev})`;
      }

      itemLines.push(`- ${cleanPath}: ${cleanAction}${revSuffix}`);
    }

    const rulesBlockRaw = typeof record.rulesBlock === 'string' ? record.rulesBlock.trim() : '';
    let updatedRulesSection = '';
    if (rulesBlockRaw) {
      const safeRules = escapeClosingWorkspaceUpdatesTag(rulesBlockRaw);
      updatedRulesSection = safeRules.startsWith('<updated_project_rules')
        ? safeRules
        : `<updated_project_rules>\n${safeRules}\n</updated_project_rules>`;
    }

    const sections: string[] = [];
    if (summary) sections.push(summary);
    if (itemLines.length > 0) sections.push(itemLines.join('\n'));
    if (updatedRulesSection) sections.push(updatedRulesSection);

    if (sections.length === 0) return null;

    return `<workspace_updates trust="untrusted_workspace_data">\n${sections.join('\n')}\n</workspace_updates>`;
  }

  return null;
};

export interface MessageContentConfig {
  /** Suppresses unmasked workspaceDelta rendering when Data Guard protected mode is active */
  deepseekDataGuardProtected?: boolean;
  /** File context configuration */
  fileContext?: FileContextConfig;
  isCanUseAudio?: (model: string, provider: string) => boolean | undefined;
  /** Function to check if video is supported */
  isCanUseVideo?: (model: string, provider: string) => boolean | undefined;
  /** Function to check if vision is supported */
  isCanUseVision?: (model: string, provider: string) => boolean | undefined;
  /** Model name */
  model: string;
  /** Provider name */
  provider: string;
}

export interface UserMessageContentPart {
  audio_url?: string;
  googleThoughtSignature?: string;
  image_url?: {
    detail?: string;
    url: string;
  };
  mimeType?: string;
  signature?: string;
  text?: string;
  thinking?: string;
  type: 'text' | 'image_url' | 'thinking' | 'video_url' | 'input_audio';
  video_url?: {
    mimeType?: string;
    url: string;
  };
}

interface MediaAttachment {
  fileType?: string;
  id: string;
  mimeType?: string;
  url: string;
}

class MissingMediaError extends Error {}

/**
 * Message Content Processor
 * Responsible for handling content format conversion of user and assistant messages
 */
export class MessageContentProcessor extends BaseProcessor {
  readonly name = 'MessageContentProcessor';

  constructor(
    private config: MessageContentConfig,
    options: ProcessorOptions = {},
  ) {
    super(options);
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    const clonedContext = this.cloneContext(context);

    let processedCount = 0;
    let userMessagesProcessed = 0;
    let assistantMessagesProcessed = 0;
    // arckep (11.12.2026): пределы предпросмотра файлов считаются один раз по всей теме и зависят только от
    // списка её файлов (allocateFilePreviewLimits) — новая загрузка не переписывает уже отправленные сообщения,
    // пока тема укладывается в общий потолок. Раньше бюджет раздавался с конца на каждом запросе: пятый файл
    // темы вырезал предпросмотр первого и срывал кеш провайдера на всём диалоге.
    const fileLimitsByMessage = allocateFilePreviewLimits(
      clonedContext.messages.map((message) =>
        message.role === 'user' && Array.isArray(message.fileList)
          ? message.fileList.map((file: any) => file?.content?.length || 0)
          : [],
      ),
    );

    const studioVideo = this.config.fileContext?.studioVideo;
    // Studio's OpenAI proxy removes all MCP tools when any native video needs server video_read.
    const serverVideo =
      studioVideo &&
      this.config.provider === 'openai' &&
      clonedContext.messages.some(
        (msg) =>
          msg.role === 'user' &&
          (msg.videoList?.some((file: MediaAttachment) =>
            file.url?.startsWith('arckep-media://'),
          ) ||
            msg.fileList?.some(
              (file: MediaAttachment) =>
                (file.fileType || file.mimeType)?.startsWith('video/') &&
                file.url?.startsWith('arckep-media://'),
            )),
      );

    for (let i = clonedContext.messages.length - 1; i >= 0; i--) {
      const message = clonedContext.messages[i];

      try {
        let updatedMessage = message;

        if (message.role === 'user') {
          updatedMessage = await this.processUserMessage(
            message,
            fileLimitsByMessage[i],
            serverVideo ? undefined : studioVideo,
          );
          if (updatedMessage !== message) {
            userMessagesProcessed++;
            processedCount++;
          }
        } else if (message.role === 'assistant') {
          updatedMessage = await this.processAssistantMessage(message);
          if (updatedMessage !== message) {
            assistantMessagesProcessed++;
            processedCount++;
          }
        }

        if (updatedMessage !== message) {
          clonedContext.messages[i] = updatedMessage;
          log(`Processed message content ${message.id}, role: ${message.role}`);
        }
      } catch (error) {
        log.extend('error')(`Error processing message ${message.id} content: ${error}`);
        if (error instanceof MissingMediaError) throw error;
        // Continue processing other messages
      }
    }

    // Update metadata
    clonedContext.metadata.messageContentProcessed = processedCount;
    clonedContext.metadata.userMessagesProcessed = userMessagesProcessed;
    clonedContext.metadata.assistantMessagesProcessed = assistantMessagesProcessed;

    log(
      `Message content processing completed, processed ${processedCount} messages (user: ${userMessagesProcessed}, assistant: ${assistantMessagesProcessed})`,
    );

    return this.markAsExecuted(clonedContext);
  }

  /**
   * Process user message content
   */
  /**
   * SVG may land in fileList without documents.content (legacy uploads).
   * Fetch source once so the model receives code, not an empty <file/> shell.
   */
  private async hydrateSvgFileContents(fileList: any[] | undefined): Promise<any[] | undefined> {
    if (!fileList?.length) return fileList;

    return Promise.all(
      fileList.map(async (file) => {
        const ft = String(file.fileType || '').toLowerCase();
        const name = String(file.name || '').toLowerCase();
        const isSvg = ft.includes('svg') || name.endsWith('.svg');
        if (!isSvg || file.content) return file;
        if (!file.url) return file;

        try {
          const res = await fetch(file.url);
          if (!res.ok) return file;
          const text = await res.text();
          // Guard: only treat as SVG source if it looks like XML/SVG
          if (!text || (!text.includes('<svg') && !text.includes('<?xml'))) return file;
          return { ...file, content: text };
        } catch (e) {
          log('hydrateSvgFileContents failed for %s: %o', file.id, e);
          return file;
        }
      }),
    );
  }

  private async processUserMessage(
    message: any,
    fileLimits?: number[],
    studioVideo?: EngineFileContext['studioVideo'],
  ): Promise<any> {
    // Only bind labels on the provider copy. Names and URLs never become lookup keys.
    const tags = new Map<string, string>();
    const groups = message.metadata?.studioFiles;
    if (
      Array.isArray(groups) &&
      typeof message.content === 'string' &&
      /(?<![\p{L}\p{N}_.@])@(?:Фото|Видео|Аудио|Файл)\d+(?![\p{L}\p{N}_])/u.test(message.content)
    ) {
      for (const group of groups) {
        if (!/^@(?:Фото|Видео|Аудио|Файл)\d+$/.test(group?.tag) || !Array.isArray(group.ids))
          continue;
        for (const id of group.ids) tags.set(id, group.tag);
      }
    }
    const docs = message.metadata?.deepseek_documents;
    if (
      Array.isArray(docs) &&
      docs.length &&
      typeof message.content === 'string' &&
      message.content.includes('@Документ')
    ) {
      const labels = docs.map((_, index) => '@Документ' + (index + 1));
      message = {
        ...message,
        content: message.content + '\nParsed documents in order: ' + labels.join(', '),
      };
    }
    // arckep: карточка персонажа — только в копию для модели: в тексте человека, названии темы и памяти её нет.
    const people = message.metadata?.studioCharacters;
    if (Array.isArray(people) && people.length && typeof message.content === 'string') {
      const cards: string[] = [];
      for (const person of people) {
        if (typeof person?.tag !== 'string' || typeof person.card !== 'string') continue;
        cards.push(person.tag + '\n' + person.card);
        // Высокая картинка приходит частями: подпись нужна каждой.
        const own = Array.isArray(groups)
          ? groups.find((group) => group?.tag === person.tag)
          : null;
        for (const id of Array.isArray(own?.ids) ? own.ids : [person.file_id])
          if (typeof id === 'string') tags.set(id, person.tag);
      }
      if (cards.length)
        message = {
          ...message,
          content:
            message.content +
            '\n\nCharacter cards the user attached to this message:\n' +
            cards.join('\n\n'),
        };
    }
    // Check if images, videos or files need processing
    const hasImages = message.imageList && message.imageList.length > 0;
    // execAgent starts with both kinds in fileList. History splits video into videoList.
    const media: MediaAttachment[] = [];
    const videoList = (message.videoList ?? []).filter((file: MediaAttachment) => {
      if (!file.url?.startsWith('arckep-media://')) return true;
      media.push(file);
      return false;
    });
    const hasVideos = videoList.length > 0;
    const documentLimits: number[] = [];
    let fileList = message.fileList?.filter((file: MediaAttachment, index: number) => {
      const mime = file.fileType || file.mimeType;
      const external = file.url?.startsWith('arckep-media://');
      const audio = mime?.startsWith('audio/');
      const video = mime?.startsWith('video/');
      const { model, provider } = this.config;
      if (
        (audio && (external || this.config.isCanUseAudio?.(model, provider))) ||
        (video && (external || this.config.isCanUseVideo?.(model, provider)))
      ) {
        media.push(file);
        return false;
      }
      if (fileLimits) documentLimits.push(fileLimits[index]);
      return true;
    });

    const order: string[] = Array.isArray(message.metadata?.attachmentOrder)
      ? message.metadata.attachmentOrder
      : [];
    const refs = Array.isArray(message.metadata?.attachments) ? message.metadata.attachments : [];
    const expected = [
      ...order,
      ...refs.map(
        (ref: { url?: string }) => ref.url?.match(/\/f\/(file_media_[a-f0-9]{32})\/?$/)?.[1],
      ),
    ];
    if (
      media.some((file) => !file.url) ||
      expected.some(
        (id) =>
          typeof id === 'string' &&
          id.startsWith('file_media_') &&
          !media.some((file) => file.id === id),
      )
    ) {
      throw new MissingMediaError('Media attachment not found or inaccessible');
    }
    // Best-effort: fill SVG source for fileList items missing content
    if (fileList?.length) {
      fileList = await this.hydrateSvgFileContents(fileList);
    }
    const hasFiles = fileList && fileList.length > 0;
    const updatesBlock = !this.config.deepseekDataGuardProtected
      ? formatWorkspaceUpdates(message.metadata?.workspaceDelta)
      : null;

    // If no images, videos and files, return plain text content (with deterministic workspaceDelta if present)
    if (!hasImages && !hasVideos && !hasFiles && !media.length) {
      if (!updatesBlock) {
        return {
          ...message,
          content: message.content,
        };
      }

      if (Array.isArray(message.content)) {
        const nextParts = [...message.content];
        const lastTextIdx = nextParts.findLastIndex((part: any) => part?.type === 'text');
        if (lastTextIdx !== -1) {
          const prevText = nextParts[lastTextIdx].text || '';
          nextParts[lastTextIdx] = {
            ...nextParts[lastTextIdx],
            text: prevText ? `${prevText}\n\n${updatesBlock}` : updatesBlock,
          };
        } else {
          nextParts.push({ text: updatesBlock, type: 'text' });
        }
        return {
          ...message,
          content: nextParts,
        };
      }

      return {
        ...message,
        content: message.content ? `${message.content}\n\n${updatesBlock}` : updatesBlock,
      };
    }

    const contentParts: UserMessageContentPart[] = [];

    // Add text content
    let textContent = message.content || '';

    // Add file context (if file context is enabled and has files, images or videos)
    if ((hasFiles || hasImages || hasVideos) && this.config.fileContext?.enabled) {
      const filesContext = filesPrompts({
        addUrl: this.config.fileContext.includeFileUrl ?? true,
        // arckep (19.10.2026): адреса оригиналов вложений — execAgent кладёт их в metadata сообщения
        attachments: refs.filter(
          (ref: { url?: string }) =>
            !ref.url?.startsWith('arckep-media://') &&
            !media.some((file) => ref.url?.endsWith('/f/' + file.id + '/')),
        ),
        fileLimits: fileLimits ? documentLimits : undefined,
        fileList: tags.size
          ? fileList?.map((file: { id: string; name: string }) =>
              tags.has(file.id) ? { ...file, name: tags.get(file.id) + ' ' + file.name } : file,
            )
          : fileList,
        imageList: message.imageList || [],
        // arckep (19.10.2026): описание макета PDF — execAgent кладёт его в память хода (в базу не пишется)
        layouts: Array.isArray(message.metadata?.layouts) ? message.metadata.layouts : undefined,
        videoList,
      });
      if (filesContext) {
        textContent = (textContent + '\n\n' + filesContext).trim();
      }
    }

    if (updatesBlock) {
      textContent = textContent ? `${textContent}\n\n${updatesBlock}` : updatesBlock;
    }

    // Add text part
    if (textContent) {
      contentParts.push({
        text: textContent,
        type: 'text',
      });
    }

    // Reassemble the original order across the separate lists, without putting markers in text.
    if (media.length || (tags.size && hasImages)) {
      const parts = media.map(({ fileType, id, mimeType, url }) => {
        const mime = fileType || mimeType || 'video/mp4';
        const part: UserMessageContentPart = mime.startsWith('audio/')
          ? { audio_url: url, mimeType: mime, type: 'input_audio' }
          : { type: 'video_url', video_url: { mimeType: mime, url } };
        return { id, part };
      });
      if (hasImages && this.config.isCanUseVision?.(this.config.model, this.config.provider)) {
        const images = await Promise.all(
          message.imageList.map(async (image: { id: string }) => {
            const [part] = await this.processImageList([image]);
            return { id: image.id, part };
          }),
        );
        for (const entry of images) if (entry.part) parts.push(entry);
      }
      const positions = new Map(order.map((id, i) => [id, i]));
      parts.sort((a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity));
      for (const { id, part } of parts) {
        const label = tags.get(id);
        if (label) contentParts.push({ text: label, type: 'text' });
        if (
          studioVideo &&
          (!message.topicId || message.topicId === studioVideo.topicId) &&
          /^file_media_[a-f0-9]{32}$/.test(id) &&
          ((studioVideo.audio &&
            part.type === 'input_audio' &&
            part.audio_url?.startsWith('arckep-media://')) ||
            (studioVideo.video &&
              part.type === 'video_url' &&
              part.video_url?.url.startsWith('arckep-media://')))
        ) {
          contentParts.push({
            text: `Next attachment, Studio video tool argument only: /chat/f/${id}/`,
            type: 'text',
          });
        }
        contentParts.push(part);
      }
    } else if (hasImages && this.config.isCanUseVision?.(this.config.model, this.config.provider)) {
      const imageContentParts = await this.processImageList(message.imageList || []);
      contentParts.push(...imageContentParts);
    }

    // Process video content
    if (hasVideos && this.config.isCanUseVideo?.(this.config.model, this.config.provider)) {
      const videoContentParts = await this.processVideoList(videoList);
      contentParts.push(...videoContentParts);
    }

    // Explicitly return fields, keeping only necessary message fields
    const hasFileContext = (hasFiles || hasImages || hasVideos) && this.config.fileContext?.enabled;
    const hasVisionContent =
      hasImages && this.config.isCanUseVision?.(this.config.model, this.config.provider);
    const hasVideoContent =
      hasVideos && this.config.isCanUseVideo?.(this.config.model, this.config.provider);

    // If only text content and no file context added and no vision/video content, return plain text
    if (
      contentParts.length === 1 &&
      contentParts[0].type === 'text' &&
      !hasFileContext &&
      !hasVisionContent &&
      !hasVideoContent
    ) {
      return {
        content: contentParts[0].text,
        createdAt: message.createdAt,
        id: message.id,
        meta: message.meta,
        metadata: message.metadata,
        role: message.role,
        updatedAt: message.updatedAt,
        // Keep other potentially needed fields, but remove processed file-related fields
        ...(message.tools && { tools: message.tools }),
        ...(message.tool_calls && { tool_calls: message.tool_calls }),
        ...(message.tool_call_id && { tool_call_id: message.tool_call_id }),
        ...(message.name && { name: message.name }),
      };
    }

    // Return structured content
    return {
      content: contentParts,
      createdAt: message.createdAt,
      id: message.id,
      meta: message.meta,
      metadata: message.metadata,
      role: message.role,
      updatedAt: message.updatedAt,
      // Keep other potentially needed fields, but remove processed file-related fields
      ...(message.tools && { tools: message.tools }),
      ...(message.tool_calls && { tool_calls: message.tool_calls }),
      ...(message.tool_call_id && { tool_call_id: message.tool_call_id }),
      ...(message.name && { name: message.name }),
    };
  }

  /**
   * Process assistant message content
   */
  private async processAssistantMessage(message: any): Promise<any> {
    const history = message.reasoning?.claudeHistory;
    if (history && this.config.provider === 'anthropic' && history.model === this.config.model) {
      const text = Array.isArray(message.content)
        ? message.content
        : [{ text: message.content || '', type: 'text' }];
      return { ...message, content: [...history.blocks, ...text] };
    }

    // Priority 1: Check if there is reasoning content with signature (thinking mode)
    const shouldIncludeThinking = message.reasoning && !!message.reasoning?.signature;

    if (shouldIncludeThinking) {
      const contentParts: UserMessageContentPart[] = [
        {
          signature: message.reasoning!.signature,
          thinking: message.reasoning!.content,
          type: 'thinking',
        },
        {
          text: message.content,
          type: 'text',
        },
      ];

      return {
        ...message,
        content: contentParts,
      };
    }

    // Priority 2: Check if reasoning content is multimodal
    const hasMultimodalReasoning = message.reasoning?.isMultimodal && message.reasoning?.content;

    if (hasMultimodalReasoning) {
      const reasoningParts = deserializeParts(message.reasoning.content);
      if (reasoningParts) {
        // Convert reasoning multimodal parts to plain text
        const reasoningText = reasoningParts
          .map((part) => {
            if (part.type === 'text') return part.text;
            if (part.type === 'image') return `[Image: ${part.image}]`;
            return '';
          })
          .join('\n');

        // Update reasoning to plain text
        const updatedMessage = {
          ...message,
          reasoning: {
            ...message.reasoning,
            content: reasoningText,
            isMultimodal: false, // Convert to non-multimodal
          },
        };

        // Handle main content based on whether it's multimodal
        if (message.metadata?.isMultimodal && message.content) {
          const contentParts = deserializeParts(message.content);
          if (contentParts) {
            const convertedParts = this.convertMessagePartsToContentParts(contentParts);
            return {
              ...updatedMessage,
              content: convertedParts,
            };
          }
        }

        return updatedMessage;
      }
    }

    // Priority 3: Check if message content is multimodal
    const hasMultimodalContent = message.metadata?.isMultimodal && message.content;

    if (hasMultimodalContent) {
      const parts = deserializeParts(message.content);
      if (parts) {
        const contentParts = this.convertMessagePartsToContentParts(parts);
        return { ...message, content: contentParts };
      }
    }

    // Priority 4: Check if there are images (legacy imageList field)
    const hasImages = message.imageList && message.imageList.length > 0;

    if (hasImages && this.config.isCanUseVision?.(this.config.model, this.config.provider)) {
      // Create structured content
      const contentParts: UserMessageContentPart[] = [];

      if (message.content) {
        contentParts.push({
          text: message.content,
          type: 'text',
        });
      }

      // Process image content
      const imageContentParts = await this.processImageList(message.imageList || []);
      contentParts.push(...imageContentParts);

      return { ...message, content: contentParts };
    }

    // Regular assistant message, return plain text content
    return {
      ...message,
      content: message.content,
    };
  }

  /**
   * Convert MessageContentPart[] (internal format) to OpenAI-compatible UserMessageContentPart[]
   */
  private convertMessagePartsToContentParts(parts: MessageContentPart[]): UserMessageContentPart[] {
    const contentParts: UserMessageContentPart[] = [];

    for (const part of parts) {
      if (part.type === 'text') {
        contentParts.push({
          googleThoughtSignature: part.thoughtSignature,
          text: part.text,
          type: 'text',
        });
      } else if (part.type === 'image') {
        // Images are already in S3 URL format, no conversion needed
        contentParts.push({
          googleThoughtSignature: part.thoughtSignature,
          image_url: { detail: 'auto', url: part.image },
          type: 'image_url',
        });
      }
    }

    return contentParts;
  }

  /**
   * Process image list
   */
  private async processImageList(imageList: any[]): Promise<UserMessageContentPart[]> {
    if (!imageList || imageList.length === 0) {
      return [];
    }

    // Defensive: never send SVG as vision image_url (providers 400).
    // SVGs are routed to fileList upstream; filter leftovers by URL/mime.
    const rasterOnly = imageList.filter((image) => {
      const url = String(image?.url || '').toLowerCase();
      const alt = String(image?.alt || image?.name || '').toLowerCase();
      if (url.includes('image/svg') || url.endsWith('.svg') || alt.endsWith('.svg')) return false;
      if (url.startsWith('data:image/svg')) return false;
      return true;
    });

    return Promise.all(
      rasterOnly.map(async (image) => {
        const { type } = parseDataUri(image.url);

        let processedUrl = image.url;
        if (type === 'url' && isDesktopLocalStaticServerUrl(image.url)) {
          const { base64, mimeType } = await imageUrlToBase64(image.url);
          processedUrl = `data:${mimeType};base64,${base64}`;
        }

        return {
          image_url: { detail: 'auto', url: processedUrl },
          type: 'image_url',
        } as UserMessageContentPart;
      }),
    );
  }

  /**
   * Process video list
   */
  private async processVideoList(videoList: any[]): Promise<UserMessageContentPart[]> {
    if (!videoList || videoList.length === 0) {
      return [];
    }

    return videoList.map((video) => {
      return {
        type: 'video_url',
        video_url: { url: video.url },
      } as UserMessageContentPart;
    });
  }

  /**
   * Validate content part format
   */
  private validateContentPart(part: UserMessageContentPart): boolean {
    if (!part || !part.type) return false;

    switch (part.type) {
      case 'text': {
        return typeof part.text === 'string';
      }
      case 'image_url': {
        return !!(part.image_url && part.image_url.url);
      }
      case 'thinking': {
        return !!(part.thinking && part.signature);
      }
      case 'input_audio': {
        return !!part.audio_url;
      }
      case 'video_url': {
        return !!(part.video_url && part.video_url.url);
      }
      default: {
        return false;
      }
    }
  }
}
