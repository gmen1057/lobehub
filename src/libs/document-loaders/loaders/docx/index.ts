import { extractDocxBuffer } from '@lobechat/file-loaders';

import { splitText } from '../../splitter';
import { type DocumentChunk } from '../../types';
import { loaderConfig } from '../config';

export const DocxLoader = async (fileBlob: Blob | string): Promise<DocumentChunk[]> => {
  const buffer =
    typeof fileBlob === 'string'
      ? Buffer.from(fileBlob)
      : Buffer.from(await fileBlob.arrayBuffer());

  const { text } = await extractDocxBuffer(buffer);
  return splitText(text, loaderConfig);
};
