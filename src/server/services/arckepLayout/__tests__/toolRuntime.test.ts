import type {
  CheckLayoutResult,
  EditArtifactResult,
  RenderArtifactResult,
} from '@lobechat/builtin-tool-arckep-layout';
import { ArckepLayoutExecutionRuntime } from '@lobechat/builtin-tool-arckep-layout/executionRuntime';
import { extractToolResultImages, ToolResultImagesProcessor } from '@lobechat/context-engine';
import { describe, expect, it, vi } from 'vitest';

// arckep (19.10.2026): текст ответа модели после checkLayout и editArtifact — что сделано, что осталось и готовый
// тег для показа.

const TAG =
  '<lobeArtifact identifier="mail" type="text/html" title="Письмо" src="https://arckep.ru/chat/f/file_NEW/"></lobeArtifact>';

const checked = (extra: Partial<CheckLayoutResult> = {}): CheckLayoutResult => ({
  after: { issues: 3, linesFound: 111, linesTotal: 111, similarity: 94.2 },
  before: { issues: 14, linesFound: 111, linesTotal: 111, similarity: 89.3 },
  changed: true,
  file: 'new.pdf',
  fileId: 'file_NEW',
  identifier: 'mail',
  observations: 'У кнопки другой оттенок.',
  remaining: ['«Абзац» (макет y80 x20): по горизонтали +60'],
  rounds: [
    {
      applied: 5,
      rejected: 1,
      round: 1,
      similarityAfter: 94.2,
      similarityBefore: 89.3,
      status: 'accepted',
    },
    {
      applied: 2,
      note: 'появились новые расхождения',
      rejected: 0,
      round: 2,
      status: 'rolled_back',
    },
  ],
  src: 'https://arckep.ru/chat/f/file_NEW/',
  status: 'checked',
  stopped: 'rolled_back',
  tag: TAG,
  title: 'Письмо',
  ...extra,
});

const runtime = (
  checkLayout: () => Promise<CheckLayoutResult>,
  editArtifact = vi.fn(),
  writeArtifact = vi.fn(),
  renderArtifact = vi.fn(),
) => new ArckepLayoutExecutionRuntime({ checkLayout, editArtifact, renderArtifact, writeArtifact });

describe('ответ модели после checkLayout', () => {
  it('итоги до и после, круги, остаток, тег и запрет печатать HTML', async () => {
    const result = await runtime(async () => checked()).checkLayout({ identifier: 'mail' });
    expect(result.success).toBe(true);
    expect(result.content).toContain('Сверка с макетом «new.pdf» выполнена (кругов: 2).');
    expect(result.content).toContain(
      'Было: похожесть 89,3 %, расхождений 14, строк найдено 111 из 111.',
    );
    expect(result.content).toContain(
      'Стало: похожесть 94,2 %, расхождений 3, строк найдено 111 из 111.',
    );
    expect(result.content).toContain(
      '1) принят, похожесть 89,3 % → 94,2 %, правок применено 5, не применено 1',
    );
    expect(result.content).toContain(
      '2) откат (стало хуже), правок применено 2, не применено 0 — появились новые расхождения',
    );
    expect(result.content).toContain(
      'Остановка: правки сделали хуже и откачены, новых кругов не было (эту же версию заново не сверяй — выйдет то же).',
    );
    expect(result.content).toContain('- «Абзац» (макет y80 x20): по горизонтали +60');
    expect(result.content).toContain(
      'Правщик заметил то, чего линейка не меряет: У кнопки другой оттенок.',
    );
    expect(result.content).toContain(
      'Покажи письмо ТОЛЬКО этим тегом (HTML заново не печатай ни целиком, ни частями):',
    );
    expect(result.content).toContain(TAG);
    expect(result.content).toMatch(/Не пиши «совпадает точно»/);
    expect(result.state).toMatchObject({ fileId: 'file_NEW', status: 'checked' });
  });

  it('версия не менялась — так и сказано', async () => {
    const result = await runtime(async () =>
      checked({ changed: false, rounds: [], stopped: 'clean' }),
    ).checkLayout({
      identifier: 'mail',
    });
    expect(result.content).toContain('Версия осталась прежней.');
    expect(result.content).toContain(
      'Остановка: письмо совпало с макетом по замерам и по картинке.',
    );
  });

  it('цикл оборвался: причина названа, лучшая версия всё равно показана тегом', async () => {
    const result = await runtime(async () =>
      checked({ problem: 'правщик не ответил: Недостаточно средств', stopped: 'editor_failed' }),
    ).checkLayout({ identifier: 'mail' });
    expect(result.content).toContain(
      'Не вышло до конца: правщик не ответил: Недостаточно средств.',
    );
    expect(result.content).toContain(TAG);
  });

  it('сверка недоступна: честный текст, без тега и без повторного вызова', async () => {
    const result = await runtime(async () => ({
      changed: false,
      file: 'new.pdf',
      identifier: 'mail',
      remaining: [],
      rounds: [],
      status: 'unavailable' as const,
      title: 'Письмо',
      unavailableReason: 'лимит отрисовок исчерпан (60 в час)',
    })).checkLayout({ identifier: 'mail' });
    expect(result.success).toBe(true);
    expect(result.content).toContain(
      'Сверка с макетом сейчас недоступна: лимит отрисовок исчерпан (60 в час).',
    );
    expect(result.content).toContain('Письмо не проверено.');
    expect(result.content).toMatch(/checkLayout в этом ответе повторно не вызывай/);
    expect(result.content).not.toContain('<lobeArtifact');
  });

  it('ожидаемая неудача (нет макета, нет артефакта) — success: false с текстом причины', async () => {
    const result = await runtime(async () => {
      throw new Error('в теме нет PDF-макета: сверять не с чем.');
    }).checkLayout({ identifier: 'mail' });
    expect(result).toEqual({
      content: 'Сверка не выполнена: в теме нет PDF-макета: сверять не с чем.',
      success: false,
    });
  });
});

describe('ответ модели после editArtifact', () => {
  const edited = (extra: Partial<EditArtifactResult> = {}): EditArtifactResult => ({
    applied: [{ find: '<a class="btn">', index: 1 }],
    fileId: 'file_NEW',
    identifier: 'mail',
    rejected: [{ find: 'нет такого', index: 2, reason: 'не найдено в тексте' }],
    src: 'https://arckep.ru/chat/f/file_NEW/',
    tag: TAG,
    title: 'Письмо',
    ...extra,
  });

  it('применено N из M, причины отказов и тег', async () => {
    const editArtifact = vi.fn(async () => edited());
    const result = await runtime(async () => checked(), editArtifact).editArtifact({
      edits: [
        { find: '<a class="btn">', replace: '<a class="btn blue">' },
        { find: 'нет такого', replace: 'x' },
      ],
      identifier: 'mail',
    });
    expect(editArtifact).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.content).toContain('Правки применены: 1 из 2. Версия сохранена в файле чата.');
    expect(result.content).toContain('• №1 «<a class="btn">»');
    expect(result.content).toContain('• №2 «нет такого»: не найдено в тексте');
    expect(result.content).toMatch(/не пересобирай письмо/);
    expect(result.content).toContain(TAG);
  });

  it('все правки применены — без блока отказов', async () => {
    const result = await runtime(
      async () => checked(),
      vi.fn(async () => edited({ rejected: [] })),
    ).editArtifact({
      edits: [{ find: 'a', replace: 'b' }],
      identifier: 'mail',
    });
    expect(result.content).toContain('Правки применены: 1 из 1.');
    expect(result.content).not.toContain('Не применены');
  });

  it('ни одна не применилась — success: false и причины (версия не менялась)', async () => {
    const result = await runtime(
      async () => checked(),
      vi.fn(async () => {
        throw new Error('ни одна правка не применилась, версия не менялась');
      }),
    ).editArtifact({ edits: [{ find: 'a', replace: 'b' }], identifier: 'mail' });
    expect(result.success).toBe(false);
    expect(result.content).toBe(
      'Не удалось применить правки: ни одна правка не применилась, версия не менялась',
    );
  });
});

describe('ответ модели: приёмы, которые выбросит почта', () => {
  const position = {
    count: 77,
    example: 'position: absolute; left: 20px',
    kind: 'position' as const,
    label: 'position:absolute/fixed',
  };

  it('остались: ВАЖНО, перечень, как переписать, «вызови checkLayout ещё раз»; тег — только запасной', async () => {
    const result = await runtime(async () =>
      checked({ techniques: { before: [position], left: [position] } }),
    ).checkLayout({ identifier: 'mail' });

    expect(result.success).toBe(true);
    expect(result.content).toContain(
      'ВАЖНО: в письме остались приёмы, которые выбросит почта (Gmail, Outlook): position:absolute/fixed ×77 (пример: position: absolute; left: 20px).',
    );
    expect(result.content).toContain(
      'Такое письмо в почте развалится, даже если на экране похоже на макет.',
    );
    expect(result.content).toContain(
      'Перепиши письмо обычным потоком: вложенные таблицы, стили в style, без position:absolute/fixed, flex, grid, float, <script> и <link rel=stylesheet>',
    );
    expect(result.content).toContain(
      'новым <lobeArtifact> с тем же identifier и вызови checkLayout ещё раз',
    );
    // обычного «покажи ТОЛЬКО этим тегом» нет: письмо в таком виде показывать нельзя
    expect(result.content).not.toContain('Покажи письмо ТОЛЬКО этим тегом');
    expect(result.content).toContain('Если переписать никак нельзя — покажи этот тег');
    expect(result.content).toContain(TAG);
  });

  it('убраны правщиком: сказано, что было, и тег показывается как обычно', async () => {
    const result = await runtime(async () =>
      checked({ techniques: { before: [position], left: [] } }),
    ).checkLayout({ identifier: 'mail' });
    expect(result.content).toContain(
      'Приёмы, которые выбросит почта, убраны (было: position:absolute/fixed ×77 (пример: position: absolute; left: 20px)).',
    );
    expect(result.content).toContain('Покажи письмо ТОЛЬКО этим тегом');
    expect(result.content).not.toContain('ВАЖНО');
  });

  it('приёмов не было — ни слова про них', async () => {
    const result = await runtime(async () =>
      checked({ techniques: { before: [], left: [] } }),
    ).checkLayout({
      identifier: 'mail',
    });
    expect(result.content).not.toContain('выбросит почта');
    expect(result.content).toContain('Покажи письмо ТОЛЬКО этим тегом');
  });

  it('сверка недоступна, но приёмы видны по тексту: переписать письмо, checkLayout в этом ответе не звать', async () => {
    const result = await runtime(async () => ({
      changed: false,
      file: 'new.pdf',
      identifier: 'mail',
      remaining: [],
      rounds: [],
      status: 'unavailable' as const,
      techniques: { before: [position], left: [position] },
      title: 'Письмо',
      unavailableReason: 'лимит отрисовок исчерпан (60 в час)',
    })).checkLayout({ identifier: 'mail' });
    expect(result.content).toContain('Сверка с макетом сейчас недоступна');
    expect(result.content).toContain(
      'Но и без отрисовки видно: в письме приёмы, которые выбросит почта (Gmail, Outlook): position:absolute/fixed ×77',
    );
    expect(result.content).toContain('Перепиши письмо обычным потоком');
    expect(result.content).toMatch(/checkLayout в этом ответе повторно не вызывай/);
  });
});

describe('ответ модели после renderArtifact (vision vs text-only, защита от циклов и скрытия)', () => {
  const rendered = (extra: Partial<RenderArtifactResult> = {}): RenderArtifactResult => ({
    attempt: 1,
    elapsedMs: 12400,
    failedImages: [],
    height: 1000,
    horizontalOverflowPx: 0,
    identifier: 'landing',
    images: [{ h: 80, loaded: true, src: 'https://arckep.ru/chat/f/pic1/', w: 120, x: 20, y: 40 }],
    imagesLoaded: 1,
    imagesTotal: 1,
    limit: 3,
    lines: [
      { fontSize: 32, fontWeight: '700', found: true, h: 38, text: 'Заголовок', x: 40, y: 60 },
    ],
    linesFound: 1,
    linesTotal: 1,
    renderPath: { browser: 'arckep_render', sanitizer: 'arckep_render' },
    renderer: 'arckep_render',
    screenshot: {
      address: 'https://arckep.ru/chat/f/file_SHOT/',
      bytes: 42_000,
      fileId: 'file_SHOT',
      height: 1000,
      scaled: false,
      width: 1280,
    },
    screenshotAttached: true,
    scrollWidth: 1280,
    status: 'rendered',
    title: 'Лендинг',
    width: 1280,
    ...extra,
  });

  it('vision-модель: компактный текст + JSON метрик, state.content несёт ссылку на файл (не base64), ToolResultImagesProcessor подставляет image_url', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () => rendered()),
    ).renderArtifact({ identifier: 'landing', width: 1280 });

    expect(out.success).toBe(true);
    expect(out.content).toContain(
      'Визуальный рендер «Лендинг» (landing) выполнен (проверка 1 из 3, 12400 мс).',
    );
    expect(out.content).toContain('горизонтального переполнения нет');
    expect(out.content).toContain('Метрики JSON:');
    expect(out.content).toContain('Снимок рендера (1280×1000 px) приложен следующим сообщением');
    expect(out.content).toContain('никогда не скрывай созданный артефакт');
    expect(out.content).not.toContain('data:image/');

    // extractToolResultImages извлекает ровно 1 http-блок файла, без raw base64
    expect(extractToolResultImages(out.state)).toEqual([
      {
        fileId: 'file_SHOT',
        mimeType: 'image/jpeg',
        url: 'https://arckep.ru/chat/f/file_SHOT/',
      },
    ]);

    // Сквозная проверка через ToolResultImagesProcessor: vision-модель получает image_url отдельным user-сообщением
    const processor = new ToolResultImagesProcessor({
      isCanUseVision: () => true,
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      resolveImageUrl: async (img) => `https://s3.signed/${img.fileId}`,
    });
    const processed = await processor.process({
      initialState: { messages: [] } as any,
      isAborted: false,
      messages: [
        { content: 'Сделай лендинг', role: 'user' },
        {
          content: '',
          role: 'assistant',
          tool_calls: [
            {
              function: {
                arguments: '{"identifier":"landing"}',
                name: 'arckep-layout____renderArtifact',
              },
              id: 'call_r1',
              type: 'function',
            },
          ],
        },
        {
          content: out.content,
          plugin: { apiName: 'renderArtifact', identifier: 'arckep-layout', type: 'builtin' },
          pluginState: out.state,
          role: 'tool',
          tool_call_id: 'call_r1',
        },
      ],
      metadata: { maxTokens: 4096, model: 'claude-opus-5-5' },
    });
    expect(processed.messages.map((m: any) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
    ]);
    expect((processed.messages[3] as any).content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          image_url: { detail: 'auto', url: 'https://s3.signed/file_SHOT' },
          type: 'image_url',
        }),
      ]),
    );
  });

  it('text-only модель (deepseek-v4-pro и др.): нет блока image в state, ToolResultImagesProcessor не добавляет image_url, но все метрики переполнения/битых картинок на месте', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () =>
        rendered({
          clampedFromWidth: 200,
          failedImages: [{ origin: 'external', reason: 'not_https', url: 'http://bad/a.png' }],
          horizontalOverflowPx: 182,
          images: [
            {
              error: 'not_https',
              h: 20,
              loaded: false,
              origin: 'external',
              src: 'http://bad/a.png',
              w: 40,
              x: 0,
              y: 50,
            },
          ],
          imagesLoaded: 0,
          imagesTotal: 1,
          lines: [{ found: false, text: 'Скрытая строка' }],
          linesFound: 0,
          linesTotal: 1,
          screenshot: undefined,
          screenshotAttached: false,
          scrollWidth: 572,
          width: 390,
        }),
      ),
    ).renderArtifact({ identifier: 'landing', width: 200 });

    expect(out.success).toBe(true);
    expect(out.content).toContain('ГОРИЗОНТАЛЬНОЕ ПЕРЕПОЛНЕНИЕ +182 px!');
    expect(out.content).toContain('Запрошенная ширина 200 px была ограничена');
    expect(out.content).toContain('Не загрузились <img> (1)');
    expect(out.content).toContain('Не удалось подставить сетевые картинки (1)');
    expect(out.content).toContain('Не найдены (или скрыты display:none): «Скрытая строка»');
    expect(out.content).toContain('Снимок экрана не приложен (модель без поддержки зрения');
    expect(extractToolResultImages(out.state)).toEqual([]);
    expect((out.state as any).content).toBeUndefined();

    // Даже если бы state имел картинку, ToolResultImagesProcessor для text-only модели ничего не вставит
    const processor = new ToolResultImagesProcessor({
      isCanUseVision: () => false,
      model: 'deepseek-v4-pro',
      provider: 'deepseek',
      resolveImageUrl: vi.fn(async () => 'https://s3.signed/should-not-happen'),
    });
    const processed = await processor.process({
      initialState: { messages: [] } as any,
      isAborted: false,
      messages: [
        { content: 'Сделай лендинг', role: 'user' },
        {
          content: '',
          role: 'assistant',
          tool_calls: [
            {
              function: {
                arguments: '{"identifier":"landing"}',
                name: 'arckep-layout____renderArtifact',
              },
              id: 'call_r2',
              type: 'function',
            },
          ],
        },
        {
          content: out.content,
          pluginState: out.state,
          role: 'tool',
          tool_call_id: 'call_r2',
        },
      ],
      metadata: { maxTokens: 4096, model: 'deepseek-v4-pro' },
    });
    expect(processed.messages).toHaveLength(3);
    expect(processed.messages.every((m: any) => !Array.isArray(m.content))).toBe(true);
  });

  it('E2B недоступен — мягкий диагностический ответ без падения хода и с запретом скрывать артефакт', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () => ({
        failedImages: [],
        identifier: 'landing',
        images: [],
        lines: [],
        status: 'unavailable' as const,
        title: 'Лендинг',
        unavailableReason: 'отрисовка сейчас недоступна',
      })),
    ).renderArtifact({ identifier: 'landing' });

    expect(out.success).toBe(true);
    expect(out.content).toContain('сейчас недоступен: отрисовка сейчас недоступна');
    expect(out.content).toContain('покажи пользователю уже созданный артефакт');
    expect(out.content).toContain('повторно renderArtifact в этом ответе не вызывай');
    expect(extractToolResultImages(out.state)).toEqual([]);
  });

  it('достигнут лимит проверок за ход — мягкая остановка без зацикливания, попытка зажата в предел и без скрытия артефакта', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () => ({
        attempt: 5,
        failedImages: [],
        identifier: 'landing',
        images: [],
        limit: 3,
        lines: [],
        status: 'limit_reached' as const,
        title: 'Лендинг',
      })),
    ).renderArtifact({ identifier: 'landing' });

    expect(out.success).toBe(true);
    expect(out.content).toContain(
      'Лимит визуальных проверок renderArtifact в этом ответе исчерпан (3 из 3)',
    );
    expect(out.content).toContain('никогда не скрывай уже созданный артефакт');
  });

  it('JSON метрики lines_found совпадают с текстом, даже если optional linesFound не передан', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () =>
        rendered({
          lines: [
            { fontSize: 20, fontWeight: '700', found: true, h: 24, text: 'A', x: 0, y: 0 },
            { found: false, text: 'B' },
          ],
          linesFound: undefined,
          linesTotal: undefined,
        }),
      ),
    ).renderArtifact({ identifier: 'landing' });

    expect(out.content).toContain('Проверенные строки: найдено 1 из 2.');
    expect(out.content).toContain('"lines_found":1,"lines_total":2');
  });

  it('writeArtifact и editArtifact: сохраняют формат первой строки для фронтенда и вставляют автопроверку renderArtifact на сложных SVG/Canvas-сценах', async () => {
    const svgTag =
      '<lobeArtifact identifier="forest-svg" type="image/svg+xml" title="Лес" src="https://arckep.ru/chat/f/file_SVG/"></lobeArtifact>';
    const writeOut = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(async () => ({
        artifactType: 'image/svg+xml' as const,
        checkedScripts: 0,
        complexGraphic: {
          isComplexGraphic: true,
          kind: 'svg' as const,
          summary: 'SVG-сцена (12 примитивов)',
        },
        fileId: 'file_SVG',
        identifier: 'forest-svg',
        remainingRendersInTurn: 3,
        sha256: 'abcdef1234567890',
        src: 'https://arckep.ru/chat/f/file_SVG/',
        tag: svgTag,
        title: 'Лес',
        unverifiedParts: ['css-layout-rendering'],
        verifiedParts: ['html-wrapper-balance'],
      })),
    ).writeArtifact({
      content: '<svg viewBox="0 0 800 600"></svg>',
      identifier: 'forest-svg',
      title: 'Лес',
      type: 'image/svg+xml',
    });

    expect(writeOut.success).toBe(true);
    expect(writeOut.content.split('\n')[0]).toBe(
      'SVG-артефакт «Лес» (forest-svg) проверен и сохранён в файл чата (sha256: abcdef123456, проверено скриптов: 0).',
    );
    expect(writeOut.content).toContain('⚠️ Автопроверка графики (SVG-сцена (12 примитивов))');
    expect(writeOut.content).toContain('renderArtifact({ identifier: "forest-svg" })');
    expect(writeOut.content).toContain(svgTag);

    // HTML-артефакт со сложным Canvas сохраняет точный префикс HTML-артефакт на 1-й строке
    const htmlCanvasOut = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(async () => ({
        checkedScripts: 1,
        complexGraphic: {
          isComplexGraphic: true,
          kind: 'canvas' as const,
          summary: 'Canvas/WebGL графика',
        },
        fileId: 'file_CANVAS',
        identifier: 'game-canvas',
        remainingRendersInTurn: 2,
        sha256: '123456abcdef7890',
        src: 'https://arckep.ru/chat/f/file_CANVAS/',
        tag: '<lobeArtifact identifier="game-canvas" type="text/html" title="Игра" src="https://arckep.ru/chat/f/file_CANVAS/"></lobeArtifact>',
        title: 'Игра',
        unverifiedParts: [],
        verifiedParts: ['inline-js-syntax'],
      })),
    ).writeArtifact({
      content: '<html><body><canvas></canvas></body></html>',
      identifier: 'game-canvas',
      title: 'Игра',
    });
    expect(htmlCanvasOut.content.split('\n')[0]).toBe(
      'HTML-артефакт «Игра» (game-canvas) проверен и сохранён в файл чата (sha256: 123456abcdef, проверено скриптов: 1).',
    );
    expect(htmlCanvasOut.content).toContain('⚠️ Автопроверка графики (Canvas/WebGL графика)');
  });

  it('renderArtifact форматирует runtimeErrors, выход за границы viewBox у SVG, пустой Canvas и подсказку для ephemeral-стенда проекта', async () => {
    const out = await runtime(
      async () => checked(),
      vi.fn(),
      vi.fn(),
      vi.fn(async () =>
        rendered({
          canvasElements: [
            {
              bufferH: 720,
              bufferW: 1280,
              h: 720,
              isBlank: true,
              selector: 'canvas#fx',
              w: 1280,
              x: 0,
              y: 0,
            },
          ],
          ephemeral: true,
          identifier: 'hero_check.md',
          runtimeErrors: ['TypeError: Cannot read properties of undefined (reading "pose")'],
          screenshot: undefined,
          screenshotAttached: false,
          seekSeconds: 2,
          svgElements: [
            {
              bboxH: 1120,
              bboxW: 2040,
              bboxX: -40,
              bboxY: 0,
              h: 1080,
              isEmpty: false,
              overflowDirections: ['left', 'right', 'bottom'],
              selector: 'svg#world',
              shapeCount: 37,
              viewBox: '0 0 1920 1080',
              w: 1920,
              x: 0,
              y: 0,
            },
          ],
          title: 'hero_check.md',
          viewportHeight: 1080,
          width: 1920,
          workspaceFilesLoaded: ['lib_world.md', 'lib_hero.md'],
        }),
      ),
    ).renderArtifact({ seekSeconds: 2, workspacePath: 'hero_check.md' });

    expect(out.success).toBe(true);
    expect(out.content).toContain('t=2 с');
    expect(out.content).toContain('окно 1920×1080 px');
    expect(out.content).toContain('Подключены файлы помощника (2): lib_world.md, lib_hero.md.');
    expect(out.content).toContain('⚠️ Ошибки выполнения JS (1):');
    expect(out.content).toContain('TypeError: Cannot read properties of undefined');
    expect(out.content).toContain(
      'Элементы за пределами кадра viewBox у svg#world: left, right, bottom (проверь по снимку: запас фона под панораму камеры допустим, но персонажи, предметы и подписи не должны обрезаться краем кадра).',
    );
    expect(out.content).toContain('⚠️ ПУСТОЙ CANVAS canvas#fx — на холсте ничего не отрисовалось!');
    expect(out.content).toContain('patchProjectFile / writeProjectFile');
    expect(out.content).toContain('НЕ публикуй лишний тег <lobeArtifact> в чат');
  });
});
