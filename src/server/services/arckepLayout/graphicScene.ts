import ts from 'typescript';

/**
 * arckep: распознавание сложных SVG / Canvas / анимированных сцен и сборка проверочного стенда
 * для многофайловых графических проектов (`arckep-workspace`, кейс #227).
 */

export type ComplexGraphicKind = 'animation' | 'canvas' | 'svg';

export interface ComplexGraphicDetection {
  isComplexGraphic: boolean;
  kind: ComplexGraphicKind | null;
  summary: string;
}

const SVG_PRIMITIVE_RE = /<(?:path|circle|rect|ellipse|polygon|polyline|line|text|g)(?=[\s/>])/gi;
const SVG_PATH_D_ATTR_RE = /\bd\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const JS_SVG_PATH_DATA_RE =
  /\bd\s*[:=]\s*['"`]\s*[Mm]\s*-?\d[\d\s,eE.+-]*[CcLlHhVvQqSsTtAaZz][\s\S]{10,}?['"`]/g;

const CANVAS_TAG_RE = /<canvas(?=[\s/>])|createElement\s*\(\s*['"]canvas['"]\s*\)/i;
const CANVAS_DRAW_RE =
  /\.getContext\s*\(|\bTHREE\.|\bPIXI\.|\bKonva\b|\bfabric\.|\b(?:new\s+)?Chart\s*\(|\bnew\s+p5\b|\bp5\.|\brequestAnimationFrame\s*\(/;

const GSAP_OR_CF_CODE_RE =
  /\bgsap\s*\.\s*(?:to|from|fromTo|set|timeline|ticker|registerPlugin|context|effects|utils|matchMedia|globalTimeline)\b|\b(?:TweenMax|TimelineMax|TweenLite|TimelineLite)\s*\.\s*\w+|\bCF\s*\.\s*(?:run|reg|tl)\b/;

const DIRECT_CODE_OR_MARKUP_START_RE =
  /^(?:\/\*|\/\/|\(function\b|\(\s*\(\s*\)\s*=>|'use strict'|"use strict"|var\s+|let\s+|const\s+|function\s+|class\s+|export\s+|import\s+|window\b|globalThis\b|self\.|document\.|gsap\.|CF\.|[a-z_$][\w$]*(?:\.[\w$]+)*\s*=|<!doctype\b|<html\b|<\?xml\b|<svg\b|<style\b|<div\b|<canvas\b|<script\b|:root\b|@charset\b|@import\b)/i;

const unwrapSingleFence = (raw: string): { body: string; info: string; unwrapped: boolean } => {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  const openMatch = /^(`{3,}|~{3,})([\w+-]*)[ \t]*\r?\n([\s\S]*)$/.exec(trimmed);
  if (!openMatch) return { body: raw, info: '', unwrapped: false };

  const fence = openMatch[1];
  const info = (openMatch[2] ?? '').toLowerCase();
  const rest = openMatch[3];
  const closeRe = new RegExp(`\\r?\\n${fence[0]}{${fence.length},}[ \\t]*$`);
  const closeMatch = closeRe.exec(rest);
  if (!closeMatch) return { body: raw, info: '', unwrapped: false };

  const inner = rest.slice(0, closeMatch.index);
  // Do not unwrap multi-section Markdown documents that close and reopen fences mid-file
  const internalFenceRe = new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*`, 'm');
  if (internalFenceRe.test(inner)) {
    return { body: raw, info: '', unwrapped: false };
  }

  return { body: inner.trim(), info, unwrapped: true };
};

const findNamedFunctionInAst = (
  root: ts.Node,
  ident: string,
): ts.FunctionDeclaration | undefined => {
  let found: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === ident && node.body) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
};

/**
 * Распаковывает HTML-обёртку самоскачивания `.js` (реальный паттерн `lib_world.md` в #227):
 * `<!doctype html>...<script>function WORLD_SRC() { ... } var SRC = WORLD_SRC.toString(); var CODE = SRC.slice(...);</script>`
 * → возвращает чистое JS-тело функции `WORLD_SRC()`. На обычных HTML-стендах (`hero_check.md`, `ui_check.md`) возвращает `null`.
 */
export const extractHtmlWrappedJsSource = (raw: string): string | null => {
  if (
    !raw ||
    typeof raw !== 'string' ||
    !/<script\b/i.test(raw) ||
    !/\.toString\s*\(\s*\)/.test(raw) ||
    !/\.slice\s*\(/.test(raw)
  ) {
    return null;
  }

  for (const scriptMatch of raw.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const scriptBody = scriptMatch[1] ?? '';
    if (!scriptBody.includes('.toString') || !scriptBody.includes('.slice')) continue;

    for (const fnMatch of scriptBody.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(\s*\)\s*\{/g)) {
      const ident = fnMatch[1];
      const fnStart = fnMatch.index ?? 0;
      const openBraceIdx = fnStart + fnMatch[0].length - 1;
      const tailFromFn = scriptBody.slice(openBraceIdx + 1);

      const escapedIdent = ident.replaceAll('$', '\\$');
      const toStringRe = new RegExp(`\\b${escapedIdent}\\s*\\.\\s*toString\\s*\\(\\s*\\)`);
      const toStringRel = toStringRe.exec(tailFromFn);
      if (!toStringRel || toStringRel.index === undefined) continue;

      const afterToString = tailFromFn.slice(toStringRel.index + toStringRel[0].length);
      if (!/\.slice\s*\(/.test(afterToString)) continue;

      const toStringAbsIdx = openBraceIdx + 1 + toStringRel.index;

      // Primary compiler-exact extraction via TypeScript AST
      const sf = ts.createSourceFile(
        'html-wrapped-lib.js',
        scriptBody,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      );
      const fnDecl = findNamedFunctionInAst(sf, ident);
      if (fnDecl?.body) {
        const bodyStart = fnDecl.body.getStart(sf);
        const bodyEnd = fnDecl.body.getEnd();
        if (bodyEnd > bodyStart + 1 && bodyEnd <= toStringAbsIdx) {
          const extracted = scriptBody.slice(bodyStart + 1, bodyEnd - 1).trim();
          if (extracted) return extracted;
        }
      }

      // Fallback extraction matching `SRC.slice(SRC.indexOf("{") + 1, SRC.lastIndexOf("}"))`
      const beforeToString = scriptBody.slice(openBraceIdx + 1, toStringAbsIdx);
      const lastCloseBrace = beforeToString.lastIndexOf('}');
      if (lastCloseBrace > 0) {
        const extracted = beforeToString.slice(0, lastCloseBrace).trim();
        if (extracted) return extracted;
      }
    }
  }

  return null;
};

/**
 * Для файлов проекта `.md` / `.html`-обёрток библиотек (как `lib_world.md` или `hero_check.md` в #227):
 * - если файл является HTML-самораспаковщиком JS (`function <IDENT>() { ... } ... <IDENT>.toString().slice(...)`) — извлекает чистый JS;
 * - если `.md`-файл начинается напрямую с JS/CSS/HTML/SVG — возвращает как есть;
 * - если весь `.md`-файл обёрнут в один блок ```js ... ``` / ```html ... ``` — аккуратно снимает внешнюю ограду.
 */
export const unwrapMarkdownCodeIfNeeded = (raw: string, path: string): string => {
  if (!raw || typeof raw !== 'string') return '';
  const trimmedPath = (path ?? '').trim();
  if (!/\.(?:md|markdown|html|htm)$/i.test(trimmedPath)) return raw;

  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return raw;

  const unwrapped = unwrapSingleFence(raw);
  const candidate = unwrapped.unwrapped ? unwrapped.body : raw;

  const htmlWrappedJs = extractHtmlWrappedJsSource(candidate);
  if (htmlWrappedJs !== null) return htmlWrappedJs;

  if (!/\.(?:md|markdown)$/i.test(trimmedPath)) return raw;
  if (DIRECT_CODE_OR_MARKUP_START_RE.test(trimmed)) return raw;

  return unwrapped.unwrapped ? unwrapped.body : raw;
};

const stripXmlAndCommentsPrefix = (raw: string): string =>
  raw
    .replace(/^\uFEFF/, '')
    .trimStart()
    .replace(/^(?:<\?xml[\s\S]*?\?>\s*|<!doctype\s+svg[^>]*>\s*|<!--[\s\S]*?-->\s*)+/i, '');

export const isStandaloneSvgMarkup = (content: string): boolean => {
  if (!content || typeof content !== 'string') return false;
  if (/<(?:!doctype\s+html|html)\b/i.test(content)) return false;
  const stripped = stripXmlAndCommentsPrefix(content);
  return /^<svg\b/i.test(stripped);
};

const countSvgPrimitives = (source: string): number => {
  let count = 0;
  for (const _ of source.matchAll(SVG_PRIMITIVE_RE)) {
    count += 1;
  }
  return count;
};

const sumSvgPathDLength = (source: string): number => {
  let total = 0;
  for (const match of source.matchAll(SVG_PATH_D_ATTR_RE)) {
    const val = (match[1] ?? match[2] ?? '').trim();
    total += val.length;
  }
  return total;
};

const sumJsSvgPathDataLength = (source: string): number => {
  let total = 0;
  for (const match of source.matchAll(JS_SVG_PATH_DATA_RE)) {
    total += match[0].length;
  }
  return total;
};

/** Находит верхнеуровневые блоки `<svg>...</svg>` в HTML-документе (с учётом вложенных `<svg>`). */
const extractTopLevelSvgBlocks = (html: string): string[] => {
  const blocks: string[] = [];
  const tagRe = /<(\/?)svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  let depth = 0;
  let startIdx = -1;

  for (const match of html.matchAll(tagRe)) {
    const full = match[0];
    const isClose = match[1] === '/';
    const isSelfClosing = !isClose && /\/\s*>$/.test(full);
    const idx = match.index ?? 0;

    if (!isClose && !isSelfClosing) {
      if (depth === 0) startIdx = idx;
      depth += 1;
    } else if (isSelfClosing) {
      if (depth === 0) blocks.push(full);
    } else if (isClose && depth > 0) {
      depth -= 1;
      if (depth === 0 && startIdx >= 0) {
        blocks.push(html.slice(startIdx, idx + full.length));
        startIdx = -1;
      }
    }
  }

  if (depth > 0 && startIdx >= 0) {
    blocks.push(html.slice(startIdx));
  }

  return blocks;
};

const extractInlineScripts = (html: string): string => {
  const parts: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    if (match[1]?.trim()) parts.push(match[1]);
  }
  return parts.join('\n');
};

/**
 * Точная эвристика определения сложных SVG/Canvas/анимированных сцен без ложных срабатываний
 * на обычные веб-страницы с 1–5 мелкими UI-иконками `<svg viewBox="0 0 24 24">` и текстовые таблицы.
 */
export const detectComplexGraphicScene = (
  content: string,
  type?: string,
): ComplexGraphicDetection => {
  if (!content || typeof content !== 'string') {
    return { isComplexGraphic: false, kind: null, summary: '' };
  }

  const normalizedType = (type ?? '').trim().toLowerCase();
  const fenceUnwrapped = unwrapSingleFence(content);
  const fenceBody = fenceUnwrapped.unwrapped ? fenceUnwrapped.body : content;
  const htmlUnpackedJs =
    normalizedType === 'text/html' ? null : extractHtmlWrappedJsSource(fenceBody);
  const inspected = htmlUnpackedJs ?? fenceBody;
  const trimmed = inspected.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { isComplexGraphic: false, kind: null, summary: '' };
  }

  const isSvgDoc =
    normalizedType === 'image/svg+xml' ||
    normalizedType === 'svg' ||
    isStandaloneSvgMarkup(inspected);

  // 1) Чистый SVG-артефакт / корневой <svg>
  if (isSvgDoc) {
    const scripts = extractInlineScripts(inspected);
    const primitives = countSvgPrimitives(inspected);
    const pathDLen = sumSvgPathDLength(inspected);
    const hasSvgAnimation =
      GSAP_OR_CF_CODE_RE.test(scripts) ||
      /\brequestAnimationFrame\s*\(/.test(scripts) ||
      /<animate(?:Transform|Motion)?\b/i.test(inspected);

    if (hasSvgAnimation && (primitives >= 3 || pathDLen >= 120 || scripts.length > 0)) {
      return {
        isComplexGraphic: true,
        kind: 'animation',
        summary: `анимированная SVG-сцена (${primitives} примитивов)`,
      };
    }
    if (primitives >= 6 || pathDLen >= 300) {
      return {
        isComplexGraphic: true,
        kind: 'svg',
        summary:
          primitives >= 6
            ? `SVG-сцена (${primitives} примитивов)`
            : `SVG-сцена (контур d=${pathDLen} симв.)`,
      };
    }
    return { isComplexGraphic: false, kind: null, summary: '' };
  }

  // 2) Canvas 2D / WebGL сцена
  if (CANVAS_TAG_RE.test(inspected) && CANVAS_DRAW_RE.test(inspected)) {
    return {
      isComplexGraphic: true,
      kind: 'canvas',
      summary: 'Canvas/WebGL графика',
    };
  }

  // 3) HTML-документ vs JS-модуль графической сцены
  const isHtmlDoc =
    normalizedType === 'text/html' ||
    /^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype|html|head|body|style|div|main|section|article|header|footer|nav|table|p|h[1-6]|script|link|meta)\b/i.test(
      trimmed,
    );

  if (isHtmlDoc) {
    const svgBlocks = extractTopLevelSvgBlocks(inspected);
    let maxPrimitivesInSingleSvg = 0;
    for (const block of svgBlocks) {
      const count = countSvgPrimitives(block);
      if (count > maxPrimitivesInSingleSvg) maxPrimitivesInSingleSvg = count;
    }

    const scripts = extractInlineScripts(inspected);
    const hasGsapOrCf = GSAP_OR_CF_CODE_RE.test(scripts);
    const hasCreateElementNsSvg = /createElementNS\s*\([\s\S]{0,120}?svg/i.test(scripts);
    const scriptSvgPrimitives = countSvgPrimitives(scripts);
    const scriptPathLen = sumSvgPathDLength(scripts) + sumJsSvgPathDataLength(scripts);
    const hasRafOverGraphics =
      /\brequestAnimationFrame\s*\(/.test(scripts) &&
      (maxPrimitivesInSingleSvg >= 6 ||
        hasCreateElementNsSvg ||
        scriptSvgPrimitives >= 3 ||
        /\b(?:getBBox|SVGElement|createSVGPoint|viewBox)\b/.test(scripts));
    const hasSmilComplexSvg =
      maxPrimitivesInSingleSvg >= 6 && /<animate(?:Transform|Motion)?\b/i.test(inspected);

    if (hasGsapOrCf || hasRafOverGraphics || hasSmilComplexSvg) {
      return {
        isComplexGraphic: true,
        kind: 'animation',
        summary: 'анимированная SVG/JS-сцена',
      };
    }

    if (maxPrimitivesInSingleSvg >= 10) {
      return {
        isComplexGraphic: true,
        kind: 'svg',
        summary: `встроенная SVG-сцена (${maxPrimitivesInSingleSvg} примитивов)`,
      };
    }

    if (hasCreateElementNsSvg || scriptSvgPrimitives >= 6 || scriptPathLen >= 300) {
      return {
        isComplexGraphic: true,
        kind: 'svg',
        summary: 'программная генерация SVG-сцены',
      };
    }

    return { isComplexGraphic: false, kind: null, summary: '' };
  }

  // JS-модуль или код из .md-библиотеки (lib_world.md, lib_hero.md, library_animals.js, builder_map.js)
  const hasGsapOrCf = GSAP_OR_CF_CODE_RE.test(inspected);
  const hasCreateElementNsSvg = /createElementNS\s*\([\s\S]{0,120}?svg/i.test(inspected);
  const jsSvgPrimitives = countSvgPrimitives(inspected);
  const jsPathLen = sumSvgPathDLength(inspected) + sumJsSvgPathDataLength(inspected);
  const hasRafOverSvg =
    /\brequestAnimationFrame\s*\(/.test(inspected) &&
    (hasCreateElementNsSvg ||
      jsSvgPrimitives >= 2 ||
      /\b(?:getBBox|SVGElement|viewBox)\b/.test(inspected));

  if (hasGsapOrCf || hasRafOverSvg) {
    return {
      isComplexGraphic: true,
      kind: 'animation',
      summary: 'модуль анимации/графики сцены',
    };
  }

  if (hasCreateElementNsSvg || jsSvgPrimitives >= 6 || jsPathLen >= 300) {
    return {
      isComplexGraphic: true,
      kind: 'svg',
      summary:
        jsSvgPrimitives >= 6
          ? `модуль SVG-графики (${jsSvgPrimitives} примитивов)`
          : 'модуль генерации SVG-графики',
    };
  }

  return { isComplexGraphic: false, kind: null, summary: '' };
};

// ---- Сборка проверочного стенда для многофайловых проектов arckep-workspace (#227) ----

export type WorkspaceAssetKind = 'css' | 'html' | 'js' | 'prose' | 'svg';

export const classifyWorkspaceAsset = (rawContent: string, path: string): WorkspaceAssetKind => {
  const lowerPath = path.trim().toLowerCase();
  if (lowerPath.endsWith('.css')) return 'css';
  if (lowerPath.endsWith('.js') || lowerPath.endsWith('.mjs') || lowerPath.endsWith('.cjs')) {
    return 'js';
  }
  if (lowerPath.endsWith('.svg')) return 'svg';

  const fence = unwrapSingleFence(rawContent);
  const candidate = fence.unwrapped ? fence.body : rawContent;
  if (extractHtmlWrappedJsSource(candidate) !== null) {
    return 'js';
  }

  if (lowerPath.endsWith('.html') || lowerPath.endsWith('.htm')) return 'html';

  if (fence.unwrapped) {
    if (fence.info === 'css') return 'css';
    if (['html', 'htm'].includes(fence.info)) return 'html';
    if (['svg', 'xml'].includes(fence.info) && isStandaloneSvgMarkup(fence.body)) return 'svg';
    if (['js', 'javascript', 'mjs', 'cjs', 'ts'].includes(fence.info)) return 'js';
  }

  const body = candidate.replace(/^\uFEFF/, '').trim();
  if (isStandaloneSvgMarkup(body)) return 'svg';
  if (
    /^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html|head|body|div|style|script)\b/i.test(body)
  ) {
    return 'html';
  }
  if (
    /^(?:\/\*|\/\/|\(function\b|\(\s*\(\s*\)\s*=>|'use strict'|"use strict"|var\s+|let\s+|const\s+|function\s+|class\s+|export\s+|import\s+|window\b|globalThis\b|self\.|document\.|gsap\.|CF\.|[A-Za-z_$][\w$]*(?:\.[\w$]+)*\s*=)/.test(
      body,
    )
  ) {
    return 'js';
  }
  if (/^(?::root\b|@charset\b|@import\b|@keyframes\b|body\s*\{|\*\s*\{)/.test(body)) {
    return 'css';
  }
  return 'prose';
};

const normalizeSlashPath = (raw: string): string =>
  raw.trim().replaceAll('\\', '/').split(/[?#]/)[0].replace(/^\/+/, '');

const stripRelativeTraversal = (cleanPath: string): string =>
  cleanPath.replace(/^(?:\.\.?\/)+/, '');

const basenameOf = (cleanPath: string): string => {
  const idx = cleanPath.lastIndexOf('/');
  return idx >= 0 ? cleanPath.slice(idx + 1) : cleanPath;
};

const stemWithExt = (p: string, newExt: string): string => p.replace(/\.[^./]+$/, '') + newExt;

/**
 * Ищет файл проекта по ссылке из стенда или аргумента `workspacePath` / `workspaceFiles`:
 * поддерживает точный путь, сопоставление `lib_world.js` <-> `lib_world.md`, и поиск по basename (`../lib/library_animals.js`).
 */
export const findWorkspaceFileEntry = (
  wsFiles: Record<string, string>,
  requestedRef: string,
): { content: string; kind: WorkspaceAssetKind; path: string } | undefined => {
  const cleanRef = normalizeSlashPath(requestedRef);
  if (!cleanRef) return undefined;

  const entries = Object.entries(wsFiles);
  if (entries.length === 0) return undefined;

  const strippedRef = stripRelativeTraversal(cleanRef);
  const lowerClean = cleanRef.toLowerCase();
  const lowerStripped = strippedRef.toLowerCase();
  const baseLower = basenameOf(strippedRef).toLowerCase();

  const altStems = new Set<string>([lowerClean, lowerStripped]);
  const altBaseStems = new Set<string>([baseLower]);

  if (lowerStripped.endsWith('.js')) {
    altStems.add(stemWithExt(lowerClean, '.md'));
    altStems.add(stemWithExt(lowerStripped, '.md'));
    altBaseStems.add(stemWithExt(baseLower, '.md'));
  } else if (lowerStripped.endsWith('.md')) {
    altStems.add(stemWithExt(lowerClean, '.js'));
    altStems.add(stemWithExt(lowerStripped, '.js'));
    altBaseStems.add(stemWithExt(baseLower, '.js'));
  }

  // 1. Exact path match
  for (const [wsPath, raw] of entries) {
    const norm = normalizeSlashPath(wsPath).toLowerCase();
    if (norm === lowerClean || norm === lowerStripped) {
      return {
        content: unwrapMarkdownCodeIfNeeded(raw, wsPath),
        kind: classifyWorkspaceAsset(raw, wsPath),
        path: wsPath,
      };
    }
  }

  // 2. Same relative path with .js <-> .md swap
  for (const [wsPath, raw] of entries) {
    const norm = normalizeSlashPath(wsPath).toLowerCase();
    if (altStems.has(norm)) {
      return {
        content: unwrapMarkdownCodeIfNeeded(raw, wsPath),
        kind: classifyWorkspaceAsset(raw, wsPath),
        path: wsPath,
      };
    }
  }

  // 3. Exact basename match, then basename .js <-> .md swap
  for (const [wsPath, raw] of entries) {
    const base = basenameOf(normalizeSlashPath(wsPath)).toLowerCase();
    if (base === baseLower) {
      return {
        content: unwrapMarkdownCodeIfNeeded(raw, wsPath),
        kind: classifyWorkspaceAsset(raw, wsPath),
        path: wsPath,
      };
    }
  }
  for (const [wsPath, raw] of entries) {
    const base = basenameOf(normalizeSlashPath(wsPath)).toLowerCase();
    if (altBaseStems.has(base)) {
      return {
        content: unwrapMarkdownCodeIfNeeded(raw, wsPath),
        kind: classifyWorkspaceAsset(raw, wsPath),
        path: wsPath,
      };
    }
  }

  return undefined;
};

const extractLocalAssetRefsFromHtml = (html: string): string[] => {
  const refs: string[] = [];
  const addRef = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (
      !trimmed ||
      /^(?:https?:|\/\/|data:|blob:|javascript:|mailto:|#)/i.test(trimmed) ||
      trimmed.startsWith('/chat/f/')
    ) {
      return;
    }
    const clean = trimmed.split(/[?#]/)[0].trim();
    if (!clean) return;
    if (!refs.includes(clean)) refs.push(clean);
  };

  for (const match of html.matchAll(/<script\b[^>]+?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    addRef(match[1] ?? match[2]);
  }
  for (const match of html.matchAll(
    /<link\b[^>]+?\bhref\s*=\s*(?:"([^"]+\.css(?:\?[^"]*)?)"|'([^']+\.css(?:\?[^']*)?)')/gi,
  )) {
    addRef(match[1] ?? match[2]);
  }

  const inlineScripts = extractInlineScripts(html);
  for (const match of inlineScripts.matchAll(
    /["']([\w./-]+\.(?:js|mjs|css|md)(?:\?[^"'\s]*)?)["']/g,
  )) {
    addRef(match[1]);
  }

  return refs;
};

const htmlReferencesAssetKey = (html: string, key: string, originalPath: string): boolean => {
  const baseKey = basenameOf(key);
  const baseOrig = basenameOf(normalizeSlashPath(originalPath));
  const candidates = new Set([key, baseKey, normalizeSlashPath(originalPath), baseOrig]);
  for (const candidate of candidates) {
    if (!candidate) continue;
    const escaped = candidate.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`["'/=]${escaped}(?:[?#"']|$)`, 'i');
    if (re.test(html)) return true;
  }
  return false;
};

const escapeHtmlAttr = (val: string): string =>
  val
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

const injectTagsIntoStandHtml = (
  html: string,
  cssHrefs: string[],
  scriptSrcs: string[],
): string => {
  if (cssHrefs.length === 0 && scriptSrcs.length === 0) return html;

  let next = html;

  // If standalone <svg> needs external <script src="..."> or <link>, wrap in minimal zero-margin HTML shell
  if (isStandaloneSvgMarkup(next)) {
    next = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;}</style></head><body>${stripXmlAndCommentsPrefix(next)}</body></html>`;
  }

  if (cssHrefs.length > 0) {
    const linkBlock = cssHrefs
      .map((href) => `<link rel="stylesheet" href="${escapeHtmlAttr(href)}">`)
      .join('\n');
    const headClose = /<\/head\s*>/i.exec(next);
    if (headClose && headClose.index !== undefined) {
      next = `${next.slice(0, headClose.index)}${linkBlock}\n${next.slice(headClose.index)}`;
    } else {
      next = `${linkBlock}\n${next}`;
    }
  }

  if (scriptSrcs.length > 0) {
    const scriptBlock = scriptSrcs
      .map((src) => `<script src="${escapeHtmlAttr(src)}"></script>`)
      .join('\n');
    const firstScript = /<script\b/i.exec(next);
    if (firstScript && firstScript.index !== undefined) {
      next = `${next.slice(0, firstScript.index)}${scriptBlock}\n${next.slice(firstScript.index)}`;
    } else {
      const bodyClose = /<\/body\s*>/i.exec(next);
      if (bodyClose && bodyClose.index !== undefined) {
        next = `${next.slice(0, bodyClose.index)}${scriptBlock}\n${next.slice(bodyClose.index)}`;
      } else {
        next = `${next}\n${scriptBlock}`;
      }
    }
  }

  return next;
};

export interface PreparedWorkspaceStand {
  html: string;
  loadedWorkspacePaths: string[];
  scripts: Record<string, string>;
}

export const MAX_VIRTUAL_SCRIPTS = 64;
export const MAX_RENDER_SCRIPTS_COUNT = MAX_VIRTUAL_SCRIPTS;
export const MAX_WORKSPACE_FILES_REQUEST = 50;

/**
 * Собирает `html` + `scripts` для `POST /api/chat/layout-render`:
 * 1) Автоматически находит в `wsFiles` локальные `<script src="...">` / `LIBS = [...]` (с сопоставлением `.js` <-> `.md`).
 * 2) Подключает явно запрошенные `workspaceFiles` (разворачивая `.md`-ограду в `.js`/`.css` и инжектируя `<script src="...">`
 *    перед первым inline `<script>`, если в коротком `html`-стенде теги `<script src>` не прописаны).
 * 3) Если в стенде или библиотеках используется `gsap.` / `CF.`, а `gsap` ещё не подключён — автоматически добавляет `<script src="gsap.min.js"></script>`.
 */
export const prepareWorkspaceRenderStand = (params: {
  baseHtml: string;
  workspaceFiles?: string[];
  wsFiles: Record<string, string>;
}): PreparedWorkspaceStand => {
  const { wsFiles } = params;
  let html = params.baseHtml;
  const scripts: Record<string, string> = {};
  const loadedWorkspacePaths: string[] = [];
  const usedSourcePaths = new Set<string>();

  const recordLoaded = (wsPath: string) => {
    const key = wsPath.toLowerCase();
    if (!usedSourcePaths.has(key)) {
      usedSourcePaths.add(key);
      loadedWorkspacePaths.push(wsPath);
    }
  };

  // 1. Auto-discover scripts/styles already referenced inside baseHtml (e.g. hero_check.md)
  const existingRefs = extractLocalAssetRefsFromHtml(html);
  for (const rawRef of existingRefs) {
    if (Object.keys(scripts).length >= MAX_RENDER_SCRIPTS_COUNT) break;
    const matched = findWorkspaceFileEntry(wsFiles, rawRef);
    if (!matched) continue;
    if (matched.kind !== 'js' && matched.kind !== 'css') continue;

    const scriptKey = stripRelativeTraversal(normalizeSlashPath(rawRef));
    if (!scriptKey || scriptKey.includes('..')) continue;
    if (!(scriptKey in scripts)) {
      scripts[scriptKey] = matched.content;
      recordLoaded(matched.path);
    }
  }

  // 2. Process explicit workspaceFiles in exact caller-specified order
  const cssToInject: string[] = [];
  const jsToInject: string[] = [];
  const requestedFiles = (params.workspaceFiles ?? []).slice(0, MAX_WORKSPACE_FILES_REQUEST);

  for (const reqPath of requestedFiles) {
    if (Object.keys(scripts).length >= MAX_VIRTUAL_SCRIPTS) break;
    const matched = findWorkspaceFileEntry(wsFiles, reqPath);
    if (!matched) {
      throw new Error(`файл помощника «${reqPath}» не найден в воркспейсе`);
    }
    if (matched.kind === 'html') {
      throw new Error(
        `файл помощника «${reqPath}» является HTML-страницей, а не JS/CSS-библиотекой — для рендера HTML-стенда передай его в workspacePath, а в workspaceFiles указывай только JS/CSS-модули`,
      );
    }
    if (matched.kind === 'prose') {
      throw new Error(
        `файл помощника «${reqPath}» является текстовым Markdown-документом, а не JS/CSS-модулем`,
      );
    }

    const cleanOrig = stripRelativeTraversal(normalizeSlashPath(matched.path));
    const baseOrig = basenameOf(cleanOrig);
    const isCss = matched.kind === 'css' || cleanOrig.toLowerCase().endsWith('.css');

    let virtualKey: string;
    if (html.includes(cleanOrig)) {
      virtualKey = cleanOrig;
    } else if (html.includes(baseOrig)) {
      virtualKey = baseOrig;
    } else if (cleanOrig.toLowerCase().endsWith('.md')) {
      virtualKey = stemWithExt(baseOrig, isCss ? '.css' : '.js');
    } else {
      virtualKey = baseOrig || cleanOrig;
    }

    if (!(virtualKey in scripts)) {
      scripts[virtualKey] = matched.content;
    }
    recordLoaded(matched.path);

    if (!htmlReferencesAssetKey(html, virtualKey, matched.path)) {
      if (isCss) {
        if (!cssToInject.includes(virtualKey)) cssToInject.push(virtualKey);
      } else if (!jsToInject.includes(virtualKey)) {
        jsToInject.push(virtualKey);
      }
    }
  }

  // 3. Auto-inject <script src="gsap.min.js"> if GSAP / CF timeline is used in stand or scripts and not yet referenced
  const combinedJs = [html, ...Object.values(scripts)].join('\n');
  const needsGsap = GSAP_OR_CF_CODE_RE.test(combinedJs);
  const alreadyHasGsap =
    /gsap(?:\.min)?\.js/i.test(html) ||
    Object.keys(scripts).some((k) => /gsap(?:\.min)?\.js$/i.test(k));

  if (
    needsGsap &&
    !alreadyHasGsap &&
    (jsToInject.length > 0 || !/<script\b[^>]+?\bsrc=/i.test(html))
  ) {
    jsToInject.unshift('gsap.min.js');
  }

  html = injectTagsIntoStandHtml(html, cssToInject, jsToInject);

  return {
    html,
    loadedWorkspacePaths,
    scripts,
  };
};
