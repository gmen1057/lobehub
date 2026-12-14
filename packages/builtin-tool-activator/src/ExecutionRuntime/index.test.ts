import { describe, expect, it, vi } from 'vitest';

import { ActivatorExecutionRuntime } from './index';

const images = 'mcp-arckep-studio-images';
const sandbox = 'mcp-arckep-e2b-sandbox';

describe('availability-scoped activation', () => {
  it('returns recoverable enable guidance for an absent installed/disabled tool without activating it', async () => {
    const markActivated = vi.fn();
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => [],
        getToolManifests: async () => [],
        markActivated,
      },
    });
    const result = await runtime.activateTools({ identifiers: [images, sandbox] });
    expect(result.success).toBe(true); // Discovery succeeded; this must not stop the conversation.
    expect(result.state).toMatchObject({ activatedTools: [], notFound: [images, sandbox] });
    expect(result.content).toContain('no provider call was attempted');
    expect(result.content).toContain('enable it through "+" in the chat');
    expect(result.content).toContain('do not enable it yourself or override exclusions');
    expect(markActivated).not.toHaveBeenCalled();
  });

  it('retains successful partial activation without claiming the missing tool is ready', async () => {
    const markActivated = vi.fn();
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => ['lobe-artifacts'],
        getToolManifests: async () => [
          {
            identifier: images,
            name: 'Images',
            apiDescriptions: [{ name: 'create_image', description: 'Draw or edit' }],
          },
        ],
        markActivated,
      },
    });
    const result = await runtime.activateTools({
      identifiers: [images, sandbox, 'lobe-artifacts'],
    });
    expect(result.success).toBe(true);
    expect(result.state).toMatchObject({ notFound: [sandbox], alreadyActive: ['lobe-artifacts'] });
    expect(result.content).toContain('create_image');
    expect(markActivated).toHaveBeenCalledExactlyOnceWith([images]);
  });

  it('delivers systemRole and the Figma playbook in the activation result tail', async () => {
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => [],
        getToolManifests: async () => [
          {
            apiDescriptions: [{ description: 'Read a frame', name: 'get_design_context' }],
            identifier: 'mcp-arckep-figma',
            name: 'Figma',
            systemRole: 'Use get_design_context before generating code.',
          },
        ],
        markActivated: vi.fn(),
      },
    });

    const result = await runtime.activateTools({ identifiers: ['mcp-arckep-figma'] });

    expect(result.success).toBe(true);
    expect(result.content).toContain(
      '<tool_instructions identifier="mcp-arckep-figma">\nUse get_design_context before generating code.\n</tool_instructions>',
    );
    expect(result.content).toContain('<figma_playbook>');
  });

  it('activates parent connector when given unambiguous function names (web_search, create_image, execute_code) and deduplicates same-connector functions', async () => {
    const web = 'mcp-arckep-studio-web';
    const allManifests = [
      {
        apiDescriptions: [
          { description: 'Search web', name: 'web_search' },
          { description: 'Fetch URL', name: 'web_fetch' },
        ],
        identifier: web,
        name: 'Поиск Arckep',
      },
      {
        apiDescriptions: [
          { description: 'Create image', name: 'create_image' },
          { description: 'List image models', name: 'list_models' },
        ],
        identifier: images,
        name: 'Images',
      },
      {
        apiDescriptions: [
          { description: 'Execute Python', name: 'execute_code' },
          { description: 'Read file', name: 'read_file' },
        ],
        identifier: sandbox,
        name: 'Python Sandbox (E2B)',
      },
    ];

    const markActivated = vi.fn();
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => [],
        getAvailableToolManifests: async () => allManifests,
        getToolManifests: async (ids) => allManifests.filter((m) => ids.includes(m.identifier)),
        markActivated,
      },
    });

    const result = await runtime.activateTools({
      identifiers: ['web_search', 'web_fetch', 'create_image', 'execute_code'],
    });

    expect(result.success).toBe(true);
    expect(result.state).toMatchObject({
      activatedTools: [
        expect.objectContaining({ identifier: web }),
        expect.objectContaining({ identifier: images }),
        expect.objectContaining({ identifier: sandbox }),
      ],
      alreadyActive: [],
      notFound: [],
    });
    expect(markActivated).toHaveBeenCalledExactlyOnceWith([web, images, sandbox]);
    expect(result.content).toContain('mcp-arckep-studio-web');
  });

  it('marks parent connector as alreadyActive when function belongs to an already active connector', async () => {
    const web = 'mcp-arckep-studio-web';
    const webManifest = {
      apiDescriptions: [{ description: 'Search web', name: 'web_search' }],
      identifier: web,
      name: 'Поиск Arckep',
    };
    const markActivated = vi.fn();
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => [web],
        getAvailableToolManifests: async () => [webManifest],
        getToolManifests: async () => [],
        markActivated,
      },
    });

    const result = await runtime.activateTools({ identifiers: ['web_search'] });

    expect(result.success).toBe(true);
    expect(result.state).toMatchObject({
      activatedTools: [],
      alreadyActive: [web],
      notFound: [],
    });
    expect(markActivated).not.toHaveBeenCalled();
  });

  it('refuses blind activation on ambiguous function names shared across multiple connectors and suggests exact identifiers', async () => {
    const video = 'mcp-arckep-studio-video';
    const allManifests = [
      {
        apiDescriptions: [{ description: 'List image models', name: 'list_models' }],
        identifier: images,
        name: 'Images',
      },
      {
        apiDescriptions: [{ description: 'List video models', name: 'list_models' }],
        identifier: video,
        name: 'Video',
      },
    ];
    const markActivated = vi.fn();
    const runtime = new ActivatorExecutionRuntime({
      service: {
        getActivatedToolIds: () => [],
        getAvailableToolManifests: async () => allManifests,
        getToolManifests: async (ids) => allManifests.filter((m) => ids.includes(m.identifier)),
        markActivated,
      },
    });

    const result = await runtime.activateTools({ identifiers: ['list_models'] });

    expect(result.success).toBe(true);
    expect(result.state).toMatchObject({
      activatedTools: [],
      notFound: ['list_models'],
    });
    expect(result.content).toContain('Not found: list_models');
    expect(result.content).toContain(`${images}, ${video}`);
    expect(markActivated).not.toHaveBeenCalled();
  });
});
