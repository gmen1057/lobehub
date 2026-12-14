export interface ParsedDocumentProbe {
  content?: string | null;
  pages?: Array<{ metadata?: Record<string, any> | null; pageContent?: string | null }> | null;
  totalCharCount?: number | null;
}

/**
 * Returns the first loader error message when a persisted `documents` row is completely empty
 * solely because `@lobechat/file-loaders` caught a parser failure and emitted an error page.
 * Legitimate empty text files have no `metadata.error` and return `undefined`.
 */
export const getFailedEmptyDocumentParseError = (
  doc: ParsedDocumentProbe | null | undefined,
): string | undefined => {
  if (!doc) return undefined;
  if (doc.content && doc.content.length > 0) return undefined;
  if ((doc.totalCharCount ?? 0) > 0) return undefined;
  if (!Array.isArray(doc.pages) || doc.pages.length === 0) return undefined;

  const allPagesFailed = doc.pages.every(
    (page) =>
      !page?.pageContent &&
      typeof page?.metadata?.error === 'string' &&
      page.metadata.error.trim().length > 0,
  );
  if (!allPagesFailed) return undefined;

  return doc.pages[0]?.metadata?.error?.trim();
};

export const isFailedEmptyDocumentParse = (doc: ParsedDocumentProbe | null | undefined): boolean =>
  Boolean(getFailedEmptyDocumentParseError(doc));
