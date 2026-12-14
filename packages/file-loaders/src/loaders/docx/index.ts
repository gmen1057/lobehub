import fs from 'node:fs/promises';

import { DOMParser } from '@xmldom/xmldom';
import debug from 'debug';
import mammoth from 'mammoth';
// @ts-expect-error -- mammoth@1.12.0 internal CJS xml wrapper incompatible with @xmldom/xmldom >=0.9
import mammothXmlDomModule from 'mammoth/lib/xml/xmldom';

import type { DocumentPage, FileLoaderInterface } from '../../types';

const log = debug('file-loaders:docx');

interface MammothXmlDomTarget {
  __arckepPatched?: boolean;
  parseFromString: (xmlString: string, mimeType?: string) => unknown;
}

interface MammothAstNode {
  breakType?: string;
  checked?: boolean;
  children?: MammothAstNode[];
  colSpan?: number;
  rowSpan?: number;
  type: string;
  value?: string;
}

/**
 * mammoth@1.12.0 passes `{ errorHandler }` without `mimeType` to `@xmldom/xmldom`.
 * With `@xmldom/xmldom` >= 0.9.12 (required by security overrides):
 * 1) `DOMParser.parseFromString(str)` without `mimeType` throws TypeError (`"undefined" is not valid`);
 * 2) `{ errorHandler }` emits a deprecation warning that mammoth treats as a fatal error;
 * 3) SAX `warning` (e.g. U+FFFD replacement char in corporate exports) would abort parsing if treated as fatal.
 */
const ensureMammothXmlDomPatched = () => {
  const raw = mammothXmlDomModule as
    (MammothXmlDomTarget & { default?: MammothXmlDomTarget }) | undefined;
  const target =
    raw && typeof raw.parseFromString === 'function'
      ? raw
      : raw?.default && typeof raw.default.parseFromString === 'function'
        ? raw.default
        : undefined;

  if (!target || target.__arckepPatched) return;

  target.parseFromString = (xmlString: string, mimeType?: string) => {
    let fatalError: { level: string; message: string } | null = null;
    const domParser = new DOMParser({
      onError: (level: string, message: string) => {
        if (level === 'error' || level === 'fatalError') {
          fatalError = { level, message };
        }
      },
    });
    const doc = domParser.parseFromString(xmlString, (mimeType || 'text/xml') as any);
    if (fatalError) {
      const { level, message } = fatalError as { level: string; message: string };
      throw new Error(`${level}: ${message}`);
    }
    return doc;
  };
  target.__arckepPatched = true;
};

const extractCellText = (cellNode: MammothAstNode): string => {
  const parts: string[] = [];

  for (const child of cellNode.children ?? []) {
    if (child.type === 'paragraph') {
      const paragraphText = (child.children ?? []).map(convertMammothNodeToText).join('').trim();
      if (paragraphText) parts.push(paragraphText);
    } else if (child.type === 'table') {
      const nestedRows = (child.children ?? [])
        .filter((r) => r.type === 'tableRow')
        .map((r) =>
          (r.children ?? [])
            .filter((c) => c.type === 'tableCell')
            .map(extractCellText)
            .filter(Boolean)
            .join(' / '),
        )
        .filter(Boolean);
      if (nestedRows.length > 0) parts.push(nestedRows.join('; '));
    } else {
      const text = convertMammothNodeToText(child).trim();
      if (text) parts.push(text);
    }
  }

  return parts
    .join('<br>')
    .replaceAll(/\r?\n/g, '<br>')
    .replaceAll(/(?<!\\)\|/g, '\\|')
    .trim();
};

const convertTableToMarkdown = (tableNode: MammothAstNode): string => {
  const rowNodes = (tableNode.children ?? []).filter((child) => child.type === 'tableRow');
  if (rowNodes.length === 0) return '';

  const expandedRows: string[][] = rowNodes.map((rowNode) => {
    const cells: string[] = [];
    for (const cellNode of (rowNode.children ?? []).filter((c) => c.type === 'tableCell')) {
      cells.push(extractCellText(cellNode));
      const span = Math.min(Math.max(1, Number(cellNode.colSpan) || 1), 32);
      for (let i = 1; i < span; i++) {
        cells.push('');
      }
    }
    return cells;
  });

  const maxCols = Math.max(0, ...expandedRows.map((row) => row.length));
  if (maxCols === 0 || expandedRows.every((row) => row.every((cell) => cell === ''))) {
    return '';
  }

  const paddedRows = expandedRows.map((row) =>
    row.length < maxCols
      ? [...row, ...Array.from({ length: maxCols - row.length }, () => '')]
      : row,
  );
  const formatRow = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const headerLine = formatRow(paddedRows[0]);
  const separatorLine = `| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`;
  const bodyLines = paddedRows.slice(1).map(formatRow);

  return `${[headerLine, separatorLine, ...bodyLines].join('\n')}\n\n`;
};

const convertMammothNodeToText = (node: MammothAstNode): string => {
  if (node.type === 'text') return node.value ?? '';
  if (node.type === 'tab') return '\t';
  if (node.type === 'break') return node.breakType === 'line' ? '\n' : '';
  if (node.type === 'checkbox') return node.checked ? '[x]' : '[ ]';
  if (node.type === 'table') return convertTableToMarkdown(node);

  const childrenText = (node.children ?? []).map(convertMammothNodeToText).join('');
  return node.type === 'paragraph' ? `${childrenText}\n\n` : childrenText;
};

export const extractDocxBuffer = async (
  buffer: Buffer,
): Promise<{
  messages: Array<{ message: string; type: string }>;
  text: string;
}> => {
  ensureMammothXmlDomPatched();

  let text = '';
  const result = await mammoth.convertToHtml(
    { buffer },
    {
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
      transformDocument: (document: MammothAstNode) => {
        text = convertMammothNodeToText(document);
        return { ...document, children: [] } as any;
      },
    },
  );

  return { messages: result.messages, text };
};

/**
 * Loads Word documents (.docx) using mammoth library.
 * Extracts text content (including structured Markdown tables) and basic metadata from DOCX files.
 */
export class DocxLoader implements FileLoaderInterface {
  async loadPages(filePath: string): Promise<DocumentPage[]> {
    log('Loading DOCX file:', filePath);
    try {
      // Read file as buffer
      const buffer = await fs.readFile(filePath);
      log('File buffer read, size:', buffer.length);

      // Parse DOCX AST via mammoth without decoding binary images
      const { messages, text: pageContent } = await extractDocxBuffer(buffer);
      log('Text extracted, length:', pageContent.length);

      // Count lines and characters
      const lines = pageContent.split('\n');
      const lineCount = lines.length;
      const charCount = pageContent.length;

      log('DOCX document processed, lines:', lineCount, 'chars:', charCount);

      // Create single page with extracted content
      const page: DocumentPage = {
        charCount,
        lineCount,
        metadata: {
          pageNumber: 1,
        },
        pageContent,
      };

      // Handle warnings if any
      if (messages.length > 0) {
        const warnings = messages.filter((msg) => msg.type === 'warning');
        if (warnings.length > 0) {
          log('Extraction warnings:', warnings.length);
          warnings.forEach((warning) => log('Warning:', warning.message));
        }
      }

      log('DOCX loading completed');
      return [page];
    } catch (e) {
      const error = e as Error;
      log('Error encountered while loading DOCX file');
      console.error(`Error loading DOCX file ${filePath}: ${error.message}`);

      const errorPage: DocumentPage = {
        charCount: 0,
        lineCount: 0,
        metadata: {
          error: `Failed to load DOCX file: ${error.message}`,
        },
        pageContent: '',
      };
      log('Created error page for failed DOCX loading');
      return [errorPage];
    }
  }

  /**
   * Aggregates content from DOCX pages.
   * Uses double newline as a separator.
   * @param pages Array of DocumentPage objects.
   * @returns Aggregated content as a string.
   */
  async aggregateContent(pages: DocumentPage[]): Promise<string> {
    log('Aggregating content from', pages.length, 'DOCX pages');
    const result = pages.map((page) => page.pageContent).join('\n\n');
    log('DOCX content aggregated successfully, length:', result.length);
    return result;
  }
}
