import { afterEach, describe, expect, it } from 'vitest';

import { hasGraphicalWorkspaceFiles, isLayoutCheckEnabled, needsLayoutTool } from '../enable';

// arckep (19.10.2026): когда в ход включается инструмент arckep-layout — в теме есть PDF, визуальный артефакт
// (text/html или image/svg+xml), прежние вызовы arckep-layout или графические файлы в arckep-workspace.

const artifact =
  '<lobeArtifact identifier="mail" type="text/html" title="Письмо"><p>x</p></lobeArtifact>';
const svgArtifact =
  '<lobeArtifact identifier="scene" type="image/svg+xml" title="Сцена"><svg viewBox="0 0 100 100"/></lobeArtifact>';

describe('включение arckep-layout в ход', () => {
  afterEach(() => {
    delete process.env.ARCKEP_LAYOUT_CHECK;
  });

  it('PDF в текущем сообщении (по mime или по имени)', () => {
    expect(
      needsLayoutTool({ files: [{ mimeType: 'application/pdf', name: 'a' }], history: [] }),
    ).toBe(true);
    expect(needsLayoutTool({ files: [{ name: 'макет.PDF' }], history: [] })).toBe(true);
  });

  it('PDF в сообщении человека из истории темы', () => {
    expect(
      needsLayoutTool({
        history: [{ fileList: [{ fileType: 'application/pdf', name: 'new.pdf' }], role: 'user' }],
      }),
    ).toBe(true);
  });

  it('визуальный артефакт (text/html или image/svg+xml) или прошлый вызов arckep-layout в истории темы', () => {
    expect(needsLayoutTool({ history: [{ content: `Вот: ${artifact}`, role: 'assistant' }] })).toBe(
      true,
    );
    expect(
      needsLayoutTool({ history: [{ content: `Вот SVG: ${svgArtifact}`, role: 'assistant' }] }),
    ).toBe(true);
    expect(
      needsLayoutTool({
        history: [
          { plugin: { apiName: 'renderArtifact', identifier: 'arckep-layout' }, role: 'tool' },
        ],
      }),
    ).toBe(true);
  });

  it('графический проект arckep-workspace (#227) включает arckep-layout, а Python/Markdown проекты — нет', () => {
    expect(hasGraphicalWorkspaceFiles(['AGENTS.md', 'src/app.py', 'README.md'])).toBe(false);
    expect(hasGraphicalWorkspaceFiles(['AGENTS.md', 'Voice_RU_BRACE-704.md', 'docs/plan.md'])).toBe(
      false,
    );
    expect(hasGraphicalWorkspaceFiles(['AGENTS.md', 'lib_world.md', 'lib_hero.md'])).toBe(true);
    expect(hasGraphicalWorkspaceFiles(['checks/hero_check.md'])).toBe(true);
    expect(hasGraphicalWorkspaceFiles(['library_animals.js'])).toBe(true);
    expect(hasGraphicalWorkspaceFiles(['assets/scene.svg'])).toBe(true);
    expect(needsLayoutTool({ hasGraphicalWorkspace: true, history: [] })).toBe(true);
  });

  it('нет ни PDF, ни визуальных артефактов, ни графического воркспейса — не включается', () => {
    expect(
      needsLayoutTool({
        files: [{ mimeType: 'image/png', name: 'a.png' }],
        history: [
          { content: 'привет', role: 'assistant' },
          {
            content:
              '<lobeArtifact identifier="c" type="application/lobe.artifacts.code">x=1</lobeArtifact>',
            role: 'assistant',
          },
          { fileList: [{ fileType: 'text/plain', name: 'pdf.txt' }], role: 'user' },
          { content: artifact, role: 'user' },
          { content: artifact, role: 'tool' },
        ],
      }),
    ).toBe(false);
    expect(needsLayoutTool({ history: [] })).toBe(false);
  });

  it('выключатель ARCKEP_LAYOUT_CHECK=0', () => {
    expect(isLayoutCheckEnabled()).toBe(true);
    process.env.ARCKEP_LAYOUT_CHECK = '0';
    expect(isLayoutCheckEnabled()).toBe(false);
    process.env.ARCKEP_LAYOUT_CHECK = '1';
    expect(isLayoutCheckEnabled()).toBe(true);
  });
});
