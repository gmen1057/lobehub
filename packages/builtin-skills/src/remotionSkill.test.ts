import { describe, expect, it } from 'vitest';

import { builtinSkills, RemotionVideoIdentifier } from './index';

describe('Remotion Video встроенный навык (arckep, 4.0.548)', () => {
  const skill = builtinSkills.find((s) => s.identifier === RemotionVideoIdentifier)!;

  it('присутствует в списке встроенных навыков с описанием на русском', () => {
    expect(skill).toBeDefined();
    expect(skill.name).toBe('Remotion Video');
    expect(skill.source).toBe('builtin');
    expect(skill.description.length).toBeLessThanOrEqual(200);
    expect(skill.description).toMatch(/\p{Script=Cyrillic}/u);
  });

  it('содержит все 8 канонических разделов Remotion 4.0.548, новые справочники и алиасы REFERENCE.md', () => {
    const required = [
      'remotion-best-practices/SKILL.md',
      'remotion-create/SKILL.md',
      'remotion-create/REFERENCE.md',
      'remotion-create/video-layout.md',
      'remotion-markup/SKILL.md',
      'remotion-markup/REFERENCE.md',
      'remotion-markup/timing.md',
      'remotion-markup/timing-props.md',
      'remotion-markup/transitions.md',
      'remotion-markup/text-highlights.md',
      'remotion-markup/embedding-videos.md',
      'remotion-markup/color-correction.md',
      'remotion-markup/video-matting.md',
      'remotion-markup/arabic-text.md',
      'remotion-markup/local-fonts.md',
      'remotion-markup/sfx.md',
      'remotion-elements/SKILL.md',
      'remotion-elements/REFERENCE.md',
      'remotion-captions/SKILL.md',
      'remotion-captions/REFERENCE.md',
      'remotion-captions/display-captions.md',
      'remotion-captions/transcribe-captions.md',
      'remotion-captions/import-srt-captions.md',
      'remotion-maps/SKILL.md',
      'remotion-maps/REFERENCE.md',
      'remotion-maps/techniques/static-map/TECHNIQUE.md',
      'remotion-maps/techniques/maplibre/TECHNIQUE.md',
      'remotion-multimedia/SKILL.md',
      'remotion-multimedia/REFERENCE.md',
      'remotion-render/SKILL.md',
      'remotion-render/REFERENCE.md',
      'remotion-render/transparent-videos.md',
      'remotion-render/opentimeline.md',
    ];
    for (const path of required) {
      expect(skill.resources?.[path]?.content, path).toBeTruthy();
      expect(skill.resources?.[path]?.size).toBeGreaterThan(100);
    }

    // Все пути, упомянутые в content.ts, существуют в resources
    const mentionedRefs = [...skill.content.matchAll(/`(remotion-[a-z-]+\/[^`]+\.md)`/g)].map(
      (m) => m[1],
    );
    expect(mentionedRefs.length).toBeGreaterThan(20);
    for (const refPath of mentionedRefs) {
      expect(skill.resources?.[refPath]?.content, `Упомянутый путь ${refPath}`).toBeTruthy();
    }

    // Все кросс-ссылки между справочниками валидны и без ../
    for (const [resPath, meta] of Object.entries(skill.resources ?? {})) {
      const text = meta.content ?? '';
      for (const m of text.matchAll(/\]\(([^)]+\.md(?:#[^)]+)?)\)/g)) {
        const target = m[1].split('#')[0];
        if (target.startsWith('http://') || target.startsWith('https://')) continue;
        expect(target, `Относительный '..' в ${resPath}`).not.toContain('..');
        expect(
          skill.resources?.[target]?.content,
          `Сломанная ссылка ${target} в ${resPath}`,
        ).toBeTruthy();
      }
    }
  });

  it('исключает вредные для офлайн-песочницы разделы и удалённые файлы', () => {
    const keys = Object.keys(skill.resources ?? {});
    for (const forbidden of [
      'remotion-studio/',
      'remotion-license/',
      'remotion-upgrade/',
      'remotion-docs/',
      'remotion-saas/',
      'remotion-interactivity/',
      'voiceover.md',
      'google-fonts.md',
      'connected-compositions.md',
      'tailwind.md',
      '/mapbox/',
      '/maptiler/',
      '/cesium/',
    ]) {
      expect(
        keys.some((k) => k.includes(forbidden)),
        `Найден запрещённый ресурс: ${forbidden}`,
      ).toBe(false);
    }
  });

  it('инструкция описывает Remotion 4.0.548, офлайн-ресурсы, модели удаления фона и рендер MP4/WebM', () => {
    expect(skill.content).toContain('4.0.548');
    expect(skill.content).not.toContain('4.0.530');
    expect(skill.content).not.toContain('voiceover.md');
    expect(skill.content).toContain('/workspace/project');
    expect(skill.content).toContain('/opt/remotion/elements/INDEX.md');
    expect(skill.content).toContain('/opt/remotion/fonts/INDEX.md');
    expect(skill.content).toContain('/opt/remotion/sfx/');
    expect(skill.content).toContain('@remotion/google-fonts');
    expect(skill.content).toContain('create_video_alpha_gen');
    expect(skill.content).toContain('create_image_remove_background');
    expect(skill.content).toContain('node /opt/remotion/runtime/preview.mjs');
    expect(skill.content).toContain('node /opt/remotion/runtime/render.mjs');
    expect(skill.content).toContain('node /opt/remotion/runtime/render.mjs webm');
    expect(skill.content).toContain('<lobeArtifact identifier="remotion-preview"');
    expect(skill.content).toContain('exportFile');
  });
});
