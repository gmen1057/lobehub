import { type BuiltinToolManifest } from '@lobechat/types';

import { systemPrompt } from './systemRole';
import { ArckepLayoutApiName, ArckepLayoutIdentifier } from './types';

export const ArckepLayoutManifest: BuiltinToolManifest = {
  api: [
    {
      description:
        'Check the latest version of an HTML artifact against the attached PDF mockup (its <layout> block). Call once right after you built the HTML from a mockup (again only after you rewrote a page that the answer says still uses mail-breaking techniques). The engine renders the page, compares line positions, font sizes, pictures and overall look with the mockup, checks that the page does not rely on techniques mail clients drop (position:absolute/fixed, flex, grid, float, <script>, external styles), and fixes differences in its own short rounds outside this conversation (at most 3, the best version wins). Returns what was fixed, what still differs and a short <lobeArtifact … src="…"> tag: show the result with that tag and never re-print the HTML. Do not pass HTML.',
      name: ArckepLayoutApiName.checkLayout,
      parameters: {
        additionalProperties: false,
        properties: {
          file: {
            description:
              'Name of the PDF with the mockup, only if the topic has several. Default: the latest PDF of the topic that has a layout description.',
            type: 'string',
          },
          identifier: {
            description: 'identifier attribute of the text/html <lobeArtifact> to check',
            type: 'string',
          },
        },
        required: ['identifier'],
        type: 'object',
      },
    },
    {
      description:
        'Edit the latest version of an HTML or SVG artifact (type="text/html" or type="image/svg+xml") with small find/replace pieces instead of re-printing the source (the person asked: "make the button blue", "move the character arm"). Each find must occur in the source exactly once, otherwise that edit is not applied and the answer says why. Empty replace deletes the piece. Max 30 edits. Returns a short <lobeArtifact … src="…"> tag: show the result with it and never re-print the source. Do not pass full HTML/SVG.',
      name: ArckepLayoutApiName.editArtifact,
      parameters: {
        additionalProperties: false,
        properties: {
          edits: {
            description: 'Ordered find/replace steps applied to the latest version',
            items: {
              additionalProperties: false,
              properties: {
                find: {
                  description: 'Exact piece of the current HTML/SVG that occurs exactly once',
                  type: 'string',
                },
                replace: {
                  description: 'What to put instead; empty string deletes the piece',
                  type: 'string',
                },
              },
              required: ['find', 'replace'],
              type: 'object',
            },
            maxItems: 30,
            minItems: 1,
            type: 'array',
          },
          identifier: {
            description:
              'identifier attribute of the text/html or image/svg+xml <lobeArtifact> to edit',
            type: 'string',
          },
        },
        required: ['identifier', 'edits'],
        type: 'object',
      },
    },
    {
      description:
        'Create and verify a complete HTML (text/html) or SVG (image/svg+xml) artifact before showing it to the person. Validates document/SVG structure and syntax-checks every inline <script> block (reporting exact 1-based line and column diagnostics if invalid), saves the verified source to a chat file, and returns a short <lobeArtifact … src="…"> tag. Show the result with that tag and never re-print the source.',
      name: ArckepLayoutApiName.writeArtifact,
      parameters: {
        additionalProperties: false,
        properties: {
          content: {
            description:
              'Complete HTML or standalone <svg> document source (without outer <lobeArtifact> wrapper tags)',
            type: 'string',
          },
          identifier: {
            description:
              'Consistent kebab-case identifier attribute of the text/html or image/svg+xml artifact',
            type: 'string',
          },
          title: {
            description: 'Concise title of the HTML or SVG artifact',
            type: 'string',
          },
          type: {
            description:
              'Artifact MIME type ("text/html" or "image/svg+xml"). Auto-detected as "image/svg+xml" when content is a pure <svg>...</svg> document.',
            enum: ['text/html', 'image/svg+xml'],
            type: 'string',
          },
        },
        required: ['identifier', 'title', 'content'],
        type: 'object',
      },
    },
    {
      description:
        'Render an HTML/SVG artifact or a project workspace graphic scene in headless Chromium (sandboxed, no internet; built-in GSAP available) to visually inspect real rendering, SVG bounding boxes and viewBox clipping, blank/drawn Canvas 2D/WebGL buffers, JS runtime errors, horizontal overflow, loaded/broken images, text positions, and (for vision-capable models) a preview screenshot. Provide ONE of: `identifier` (an existing text/html or image/svg+xml <lobeArtifact> in the topic), `workspacePath` (an HTML/SVG/test-stand file in arckep-workspace such as "hero_check.md" or "scene.svg"), or `html` (an ephemeral test stand HTML/SVG snippet — optionally paired with `workspaceFiles` to auto-load JS/CSS/MD modules from arckep-workspace without publishing a <lobeArtifact> card to chat). REQUIRED before finishing complex SVG scenes, Canvas/WebGL graphics, GSAP/animated scenes (use `seekSeconds` to inspect key animation moments), and complex visual HTML layouts — never edit coordinates, poses, props, or viewBox blindly. Call at most 1–2 times per turn (hard cap 3/turn). Never withhold or hide a requested chat artifact if rendering is unavailable.',
      name: ArckepLayoutApiName.renderArtifact,
      parameters: {
        additionalProperties: false,
        properties: {
          height: {
            description:
              'Viewport height in CSS px (240–1920; default 1000; e.g. 1080 for 1920×1080 or 720 for 1280×720 scenes)',
            maximum: 1920,
            minimum: 240,
            type: 'number',
          },
          html: {
            description:
              'Ephemeral standalone HTML or <svg> test stand for internal visual verification WITHOUT publishing a <lobeArtifact> card to chat (ideal for modular .js/.md graphic projects in arckep-workspace when paired with workspaceFiles). Omit when rendering an existing chat artifact by `identifier`.',
            type: 'string',
          },
          identifier: {
            description:
              'identifier attribute of an existing text/html or image/svg+xml <lobeArtifact> in the topic to render and inspect',
            type: 'string',
          },
          lines: {
            description:
              'Optional prefixes of key text lines (up to 50, each cut to 60 chars) to check visibility and exact x/y/font metrics on the rendered page',
            items: {
              type: 'string',
            },
            maxItems: 50,
            type: 'array',
          },
          seekSeconds: {
            description:
              'Fast-forward GSAP / CF.tl / CSS / Web Animations timelines to second `t` (0–120) before capturing geometry and screenshot so mid-animation poses, movement, and props can be verified',
            maximum: 120,
            minimum: 0,
            type: 'number',
          },
          waitMs: {
            description:
              'Extra settle time in ms before measuring/screenshotting (0–5000; default 100)',
            maximum: 5000,
            minimum: 0,
            type: 'number',
          },
          width: {
            description:
              'Viewport width in CSS px (320–1920; default 1280 for desktop/slides, 1920 for FullHD 1920×1080 scenes, 600 for HTML emails, 390 for mobile)',
            maximum: 1920,
            minimum: 320,
            type: 'number',
          },
          workspaceFiles: {
            description:
              'Ordered list of JS/CSS/MD library paths in arckep-workspace (up to 50, e.g. ["lib_world.md", "lib_hero.md", "library_animals.js"]) automatically loaded from project DB and injected into the sandbox before running the test stand (do NOT re-type library code in `html`)',
            items: {
              type: 'string',
            },
            maxItems: 50,
            type: 'array',
          },
          workspacePath: {
            description:
              'Path of an HTML, SVG, or check-stand file in arckep-workspace (e.g. "hero_check.md", "loc_check.md", or "scene.svg") to render directly from project DB without publishing a chat artifact',
            type: 'string',
          },
        },
        required: [],
        type: 'object',
      },
    },
  ],
  identifier: ArckepLayoutIdentifier,
  meta: {
    avatar: '📐',
    description:
      'Сверка HTML-письма или страницы с макетом PDF и правки артефакта кусками: движок сам исправляет расхождения короткими кругами и показывает лучшую версию тегом.',
    title: 'Сверка с макетом (ArcKep)',
  },
  systemRole: systemPrompt,
  type: 'builtin',
};
