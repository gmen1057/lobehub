// @vitest-environment node
import { expect, it, vi } from 'vitest';

import { attachOfficeOriginals, officeContext } from '../officeOriginals';

const file = {
  fileType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  name: 'book.xlsx',
  size: 4,
  url: 'owned/key',
};
const current = {
  fileList: [
    { ...file, content: 'old preview', id: 'one' },
    { id: 'other', content: 'keep' },
  ],
  id: 'turn',
  metadata: { attachments: [{ url: '/chat/f/one/' }], officeFileIds: ['one'] },
  role: 'user',
};
const wire = [
  { role: 'user', content: 'before' },
  { role: 'user', content: 'C2?' },
];

it('hydrates only the selected user file after matching the wire turn, including on replay', async () => {
  const { context, ids } = officeContext([current], 'gemini-helium', 'google', false);
  expect(context[0].fileList).toEqual([{ id: 'other', content: 'keep' }]);
  expect(context[0].metadata.attachments).toEqual([]);
  expect(current.fileList).toHaveLength(2);
  const read = vi.fn(async () => new Uint8Array([1, 2, 3, 4]));
  for (let i = 0; i < 2; i++) {
    const result = await attachOfficeOriginals(
      wire,
      ['before', 'turn'],
      ids,
      async () => file,
      read,
    );
    expect(result[0]).toBe(wire[0]);
    expect(result[1].content).toEqual([
      { type: 'text', text: 'C2?' },
      { type: 'input_office', mimeType: file.fileType, data: 'AQIDBA==' },
    ]);
    expect(wire[1].content).toBe('C2?');
  }
  expect(read).toHaveBeenCalledWith('owned/key');
});

it('never promotes historical previews, guarded files, tool results or another model', () => {
  const old = { ...current, metadata: {} };
  const tool = { ...current, role: 'tool' };
  expect(officeContext([old, tool], 'gemini-helium', 'google', false).ids.size).toBe(0);
  expect(() => officeContext([current], 'gemini-helium', 'google', true)).toThrow();
  expect(() => officeContext([current], 'gemini-helium', 'openrouter', false)).toThrow();
  expect(() => officeContext([current], 'other', 'google', false)).toThrow();
  expect(() =>
    officeContext([{ ...current, fileList: [] }], 'gemini-helium', 'google', false),
  ).toThrow();
});

it.each([
  undefined,
  { ...file, name: 'a.xlsm' },
  { ...file, fileType: 'image/jpeg' },
  { ...file, url: 'https://foreign.invalid/x' },
  { ...file, size: 20_000_000 },
])('fails before downloading an inaccessible or incompatible file', async (row) => {
  const read = vi.fn();
  await expect(
    attachOfficeOriginals(
      wire,
      ['before', 'turn'],
      new Map([['turn', ['one']]]),
      async () => row,
      read,
    ),
  ).rejects.toThrow();
  expect(read).not.toHaveBeenCalled();
});

it('keeps numbered mentions bound to the selected files independently of name and preview', () => {
  const message = {
    ...current,
    content: 'Сравни @Файл2 с @Файл1',
    metadata: {
      ...current.metadata,
      officeFileIds: ['other', 'one'],
      studioFiles: [
        { ids: ['one'], tag: '@Файл1' },
        { ids: ['other'], tag: '@Файл2' },
      ],
    },
  };
  const { context } = officeContext([message], 'gemini-helium', 'google', false);
  expect(context[0].content).toBe(message.content + '\nOffice files in order: @Файл2, @Файл1');
  expect(context[0].fileList).toEqual([]);
});
