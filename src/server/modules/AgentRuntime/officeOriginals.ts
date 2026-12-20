/** Only explicit user attachments. Never infer consent from a filename in old history. */
const OFFICE = new Map(
  Object.entries({
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
    odp: 'application/vnd.oasis.opendocument.presentation',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odt: 'application/vnd.oasis.opendocument.text',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }),
);

export const officeOnlyTypes = [...OFFICE]
  .filter(([ext]) => !['docx', 'xlsx', 'pptx'].includes(ext))
  .map(([, mime]) => mime);
const maxBytes = 20_000_000 - 64 * 1024;

interface OfficeFile {
  fileType?: string | null;
  name?: string | null;
  size?: number | null;
  url?: string | null;
}

export function checkOfficeFile(file: OfficeFile | undefined) {
  if (
    !file?.fileType ||
    !file.name?.includes('.') ||
    OFFICE.get(file.name.split('.').at(-1)!.toLowerCase()) !== file.fileType ||
    !file.size ||
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    4 * Math.ceil(file.size / 3) > maxBytes
  )
    throw new Error('Invalid or unavailable Office attachment');
  return { mimeType: file.fileType, size: file.size };
}

export function officeContext(messages: any[], model: string, provider: string, guarded: boolean) {
  const ids = new Map<string, string[]>();
  const context = messages.map((message) => {
    const selected = message?.metadata?.officeFileIds;
    if (message?.role !== 'user' || !Array.isArray(selected) || !selected.length) return message;
    if (
      guarded ||
      model !== 'gemini-helium' ||
      provider !== 'google' ||
      !message.id ||
      ids.has(message.id) ||
      new Set(selected).size !== selected.length ||
      selected.some(
        (id) => typeof id !== 'string' || !message.fileList?.some((f: any) => f.id === id),
      )
    )
      throw new Error('Office attachments require an unprotected Helium conversation');
    ids.set(message.id, selected);
    const groups = message.metadata.studioFiles;
    const labels = selected.map((id) =>
      Array.isArray(groups) ? groups.find((g) => g?.ids?.includes(id))?.tag : undefined,
    );
    const mention =
      typeof message.content === 'string' &&
      /(?<![\p{L}\p{N}_.@])@Файл\d+(?![\p{L}\p{N}_])/u.test(message.content);
    if (mention && !labels.every((tag) => /^@Файл\d+$/.test(tag)))
      throw new Error('Office file label unavailable');
    // Keep the stored message intact. No parsed preview or sandbox URL beside the original.
    return {
      ...message,
      ...(mention && {
        content: message.content + '\nOffice files in order: ' + labels.join(', '),
      }),
      fileList: message.fileList.filter((f: any) => !selected.includes(f.id)),
      metadata: {
        ...message.metadata,
        attachments: message.metadata.attachments?.filter(
          (ref: any) => !selected.some((id) => ref.url?.endsWith('/f/' + id + '/')),
        ),
      },
    };
  });
  return { context, ids };
}

/** Hydrate after trimming, outside traces, strictly by message id and the owner's file record. */
export async function attachOfficeOriginals(
  messages: any[],
  sourceIds: (string | undefined)[],
  ids: Map<string, string[]>,
  find: (id: string) => Promise<OfficeFile | undefined | null>,
  read: (key: string) => Promise<Uint8Array>,
) {
  const result = [...messages];
  let remaining = maxBytes;
  for (const [messageId, selected] of ids) {
    const index = sourceIds.indexOf(messageId);
    const message = messages[index];
    if (message?.role !== 'user' || sourceIds.lastIndexOf(messageId) !== index)
      throw new Error('Office attachment missing from context');
    const content =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : [...message.content];
    for (const id of selected) {
      const file = await find(id);
      if (!file?.url || file.url.includes('://')) throw new Error('Office file unavailable');
      const { size, mimeType } = checkOfficeFile(file);
      remaining -= 4 * Math.ceil(size / 3);
      if (remaining < 0) throw new Error('Office attachments exceed Gemini request limit');
      const bytes = await read(file.url);
      if (bytes.byteLength !== size) throw new Error('Office attachment size mismatch');
      content.push({ type: 'input_office', mimeType, data: Buffer.from(bytes).toString('base64') });
    }
    result[index] = { ...message, content };
  }
  return result;
}
