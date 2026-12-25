import { describe, expect, it } from 'vitest';

import { ToolNameResolver } from '../ToolNameResolver';

describe('ToolNameResolver', () => {
  const resolver = new ToolNameResolver();
  describe('generate - basic functionality', () => {
    it('should generate tool name with identifier and api name', () => {
      const result = resolver.generate('test-plugin', 'myAction');
      expect(result).toBe('test-plugin____myAction');
    });

    it('should generate tool name with type suffix', () => {
      const result = resolver.generate('test-plugin', 'myAction', 'builtin');
      expect(result).toBe('test-plugin____myAction____builtin');
    });

    it('should handle default type', () => {
      const result = resolver.generate('test-plugin', 'myAction', 'default');
      expect(result).toBe('test-plugin____myAction');
    });

    it('should handle undefined type as default', () => {
      const result = resolver.generate('test-plugin', 'myAction');
      expect(result).toBe('test-plugin____myAction');
    });
  });

  describe('generate - long name handling', () => {
    it('should shorten long action names using hash', () => {
      // Create a normal identifier with a very long action name
      const identifier = 'my-plugin';
      const longActionName =
        'very-long-action-name-that-will-cause-the-total-length-to-exceed-64-characters';
      const result = resolver.generate(identifier, longActionName, 'builtin');

      // The result should be shorter than the original would have been
      const originalLength = `${identifier}____${longActionName}____builtin`.length;
      expect(result.length).toBeLessThan(originalLength);

      // Should contain the identifier, MD5HASH prefix, and type
      expect(result).toContain(identifier);
      expect(result).toContain('MD5HASH_');
      expect(result).toContain('____builtin');
      expect(result).toMatch(/^my-plugin_{4}MD5HASH_[\da-f]+_{4}builtin$/);
    });

    it('should handle identifier that is itself long', () => {
      // Test when identifier itself is very long
      const veryLongIdentifier = 'very-long-plugin-identifier-that-will-cause-overflow';
      const actionName = 'action';
      const result = resolver.generate(veryLongIdentifier, actionName, 'standalone');

      // When both identifier and name cause total >= 64, both get hashed
      expect(result).toContain('MD5HASH_');
      expect(result).toContain('____standalone');
      // Result should be shortened
      const originalLength = `${veryLongIdentifier}____${actionName}____standalone`.length;
      expect(result.length).toBeLessThan(originalLength);
      // With 12-char hashes: MD5HASH_xxx(20) + ____(4) + MD5HASH_xxx(20) + ____(4) + standalone(10) = 58
      expect(result.length).toBeLessThan(64);
    });

    it('should keep short names unchanged', () => {
      const result = resolver.generate('short', 'action', 'type');
      expect(result).toBe('short____action____type');
      expect(result.length).toBeLessThan(64);
    });

    it('should handle edge case at exactly 64 characters', () => {
      // Create a name that's exactly 64 characters
      const identifier = 'short-id';
      const actionName = 'b'.repeat(44);
      const type = 'type'; // 8 + 4 + 44 + 4 + 4 = 64

      const result = resolver.generate(identifier, actionName, type);

      // When total length >= 64, action name should be hashed
      // Result format: identifier____MD5HASH_xxx____type
      expect(result).toContain(identifier);
      expect(result).toContain('MD5HASH_');
      expect(result).toContain(type);
      // The result should be shorter than the original would have been
      const originalLength = `${identifier}____${actionName}____${type}`.length;
      expect(result.length).toBeLessThan(originalLength);
    });
  });

  describe('generate - special characters and edge cases', () => {
    it('should handle identifiers with special characters', () => {
      const result = resolver.generate('my-plugin_v2', 'action-name', 'builtin');
      expect(result).toBe('my-plugin_v2____action-name____builtin');
    });

    it('should handle empty action name', () => {
      const result = resolver.generate('plugin', '', 'builtin');
      expect(result).toBe('plugin________builtin');
    });

    it('should handle numeric identifiers and action names', () => {
      const result = resolver.generate('plugin123', 'action456', 'type789');
      expect(result).toBe('plugin123____action456____type789');
    });

    it('should be consistent for same inputs', () => {
      const result1 = resolver.generate('plugin', 'action', 'type');
      const result2 = resolver.generate('plugin', 'action', 'type');
      expect(result1).toBe(result2);
    });

    it('should produce different results for different inputs', () => {
      const result1 = resolver.generate('plugin1', 'action', 'type');
      const result2 = resolver.generate('plugin2', 'action', 'type');
      expect(result1).not.toBe(result2);
    });
  });

  describe('generate - hash consistency', () => {
    it('should generate consistent hash for same long action name', () => {
      const identifier = 'plugin';
      const longActionName = 'very-long-action-name-that-will-also-cause-overflow';

      const result1 = resolver.generate(identifier, longActionName, 'builtin');
      const result2 = resolver.generate(identifier, longActionName, 'builtin');

      expect(result1).toBe(result2);
      expect(result1).toContain('MD5HASH_');
    });

    it('should generate different hashes for different long action names', () => {
      const identifier = 'plugin';
      const longActionName1 = 'very-long-action-name-that-will-also-cause-overflow-1';
      const longActionName2 = 'very-long-action-name-that-will-also-cause-overflow-2';

      const result1 = resolver.generate(identifier, longActionName1, 'builtin');
      const result2 = resolver.generate(identifier, longActionName2, 'builtin');

      expect(result1).not.toBe(result2);
      expect(result1).toContain('MD5HASH_');
      expect(result2).toContain('MD5HASH_');
    });
  });

  describe('generate - real-world examples', () => {
    it('should handle builtin tools correctly', () => {
      const result = resolver.generate('lobe-image-designer', 'text2image', 'builtin');
      expect(result).toBe('lobe-image-designer____text2image____builtin');
    });

    it('should handle web browsing tools correctly', () => {
      const result = resolver.generate('lobe-web-browsing', 'search', 'builtin');
      expect(result).toBe('lobe-web-browsing____search____builtin');

      const result2 = resolver.generate('lobe-web-browsing', 'crawlSinglePage', 'builtin');
      expect(result2).toBe('lobe-web-browsing____crawlSinglePage____builtin');
    });

    it('should handle plugin tools correctly', () => {
      const result = resolver.generate('custom-plugin', 'customAction');
      expect(result).toBe('custom-plugin____customAction');
    });
  });

  describe('resolve - basic functionality', () => {
    it('should resolve normal tool calls without hashing', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{"query": "test"}',
            name: 'test-plugin____myAction____builtin',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        'test-plugin': {
          api: [{ description: 'My action', name: 'myAction', parameters: {} }],
          identifier: 'test-plugin',
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        apiName: 'myAction',
        arguments: '{"query": "test"}',
        id: 'call_1',
        identifier: 'test-plugin',
        type: 'builtin' as const,
      });
    });

    it('should handle default type correctly', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{}',
            name: 'plugin____action',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        plugin: {
          api: [{ description: 'Action', name: 'action', parameters: {} }],
          identifier: 'plugin',
          meta: {},
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result[0].type).toBe('default');
    });

    it('should handle empty tool calls array', () => {
      const result = resolver.resolve([], {});
      expect(result).toEqual([]);
    });

    it('should handle multiple tool calls', () => {
      const toolCalls = [
        {
          function: { arguments: '{}', name: 'plugin1____action1' },
          id: 'call_1',
          type: 'function',
        },
        {
          function: { arguments: '{}', name: 'plugin2____action2____builtin' },
          id: 'call_2',
          type: 'function',
        },
      ];

      const manifests = {
        plugin1: {
          api: [{ description: '', name: 'action1', parameters: {} }],
          identifier: 'plugin1',
          meta: {},
        },
        plugin2: {
          api: [{ description: '', name: 'action2', parameters: {} }],
          identifier: 'plugin2',
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(2);
      expect(result[0].identifier).toBe('plugin1');
      expect(result[1].identifier).toBe('plugin2');
    });

    it('should recover tool type from manifest if model strips the suffix (e.g. GLM-4)', () => {
      const toolCalls = [
        {
          function: { arguments: '{}', name: 'lobe-notebook____createDocument' },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        'lobe-notebook': {
          api: [{ description: '', name: 'createDocument', parameters: {} }],
          identifier: 'lobe-notebook',
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].identifier).toBe('lobe-notebook');
      expect(result[0].apiName).toBe('createDocument');
      expect(result[0].type).toBe('builtin'); // Recovered from manifest!
    });
  });

  describe('resolve - hashed apiName', () => {
    it('should resolve hashed apiName back to original', () => {
      const identifier = 'my-plugin';
      const longActionName =
        'very-long-action-name-that-will-cause-the-total-length-to-exceed-64-characters';

      // Generate a hashed tool name
      const hashedToolName = resolver.generate(identifier, longActionName, 'builtin');

      // Create tool call with hashed name
      const toolCalls = [
        {
          function: {
            arguments: '{"param": "value"}',
            name: hashedToolName,
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      // Create manifest with original api name
      const manifests = {
        [identifier]: {
          api: [{ description: 'Long action', name: longActionName, parameters: {} }],
          identifier,
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].apiName).toBe(longActionName);
      expect(result[0].identifier).toBe(identifier);
      expect(result[0].type).toBe('builtin');
    });

    it('should keep hashed apiName if manifest not found', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{}',
            name: 'plugin____MD5HASH_abc123def456',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const result = resolver.resolve(toolCalls, {});

      expect(result[0].apiName).toBe('MD5HASH_abc123def456');
    });

    it('should keep hashed apiName if api not found in manifest', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{}',
            name: 'plugin____MD5HASH_abc123def456',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        plugin: {
          api: [{ description: '', name: 'differentAction', parameters: {} }],
          identifier: 'plugin',
          meta: {},
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result[0].apiName).toBe('MD5HASH_abc123def456');
    });
  });

  describe('resolve - hashed identifier', () => {
    it('should resolve hashed identifier back to original', () => {
      const veryLongIdentifier = 'very-long-plugin-identifier-that-will-cause-overflow';
      const actionName = 'action';

      // Generate a hashed tool name (both identifier and name will be hashed)
      const hashedToolName = resolver.generate(veryLongIdentifier, actionName, 'standalone');

      // Create tool call with hashed name
      const toolCalls = [
        {
          function: {
            arguments: '{"test": true}',
            name: hashedToolName,
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      // Create manifest with original identifier
      const manifests = {
        [veryLongIdentifier]: {
          api: [{ description: 'Action', name: actionName, parameters: {} }],
          identifier: veryLongIdentifier,
          meta: {},
          type: 'standalone' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].identifier).toBe(veryLongIdentifier);
      expect(result[0].apiName).toBe(actionName);
      expect(result[0].type).toBe('standalone');
    });

    it('should keep hashed identifier if not found in manifests', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{}',
            name: 'MD5HASH_abc123def456____action',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        'different-plugin': {
          api: [{ description: '', name: 'action', parameters: {} }],
          identifier: 'different-plugin',
          meta: {},
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result[0].identifier).toBe('MD5HASH_abc123def456');
    });
  });

  describe('resolve - both identifier and apiName hashed', () => {
    it('should resolve both hashed identifier and apiName', () => {
      const veryLongIdentifier = 'very-long-plugin-identifier-that-will-cause-overflow';
      const veryLongActionName = 'very-long-action-name-that-will-also-cause-overflow';

      // Generate hashed tool name (both will be hashed)
      const hashedToolName = resolver.generate(
        veryLongIdentifier,
        veryLongActionName,
        'standalone',
      );

      // Verify both are hashed
      expect(hashedToolName).toContain('MD5HASH_');
      expect(hashedToolName).not.toContain(veryLongIdentifier);
      expect(hashedToolName).not.toContain(veryLongActionName);

      // Create tool call with fully hashed name
      const toolCalls = [
        {
          function: {
            arguments: '{"data": "test"}',
            name: hashedToolName,
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      // Create manifest
      const manifests = {
        [veryLongIdentifier]: {
          api: [{ description: 'Long action', name: veryLongActionName, parameters: {} }],
          identifier: veryLongIdentifier,
          meta: {},
          type: 'standalone' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].identifier).toBe(veryLongIdentifier);
      expect(result[0].apiName).toBe(veryLongActionName);
      expect(result[0].type).toBe('standalone');
    });
  });

  describe('resolve - thoughtSignature', () => {
    it('should pass through thoughtSignature when present', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{"query": "test"}',
            name: 'test-plugin____myAction____builtin',
          },
          id: 'call_1',
          thoughtSignature: 'thinking about this...',
          type: 'function',
        },
      ];

      const manifests = {
        'test-plugin': {
          api: [{ description: 'My action', name: 'myAction', parameters: {} }],
          identifier: 'test-plugin',
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].thoughtSignature).toBe('thinking about this...');
    });

    it('should handle missing thoughtSignature', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{"query": "test"}',
            name: 'test-plugin____myAction____builtin',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const manifests = {
        'test-plugin': {
          api: [{ description: 'My action', name: 'myAction', parameters: {} }],
          identifier: 'test-plugin',
          meta: {},
          type: 'builtin' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].thoughtSignature).toBeUndefined();
    });
  });

  describe('resolve - edge cases', () => {
    it('should filter out invalid tool calls with missing apiName', () => {
      const toolCalls = [
        {
          function: {
            arguments: '{}',
            name: 'invalid-name-without-separator',
          },
          id: 'call_1',
          type: 'function',
        },
      ];

      const result = resolver.resolve(toolCalls, {});

      expect(result).toEqual([]);
    });

    it('should handle tool calls with different types', () => {
      const toolCalls = [
        {
          function: { arguments: '{}', name: 'plugin1____action1____builtin' },
          id: 'call_1',
          type: 'function',
        },
        {
          function: { arguments: '{}', name: 'plugin2____action2____standalone' },
          id: 'call_2',
          type: 'function',
        },
        {
          function: { arguments: '{}', name: 'plugin3____action3____mcp' },
          id: 'call_3',
          type: 'function',
        },
      ];

      const manifests = {
        plugin1: {
          api: [{ description: '', name: 'action1', parameters: {} }],
          identifier: 'plugin1',
          meta: {},
          type: 'builtin' as const,
        },
        plugin2: {
          api: [{ description: '', name: 'action2', parameters: {} }],
          identifier: 'plugin2',
          meta: {},
          type: 'standalone' as const,
        },
        plugin3: {
          api: [{ description: '', name: 'action3', parameters: {} }],
          identifier: 'plugin3',
          meta: {},
          type: 'mcp' as const,
        },
      };

      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(3);
      expect(result[0].type).toBe('builtin');
      expect(result[1].type).toBe('standalone');
      expect(result[2].type).toBe('mcp');
    });
  });

  describe('resolve - real-world integration', () => {
    it('should handle complete generate-resolve roundtrip', () => {
      const identifier = 'lobe-image-designer';
      const apiName = 'text2image';
      const type = 'builtin' as const;

      // Generate tool name
      const toolName = resolver.generate(identifier, apiName, type);

      // Simulate tool call from AI
      const toolCalls = [
        {
          function: {
            arguments: '{"prompt": "a beautiful sunset", "size": "1024x1024"}',
            name: toolName,
          },
          id: 'call_abc123',
          type: 'function',
        },
      ];

      // Create manifest
      const manifests = {
        [identifier]: {
          api: [
            {
              description: 'Generate image from text',
              name: apiName,
              parameters: {
                properties: {
                  prompt: { type: 'string' },
                  size: { type: 'string' },
                },
                type: 'object',
              },
            },
          ],
          identifier,
          meta: { avatar: '', description: '', title: 'Image Designer' },
          type: 'builtin' as const,
        },
      };

      // Resolve tool calls
      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        apiName,
        arguments: '{"prompt": "a beautiful sunset", "size": "1024x1024"}',
        id: 'call_abc123',
        identifier,
        type,
      });
    });

    it('should handle roundtrip with long names requiring hashing', () => {
      const longIdentifier = 'very-long-plugin-identifier-that-exceeds-normal-length';
      const longApiName = 'very-long-api-name-that-also-exceeds-normal-length-limits';
      const type = 'standalone' as const;

      // Generate hashed tool name
      const toolName = resolver.generate(longIdentifier, longApiName, type);
      expect(toolName.length).toBeLessThan(64);

      // Create tool call
      const toolCalls = [
        {
          function: { arguments: '{"input": "data"}', name: toolName },
          id: 'call_xyz789',
          type: 'function',
        },
      ];

      // Create manifest
      const manifests = {
        [longIdentifier]: {
          api: [{ description: 'Long API', name: longApiName, parameters: {} }],
          identifier: longIdentifier,
          meta: {},
          type: 'standalone' as const,
        },
      };

      // Resolve should restore original names
      const result = resolver.resolve(toolCalls, manifests);

      expect(result).toHaveLength(1);
      expect(result[0].identifier).toBe(longIdentifier);
      expect(result[0].apiName).toBe(longApiName);
      expect(result[0].type).toBe(type);
    });
  });

  describe('resolveWithDiagnostics & soft separator repair', () => {
    const activeManifests = {
      'lobe-image-designer': {
        api: [{ description: 'Generate image', name: 'text2image', parameters: {} }],
        identifier: 'lobe-image-designer',
        meta: {},
        type: 'builtin' as const,
      },
      'lobe-web-browsing': {
        api: [
          { description: 'Search web', name: 'search', parameters: {} },
          { description: 'Read file', name: 'readFile', parameters: {} },
        ],
        identifier: 'lobe-web-browsing',
        meta: {},
        type: 'builtin' as const,
      },
      'mcp.github_v2': {
        api: [
          { description: 'Get issue', name: 'issues.get__detail', parameters: {} },
          { description: 'Read file', name: 'readFile', parameters: {} },
        ],
        identifier: 'mcp.github_v2',
        meta: {},
        type: 'mcp' as const,
      },
    };

    it('should repair __, ., and / separators (with or without type suffix) strictly within manifests', () => {
      const toolCalls = [
        {
          function: { arguments: '{"q":"1"}', name: 'lobe-web-browsing__search' },
          id: 'c1',
          type: 'function' as const,
        },
        {
          function: { arguments: '{"q":"2"}', name: 'lobe-web-browsing.search.builtin' },
          id: 'c2',
          type: 'function' as const,
        },
        {
          function: { arguments: '{"q":"3"}', name: 'lobe-image-designer/text2image' },
          id: 'c3',
          type: 'function' as const,
        },
        {
          function: { arguments: '{"id":42}', name: 'mcp.github_v2.issues.get__detail' },
          id: 'c4',
          type: 'function' as const,
        },
        {
          function: { arguments: '{"id":43}', name: 'mcp.github_v2/issues.get__detail/mcp' },
          id: 'c5',
          type: 'function' as const,
        },
      ];

      const diag = resolver.resolveWithDiagnostics(toolCalls, activeManifests, {
        enforceActiveManifests: true,
      });

      expect(diag.unresolved).toEqual([]);
      expect(diag.resolved).toHaveLength(5);
      expect(diag.repairedNames).toEqual({
        c1: 'lobe-web-browsing____search____builtin',
        c2: 'lobe-web-browsing____search____builtin',
        c3: 'lobe-image-designer____text2image____builtin',
        c4: 'mcp.github_v2____issues.get__detail____mcp',
        c5: 'mcp.github_v2____issues.get__detail____mcp',
      });
      expect(diag.resolved[3]).toMatchObject({
        apiName: 'issues.get__detail',
        identifier: 'mcp.github_v2',
        type: 'mcp',
      });

      // resolve() also benefits from soft separator repair
      expect(resolver.resolve(toolCalls, activeManifests)).toHaveLength(5);
    });

    it('should repair unique bare apiName and reject ambiguous bare apiName', () => {
      const toolCalls = [
        {
          function: { arguments: '{"q":"unique"}', name: 'text2image' },
          id: 'call_unique',
          type: 'function' as const,
        },
        {
          function: { arguments: '{"path":"a.md"}', name: 'readFile' },
          id: 'call_ambiguous',
          type: 'function' as const,
        },
      ];

      const diag = resolver.resolveWithDiagnostics(toolCalls, activeManifests, {
        enforceActiveManifests: true,
      });

      expect(diag.resolved).toEqual([
        {
          apiName: 'text2image',
          arguments: '{"q":"unique"}',
          id: 'call_unique',
          identifier: 'lobe-image-designer',
          thoughtSignature: undefined,
          type: 'builtin',
        },
      ]);
      expect(diag.repairedNames).toEqual({
        call_unique: 'lobe-image-designer____text2image____builtin',
      });
      expect(diag.unresolved).toEqual([
        {
          rawName: 'readFile',
          reason: 'ambiguous_bare_name',
          toolCall: toolCalls[1],
        },
      ]);
    });

    it('should refuse to guess or repair tools absent from manifests (lazy or unknown)', () => {
      const toolCalls = [
        {
          function: { arguments: '{}', name: 'lobe-knowledge-base____readKnowledge____builtin' },
          id: 'call_lazy_quad',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'lobe-knowledge-base.readKnowledge' },
          id: 'call_lazy_dot',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'readKnowledge' },
          id: 'call_lazy_bare',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'other-plugin.search' },
          id: 'call_wrong_prefix',
          type: 'function' as const,
        },
      ];

      const diag = resolver.resolveWithDiagnostics(toolCalls, activeManifests, {
        enforceActiveManifests: true,
      });

      expect(diag.resolved).toEqual([]);
      expect(diag.repairedNames).toEqual({});
      expect(diag.unresolved.map((u) => [u.toolCall.id, u.reason])).toEqual([
        ['call_lazy_quad', 'inactive_or_unknown'],
        ['call_lazy_dot', 'invalid_format'],
        ['call_lazy_bare', 'invalid_format'],
        ['call_wrong_prefix', 'invalid_format'],
      ]);
    });

    it('should block disabledToolIds across standard, corrupted, and hashed names while allowing passthroughIdentifiers', () => {
      const longDisabledId = 'very-long-disabled-plugin-identifier-that-will-cause-overflow';
      const hashedDisabledCall = resolver.generate(longDisabledId, 'secretAction', 'standalone');

      const toolCalls = [
        {
          function: { arguments: '{}', name: 'arckep-studio____createImage____builtin' },
          id: 'd1',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'arckep-studio__createImage' },
          id: 'd2',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'arckep-studio.createImage' },
          id: 'd3',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'arckep-studio/createImage' },
          id: 'd4',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: hashedDisabledCall },
          id: 'd5',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'lobe-client-fn____openModal' },
          id: 'p1',
          type: 'function' as const,
        },
      ];

      const diag = resolver.resolveWithDiagnostics(toolCalls, activeManifests, {
        disabledToolIds: ['arckep-studio', longDisabledId],
        enforceActiveManifests: true,
        passthroughIdentifiers: ['lobe-client-fn'],
      });

      expect(diag.resolved).toEqual([
        {
          apiName: 'openModal',
          arguments: '{}',
          id: 'p1',
          identifier: 'lobe-client-fn',
          thoughtSignature: undefined,
          type: 'default',
        },
      ]);
      expect(diag.unresolved.map((u) => [u.toolCall.id, u.reason])).toEqual([
        ['d1', 'disabled'],
        ['d2', 'disabled'],
        ['d3', 'disabled'],
        ['d4', 'disabled'],
        ['d5', 'disabled'],
      ]);
    });

    it('should populate repairedNames when standard ____ call omits type suffix or uses unnecessary MD5 hash, and leave exact canonical names clean', () => {
      const manifestsWithWorkspace = {
        ...activeManifests,
        'arckep-workspace': {
          api: [{ description: 'Read project file', name: 'readProjectFile', parameters: {} }],
          identifier: 'arckep-workspace',
          meta: {},
          type: 'builtin' as const,
        },
        'custom-plugin': {
          api: [{ description: 'Custom action', name: 'customAction', parameters: {} }],
          identifier: 'custom-plugin',
          meta: {},
        },
        'very-long-plugin-identifier-that-exceeds-normal-length': {
          api: [
            {
              description: 'Long action',
              name: 'very-long-api-name-that-also-exceeds-normal-length-limits',
              parameters: {},
            },
          ],
          identifier: 'very-long-plugin-identifier-that-exceeds-normal-length',
          meta: {},
          type: 'standalone' as const,
        },
      };

      // Construct an MD5-hashed apiName for a short tool that does not need hashing (< 64 chars)
      const shortHashedApiSegment = `MD5HASH_${(resolver as any).genHash('search')}`;
      const canonicalLongName = resolver.generate(
        'very-long-plugin-identifier-that-exceeds-normal-length',
        'very-long-api-name-that-also-exceeds-normal-length-limits',
        'standalone',
      );
      const longWithoutSuffix = canonicalLongName.replace(/____standalone$/, '');

      const toolCalls = [
        {
          function: {
            arguments: '{"path":"README.md"}',
            name: 'arckep-workspace____readProjectFile',
          },
          id: 'call_missing_builtin',
          type: 'function' as const,
        },
        {
          function: {
            arguments: '{"q":"test"}',
            name: `lobe-web-browsing____${shortHashedApiSegment}____builtin`,
          },
          id: 'call_short_hashed',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: longWithoutSuffix },
          id: 'call_hashed_missing_suffix',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'lobe-image-designer____text2image____builtin' },
          id: 'call_exact_builtin',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: 'custom-plugin____customAction' },
          id: 'call_exact_default',
          type: 'function' as const,
        },
        {
          function: { arguments: '{}', name: canonicalLongName },
          id: 'call_exact_long_hashed',
          type: 'function' as const,
        },
      ];

      const diag = resolver.resolveWithDiagnostics(toolCalls, manifestsWithWorkspace, {
        enforceActiveManifests: true,
      });

      expect(diag.unresolved).toEqual([]);
      expect(diag.resolved).toHaveLength(6);
      expect(diag.repairedNames).toEqual({
        call_hashed_missing_suffix: canonicalLongName,
        call_missing_builtin: 'arckep-workspace____readProjectFile____builtin',
        call_short_hashed: 'lobe-web-browsing____search____builtin',
      });
      expect(diag.repairedNames).not.toHaveProperty('call_exact_builtin');
      expect(diag.repairedNames).not.toHaveProperty('call_exact_default');
      expect(diag.repairedNames).not.toHaveProperty('call_exact_long_hashed');
    });
  });

  // #bug-281: a free OpenRouter model sent complete tool arguments as {"arguments": "<JSON string>"}
  describe('arguments envelope', () => {
    const inner = '{"title": "Пример \\"в кавычках\\"", "content": "<p>\\n</p>"}';
    const envelope = JSON.stringify({ arguments: inner });
    const longApiName = 'save-document-with-a-name-that-does-not-fit-into-the-limit';
    const known = { properties: { content: {}, title: {} }, type: 'object' };

    const resolveCall = (args: string, parameters: any, name?: string, apiName = 'save') => {
      const toolCall = {
        function: { arguments: args, name: name ?? resolver.generate('docs', apiName, 'mcp') },
        id: 'call_1',
        type: 'function' as const,
      };
      const diag = resolver.resolveWithDiagnostics([toolCall], {
        docs: {
          api: [{ description: '', name: apiName, parameters }],
          identifier: 'docs',
          meta: {},
          type: 'mcp' as const,
        },
      });
      expect(diag.resolved).toHaveLength(1);
      return {
        apiName: diag.resolved[0].apiName,
        payload: diag.resolved[0].arguments,
        repaired: diag.repairedArguments.get(toolCall),
      };
    };

    it.each([
      ['a standard name', undefined, 'save'],
      ['a repaired separator', 'docs.save', 'save'],
      ['an MD5-hashed name', undefined, longApiName],
    ])('should unwrap the inner JSON byte for byte for %s', (_, name, apiName) => {
      expect(resolveCall(envelope, known, name, apiName)).toEqual({
        apiName,
        payload: inner,
        repaired: inner,
      });
    });

    it.each(['parameters', 'params'])('should unwrap an envelope named %s', (field) => {
      const { payload } = resolveCall(JSON.stringify({ [field]: inner }), known);
      expect(payload).toBe(inner);
    });

    it.each([
      [
        'the schema declares params',
        JSON.stringify({ params: inner }),
        { properties: { params: {} } },
      ],
      ['the schema declares arguments', envelope, { properties: { arguments: {} } }],
      ['the schema is unknown', envelope, undefined],
      ['the schema has no properties', envelope, { properties: {}, type: 'object' }],
      ['the stream is not complete yet', envelope.slice(0, -2), known],
      ['the inner JSON is not an object', '{"arguments":"[1]"}', known],
    ])('should keep the arguments when %s', (_, args, parameters) => {
      expect(resolveCall(args, parameters)).toEqual({
        apiName: 'save',
        payload: args,
        repaired: undefined,
      });
    });
  });
});
