import type { ChatImageItem, ChatVideoItem, UIChatMessage } from '@lobechat/types';
import { describe, expect, it, vi } from 'vitest';

import type { PipelineContext } from '../../types';
import { MessageContentProcessor } from '../MessageContent';

vi.mock('@lobechat/utils/imageToBase64', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    imageUrlToBase64: vi.fn().mockResolvedValue({
      base64: 'base64-data',
      mimeType: 'image/png',
    }),
  };
});

const createContext = (messages: UIChatMessage[]): PipelineContext => ({
  initialState: { messages: [] } as any,
  messages,
  metadata: { model: 'gpt-4', provider: 'openai', maxTokens: 100000 },
  isAborted: false,
});

const mockIsCanUseVision = vi.fn();
const mockIsCanUseVideo = vi.fn();

describe('MessageContentProcessor', () => {
  describe('Image processing functionality', () => {
    it('should return empty content parts if model cannot use vision', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'any-model',
        provider: 'any-provider',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          imageList: [{ url: 'image_url', alt: '', id: 'test' } as ChatImageItem],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Since vision is not supported, should return plain text content
      expect(result.messages[0].content).toBe('Hello');
    });

    it('should process images if model can use vision', async () => {
      mockIsCanUseVision.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          imageList: [
            { url: 'http://example.com/image.jpg', alt: '', id: 'test' } as ChatImageItem,
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should return structured content with image
      expect(Array.isArray(result.messages[0].content)).toBe(true);
      const content = result.messages[0].content as any[];
      expect(content).toHaveLength(2);
      expect(content[0].type).toBe('text');
      expect(content[1].type).toBe('image_url');
      expect(content[1].image_url.url).toBe('http://example.com/image.jpg');
    });

    it('should handle vision disabled scenario correctly', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'text-model',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          imageList: [{ url: 'image_url', alt: '', id: 'test' } as ChatImageItem],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(mockIsCanUseVision).toHaveBeenCalledWith('text-model', 'openai');
      // Should return plain text since vision is not supported
      expect(result.messages[0].content).toBe('Hello');
    });

    it('should process local image URLs to base64', async () => {
      mockIsCanUseVision.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          imageList: [
            { url: 'http://127.0.0.1:3000/image.jpg', alt: '', id: 'test' } as ChatImageItem,
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content[1].image_url.url).toBe('data:image/png;base64,base64-data');
    });
  });

  describe('Assistant message with images', () => {
    it('should handle assistant message with imageList and content', async () => {
      mockIsCanUseVision.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: 'Here is an image.',
          imageList: [
            { id: 'img1', url: 'http://example.com/image.png', alt: 'test.png' } as ChatImageItem,
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content).toEqual([
        { text: 'Here is an image.', type: 'text' },
        { image_url: { detail: 'auto', url: 'http://example.com/image.png' }, type: 'image_url' },
      ]);
    });

    it('should handle assistant message with imageList but no content', async () => {
      mockIsCanUseVision.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: '',
          imageList: [
            { id: 'img1', url: 'http://example.com/image.png', alt: 'test.png' } as ChatImageItem,
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content).toEqual([
        { image_url: { detail: 'auto', url: 'http://example.com/image.png' }, type: 'image_url' },
      ]);
    });
  });

  describe('File context processing', () => {
    it('should add file context when enabled', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          imageList: [{ id: 'img1', url: 'http://example.com/image.jpg', alt: 'test.png' }],
          fileList: [
            {
              id: 'file1',
              name: 'test.txt',
              fileType: 'text/plain',
              size: 100,
              url: 'http://example.com/test.txt',
            },
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should return structured content when has files and images
      expect(Array.isArray(result.messages[0].content)).toBe(true);
      const content = result.messages[0].content as any[];
      expect(content).toHaveLength(1);
      expect(content[0].type).toBe('text');
      expect(content[0].text).toContain('SYSTEM CONTEXT');
      expect(content[0].text).toContain('Hello');
    });

    // arckep (19.10.2026): адреса оригиналов вложений лежат в metadata.attachments user-сообщения
    it('should render attachments from message metadata as <attachments> without touching the user text', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Сделай письмо',
          imageList: [
            {
              id: 'img1',
              url: 'http://example.com/part-1?X-Amz-Signature=abcdef',
              alt: 'макет.jpg',
            },
          ],
          metadata: {
            attachments: [
              {
                height: 23_050,
                mime: 'image/jpeg',
                name: 'макет.jpg',
                url: 'https://arckep.ru/chat/f/orig_1/',
                width: 2512,
              },
            ],
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content[0].text).toContain('<attachments>');
      expect(content[0].text).toContain(
        '- макет.jpg · image/jpeg · 2512×23050 px · https://arckep.ru/chat/f/orig_1/',
      );
      // адрес копии с подписью в тексте не повторяется
      expect(content[0].text).not.toContain('X-Amz-Signature');
      // текст человека на месте
      expect(content[0].text).toContain('Сделай письмо');
    });

    it('should not render <attachments> when metadata has none or has a wrong shape', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      for (const metadata of [undefined, {}, { attachments: [] }, { attachments: 'oops' }]) {
        const result = await processor.process(
          createContext([
            {
              id: 'test',
              role: 'user',
              content: 'Hello',
              imageList: [{ id: 'img1', url: 'http://example.com/image.jpg', alt: 'a.png' }],
              metadata,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            } as UIChatMessage,
          ]),
        );
        const content = result.messages[0].content as any[];
        expect(content[0].text).not.toContain('<attachments>');
        // адрес копии на месте, как раньше
        expect(content[0].text).toContain('http://example.com/image.jpg');
      }
    });

    // arckep (19.10.2026): описание макета PDF — в памяти хода (metadata.layouts), блоком <layout> после <attachments>
    it('should render the PDF layout from message metadata as <layout> after <attachments>', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      const result = await processor.process(
        createContext([
          {
            id: 'test',
            role: 'user',
            content: 'Сделай письмо по макету',
            fileList: [
              {
                content: 'текст макета',
                fileType: 'application/pdf',
                id: 'pdf_1',
                name: 'new.pdf',
                size: 1,
                url: 'https://s3/new.pdf',
              },
            ],
            metadata: {
              attachments: [
                {
                  mime: 'application/pdf',
                  name: 'new.pdf',
                  url: 'https://arckep.ru/chat/f/pdf_1/',
                },
              ],
              layouts: [
                {
                  file: 'new.pdf',
                  pageCount: 1,
                  pages: [
                    {
                      background: '#FFFFFF',
                      blocks: [],
                      crops: [
                        {
                          h: 22,
                          kind: 'icon',
                          url: 'https://arckep.ru/chat/f/crop_1/',
                          w: 22,
                          x: 159,
                          y: 845,
                        },
                      ],
                      height: 5532,
                      lines: [{ size: 20, text: 'Профиль', w: 83, x: 76, y: 46 }],
                      page: 1,
                      width: 603,
                    },
                  ],
                },
              ],
            },
            createdAt: Date.now(),
            updatedAt: Date.now(),
          } as unknown as UIChatMessage,
        ]),
      );

      const text = (result.messages[0].content as any[])[0].text as string;
      expect(text).toContain('<layout file="new.pdf">');
      expect(text).toContain('y46 x76 20px | Профиль');
      expect(text).toContain('- значок 1: https://arckep.ru/chat/f/crop_1/ — x159 y845 22×22');
      expect(text.indexOf('<attachments>')).toBeLessThan(text.indexOf('<layout file='));
      expect(text).toContain('Сделай письмо по макету');
    });

    it('should not render <layout> when metadata has none or has a wrong shape', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      for (const metadata of [undefined, {}, { layouts: [] }, { layouts: 'oops' }]) {
        const result = await processor.process(
          createContext([
            {
              id: 'test',
              role: 'user',
              content: 'Hello',
              imageList: [{ id: 'img1', url: 'http://example.com/image.jpg', alt: 'a.png' }],
              metadata,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            } as unknown as UIChatMessage,
          ]),
        );
        expect((result.messages[0].content as any[])[0].text).not.toContain('<layout');
      }
    });

    // arckep (11.12.2026, тема tpc_DRRr4jwPEAQe): новая загрузка не должна переписывать прежние сообщения —
    // иначе провайдер пересчитывает весь диалог мимо кеша, а модель теряет начало ранних файлов.
    describe('file preview limits depend only on the list of topic files', () => {
      const longText = (tag: string) => `${tag} строка таблицы\n`.repeat(600); // > FILE_PREVIEW_CHARS
      const fileMessage = (id: string, files: number): UIChatMessage =>
        ({
          content: `сообщение ${id}`,
          createdAt: 0,
          fileList: Array.from({ length: files }, (_, n) => ({
            content: longText(`${id}-${n}`),
            fileType: 'text/csv',
            id: `file-${id}-${n}`,
            name: `${id}-${n}.csv`,
            size: 100,
            url: `http://example.com/${id}-${n}.csv`,
          })),
          id,
          role: 'user',
          updatedAt: 0,
        }) as UIChatMessage;
      const render = async (messages: UIChatMessage[]) => {
        mockIsCanUseVision.mockReturnValue(false);
        const processor = new MessageContentProcessor({
          fileContext: { enabled: true, includeFileUrl: false },
          isCanUseVision: mockIsCanUseVision,
          model: 'gpt-6.2-sol',
          provider: 'openai',
        });
        const result = await processor.process(createContext(messages));
        return result.messages.map((m) => JSON.stringify(m.content));
      };

      it('keeps earlier messages byte-identical when a later upload arrives (the MSU case)', async () => {
        const first = [fileMessage('m1', 1), fileMessage('m2', 1), fileMessage('m3', 1)];
        const before = await render(first);
        // три новых файла: при прежнем потолке 32 000 и раздаче с конца m1 терял предпросмотр
        const after = await render([...first, fileMessage('m4', 3)]);

        expect(after.slice(0, 3)).toEqual(before);
        for (const content of after) expect(content).not.toContain('Partial preview: 0 of');
        expect(after[0]).toContain('m1-0 строка таблицы');
        expect(after[3]).toContain('m4-2 строка таблицы');
      });

      it('past the ceiling the OLDEST previews go in one step; the newest file always has its preview', async () => {
        const topic = (count: number) =>
          Array.from({ length: count }, (_, i) => fileMessage(`a${i}`, 1));
        const stubbed = (rendered: string[]) =>
          rendered.filter((c) => c.includes('Partial preview: 0 of')).length;

        // 12 файлов = ровно потолок: предпросмотр у всех
        const twelve = await render(topic(12));
        expect(stubbed(twelve)).toBe(0);

        // 13-й файл: шесть самых старых уходят в заглушку одной порцией, новый виден целиком
        const thirteen = await render(topic(13));
        expect(stubbed(thirteen)).toBe(6);
        expect(thirteen.slice(0, 6).every((c) => c.includes('Partial preview: 0 of'))).toBe(true);
        expect(thirteen[0]).toContain('file-a0-0'); // ID файла остаётся: его можно прочитать инструментом
        expect(thirteen[0]).toContain('readKnowledge');
        expect(thirteen[12]).toContain('a12-0 строка таблицы');

        // следующие пять загрузок прежние сообщения не переписывают — граница стоит на месте
        for (let count = 14; count <= 18; count++) {
          const next = await render(topic(count));
          expect(next.slice(0, 13)).toEqual(thirteen);
          expect(next[count - 1]).toContain(`a${count - 1}-0 строка таблицы`);
        }

        // 19-й файл сдвигает границу ещё на одну порцию
        const nineteen = await render(topic(19));
        expect(stubbed(nineteen)).toBe(12);
        expect(nineteen[18]).toContain('a18-0 строка таблицы');
      });
    });

    it('should not add file context when disabled', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          fileList: [
            {
              id: 'file1',
              name: 'test.txt',
              fileType: 'text/plain',
              size: 100,
              url: 'http://example.com/test.txt',
            },
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should not include file context
      expect(result.messages[0].content).toBe('Hello');
    });
  });

  describe('Reasoning/thinking content', () => {
    it('preserves even empty and redacted blocks only in the same Claude conversation', async () => {
      const model = 'claude-sonnet-5-6';
      const blocks = [
        { type: 'thinking' as const, thinking: '', signature: 'sig' },
        { type: 'redacted_thinking' as const, data: 'opaque' },
      ];
      const messages: UIChatMessage[] = [
        {
          id: 'm',
          role: 'assistant',
          content: 'ОК',
          createdAt: 1,
          updatedAt: 1,
          reasoning: { content: '', claudeHistory: { blocks, model } },
        },
      ];
      for (const target of [model, 'claude-sonnet-5-5']) {
        const processor = new MessageContentProcessor({ model: target, provider: 'anthropic' });
        const result = await processor.process(createContext(messages));
        expect(result.messages[0].content).toEqual(
          target === model ? [...blocks, { type: 'text', text: 'ОК' }] : 'ОК',
        );
      }
    });

    it('should handle assistant messages with reasoning correctly', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: 'The answer is 42.',
          reasoning: {
            content: 'I need to calculate the answer to life, universe, and everything.',
            signature: 'thinking_process',
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content).toEqual([
        {
          signature: 'thinking_process',
          thinking: 'I need to calculate the answer to life, universe, and everything.',
          type: 'thinking',
        },
        {
          text: 'The answer is 42.',
          type: 'text',
        },
      ]);
    });
  });

  describe('Message processing metadata', () => {
    it('should update processing metadata correctly', async () => {
      mockIsCanUseVision.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: true },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test1',
          role: 'user',
          content: 'Hello',
          imageList: [{ id: 'img1', url: 'http://example.com/image.jpg', alt: 'test.png' }],
          fileList: [
            {
              id: 'file1',
              name: 'test.txt',
              fileType: 'text/plain',
              size: 100,
              url: 'http://example.com/test.txt',
            },
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        {
          id: 'test2',
          role: 'assistant',
          content: 'Response',
          reasoning: {
            content: 'Thinking...',
            signature: 'thinking',
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.metadata.messageContentProcessed).toBe(2);
      expect(result.metadata.userMessagesProcessed).toBe(1);
      expect(result.metadata.assistantMessagesProcessed).toBe(1);
    });
  });

  describe('Video processing functionality', () => {
    it('should return empty video content parts if model cannot use video', async () => {
      mockIsCanUseVideo.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'any-model',
        provider: 'any-provider',
        isCanUseVideo: mockIsCanUseVideo,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          videoList: [{ url: 'video_url', alt: 'test video', id: 'test' } as ChatVideoItem],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should return plain text when video is not supported
      expect(result.messages[0].content).toBe('Hello');
    });

    it('should process videos if model can use video', async () => {
      mockIsCanUseVideo.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVideo: mockIsCanUseVideo,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          videoList: [
            { url: 'http://example.com/video.mp4', alt: 'test video', id: 'test1' },
            { url: 'http://example.com/video2.mp4', alt: 'test video 2', id: 'test2' },
          ] as ChatVideoItem[],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content).toHaveLength(3); // text + 2 videos
      expect(content[0].type).toBe('text');
      expect(content[0].text).toBe('Hello');
      expect(content[1].type).toBe('video_url');
      expect(content[1].video_url.url).toBe('http://example.com/video.mp4');
      expect(content[2].type).toBe('video_url');
      expect(content[2].video_url.url).toBe('http://example.com/video2.mp4');
    });

    it('should handle video disabled scenario correctly', async () => {
      mockIsCanUseVideo.mockReturnValue(false);

      const processor = new MessageContentProcessor({
        model: 'text-model',
        provider: 'openai',
        isCanUseVideo: mockIsCanUseVideo,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Analyze this video',
          videoList: [
            { url: 'http://example.com/video.mp4', alt: 'test video', id: 'test' },
          ] as ChatVideoItem[],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should return plain text only when video not supported
      expect(result.messages[0].content).toBe('Analyze this video');
    });

    it('should include videos in file context when enabled', async () => {
      mockIsCanUseVideo.mockReturnValue(false); // Video processing disabled but file context enabled

      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVideo: mockIsCanUseVideo,
        fileContext: { enabled: true, includeFileUrl: true },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Hello',
          videoList: [
            {
              id: 'video1',
              url: 'http://example.com/video.mp4',
              alt: 'Test video',
            },
          ] as ChatVideoItem[],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      // Should return structured content when has videos and file context enabled
      expect(Array.isArray(result.messages[0].content)).toBe(true);
      const content = result.messages[0].content as any[];
      expect(content).toHaveLength(1);
      expect(content[0].type).toBe('text');
      expect(content[0].text).toContain('SYSTEM CONTEXT');
      expect(content[0].text).toContain('Hello');
    });

    it('should handle mixed images and videos correctly', async () => {
      mockIsCanUseVision.mockReturnValue(true);
      mockIsCanUseVideo.mockReturnValue(true);

      const processor = new MessageContentProcessor({
        model: 'gpt-4-vision',
        provider: 'openai',
        isCanUseVideo: mockIsCanUseVideo,
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'user',
          content: 'Analyze these media files',
          imageList: [
            { url: 'http://example.com/image.jpg', alt: 'test image', id: 'img1' },
          ] as ChatImageItem[],
          videoList: [
            { url: 'http://example.com/video.mp4', alt: 'test video', id: 'vid1' },
          ] as ChatVideoItem[],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      const content = result.messages[0].content as any[];
      expect(content).toHaveLength(3); // text + image + video
      expect(content[0].type).toBe('text');
      expect(content[0].text).toBe('Analyze these media files');
      expect(content[1].type).toBe('image_url');
      expect(content[1].image_url.url).toBe('http://example.com/image.jpg');
      expect(content[2].type).toBe('video_url');
      expect(content[2].video_url.url).toBe('http://example.com/video.mp4');
    });
  });

  describe('Multimodal message content processing', () => {
    it('should convert assistant message with metadata.isMultimodal to OpenAI format', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: JSON.stringify([
            { type: 'text', text: 'Here is an image:' },
            { type: 'image', image: 'https://s3.example.com/image.png' },
            { type: 'text', text: 'What do you think?' },
          ]),
          metadata: {
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        content: [
          { type: 'text', text: 'Here is an image:' },
          {
            type: 'image_url',
            image_url: { detail: 'auto', url: 'https://s3.example.com/image.png' },
          },
          { type: 'text', text: 'What do you think?' },
        ],
      });
    });

    it('should convert assistant message with reasoning.isMultimodal to plain text', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: 'The answer is correct.',
          reasoning: {
            content: JSON.stringify([
              { type: 'text', text: 'Let me analyze this image:' },
              { type: 'image', image: 'https://s3.example.com/reasoning-image.png' },
              { type: 'text', text: 'Based on the analysis...' },
            ]),
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        reasoning: {
          content:
            'Let me analyze this image:\n[Image: https://s3.example.com/reasoning-image.png]\nBased on the analysis...',
          isMultimodal: false,
        },
        content: 'The answer is correct.',
      });
    });

    it('should handle both reasoning.isMultimodal and metadata.isMultimodal', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: JSON.stringify([
            { type: 'text', text: 'Final result:' },
            { type: 'image', image: 'https://s3.example.com/result.png' },
          ]),
          metadata: {
            isMultimodal: true,
          },
          reasoning: {
            content: JSON.stringify([
              { type: 'text', text: 'Thinking about:' },
              { type: 'image', image: 'https://s3.example.com/thinking.png' },
            ]),
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        reasoning: {
          content: 'Thinking about:\n[Image: https://s3.example.com/thinking.png]',
          isMultimodal: false,
        },
        content: [
          { type: 'text', text: 'Final result:' },
          {
            type: 'image_url',
            image_url: { detail: 'auto', url: 'https://s3.example.com/result.png' },
          },
        ],
      });
    });

    it('should prioritize reasoning.signature over reasoning.isMultimodal', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: 'The answer.',
          reasoning: {
            content: 'Some thinking process',
            signature: 'sig123',
            // Even if isMultimodal is true, signature takes priority
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        content: [
          {
            type: 'thinking',
            thinking: 'Some thinking process',
            signature: 'sig123',
          },
          { type: 'text', text: 'The answer.' },
        ],
      });
    });

    it('should handle plain text when isMultimodal is true but content is not valid JSON', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: 'This is plain text, not JSON',
          metadata: {
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        content: 'This is plain text, not JSON',
      });
    });

    it('should preserve thoughtSignature in multimodal content parts', async () => {
      const processor = new MessageContentProcessor({
        model: 'gpt-4',
        provider: 'openai',
        isCanUseVision: mockIsCanUseVision,
        fileContext: { enabled: false },
      });

      const messages: UIChatMessage[] = [
        {
          id: 'test',
          role: 'assistant',
          content: JSON.stringify([
            { type: 'text', text: 'Analysis result:', thoughtSignature: 'sig-001' },
            {
              type: 'image',
              image: 'https://s3.example.com/chart.png',
              thoughtSignature: 'sig-002',
            },
            { type: 'text', text: 'Conclusion' },
          ]),
          metadata: {
            isMultimodal: true,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ];

      const result = await processor.process(createContext(messages));

      expect(result.messages[0]).toMatchObject({
        content: [
          { type: 'text', text: 'Analysis result:', googleThoughtSignature: 'sig-001' },
          {
            type: 'image_url',
            image_url: { detail: 'auto', url: 'https://s3.example.com/chart.png' },
            googleThoughtSignature: 'sig-002',
          },
          { type: 'text', text: 'Conclusion' },
        ],
      });
    });
  });
});
