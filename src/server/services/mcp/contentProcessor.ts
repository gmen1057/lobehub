import debug from 'debug';
import mime from 'mime';
import pMap from 'p-map';

import { fileEnv } from '@/envs/file';
import { type AudioContent, type ImageContent, type ToolCallContent } from '@/libs/mcp';
import { type FileService } from '@/server/services/file';
import { nanoid } from '@/utils/uuid';

import { parseJsonFilePayload } from './fileDelivery';

const log = debug('lobe-mcp:content-processor');

export type ProcessContentBlocksFn = (blocks: ToolCallContent[]) => Promise<ToolCallContent[]>;

const MAX_INLINE_BASE64_CHARS = 20_000_000;

const mimeFromFilename = (name: string): string => {
  const ext = name.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'xlsx': {
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    }
    case 'docx': {
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    }
    case 'pptx': {
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    }
    case 'pdf': {
      return 'application/pdf';
    }
    case 'csv': {
      return 'text/csv';
    }
    case 'png': {
      return 'image/png';
    }
    case 'jpg':
    case 'jpeg': {
      return 'image/jpeg';
    }
    default: {
      return mime.getType(name) || 'application/octet-stream';
    }
  }
};

/**
 * arckep (10.12.2026): буквы и цифры любого алфавита остаются — русское имя не превращается
 * в «______-02390____.docx» (помощник пересобирал файл ради читаемого имени, клиент платил дважды).
 * Остальное (пробелы, скобки, кавычки) — «_»: имя идёт в ключ хранилища и в текст ссылки Markdown.
 */
const safeFilename = (name: string): string => {
  const base = name.split(/[/\\]/).pop() || 'file';
  const cleaned = Array.from(base.normalize('NFC').replaceAll(/[^\p{L}\p{N}_.-]+/gu, '_'))
    .slice(0, 120)
    .join('');
  return cleaned || 'file';
};

/**
 * e2b execute_and_get_file returns JSON with content_base64 in a text block.
 * Dumping that into the chat is not a downloadable file — upload and replace with a URL.
 */
const uploadJsonFilePayload = async (
  text: string,
  fileService: FileService,
  today: string,
  fileImagesAsMedia: boolean,
): Promise<ToolCallContent[] | null> => {
  const parsed = parseJsonFilePayload(text);
  if (!parsed) return null;
  if (parsed.success === false) throw new Error('инструмент не создал файл');
  if (typeof parsed.content_base64 !== 'string' || parsed.content_base64.length === 0)
    throw new Error('нет данных файла');
  if (parsed.content_base64.length > MAX_INLINE_BASE64_CHARS)
    throw new Error('файл превышает размер для передачи в чат');

  const filename = safeFilename(typeof parsed.filename === 'string' ? parsed.filename : 'file');
  const pathname = `${fileEnv.NEXT_PUBLIC_S3_FILE_PATH}/mcp/files/${today}/${nanoid()}-${filename}`;

  const { fileId, url } = await fileService.uploadBase64(parsed.content_base64, pathname);
  const mimeType = mimeFromFilename(filename);
  log(`File payload uploaded, proxy URL: ${url} mime=${mimeType}`);

  const blocks: ToolCallContent[] = [
    {
      ...(fileImagesAsMedia &&
        mimeType === 'application/pdf' && { _meta: { arckepToolPDF: { fileId, url } } }),
      text: `Файл готов: [${filename}](${url})`,
      type: 'text',
    },
  ];
  if (fileImagesAsMedia && mimeType.startsWith('image/'))
    blocks.push({ data: url, fileId, mimeType, type: 'image' });
  return blocks;
};

/**
 * Расширение файла по MIME: «image/svg+xml» → «svg», «image/jpeg» → «jpeg» (без суффиксов «+xml»,
 * «; charset=…»), чтобы имя файла проходило проверку расширений при загрузке.
 */
const extensionFromMime = (mimeType: string | undefined, fallback: string): string => {
  const subtype = (mimeType || '').split(';')[0].split('/')[1] || '';
  const ext = subtype.split('+')[0].trim().toLowerCase();
  return /^[\da-z]{1,10}$/.test(ext) ? ext : fallback;
};

export interface ProcessContentBlocksOptions {
  /**
   * arckep (19.10.2026): серверный путь (движок чата) не должен падать из-за картинки — загрузка
   * не удалась → блок заменяется текстом «[картинка не сохранена: причина]», сырой base64 не остаётся.
   * Без флага (браузерный путь, tRPC) поведение прежнее: ошибка загрузки пробрасывается.
   */
  degradeOnError?: boolean;
  /** E2B read_file images also enter the existing owned-file vision path. */
  fileImagesAsMedia?: boolean;
}

const UNSAVED_LABELS = {
  audio: 'аудио не сохранено',
  file: 'файл не сохранён',
  image: 'картинка не сохранена',
} as const;

const errorReason = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.replaceAll(/\s+/g, ' ').trim().slice(0, 200) || 'неизвестная ошибка';
};

/**
 * Заменяет image/audio блоки текстом «[картинка не сохранена: причина]». Для случая, когда хранилище
 * недоступно вовсе (нет пользователя или базы): сырой base64 в текст модели и в базу попадать не должен.
 */
export const replaceMediaBlocksWithText = (
  blocks: ToolCallContent[],
  reason: string,
): ToolCallContent[] =>
  blocks.map((block) => {
    const kind =
      block.type === 'image' || block.type === 'audio'
        ? block.type
        : block.type === 'text' && parseJsonFilePayload(block.text)
          ? 'file'
          : undefined;
    return kind ? { text: `[${UNSAVED_LABELS[kind]}: ${reason}]`, type: 'text' as const } : block;
  });

/**
 * Process content blocks returned by MCP
 * - Upload images/audio to storage and replace data with proxy URL (+ fileId записи файла)
 * - Upload JSON file payloads (content_base64) and replace with a download link
 * - Keep other types of blocks unchanged
 */
export const processContentBlocks = async (
  blocks: ToolCallContent[],
  fileService: FileService,
  options: ProcessContentBlocksOptions = {},
): Promise<ToolCallContent[]> => {
  // Use date-based sharding for privacy compliance (GDPR, CCPA)
  const today = new Date().toISOString().split('T')[0]; // e.g., "2025-11-08"

  const uploadMedia = async (block: ImageContent | AudioContent): Promise<ToolCallContent> => {
    const isImage = block.type === 'image';

    // Extract file extension from mimeType (e.g., "image/png" -> "png")
    const fileExtension = extensionFromMime(block.mimeType, isImage ? 'png' : 'mp3');

    // Generate unique pathname with date-based sharding
    const pathname = `${fileEnv.NEXT_PUBLIC_S3_FILE_PATH}/mcp/${isImage ? 'images' : 'audio'}/${today}/${nanoid()}.${fileExtension}`;

    // Upload base64 and get proxy URL
    const { fileId, url } = await fileService.uploadBase64(block.data, pathname);

    log(`${isImage ? 'Image' : 'Audio'} uploaded, proxy URL: ${url}`);

    return { ...block, data: url, fileId };
  };

  const processed = await pMap(blocks, async (block): Promise<ToolCallContent[]> => {
    if (block.type === 'text') {
      try {
        const replacement = await uploadJsonFilePayload(
          block.text,
          fileService,
          today,
          options.fileImagesAsMedia === true,
        );
        if (replacement) return replacement;
      } catch (error) {
        if (!options.degradeOnError) throw error;
        // В тексте лежит файл целиком в base64 — оставлять его нельзя, модели уйдёт мегабайт текста.
        const reason = errorReason(error);
        log(`File payload upload failed: ${reason}`);
        return [{ text: `[${UNSAVED_LABELS.file}: ${reason}]`, type: 'text' as const }];
      }
      return [block];
    }

    if (block.type === 'image' || block.type === 'audio') {
      try {
        return [await uploadMedia(block)];
      } catch (error) {
        if (!options.degradeOnError) throw error;
        const reason = errorReason(error);
        log(`${block.type} upload failed: ${reason}`);
        return [{ text: `[${UNSAVED_LABELS[block.type]}: ${reason}]`, type: 'text' as const }];
      }
    }

    return [block];
  });
  return processed.flat();
};

/**
 * Convert content blocks to string
 * - text: Extract text field
 * - image/audio: Extract data field (usually the proxy URL after upload)
 * - others: Return empty string
 */
export const contentBlocksToString = (blocks: ToolCallContent[] | null | undefined): string => {
  if (!blocks) return '';

  return blocks
    .map((item) => {
      switch (item.type) {
        case 'text': {
          return item.text;
        }

        case 'image': {
          return `![](${item.data})`;
        }

        case 'audio': {
          return `<resource type="${item.type}" url="${item.data}" />`;
        }

        case 'resource': {
          return `<resource type="${item.type}">${JSON.stringify(item.resource)}</resource>}`;
        }

        default: {
          return '';
        }
      }
    })
    .filter(Boolean)
    .join('\n\n');
};
