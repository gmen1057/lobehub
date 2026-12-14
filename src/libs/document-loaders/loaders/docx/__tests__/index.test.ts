// @vitest-environment node
import zlib from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { ChunkingLoader } from '../../index';
import { DocxLoader } from '../index';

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
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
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

const buildDocxWithTable = (): Buffer =>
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
  <w:body>
    <w:p><w:r><w:t>План безналичных продаж B2B</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>№</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Задача</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Срок</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Сегментация контрагентов</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Q1 2027</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
      name: 'word/document.xml',
    },
  ]);

describe('document-loaders DocxLoader & ChunkingLoader', () => {
  it('partitions .docx buffers autonomously (including Markdown tables) without prior loadFile call', async () => {
    const buffer = buildDocxWithTable();
    const chunks = await new ChunkingLoader().partitionContent('plan.docx', new Uint8Array(buffer));

    expect(chunks.length).toBeGreaterThan(0);
    const combined = chunks.map((c) => c.pageContent).join('\n');
    expect(combined).toContain('План безналичных продаж B2B');
    expect(combined).toContain('| № | Задача | Срок |');
    expect(combined).toContain('| 1 | Сегментация контрагентов | Q1 2027 |');
  });

  it('supports direct DocxLoader(Blob) invocation', async () => {
    const buffer = buildDocxWithTable();
    const chunks = await DocxLoader(new Blob([buffer]));
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0].pageContent).toContain('| № | Задача | Срок |');
  });
});
