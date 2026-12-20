import { createHash } from 'node:crypto';

import { extractToolResultImages, type ToolResultImage } from '@lobechat/context-engine';
import type { LobeChatDatabase } from '@lobechat/database';
import type { ChatMethodOptions, OpenAIChatMessage } from '@lobechat/model-runtime';
import { fileTypeFromBuffer } from 'file-type';

import { FileModel } from '@/database/models/file';
import { FileService } from '@/server/services/file';

import { MAX_TOOL_IMAGE_BYTES } from './toolResultImageUrl';

const supported = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);

// Single-step and checkpoint continuations don't reload the persisted MCP result.
export function compactToolFileBlocks(state: unknown) {
  return extractToolResultImages(state, true).map(({ fileId, mimeType, url }) =>
    mimeType === 'application/pdf'
      ? { _meta: { arckepToolPDF: { fileId, url } }, text: '', type: 'text' }
      : { data: url, fileId, mimeType, type: 'image' },
  );
}

/** Keep only identifiers in pipeline state. Resolve from the owner's storage before budget admission.
 * The getter closes over one step only, so retries reuse exactly the inspected bytes.
 */
export class HeliumToolFiles {
  private readonly selected: { callId: string; file: ToolResultImage }[] = [];

  collect = (callId: string, file: ToolResultImage) => {
    this.selected.push({ callId, file });
  };

  async prepare(
    db: LobeChatDatabase,
    userId: string,
    messages: OpenAIChatMessage[],
    topicId?: string,
  ): Promise<ChatMethodOptions['googleToolFiles']> {
    if (!this.selected.length) return;
    const records = new FileModel(db, userId);
    const seen = new Set<string>();
    const files = new Map<string, { data: string; mimeType: string }[]>();
    let storage: FileService | undefined;
    for (const { callId, file } of this.selected) {
      if (!file.fileId || !file.mimeType || !supported.has(file.mimeType)) continue;
      const turns = messages.filter((m) => m.tool_calls?.some((call) => call.id === callId));
      const signature = turns[0]?.tool_calls?.[0]?.thoughtSignature;
      if (turns.length !== 1 || !signature || signature === 'skip_thought_signature_validator')
        continue;
      if (messages.filter((m) => m.role === 'tool' && m.tool_call_id === callId).length !== 1)
        continue;
      try {
        const record = await records.findById(file.fileId);
        if (!record?.url || record.fileType !== file.mimeType) continue;
        const { size, url, fileType: mimeType } = record;
        if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_TOOL_IMAGE_BYTES) continue;
        if (/[:?#\\%]/.test(url) || url.split('/').some((s) => !s || s === '.' || s === '..'))
          continue;
        const meta = record.metadata as {
          dataGuardScrubbed?: boolean;
          sandboxFile?: { dataGuard?: boolean; topicId?: string };
        } | null;
        if (meta?.dataGuardScrubbed || meta?.sandboxFile?.dataGuard) continue;
        const sandbox =
          topicId &&
          meta?.sandboxFile?.topicId === topicId &&
          url.startsWith(`files/${userId}/sandbox-outputs/${topicId}/`);
        if (!sandbox && !/(?:^|\/)mcp\/(?:images|files)\/[^/]+\/[^/]+$/.test(url)) continue;
        storage ??= new FileService(db, userId);
        if ((await storage.getFileMetadata(url)).contentLength !== size) continue;
        const bytes = await storage.getFileByteArray(url);
        if (bytes.length !== size || (await fileTypeFromBuffer(bytes))?.mime !== mimeType) continue;
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (seen.has(hash)) continue;
        seen.add(hash);
        const parts = files.get(callId) ?? [];
        parts.push({ data: Buffer.from(bytes).toString('base64'), mimeType });
        files.set(callId, parts);
      } catch {
        // Stale or inaccessible files keep their original text result, as for ordinary tool images.
      }
    }
    return (callId) => files.get(callId) ?? [];
  }
}
