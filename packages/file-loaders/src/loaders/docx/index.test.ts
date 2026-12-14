import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { beforeEach, describe, expect, it } from 'vitest';

import type { FileLoaderInterface } from '../../types';
import { DocxLoader } from './index';

const fixturePath = (filename: string) => path.join(__dirname, `./fixtures/${filename}`);

const buildStoredZip = (entries: Array<{ content: string; name: string }>): Buffer => {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.from(entry.content, 'utf8');
    const crc = zlib.crc32(dataBuf) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(0, 8); // store method
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, dataBuf);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, endRecord]);
};

const buildDocxBuffer = (documentBodyXml: string): Buffer =>
  buildStoredZip([
    {
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      name: '[Content_Types].xml',
    },
    {
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      name: '_rels/.rels',
    },
    {
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${documentBodyXml}</w:body>
</w:document>`,
      name: 'word/document.xml',
    },
  ]);

let loader: FileLoaderInterface;

const testFile = fixturePath('test.docx');
const nonExistentFile = fixturePath('nonexistent.docx');

beforeEach(() => {
  loader = new DocxLoader();
});

describe('DocxLoader', () => {
  it('should load pages correctly from a DOCX file', async () => {
    const pages = await loader.loadPages(testFile);
    // DOCX 通常加载为单个页面
    expect(pages).toHaveLength(1);
    expect(pages).toMatchSnapshot();
  });

  it('should aggregate content correctly', async () => {
    const pages = await loader.loadPages(testFile);
    const content = await loader.aggregateContent(pages);
    // 对于单页文档，聚合内容应与页面内容相同
    expect(content).toEqual(pages[0].pageContent);
    expect(content).toMatchSnapshot('aggregated_content');
  });

  it('should handle file read errors in loadPages', async () => {
    const pages = await loader.loadPages(nonExistentFile);
    expect(pages).toHaveLength(1); // 即使失败也返回一个包含错误信息的页面
    expect(pages[0].pageContent).toBe('');
    expect(pages[0].metadata.error).toContain('Failed to load DOCX file');
  });

  it('extracts headings and Word tables (including merged colSpan rows, multi-paragraph cells, and U+FFFD warning chars) as Markdown', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docx-loader-test-'));
    const docxPath = path.join(tmpDir, 'plan-b2b.docx');

    try {
      const buf = buildDocxBuffer(`
        <w:p><w:r><w:t>План-программа работ объединенного отдела безналичных продаж.</w:t></w:r></w:p>
        <w:p><w:r><w:t>Редакция от 10.12.26 г. \uFFFD</w:t></w:r></w:p>
        <w:tbl>
          <w:tr>
            <w:tc><w:p><w:r><w:t>№</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Наименование работ</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Ответственный исп.</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Сроки</w:t></w:r></w:p></w:tc>
          </w:tr>
          <w:tr>
            <w:tc>
              <w:tcPr><w:gridSpan w:val="4"/></w:tcPr>
              <w:p><w:r><w:t>Базы данных контрагентов.</w:t></w:r></w:p>
            </w:tc>
          </w:tr>
          <w:tr>
            <w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>
            <w:tc>
              <w:p><w:r><w:t>Актуализация базы</w:t></w:r></w:p>
              <w:p><w:r><w:t>Сегментация A|B</w:t></w:r></w:p>
              <w:tbl>
                <w:tr>
                  <w:tc><w:p><w:r><w:t>Подпункт C|D</w:t></w:r></w:p></w:tc>
                  <w:tc><w:p><w:r><w:t>ОКВЭД</w:t></w:r></w:p></w:tc>
                </w:tr>
              </w:tbl>
            </w:tc>
            <w:tc><w:p><w:r><w:t>РОП</w:t></w:r></w:p></w:tc>
            <w:tc><w:p><w:r><w:t>Январь 2027</w:t></w:r></w:p></w:tc>
          </w:tr>
        </w:tbl>
      `);
      await fs.writeFile(docxPath, buf);

      const pages = await loader.loadPages(docxPath);
      expect(pages).toHaveLength(1);
      expect(pages[0].metadata?.error).toBeUndefined();
      expect(pages[0].charCount).toBeGreaterThan(100);

      const content = await loader.aggregateContent(pages);
      expect(content).toContain('План-программа работ объединенного отдела безналичных продаж.');
      expect(content).toContain('| № | Наименование работ | Ответственный исп. | Сроки |');
      expect(content).toContain('| --- | --- | --- | --- |');
      expect(content).toContain('| Базы данных контрагентов. |  |  |  |');
      expect(content).toContain(
        '| 1 | Актуализация базы<br>Сегментация A\\|B<br>Подпункт C\\|D / ОКВЭД | РОП | Январь 2027 |',
      );
      expect(content).not.toContain('C\\\\|D');
    } finally {
      await fs.rm(tmpDir, { force: true, recursive: true });
    }
  });
});
