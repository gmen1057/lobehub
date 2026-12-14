import { describe, expect, it } from 'vitest';

import {
  classifyWorkspaceAsset,
  detectComplexGraphicScene,
  extractHtmlWrappedJsSource,
  MAX_VIRTUAL_SCRIPTS,
  MAX_WORKSPACE_FILES_REQUEST,
  prepareWorkspaceRenderStand,
  unwrapMarkdownCodeIfNeeded,
} from '../graphicScene';

describe('detectComplexGraphicScene', () => {
  it('срабатывает на сложный SVG (image/svg+xml или корневой <svg>) от 6 примитивов или d >= 300 символов', () => {
    const multiShapeSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600">
        <rect x="0" y="0" width="800" height="600" fill="#1e293b" />
        <g id="hero">
          <circle cx="400" cy="220" r="48" fill="#f8fafc" />
          <ellipse cx="400" cy="360" rx="70" ry="110" fill="#38bdf8" />
          <path d="M 330 320 L 250 400" stroke="#f8fafc" stroke-width="12" />
          <path d="M 470 320 L 550 260" stroke="#f8fafc" stroke-width="12" />
          <text x="400" y="540" text-anchor="middle">Герой</text>
        </g>
      </svg>
    `;
    const res1 = detectComplexGraphicScene(multiShapeSvg, 'image/svg+xml');
    expect(res1.isComplexGraphic).toBe(true);
    expect(res1.kind).toBe('svg');

    const longPathD = `M 10 10 ${Array.from({ length: 45 }, (_, i) => `C ${i * 10} ${i * 5}, ${i * 12} ${i * 8}, ${i * 15} ${i * 10}`).join(' ')} Z`;
    expect(longPathD.length).toBeGreaterThanOrEqual(300);
    const singleComplexPathSvg = `<svg viewBox="0 0 1000 1000"><path d="${longPathD}" fill="none" stroke="#000"/></svg>`;
    const res2 = detectComplexGraphicScene(singleComplexPathSvg);
    expect(res2.isComplexGraphic).toBe(true);
    expect(res2.kind).toBe('svg');
  });

  it('срабатывает на Canvas 2D и WebGL сцены', () => {
    const canvas2d = `<!DOCTYPE html><html><body>
      <canvas id="stage" width="1280" height="720"></canvas>
      <script>
        const ctx = document.getElementById('stage').getContext('2d');
        ctx.fillStyle = '#0ea5e9';
        ctx.fillRect(20, 20, 400, 300);
      </script>
    </body></html>`;
    expect(detectComplexGraphicScene(canvas2d)).toMatchObject({
      isComplexGraphic: true,
      kind: 'canvas',
    });

    const threeScene = `<div><canvas id="gl"></canvas><script>
      const renderer = new THREE.WebGLRenderer({ canvas: document.getElementById('gl') });
      requestAnimationFrame(function loop() { renderer.render(scene, camera); });
    </script></div>`;
    expect(detectComplexGraphicScene(threeScene)).toMatchObject({
      isComplexGraphic: true,
      kind: 'canvas',
    });
  });

  it('срабатывает на модульные JS/MD библиотеки и проверочные стенды в стиле кейса #227 (SVG + GSAP / CF)', () => {
    const libWorldMd = `\`\`\`js
      /* lib_world.md — генератор мира 1920x1080 */
      window.CF = window.CF || {};
      CF.reg = function(name, fn) { CF[name] = fn; };
      CF.run = function(scene) {
        const tl = gsap.timeline();
        return tl;
      };
    \`\`\``;
    expect(detectComplexGraphicScene(libWorldMd)).toMatchObject({
      isComplexGraphic: true,
      kind: 'animation',
    });

    const libraryAnimalsJs = `
      // library_animals.js
      function renderFox(x, y) {
        return \`
          <g class="fox" transform="translate(\${x},\${y})">
            <ellipse cx="0" cy="0" rx="34" ry="18" fill="#ea580c" />
            <polygon points="-24,-10 -14,-32 -4,-12" fill="#ea580c" />
            <polygon points="4,-12 14,-32 24,-10" fill="#ea580c" />
            <circle cx="-10" cy="-4" r="3" fill="#111" />
            <circle cx="10" cy="-4" r="3" fill="#111" />
            <path d="M -40 4 Q -70 -15 -62 14 Z" fill="#fb923c" />
          </g>
        \`;
      }
    `;
    expect(detectComplexGraphicScene(libraryAnimalsJs)).toMatchObject({
      isComplexGraphic: true,
      kind: 'svg',
    });

    const domNsBuilderHtml = `<!DOCTYPE html><html><body><div id="mount"></div><script>
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      document.getElementById('mount').appendChild(svg);
    </script></body></html>`;
    expect(detectComplexGraphicScene(domNsBuilderHtml)).toMatchObject({
      isComplexGraphic: true,
      kind: 'svg',
    });
  });

  it('НЕ срабатывает на обычный HTML с 1–5 мелкими UI-иконками <svg>, простой кружок и паспортные таблицы (#227 Voice_RU_BRACE-704)', () => {
    const icon =
      '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M5 12h14"/><polyline points="12 5 19 12 12 19"/></svg>';
    const ordinaryLanding = `<!DOCTYPE html>
      <html>
      <body>
        <header><nav>${icon} ${icon} ${icon}</nav></header>
        <main>
          <h1>Тарифы сервиса</h1>
          <table><tr><td>Базовый ${icon}</td><td>990 ₽</td></tr></table>
          <button id="buy">Купить ${icon}</button>
        </main>
        <script>
          document.getElementById('buy').addEventListener('click', () => console.log('clicked'));
        </script>
      </body>
      </html>`;
    expect(detectComplexGraphicScene(ordinaryLanding, 'text/html')).toEqual({
      isComplexGraphic: false,
      kind: null,
      summary: '',
    });

    const simpleCircle =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="blue" /></svg>';
    expect(detectComplexGraphicScene(simpleCircle, 'image/svg+xml')).toEqual({
      isComplexGraphic: false,
      kind: null,
      summary: '',
    });

    const voicePassportMd = `# Паспорт голоса Voice_RU_BRACE-704

| Параметр | Значение |
| --- | --- |
| Тембр | Тёплый баритон, спокойная подача |
| Темп | 118 слов/мин, паузы 0.4 с |
| Примечание | Для закадрового рассказчика в сценах 1–5 |
`;
    expect(detectComplexGraphicScene(voicePassportMd)).toEqual({
      isComplexGraphic: false,
      kind: null,
      summary: '',
    });
  });
});

describe('unwrapMarkdownCodeIfNeeded и prepareWorkspaceRenderStand (#227)', () => {
  it('unwrapMarkdownCodeIfNeeded: оставляет чистый JS/HTML в .md как есть и снимает одиночную внешнюю ограду ```js', () => {
    const rawJsInMd = '/* lib_world */\nwindow.CF = {};';
    expect(unwrapMarkdownCodeIfNeeded(rawJsInMd, 'lib_world.md')).toBe(rawJsInMd);

    const fencedJsInMd = '```javascript\nconst HERO = { x: 960, y: 540 };\n```\n';
    expect(unwrapMarkdownCodeIfNeeded(fencedJsInMd, 'lib_hero.md')).toBe(
      'const HERO = { x: 960, y: 540 };',
    );

    const multiFenceDoc = '# Документ\n```js\na();\n```\nТекст между блоками\n```js\nb();\n```';
    expect(unwrapMarkdownCodeIfNeeded(multiFenceDoc, 'notes.md')).toBe(multiFenceDoc);
  });

  it('prepareWorkspaceRenderStand: инжектирует <script src="gsap.min.js"> и библиотеки из workspaceFiles в короткий html-стенд', () => {
    const wsFiles = {
      'AGENTS.md': '# Правила проекта',
      'lib_hero.md': '```js\nCF.reg("hero", function() { return "<g id=hero/>"; });\n```',
      'lib_world.md':
        '/* world */\nwindow.CF = { reg() {}, run() { gsap.to("#fx", { x: 10 }); } };',
      'library_animals.js': 'CF.reg("fox", function() { return "<g id=fox/>"; });',
    };

    const prepared = prepareWorkspaceRenderStand({
      baseHtml: "<div id='bg'></div><div id='fx'></div><script>CF.run('SCENE_1')</script>",
      workspaceFiles: ['lib_world.md', 'lib_hero.md', 'library_animals.js'],
      wsFiles,
    });

    expect(Object.keys(prepared.scripts)).toEqual([
      'lib_world.js',
      'lib_hero.js',
      'library_animals.js',
    ]);
    expect(prepared.scripts['lib_hero.js']).toBe(
      'CF.reg("hero", function() { return "<g id=hero/>"; });',
    );
    expect(prepared.loadedWorkspacePaths).toEqual([
      'lib_world.md',
      'lib_hero.md',
      'library_animals.js',
    ]);
    // Инжектировано строго ПЕРЕД первым inline <script> и ПОСЛЕ DOM-контейнеров #bg/#fx
    const bgIdx = prepared.html.indexOf("<div id='bg'>");
    const gsapIdx = prepared.html.indexOf('<script src="gsap.min.js"></script>');
    const worldIdx = prepared.html.indexOf('<script src="lib_world.js"></script>');
    const heroIdx = prepared.html.indexOf('<script src="lib_hero.js"></script>');
    const animalsIdx = prepared.html.indexOf('<script src="library_animals.js"></script>');
    const inlineIdx = prepared.html.indexOf("<script>CF.run('SCENE_1')</script>");
    expect(bgIdx).toBeGreaterThanOrEqual(0);
    expect(gsapIdx).toBeGreaterThan(bgIdx);
    expect(worldIdx).toBeGreaterThan(gsapIdx);
    expect(heroIdx).toBeGreaterThan(worldIdx);
    expect(animalsIdx).toBeGreaterThan(heroIdx);
    expect(inlineIdx).toBeGreaterThan(animalsIdx);
  });

  it('prepareWorkspaceRenderStand: автоподбирает .md и ../lib/*.js по ссылкам внутри стенда hero_check.md без .. в ключах scripts', () => {
    const wsFiles = {
      'checks/hero_check.md': `<!DOCTYPE html><html><body>
        <div id="stage"></div>
        <script src="gsap.min.js"></script>
        <script src="lib_world.js"></script>
        <script src="../lib/library_animals.js"></script>
        <script>
          const EXTRA = ["lib_hero.js?v=42"];
          CF.run();
        </script>
      </body></html>`,
      'lib/library_animals.js': 'window.ANIMALS = true;',
      'lib_hero.md': 'window.HERO = true;',
      'lib_world.md': 'window.CF = { run() {} };',
    };

    const standBody = unwrapMarkdownCodeIfNeeded(
      wsFiles['checks/hero_check.md'],
      'checks/hero_check.md',
    );
    const prepared = prepareWorkspaceRenderStand({
      baseHtml: standBody,
      wsFiles,
    });

    expect(prepared.scripts).toEqual({
      'lib/library_animals.js': 'window.ANIMALS = true;',
      'lib_hero.js': 'window.HERO = true;',
      'lib_world.js': 'window.CF = { run() {} };',
    });
    expect(Object.keys(prepared.scripts).every((k) => !k.includes('..'))).toBe(true);
  });

  it('распаковывает HTML-самораспаковщик WORLD_SRC.toString() из lib_world.md (#227) и сохраняет обычные HTML-стенды как html', () => {
    const innerWorldJs = [
      '/* lib_world.js — ядро CF (43 КБ) */',
      '(function () {',
      '  const BRACE_STR = "literal } inside string and /* } */";',
      '  window.CF = window.CF || {};',
      '  CF.reg = function (name, fn) { CF[name] = fn; };',
      '  CF.run = function (scene) { return gsap.timeline({ data: BRACE_STR }); };',
      '})();',
    ].join('\n');

    const htmlSelfUnpackerLibWorldMd = `<!doctype html>
<html lang="ru">
<head><meta charset="utf-8"><title>lib_world.js</title></head>
<body>
<button id="dl">Скачать lib_world.js</button>
<script>
function WORLD_SRC() {
${innerWorldJs}
}

var SRC = WORLD_SRC.toString();
var CODE = SRC.slice(SRC.indexOf("{") + 1, SRC.lastIndexOf("}")).trim() + "\\n";
var a = document.createElement("a");
a.download = "lib_world.js";
</script>
</body>
</html>`;

    expect(extractHtmlWrappedJsSource(htmlSelfUnpackerLibWorldMd)).toBe(innerWorldJs);
    expect(unwrapMarkdownCodeIfNeeded(htmlSelfUnpackerLibWorldMd, 'lib_world.md')).toBe(
      innerWorldJs,
    );
    expect(classifyWorkspaceAsset(htmlSelfUnpackerLibWorldMd, 'lib_world.md')).toBe('js');

    const heroCheckHtml = `<!doctype html><html><body><div id="bg"></div><script src="gsap.min.js"></script><script src="lib_world.js"></script><script>CF.run("HERO")</script></body></html>`;
    expect(extractHtmlWrappedJsSource(heroCheckHtml)).toBeNull();
    expect(classifyWorkspaceAsset(heroCheckHtml, 'hero_check.md')).toBe('html');

    const wsFiles = {
      'hero_check.md': heroCheckHtml,
      'lib_hero.md': 'CF.reg("hero", function () { return "<g id=hero/>"; });',
      'lib_world.md': htmlSelfUnpackerLibWorldMd,
    };

    // 1) Режим workspacePath: "hero_check.md" — lib_world.md подхватывается как чистый JS без <!doctype html>
    const fromStand = prepareWorkspaceRenderStand({
      baseHtml: unwrapMarkdownCodeIfNeeded(wsFiles['hero_check.md'], 'hero_check.md'),
      wsFiles,
    });
    expect(fromStand.scripts['lib_world.js']).toBe(innerWorldJs);
    expect(fromStand.scripts['lib_world.js']).not.toContain('<!doctype');

    // 2) Режим workspaceFiles: ["lib_world.md", "lib_hero.md"] + короткий html
    const fromWorkspaceFiles = prepareWorkspaceRenderStand({
      baseHtml: '<div id="bg"></div><script>CF.run("TEST")</script>',
      workspaceFiles: ['lib_world.md', 'lib_hero.md'],
      wsFiles,
    });
    expect(fromWorkspaceFiles.scripts['lib_world.js']).toBe(innerWorldJs);
    expect(fromWorkspaceFiles.scripts['lib_world.js']).not.toContain('<!doctype');
    expect(fromWorkspaceFiles.html).toContain('<script src="gsap.min.js"></script>');
    expect(fromWorkspaceFiles.html).toContain('<script src="lib_world.js"></script>');

    // 3) Защита от передачи настоящего HTML-стенда в workspaceFiles вместо workspacePath
    expect(() =>
      prepareWorkspaceRenderStand({
        baseHtml: '<div id="bg"></div>',
        workspaceFiles: ['hero_check.md'],
        wsFiles,
      }),
    ).toThrow(/HTML-страницей.*workspacePath/);
  });

  it('поддерживает 36+ библиотек проекта (~850 КБ суммарно) в рамках лимитов MAX_VIRTUAL_SCRIPTS=64 и MAX_WORKSPACE_FILES_REQUEST=50', () => {
    expect(MAX_VIRTUAL_SCRIPTS).toBe(64);
    expect(MAX_WORKSPACE_FILES_REQUEST).toBe(50);

    const wsFiles: Record<string, string> = {};
    const names: string[] = [];
    const pad = 'x'.repeat(24_000); // 36 * ~24 KB ≈ 864 KB
    for (let i = 1; i <= 36; i += 1) {
      const name = i <= 10 ? `lib_part_${i}.md` : `library_mod_${i}.js`;
      wsFiles[name] = `window.MOD_${i} = "${pad}";`;
      names.push(name);
    }

    const prepared = prepareWorkspaceRenderStand({
      baseHtml: '<div id="stage"></div><script>window.READY = true;</script>',
      workspaceFiles: names,
      wsFiles,
    });

    expect(Object.keys(prepared.scripts)).toHaveLength(36);
    const totalChars = Object.values(prepared.scripts).reduce((sum, s) => sum + s.length, 0);
    expect(totalChars).toBeGreaterThan(850_000);
  });
});
