import { describe, expect, it } from 'vitest';

import { GoogleGenerativeAIStream } from './index';

const requestedPage = 'https://www.iana.org/help/example-domains';
describe('Helium URL context', () => {
  it.each([
    ['SUCCESS', 'Страница загружена'],
    ['ERROR', 'Не удалось загрузить'],
    ['PAYWALL', 'Платный доступ'],
    ['UNSAFE', 'Небезопасная ссылка'],
    [undefined, 'Загрузка не подтверждена'],
  ])('renders only confirmed status %s on the submitted URL', async (status, label) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({
          candidates: [
            {
              content: { parts: [{ text: 'I read it' }] },
              finishReason: 'STOP',
              groundingMetadata: {
                groundingChunks: [{ web: { title: 'Other', uri: 'https://other.invalid/' } }],
              },
              urlContextMetadata: status && {
                urlMetadata: [
                  {
                    retrievedUrl: requestedPage,
                    urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_' + status,
                  },
                ],
              },
            },
          ],
          text: 'I read it',
        });
        controller.close();
      },
    });
    const raw = await new Response(GoogleGenerativeAIStream(stream, { requestedPage })).text();
    expect(raw.match(/event: grounding/g)).toHaveLength(1);
    expect(raw).toContain(requestedPage);
    expect(raw).toContain(label);
    expect(raw).not.toContain('other.invalid');
  });
});
