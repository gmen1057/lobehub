import type { UIChatMessage } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import type { PipelineContext } from '../../types';
import { MessageContentProcessor } from '../MessageContent';

const processMessage = async (message: Partial<UIChatMessage>) => {
  const processor = new MessageContentProcessor({
    fileContext: { enabled: true },
    isCanUseAudio: () => true,
    isCanUseVideo: () => true,
    isCanUseVision: () => true,
    model: 'test',
    provider: 'openai',
  });
  const context: PipelineContext = {
    initialState: { messages: [] } as any,
    isAborted: false,
    messages: [{ createdAt: 0, id: 'm', role: 'user', updatedAt: 0, ...message } as UIChatMessage],
    metadata: { maxTokens: 10000, model: 'test', provider: 'openai' },
  };
  return (await processor.process(context)).messages[0].content;
};

describe('attachments of one studio message', () => {
  it('keeps slices together and never calls a PDF page a user photo', async () => {
    const text = 'Сравни @Фото2 с @Фото1 и @Файл1, @Аудио1, @Видео1';
    const files = [
      { ids: ['a', 'b'], tag: '@Фото1' },
      { ids: ['c'], tag: '@Фото2' },
      { ids: ['pdf', 'page'], tag: '@Файл1' },
      { ids: ['track'], tag: '@Аудио1' },
      { ids: ['clip'], tag: '@Видео1' },
    ];
    const message = {
      content: text,
      fileList: [
        {
          content: 'hello',
          fileType: 'application/pdf',
          id: 'pdf',
          name: 'doc.pdf',
          size: 1,
          url: '',
        },
        { fileType: 'audio/wav', id: 'track', name: 'a.wav', size: 2, url: 'arckep-media://a' },
      ],
      imageList: ['c', 'page', 'a', 'b'].map((id) => ({
        alt: 'same',
        id,
        url: 'https://test.invalid/' + id,
      })),
      metadata: { attachmentOrder: files.flatMap((f) => f.ids), studioFiles: files },
      videoList: [{ id: 'clip', mimeType: 'video/mp4', url: 'arckep-media://v' }],
    };
    const parts = (await processMessage(message as unknown as UIChatMessage)) as any[];
    expect(parts[0].text).toContain('name="@Файл1 doc.pdf"');
    expect(
      parts.slice(1).map((p) => p.text || p.image_url?.url.split('/').pop() || p.type),
    ).toEqual([
      '@Фото1',
      'a',
      '@Фото1',
      'b',
      '@Фото2',
      'c',
      '@Файл1',
      'page',
      '@Аудио1',
      'input_audio',
      '@Видео1',
      'video_url',
    ]);
    expect(message.fileList[0].name).toBe('doc.pdf');
    expect(message.content).toBe(text);
    // Stored groups allow a future edit, but do not change plain messages sent to the model.
    const plain = await processMessage({
      ...message,
      content: 'Сравни файлы',
    } as unknown as UIChatMessage);
    expect(JSON.stringify(plain)).not.toMatch(/@(Фото|Файл|Аудио|Видео)/);
    expect(JSON.stringify(plain)).toContain('doc.pdf');
  });

  it('gives the model the character card and the name of the picture, the stored text stays as typed', async () => {
    const vera = {
      card: 'Характер: говорит коротко. Неизменные приметы: шрам на брови.',
      character_id: 7,
      file_id: 'sheet',
      look_id: 9,
      tag: '@Вера',
    };
    const message = {
      content: 'Нарисуй @Вера в кафе с @Фото1',
      imageList: ['cafe', 'sheet'].map((id) => ({
        alt: id,
        id,
        url: 'https://test.invalid/' + id,
      })),
      metadata: {
        attachmentOrder: ['cafe', 'sheet'],
        studioCharacters: [vera],
        studioFiles: [
          { ids: ['cafe'], tag: '@Фото1' },
          { ids: ['sheet'], tag: '@Вера' },
        ],
      },
    };
    const parts = (await processMessage(message as unknown as UIChatMessage)) as any[];
    expect(parts[0].text).toContain('Нарисуй @Вера в кафе с @Фото1');
    expect(parts[0].text).toContain('@Вера\n' + vera.card);
    expect(parts.slice(1).map((p) => p.text || p.image_url?.url.split('/').pop())).toEqual([
      '@Фото1',
      'cafe',
      '@Вера',
      'sheet',
    ]);
    expect(message.content).toBe('Нарисуй @Вера в кафе с @Фото1');
    // Модель без зрения и персонаж без картинки: остаётся карточка.
    expect(
      await processMessage({
        content: 'Ответь как @Вера',
        metadata: { studioCharacters: [{ ...vera, file_id: null }] },
      } as unknown as UIChatMessage),
    ).toContain('говорит коротко');
  });

  it('keeps plain text unchanged and identifies parsed documents separately', async () => {
    const metadata = { deepseek_documents: [{ id: 'first' }, { id: 'second' }] };
    expect(await processMessage({ content: 'a@b.com', metadata } as unknown as UIChatMessage)).toBe(
      'a@b.com',
    );
    expect(
      await processMessage({ content: '@Документ2', metadata } as unknown as UIChatMessage),
    ).toContain('@Документ1, @Документ2');
  });
});
