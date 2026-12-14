// @vitest-environment node
import { GeneralChatAgent } from '@lobechat/agent-runtime';
import { ArckepLayoutIdentifier, ArckepLayoutManifest } from '@lobechat/builtin-tool-arckep-layout';
import { ArckepLayoutExecutionRuntime } from '@lobechat/builtin-tool-arckep-layout/executionRuntime';
import { describe, expect, it, vi } from 'vitest';

import { activatorRuntime } from '@/server/services/toolExecution/serverRuntimes/activator';

import {
  computeHtmlSha256,
  formatHtmlSyntaxDiagnostics,
  hasUserQuotedSavedCodeArtifactNote,
  HtmlArtifactStreamGate,
  validateHtmlArtifactSyntax,
} from '../htmlSyntax';
import { ArckepLayoutService, type LayoutServiceDeps } from '../service';

const BROKEN_PRODUCTION_ARTIFACT_CONTENT = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Тест</title>
</head>
<body>
  <div id="app">Привет</div>
  <script>\\n    function copyBibleText() {\\n      const text = \\"Привет\\";\\n      return text;\\n    }\\n  </script>
</body>
</html>`;

const BROKEN_INLINE_JS_HTML = `<!DOCTYPE html>
<html lang="ru">
<body>
  <button id="btn">Нажми</button>
  <script>
    const count = 1;
    function broken( {
      return count;
    }
  </script>
</body>
</html>`;

const VALID_INTERACTIVE_HTML = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Калькулятор</title>
</head>
<body>
  <script type="application/json" id="seed-data">{"rate": 12.5, "unquoted": [1, 2, 3]}</script>
  <script type="module">
    const seed = JSON.parse(document.querySelector('#seed-data').textContent);
    export const total = seed.rate * 2;
  </script>
  <script>
    function runCalc(a, b) {
      return a + b;
    }
    window.__calcReady = runCalc(2, 3) === 5;
  </script>
</body>
</html>`;

const makeServiceDeps = () => {
  const saved: Array<{ html: string; name: string }> = [];
  const deps: LayoutServiceDeps = {
    address: (fileId) => `https://arckep.ru/chat/f/${fileId}/`,
    artifactMessages: vi.fn(async () => [
      {
        content: `<lobeArtifact identifier="calc" type="text/html" title="Калькулятор">${VALID_INTERACTIVE_HTML}</lobeArtifact>`,
        id: 'm1',
      },
    ]),
    askEditor: vi.fn(async () => '[]'),
    modelHasVision: vi.fn(async () => false),
    prepRecord: vi.fn(async () => undefined),
    readChatFileText: vi.fn(async () => undefined),
    readStorage: vi.fn(async () => new Uint8Array()),
    render: vi.fn(async () => {
      throw new Error('not used');
    }),
    saveHtml: vi.fn(async (html, name) => {
      saved.push({ html, name });
      return { address: 'https://arckep.ru/chat/f/file_VERIFIED/', fileId: 'file_VERIFIED' };
    }),
    studioUserId: vi.fn(async () => 42),
    topicPdfs: vi.fn(async () => []),
    turnModel: vi.fn(async () => undefined),
  };
  return { deps, saved };
};

describe('validateHtmlArtifactSyntax', () => {
  it('ловит реальный сбой прода с литеральными \\n и \\" внутри <script> с указанием строки и столбца', () => {
    const result = validateHtmlArtifactSyntax(BROKEN_PRODUCTION_ARTIFACT_CONTENT);
    expect(result.valid).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0].line).toBe(9);
    expect(result.issues[0].column).toBeGreaterThanOrEqual(1);
    const formatted = formatHtmlSyntaxDiagnostics(result, 'bible- study');
    expect(formatted).toContain('Строка 9, столбец');
    expect(formatted).toContain('Проверено:');
    expect(formatted).toContain('Не проверяется этим шагом:');
  });

  it('ловит обычный синтаксический сбой JS в <script> на точной строке HTML-документа', () => {
    const result = validateHtmlArtifactSyntax(BROKEN_INLINE_JS_HTML);
    expect(result.valid).toBe(false);
    expect(result.issues[0].kind).toBe('script_syntax');
    expect(result.issues[0].line).toBe(8);
    expect(result.issues[0].column).toBeGreaterThanOrEqual(1);
  });

  it('пропускает корректные классические и module <script>, а также <script type="application/json">', () => {
    const result = validateHtmlArtifactSyntax(VALID_INTERACTIVE_HTML);
    expect(result.valid).toBe(true);
    expect(result.checkedScripts).toBe(2);
    expect(result.issues).toEqual([]);
  });

  it('валидирует image/svg+xml: баланс <svg>...</svg>, CDATA <script>, экранированные кавычки и литеральные \\n', () => {
    const validSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">
  <rect x="0" y="0" width="400" height="300" fill="#0f172a" />
  <script><![CDATA[
    const cx = 200;
    const cy = 150;
  ]]></script>
</svg>`;
    const ok = validateHtmlArtifactSyntax(validSvg, 'image/svg+xml');
    expect(ok.valid).toBe(true);
    expect(ok.checkedScripts).toBe(1);

    const unclosedSvg = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" />';
    const badBalance = validateHtmlArtifactSyntax(unclosedSvg, 'image/svg+xml');
    expect(badBalance.valid).toBe(false);
    expect(badBalance.issues[0].message).toContain('Unbalanced <svg>');

    const escapedSvg =
      '<svg viewBox=\\"0 0 100 100\\">\\n<circle cx=\\"50\\" cy=\\"50\\" r=\\"40\\"/></svg>';
    const badEscapes = validateHtmlArtifactSyntax(escapedSvg, 'image/svg+xml');
    expect(badEscapes.valid).toBe(false);
    expect(badEscapes.issues.some((i) => i.kind === 'escaped_sequence')).toBe(true);

    const brokenSvgJs = `<svg viewBox="0 0 100 100">
  <script>
    function brokenSvg( { return 1; }
  </script>
</svg>`;
    const badScript = validateHtmlArtifactSyntax(brokenSvgJs, 'image/svg+xml');
    expect(badScript.valid).toBe(false);
    expect(badScript.issues[0].kind).toBe('script_syntax');
    expect(badScript.issues[0].line).toBe(3);
  });
});

describe('writeArtifact и editArtifact с проверкой синтаксиса', () => {
  it('writeArtifact: битый JS в <script> блокирует сохранение файла и возвращает строку/столбец модели', async () => {
    const { deps, saved } = makeServiceDeps();
    const service = new ArckepLayoutService(deps, { topicId: 'tpc_1', userId: 'u1' });
    const runtime = new ArckepLayoutExecutionRuntime({
      checkLayout: (params) => service.checkLayout(params),
      editArtifact: (params) => service.editArtifact(params),
      renderArtifact: (params) => service.renderArtifact(params),
      writeArtifact: (params) => service.writeArtifact(params),
    });

    const output = await runtime.writeArtifact({
      content: BROKEN_INLINE_JS_HTML,
      identifier: 'broken-page',
      title: 'Сломанная страница',
    });

    expect(output.success).toBe(false);
    expect(saved).toEqual([]);
    expect(output.content).toContain('HTML-артефакт не прошёл проверку и не сохранён');
    expect(output.content).toContain('Строка 8, столбец');
  });

  it('writeArtifact: валидный HTML сохраняется в файл чата и возвращает sha256 и короткий тег со src', async () => {
    const { deps, saved } = makeServiceDeps();
    const service = new ArckepLayoutService(deps, { topicId: 'tpc_1', userId: 'u1' });
    const runtime = new ArckepLayoutExecutionRuntime({
      checkLayout: (params) => service.checkLayout(params),
      editArtifact: (params) => service.editArtifact(params),
      renderArtifact: (params) => service.renderArtifact(params),
      writeArtifact: (params) => service.writeArtifact(params),
    });

    const output = await runtime.writeArtifact({
      content: VALID_INTERACTIVE_HTML,
      identifier: 'calc',
      title: 'Калькулятор',
    });

    expect(output.success).toBe(true);
    expect(saved).toEqual([{ html: VALID_INTERACTIVE_HTML, name: 'calc-write-2.html' }]);
    expect(output.state).toMatchObject({
      checkedScripts: 2,
      fileId: 'file_VERIFIED',
      identifier: 'calc',
      sha256: computeHtmlSha256(VALID_INTERACTIVE_HTML),
      src: 'https://arckep.ru/chat/f/file_VERIFIED/',
    });
    expect(output.content).toContain(
      '<lobeArtifact identifier="calc" type="text/html" title="Калькулятор" src="https://arckep.ru/chat/f/file_VERIFIED/"></lobeArtifact>',
    );
  });

  it('editArtifact: правка, ломающая синтаксис <script>, не перезаписывает последнюю рабочую версию', async () => {
    const { deps, saved } = makeServiceDeps();
    const service = new ArckepLayoutService(deps, { topicId: 'tpc_1', userId: 'u1' });

    await expect(
      service.editArtifact({
        edits: [{ find: 'return a + b;', replace: 'return a + ;' }],
        identifier: 'calc',
      }),
    ).rejects.toThrow(/предыдущая рабочая копия сохранена/);

    expect(saved).toEqual([]);
  });
});

describe('activateSkill("Artifacts") подключает arckep-layout на первом HTML-ходе', () => {
  it('возвращает arckep-layout в state.activatedTools, когда манифест есть в toolManifestMap', async () => {
    vi.stubEnv('ARCKEP_HEADLESS_TOOLS', '1');
    try {
      const emptyDb: any = {
        select: () => ({
          from: () => ({
            limit: async () => [],
            orderBy: async () => [],
            where: () => ({ limit: async () => [], orderBy: async () => [] }),
          }),
        }),
      };
      const runtime = (await activatorRuntime.factory({
        serverDB: emptyDb,
        toolManifestMap: { [ArckepLayoutIdentifier]: ArckepLayoutManifest },
        userId: 'u1',
      } as any)) as any;

      const result = await runtime.activateSkill({ name: 'Artifacts' });
      expect(result.success).toBe(true);
      expect(result.state.activatedTools).toEqual([
        expect.objectContaining({
          apiCount: 4,
          identifier: ArckepLayoutIdentifier,
        }),
      ]);
      expect(result.content).toContain('writeArtifact');
      expect(result.content).toContain('renderArtifact');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('HtmlArtifactStreamGate и перехват битого прямого потока', () => {
  it('удерживает <lobeArtifact type="text/html"> при разбиении тега по чанкам и пропускает валидный HTML', async () => {
    const gate = new HtmlArtifactStreamGate();
    const chunks = [
      'Вступление перед страницей.\n<lobeArt',
      'ifact identifier="demo" type="text/html" title="Демо">',
      VALID_INTERACTIVE_HTML,
      '</lobeArt',
      'ifact>\nПослесловие.',
    ];

    let streamedDuring = '';
    for (const chunk of chunks) {
      streamedDuring += gate.push(chunk);
    }

    expect(streamedDuring).toBe('Вступление перед страницей.\n\nПослесловие.');
    expect(streamedDuring).not.toContain('<lobeArtifact');
    const finalized = await gate.finalize();
    expect(finalized.valid).toBe(true);
    expect(finalized.diagnostics).toEqual([]);
    expect(finalized.finalContent).toContain('<lobeArtifact identifier="demo" type="text/html"');
    expect(finalized.finalContent).toContain('Послесловие.');
  });

  it('блокирует публикацию сломанного <lobeArtifact type="text/html"> и отдаёт диагностику со строкой и столбцом', async () => {
    const gate = new HtmlArtifactStreamGate();
    const streamed = gate.push(
      `Готово:\n<lobeArtifact identifier="bad" type="text/html" title="Bad">${BROKEN_INLINE_JS_HTML}</lobeArtifact>`,
    );
    expect(streamed).toBe('Готово:\n');

    const finalized = await gate.finalize();
    expect(finalized.valid).toBe(false);
    expect(finalized.finalContent).toBe('Готово:\n');
    expect(finalized.finalContent).not.toContain('<lobeArtifact');
    expect(finalized.diagnostics[0]).toContain('Строка 8, столбец');
  });

  it('блокирует незакрытый <lobeArtifact> и экранированные кавычки атрибутов <lobeArtifact identifier=\\"…\\">', async () => {
    const unclosedGate = new HtmlArtifactStreamGate();
    unclosedGate.push('<lobeArtifact identifier="cut" type="text/html"><html><body>Обрыв');
    const unclosed = await unclosedGate.finalize();
    expect(unclosed.valid).toBe(false);
    expect(unclosed.finalContent).toBe('');
    expect(unclosed.diagnostics[0]).toContain('Unclosed <lobeArtifact> wrapper');

    const escapedGate = new HtmlArtifactStreamGate();
    escapedGate.push(
      `<lobeArtifact identifier=\\"esc\\" type=\\"text/html\\" title=\\"Esc\\">${BROKEN_PRODUCTION_ARTIFACT_CONTENT}</lobeArtifact>`,
    );
    const escaped = await escapedGate.finalize();
    expect(escaped.valid).toBe(false);
    expect(escaped.finalContent).toBe('');
    expect(escaped.diagnostics[0]).toContain('backslash-escaped quotes');
  });

  it('GeneralChatAgent планирует повторный шаг call_llm при htmlArtifactSyntaxError и уважает forceFinish / interrupted', async () => {
    const agent = new GeneralChatAgent({
      modelRuntimeConfig: { model: 'gpt-4o', provider: 'openai' },
      operationId: 'op_test',
    });

    const baseState: any = {
      forceFinish: false,
      messages: [
        { content: 'Сделай калькулятор', role: 'user' },
        { content: 'Битый HTML', role: 'assistant' },
        { content: 'Диагностика строки 7', role: 'user' },
      ],
      status: 'running',
      tools: [],
    };

    const nextInstruction = await agent.runner(
      {
        payload: {
          hasToolsCalling: false,
          htmlArtifactSyntaxError: 'строка 7, столбец 21',
          parentMessageId: 'msg_assistant_1',
          result: { content: '', tool_calls: [] },
          toolsCalling: [],
        },
        phase: 'llm_result',
        session: { messageCount: 3, sessionId: 'op_test', status: 'running', stepCount: 1 },
      },
      baseState,
    );

    expect(nextInstruction).toMatchObject({
      payload: {
        assistantMessageId: 'msg_assistant_1',
        parentMessageId: 'msg_assistant_1',
      },
      type: 'call_llm',
    });

    const forcedFinish = await agent.runner(
      {
        payload: {
          hasToolsCalling: false,
          htmlArtifactSyntaxError: 'строка 7, столбец 21',
          parentMessageId: 'msg_assistant_1',
          result: { content: '', tool_calls: [] },
          toolsCalling: [],
        },
        phase: 'llm_result',
        session: { messageCount: 3, sessionId: 'op_test', status: 'running', stepCount: 1 },
      },
      { ...baseState, forceFinish: true },
    );

    expect(forcedFinish).toMatchObject({
      reason: 'max_steps_completed',
      type: 'finish',
    });
  });

  it('блокирует пустой модельный <lobeArtifact ... src="/chat/code-artifact/..."> и поддерживает suppressCodeArtifactFallback', async () => {
    const validExistingUuid = '849f7fc2-dd0e-4b18-9aa8-aab327c49b30';
    const rawTag = `<lobeArtifact type="application/lobe.artifacts.code" identifier="code-vb-1" title="Module1.bas" language="vb" src="/chat/code-artifact/${validExistingUuid}/"></lobeArtifact>`;

    const gateDefault = new HtmlArtifactStreamGate(async () => true);
    const streamedDefault = gateDefault.push(`Часть 2:\n${rawTag}\nГотово.`);
    expect(streamedDefault).toBe('Часть 2:\n');
    const resDefault = await gateDefault.finalize();
    expect(resDefault.valid).toBe(false);
    expect(resDefault.diagnostics).toEqual([]);
    expect(resDefault.codeArtifactDiagnostics).toHaveLength(1);
    expect(resDefault.finalContent).toBe('Часть 2:\nФайл не сохранён.\nГотово.');
    expect(streamedDefault + resDefault.postStreamDelta).toBe(resDefault.finalContent);
    expect(resDefault.sanitizedAttemptContent).toBe(
      'Часть 2:\n[omitted invalid empty file reference tag]\nГотово.',
    );

    const gateRepair = new HtmlArtifactStreamGate(async () => true);
    const streamedRepair = gateRepair.push(`Часть 2:\n${rawTag}\nГотово.`);
    expect(streamedRepair).toBe('Часть 2:\n');
    const resRepair = await gateRepair.finalize({ suppressCodeArtifactFallback: true });
    expect(resRepair.valid).toBe(false);
    expect(resRepair.codeArtifactDiagnostics).toHaveLength(1);
    expect(resRepair.finalContent).toBe('Часть 2:\n');
    expect(resRepair.postStreamDelta).toBe('');
    expect(resRepair.codeArtifactFallbackContent).toBe('Часть 2:\nФайл не сохранён.\nГотово.');
    expect(resRepair.codeArtifactFallbackDelta).toBe('Файл не сохранён.\nГотово.');
  });

  it('M1: при смешанном валидном HTML и пустом /chat/code-artifact/ возвращает только неотправленный хвост и не вызывает saveHtml для подавленного HTML', async () => {
    const validExistingUuid = '849f7fc2-dd0e-4b18-9aa8-aab327c49b30';
    const htmlTag = `<lobeArtifact identifier="calc" type="text/html" title="Калькулятор">${VALID_INTERACTIVE_HTML}</lobeArtifact>`;
    const codeTag = `<lobeArtifact type="application/lobe.artifacts.code" identifier="code-vb-1" title="Module1.bas" language="vb" src="/chat/code-artifact/${validExistingUuid}/"></lobeArtifact>`;

    // Порядок 1: валидный HTML ПЕРЕД пустым code-artifact
    const saveHtmlBefore = vi.fn(async () => ({
      address: '/chat/f/file_HTML1/',
      fileId: 'file_HTML1',
    }));
    const gateBefore = new HtmlArtifactStreamGate();
    const deliveredBefore = gateBefore.push(`Intro ${htmlTag} middle ${codeTag} end`);
    expect(deliveredBefore).toBe('Intro  middle ');
    const resBefore = await gateBefore.finalize({
      saveHtml: saveHtmlBefore,
      suppressCodeArtifactFallback: true,
    });
    expect(saveHtmlBefore).toHaveBeenCalledOnce();
    expect(resBefore.valid).toBe(false);
    expect(resBefore.postStreamDelta).toContain('src="/chat/f/file_HTML1/"');
    // Unsent remainder must NOT repeat the already-sent HTML tag
    expect(resBefore.codeArtifactFallbackDelta).toBe('Файл не сохранён. end');
    expect(resBefore.codeArtifactFallbackDelta).not.toContain('file_HTML1');

    // Порядок 2: пустой code-artifact ПЕРЕД валидным HTML
    const saveHtmlAfter = vi.fn(async () => ({
      address: '/chat/f/file_HTML2/',
      fileId: 'file_HTML2',
    }));
    const gateAfter = new HtmlArtifactStreamGate();
    const deliveredAfter = gateAfter.push(`Intro ${codeTag} middle ${htmlTag} end`);
    expect(deliveredAfter).toBe('Intro ');
    const resAfter = await gateAfter.finalize({
      saveHtml: saveHtmlAfter,
      suppressCodeArtifactFallback: true,
    });
    // Suppressed HTML segment must NOT trigger saveHtml upload
    expect(saveHtmlAfter).not.toHaveBeenCalled();
    expect(resAfter.valid).toBe(false);
    expect(resAfter.finalContent).toBe('Intro ');
    expect(resAfter.postStreamDelta).toBe('');
    expect(resAfter.codeArtifactFallbackDelta).toContain('Файл не сохранён. middle ');
    expect(resAfter.codeArtifactFallbackDelta).toContain('<lobeArtifact identifier="calc"');
    expect(deliveredAfter + resAfter.postStreamDelta + resAfter.codeArtifactFallbackDelta).toBe(
      resAfter.codeArtifactFallbackContent,
    );
  });

  it('перехватывает сгаллюцинированную заглушку [Saved ... — previous code block stored by server.] посимвольно и одним чанком до SSE', async () => {
    const fileId = '849f7fc2-dd0e-4b18-9aa8-aab327c49b30';
    const fullNote = `[Saved "Module28.bas" (vb), fileId=${fileId} — previous code block stored by server. Use getTopicContext(mode="code_artifacts", fileId="${fileId}") if you need to inspect it.]`;
    const shortNote = '[Saved "empty.py" — previous code block stored by server.]';
    const codeFileNote = `[Saved code file, fileId=${fileId} — previous code block stored by server.]`;

    for (const note of [fullNote, shortNote, codeFileNote]) {
      // 1-char-at-a-time streaming with repair suppression
      const gate = new HtmlArtifactStreamGate();
      let streamed = '';
      for (const ch of `Вот файл:\n${note}\nГотово.`) {
        streamed += gate.push(ch);
      }
      expect(streamed).toBe('Вот файл:\n');
      expect(streamed).not.toContain('previous code block stored by server');
      expect(gate.shouldFinalize()).toBe(true);

      const repaired = await gate.finalize({ suppressCodeArtifactFallback: true });
      expect(repaired.valid).toBe(false);
      expect(repaired.hasHtmlArtifacts).toBe(false);
      expect(repaired.diagnostics).toEqual([]);
      expect(repaired.codeArtifactDiagnostics).toHaveLength(1);
      expect(repaired.codeArtifactDiagnostics[0]).toContain('hallucinated saved code-artifact');
      expect(repaired.finalContent).toBe('Вот файл:\n');
      expect(repaired.postStreamDelta).toBe('');
      expect(repaired.codeArtifactFallbackContent).toBe('Вот файл:\nФайл не сохранён.\nГотово.');
      expect(repaired.codeArtifactFallbackDelta).toBe('Файл не сохранён.\nГотово.');
      expect(repaired.sanitizedAttemptContent).toBe(
        'Вот файл:\n[omitted invalid saved code placeholder]\nГотово.',
      );

      // Single chunk without suppression -> clean fallback
      const gateFallback = new HtmlArtifactStreamGate();
      const delivered = gateFallback.push(`Вот файл:\n${note}\nГотово.`);
      expect(delivered).toBe('Вот файл:\n');
      const fallbackRes = await gateFallback.finalize();
      expect(fallbackRes.valid).toBe(false);
      expect(fallbackRes.finalContent).toBe('Вот файл:\nФайл не сохранён.\nГотово.');
      expect(delivered + fallbackRes.postStreamDelta).toBe(fallbackRes.finalContent);
    }
  });

  it('не тормозит и не режет обычный текст с [Saved ...], немедленно отдавая при первом расхождении', async () => {
    // Immediate release on first diverging char (`h` after `[Saved c`)
    const gate = new HtmlArtifactStreamGate();
    expect(gate.push('Status: [Saved ')).toBe('Status: ');
    expect(gate.push('c')).toBe(''); // still prefix of `[Saved code file`
    expect(gate.push('hanges] done.')).toBe('[Saved changes] done.');
    const res = await gate.finalize();
    expect(res.valid).toBe(true);
    expect(res.codeArtifactDiagnostics).toEqual([]);
    expect(res.finalContent).toBe('Status: [Saved changes] done.');

    // Other ordinary bracketed texts pass through verbatim
    const plainSamples = [
      'OK [Saved changes] in repo',
      'Done [Saved] now',
      'Count [Saved 3 items]',
      'Quote [Saved "report" successfully]',
      `Long unclosed [Saved "${'a'.repeat(300)} still going`,
      'Broken line [Saved "report"\nNext line',
    ];
    for (const sample of plainSamples) {
      const g = new HtmlArtifactStreamGate();
      const out = g.push(sample);
      const fin = await g.finalize();
      expect(fin.valid).toBe(true);
      expect(fin.codeArtifactDiagnostics).toEqual([]);
      expect(out + fin.postStreamDelta).toBe(sample);
      expect(fin.finalContent).toBe(sample);
    }

    // Nested real hallucination after a false-positive `[Saved ` is still intercepted
    const nestedGate = new HtmlArtifactStreamGate();
    const realNote = '[Saved "Mod.bas" — previous code block stored by server.]';
    const nestedDelivered = nestedGate.push(`[Saved changes] ${realNote} tail`);
    expect(nestedDelivered).toBe('[Saved changes] ');
    const nestedFin = await nestedGate.finalize({ suppressCodeArtifactFallback: true });
    expect(nestedFin.valid).toBe(false);
    expect(nestedFin.codeArtifactDiagnostics).toHaveLength(1);
    expect(nestedFin.finalContent).toBe('[Saved changes] ');
  });

  it('разрешает цитирование заглушки в бэктиках только при allowQuotedSavedNote=true и перехватывает голое или нецитированное', async () => {
    const note =
      '[Saved "Module1.bas" (vb), fileId=abc-123 — previous code block stored by server.]';

    // 1. Default (allowQuotedSavedNote=false): even backtick-quoted & fenced notes are intercepted
    for (const wrapped of [`Строка \`${note}\` в ответе.`, `\`\`\`text\n${note}\n\`\`\``]) {
      const gate = new HtmlArtifactStreamGate();
      let streamed = '';
      for (const ch of wrapped) streamed += gate.push(ch);
      const fin = await gate.finalize({ suppressCodeArtifactFallback: true });
      expect(fin.valid).toBe(false);
      expect(fin.codeArtifactDiagnostics).toHaveLength(1);
      expect(streamed).not.toContain('previous code block stored by server');
    }

    // 2. allowQuotedSavedNote=true: inline single/double backticks and fenced block pass through (1-char streaming)
    const allowedSamples = [
      `Строка \`${note}\` означает сохранённый файл.`,
      `Двойные бэктики \`\`${note}\`\` тоже валидны.`,
      `Пример блока:\n\`\`\`text\n${note}\n\`\`\`\nКонец.`,
    ];
    for (const sample of allowedSamples) {
      const gate = new HtmlArtifactStreamGate({ allowQuotedSavedNote: true });
      let streamed = '';
      for (const ch of sample) streamed += gate.push(ch);
      const fin = await gate.finalize({ suppressCodeArtifactFallback: true });
      expect(fin.valid).toBe(true);
      expect(fin.codeArtifactDiagnostics).toEqual([]);
      expect(streamed + fin.postStreamDelta).toBe(sample);
      expect(fin.finalContent).toBe(sample);
    }

    // 3. allowQuotedSavedNote=true: bare, after closed inline code, after closed fence, or unclosed backtick MUST still be intercepted
    const blockedSamples = [
      `Голая заглушка:\n${note}`,
      `После \`getTopicContext\` идёт ${note}`,
      `\`\`\`text\nok\n\`\`\`\n${note}`,
      `Незакрытый бэктик \`${note}\nновая строка`,
      `Незакрытый бэктик в конце \`${note}`,
    ];
    for (const sample of blockedSamples) {
      const gate = new HtmlArtifactStreamGate({ allowQuotedSavedNote: true });
      let streamed = '';
      for (const ch of sample) streamed += gate.push(ch);
      const fin = await gate.finalize({ suppressCodeArtifactFallback: true });
      expect(fin.valid).toBe(false);
      expect(fin.codeArtifactDiagnostics).toHaveLength(1);
      expect(streamed).not.toContain('previous code block stored by server');
    }
  });

  it('hasUserQuotedSavedCodeArtifactNote проверяет только активное сообщение пользователя', () => {
    expect(
      hasUserQuotedSavedCodeArtifactNote([
        { content: 'Почему написано previous code block stored by server?', role: 'user' },
      ]),
    ).toBe(true);
    expect(
      hasUserQuotedSavedCodeArtifactNote(
        [
          {
            content: 'Почему написано previous code block stored by server?',
            id: 'u1',
            role: 'user',
          },
          { content: 'Объяснил', id: 'a1', role: 'assistant' },
          { content: 'Теперь напиши новый модуль', id: 'u2', role: 'user' },
        ],
        2,
      ),
    ).toBe(false);
    expect(
      hasUserQuotedSavedCodeArtifactNote(
        [
          { content: 'Напиши модуль', id: 'u1', role: 'user' },
          {
            content: 'Не пиши previous code block stored by server.',
            role: 'user',
          },
        ],
        0,
      ),
    ).toBe(false);
  });
});
