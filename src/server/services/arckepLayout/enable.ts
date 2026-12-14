import { ArckepLayoutIdentifier } from '@lobechat/builtin-tool-arckep-layout';

import { isPdfMime } from '../aiAgent/pdfPrepare';
import { hasVisualArtifact } from './artifacts';

/**
 * arckep (19.10.2026): когда в ход включается инструмент `arckep-layout` (сверка с макетом, визуальный рендер
 * HTML/SVG/Canvas-сцен и правки артефакта кусками): в теме есть PDF (макет), визуальный артефакт (`text/html` или
 * `image/svg+xml`), прежние вызовы `arckep-layout`, либо в проекте `arckep-workspace` лежат графические/веб-файлы.
 * Выключатель: `ARCKEP_LAYOUT_CHECK=0`.
 */
export const isLayoutCheckEnabled = () => process.env.ARCKEP_LAYOUT_CHECK !== '0';

const GRAPHICAL_WORKSPACE_EXT_RE = /\.(?:svg|html|htm|canvas|js|mjs|jsx|tsx)$/i;
const GRAPHICAL_WORKSPACE_MD_NAME_RE =
  /(?:^(?:lib|library|builder)_[\w.-]+|_check)\.(?:md|markdown)$/i;

export const isGraphicalWorkspaceFilePath = (rawPath: string): boolean => {
  if (!rawPath || typeof rawPath !== 'string') return false;
  const clean = rawPath.trim().replaceAll('\\', '/');
  if (!clean) return false;
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  if (!base) return false;
  return GRAPHICAL_WORKSPACE_EXT_RE.test(base) || GRAPHICAL_WORKSPACE_MD_NAME_RE.test(base);
};

export const hasGraphicalWorkspaceFiles = (paths: ReadonlyArray<string>): boolean =>
  paths.some((path) => isGraphicalWorkspaceFilePath(path));

export const hasGraphicalWorkspaceFilesInIndexBlock = (
  indexBlock: string | null | undefined,
): boolean => {
  if (!indexBlock || typeof indexBlock !== 'string') return false;
  const paths: string[] = [];
  for (const match of indexBlock.matchAll(/^-\s+([^\s(]+)\s+\(v\d+,/gm)) {
    if (match[1]) paths.push(match[1]);
  }
  return hasGraphicalWorkspaceFiles(paths);
};

interface FileLike {
  fileType?: string | null;
  mimeType?: string | null;
  name?: string | null;
}

export const needsLayoutTool = (input: {
  /** Файлы текущего сообщения */
  files?: FileLike[];
  /** В активных файлах arckep-workspace есть графические/веб-модули (.svg, .html, .js, lib_*.md, *_check.md) */
  hasGraphicalWorkspace?: boolean;
  /** История темы (сообщения базы: role, content, fileList) */
  history: Array<{
    children?: Array<{ tools?: Array<{ identifier?: string | null }> | null }> | null;
    content?: unknown;
    fileList?: FileLike[];
    plugin?: { apiName?: string; identifier?: string } | null;
    pluginState?: { identifier?: string; name?: string } | null;
    role?: string;
    tools?: ReadonlyArray<{ identifier?: string | null }> | null;
  }>;
  /** Ручной режим навыков с включённым lobe-artifacts (активатор выключен) */
  isManualArtifacts?: boolean;
}): boolean => {
  if (input.isManualArtifacts) return true;
  if (input.hasGraphicalWorkspace) return true;
  const isPdf = (file: FileLike) => isPdfMime(file.mimeType ?? file.fileType, file.name);
  if (input.files?.some(isPdf)) return true;
  return input.history.some((message) => {
    if (message.role === 'user') return Boolean(message.fileList?.some(isPdf));
    if (message.role === 'assistant') {
      if (
        Array.isArray(message.tools) &&
        message.tools.some((tool) => tool?.identifier === ArckepLayoutIdentifier)
      ) {
        return true;
      }
      return typeof message.content === 'string' && hasVisualArtifact(message.content);
    }
    if (
      (message.role === 'assistantGroup' || message.role === 'supervisor') &&
      Array.isArray(message.children) &&
      message.children.some((child) =>
        child?.tools?.some((tool) => tool?.identifier === ArckepLayoutIdentifier),
      )
    ) {
      return true;
    }
    if (message.role === 'tool') {
      if (message.plugin?.identifier === ArckepLayoutIdentifier) return true;
      if (message.plugin?.apiName === 'activateSkill') {
        return (
          message.pluginState?.identifier === 'lobe-artifacts' ||
          message.pluginState?.name === 'Artifacts'
        );
      }
    }
    return false;
  });
};
