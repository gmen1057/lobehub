// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import { releaseFixture } from '@/server/services/__tests__/releaseFixture';

import { MCPClient } from '../client';

const http = { name: 'test', type: 'http', url: 'https://example.test/mcp' } as const;

// Exercise the installed SDK, including its GET after notifications/initialized.
function serveMcp() {
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    if (init?.method === 'GET') {
      requests.push('GET');
      return new Response(null, { status: 405 });
    }

    const { id, method, params } = JSON.parse(String(init?.body));
    requests.push(method);
    if (method === 'initialize') {
      return Response.json({
        id,
        jsonrpc: '2.0',
        result: {
          capabilities: { tools: {} },
          protocolVersion: params.protocolVersion,
          serverInfo: { name: 'test', version: '1' },
        },
      });
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method !== 'tools/call') throw new Error(`Unexpected method: ${method}`);

    const body = new ReadableStream({
      start(controller) {
        const send = (message: object) => {
          const data = JSON.stringify({ jsonrpc: '2.0', ...message });
          controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
        };
        setTimeout(() => {
          send({
            method: 'notifications/progress',
            params: { progress: 1, progressToken: params._meta.progressToken },
          });
        }, 40_000);
        setTimeout(() => {
          send({ id, result: { content: [{ text: 'done', type: 'text' }] } });
          controller.close();
        }, 80_000);
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return requests;
}

describe('MCP standalone event stream', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the gateway POST active through progress and closes the cached client to new calls', async () => {
    const gate = await releaseFixture();
    const requests = serveMcp();
    const client = new MCPClient({
      ...http,
      disableStandaloneSse: true,
      url: 'http://127.0.0.1:8410/mcp/test',
    });
    try {
      await client.initialize();
      vi.useFakeTimers();
      const result = client.callTool('demo', {});
      await vi.waitFor(() => expect(requests).toContain('tools/call'));
      await vi.advanceTimersByTimeAsync(40_000);
      await gate.close();
      expect(await gate.active()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await result).toEqual({ content: [{ text: 'done', type: 'text' }] });
      await expect(client.callTool('demo', {})).rejects.toThrow();
      expect(requests).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
      expect(await gate.active()).toEqual([]);
      expect(await gate.uncertain()).toEqual([]);
    } finally {
      await client.disconnect();
    }
  });

  it('skips the idle GET while POST progress keeps a long Studio call alive', async () => {
    vi.useFakeTimers();
    const requests = serveMcp();
    const client = new MCPClient({ ...http, disableStandaloneSse: true });
    try {
      await client.initialize();
      const result = expect(client.callTool('demo', {})).resolves.toEqual({
        content: [{ text: 'done', type: 'text' }],
      });
      await vi.advanceTimersByTimeAsync(80_000);
      await result;
      expect(requests).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    } finally {
      await client.disconnect();
    }
  });

  it('keeps the standalone GET for ordinary HTTP connectors', async () => {
    const requests = serveMcp();
    const client = new MCPClient(http);
    try {
      await client.initialize();
      expect(requests).toEqual(['initialize', 'notifications/initialized', 'GET']);
    } finally {
      await client.disconnect();
    }
  });
});
