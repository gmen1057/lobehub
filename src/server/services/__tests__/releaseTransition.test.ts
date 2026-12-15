// @vitest-environment node
import { cp, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ReleaseTransition, TransitionClosed } from '../releaseTransition';
import { gatewayFetch, isTransitionGateway } from '../transitionGateway';
import { listUserMcpTools } from '../userMcp/gateway';
import { releaseFixture } from './releaseFixture';

vi.mock('@/server/modules/ModelRuntime/undiciDispatcher', () => ({
  ensureServerUndiciDispatcher: vi.fn(),
}));
vi.mock('../sandboxJobs/slotState', () => ({ initEngineSlotStateFromDisk: vi.fn() }));
vi.mock('@/libs/debug-file-logger', () => ({}));

const rpc = {
  body: JSON.stringify({ id: 3, jsonrpc: '2.0', method: 'tools/list' }),
  method: 'POST',
};
const reply = { id: 3, jsonrpc: '2.0', result: { tools: [] } };
const url = 'http://127.0.0.1:8410/mcp/test';
const progress = 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n';

describe('release transition', () => {
  it('finishes the existing gateway handshake and all pages after a concurrent close', async () => {
    const gate = await releaseFixture();
    const send = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const { id, method, params } = JSON.parse(String(init?.body));
      if (method === 'initialize') {
        await gate.close();
        return Response.json({ id, jsonrpc: '2.0', result: {} });
      }
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      expect(method).toBe('tools/list');
      const result = params?.cursor
        ? { tools: [{ name: 'b' }] }
        : { nextCursor: 'next', tools: [{ name: 'a' }] };
      return Response.json({ id, jsonrpc: '2.0', result });
    });
    const list = () => listUserMcpTools({ fetchImpl: send as typeof fetch, headers: {}, url });
    expect((await list()).map((tool) => tool.name)).toEqual(['a', 'b']);
    await expect(list()).rejects.toMatchObject({ status: 503 });
    expect(send).toHaveBeenCalledTimes(4);
    expect(await gate.active()).toEqual([]);
    expect(await gate.uncertain()).toEqual([]);
  });

  it('does not dispatch a creation after the reserved deadline', async () => {
    const send = vi.fn();
    await expect(
      listUserMcpTools({ dispatchDeadline: 0, fetchImpl: send as typeof fetch, headers: {}, url }),
    ).rejects.toMatchObject({ definitive: true, status: 504 });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the legacy transport and does not pause Studio-only tools', async () => {
    const { root } = await releaseFixture();
    const gate = new ReleaseTransition(path.join(root, 'not-installed'));
    await gate.observe();
    const run = vi.fn(async () => 'ok');
    expect(await gate.run('sandbox-start', run)).toBe('ok');
    expect(isTransitionGateway(url)).toBe(true);
    expect(isTransitionGateway('http://127.0.0.1:8422/mcp')).toBe(false);
  });

  it('closes before dispatch, retains a nested operation and checks the next generation', async () => {
    const f = await releaseFixture();
    const child = Promise.withResolvers<void>();
    const send = vi.fn(async () => Response.json(reply));
    const op = await f.gate.run('sandbox-start', async () => {
      await f.close();
      return {
        task: f.gate.run('sandbox-start', async () => {
          await child.promise;
          return (await gatewayFetch(url, rpc, send)).json();
        }),
      };
    });
    const [id] = await f.active();
    expect(id).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
    expect(await readFile(path.join(f.root, 'sandbox-start', 'active', id), 'utf8')).toBe('');
    await expect(gatewayFetch(url, rpc, send)).rejects.toThrow(TransitionClosed);
    expect(send).not.toHaveBeenCalled();
    child.resolve();
    expect(await op.task).toEqual(reply);
    expect(await f.active()).toEqual([]);
    expect(await f.uncertain()).toEqual([]);
    await f.open();
    await (await gatewayFetch(url, rpc, send)).json();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not finish on headers, SSE progress, another id or half an event', async () => {
    const f = await releaseFixture();
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const send = vi.fn(
      async () =>
        new Response(stream.readable, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const response = await gatewayFetch(url, rpc, send);
    const text = response.text();
    const encode = (s: string) => new TextEncoder().encode(s);
    await writer.write(encode(progress + 'data: ' + JSON.stringify({ ...reply, id: 4 }) + '\n\n'));
    await f.close();
    await writer.write(encode('data: ' + JSON.stringify(reply) + '\r\n'));
    expect(await f.active()).toHaveLength(1);
    await writer.write(encode('\r\n'));
    await writer.close();
    expect(await text).toContain(progress);
    expect(await f.active()).toEqual([]);
    expect(await f.uncertain()).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['lost', 'progress', 'abort', '504', 'wrong-id', 'timeout', 'internal', 'sse-internal'])(
    'preserves an uncertain marker on %s',
    async (failure) => {
      const f = await releaseFixture();
      const send = vi.fn(async () => {
        if (failure === 'lost') throw new Error('disconnected');
        if (failure === '504') return Response.json(reply, { status: 504 });
        if (failure === 'wrong-id') return Response.json({ ...reply, id: 4 });
        if (failure === 'internal' || failure === 'sse-internal') {
          const body = { error: { code: -32603, message: 'internal' }, id: 3, jsonrpc: '2.0' };
          if (failure === 'internal') return Response.json(body);
          return new Response(progress + 'data: ' + JSON.stringify(body) + '\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (failure === 'timeout')
          return Response.json({
            id: 3,
            jsonrpc: '2.0',
            error: { code: -32000, data: { status: 504 }, message: 'timeout' },
          });
        return new Response(progress, { headers: { 'Content-Type': 'text/event-stream' } });
      });
      const attempt = await f.gate.attempt(async () => {
        const response = await gatewayFetch(url, rpc, send).catch(() => undefined);
        if (failure === 'abort') await response?.body?.cancel();
        else await response?.text().catch(() => undefined);
      });
      expect(attempt.gateway).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await f.active()).toEqual([]);
      const ids = await f.uncertain();
      expect(ids).toHaveLength(1);
      expect(await readFile(path.join(f.root, 'sandbox-start', 'uncertain', ids[0]), 'utf8')).toBe(
        '',
      );
      await f.close();
      await expect(gatewayFetch(url, rpc, send)).rejects.toThrow(TransitionClosed);
      await f.open();
      await f.gate.run('sandbox-start', async () => 1);
      expect(await f.uncertain()).toEqual(ids);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([400, 403, 404, 413, 408, 409, 422, 429])(
    'checks gateway HTTP %i without replay',
    async (status) => {
      const f = await releaseFixture();
      const send = vi.fn(async () => new Response(null, { status }));
      await gatewayFetch(url, rpc, send);
      expect(await f.uncertain()).toHaveLength([400, 403, 404, 413].includes(status) ? 0 : 1);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [-32600, undefined, true],
    [-32603, 400, false],
    [-32603, 402, false],
    [-32603, undefined, false],
    [-32602, 408, false],
    [-32011, 402, true],
    [-32017, 429, true],
    [-32019, 422, true],
    [-32020, 409, true],
    [-32015, 503, false],
    [-32014, 408, false],
    [-32018, 409, false],
    [-32001, undefined, false],
  ] as const)('checks RPC %s with status %s', async (code, status, known) => {
    const f = await releaseFixture();
    const body = { error: { code, data: { status }, message: 'error' }, id: 3, jsonrpc: '2.0' };
    const send = vi.fn(async () => Response.json(body));
    const method = code === -32020 ? 'tools/call' : 'tools/list';
    const response = await gatewayFetch(
      url,
      { ...rpc, body: JSON.stringify({ id: 3, jsonrpc: '2.0', method }) },
      send,
    );
    expect((await response.json()).error.code).toBe(code);
    expect(await f.uncertain()).toHaveLength(known ? 0 : 1);
    expect(send).toHaveBeenCalledTimes(1);

    if (method === 'tools/list') {
      const list = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body));
        if (request.method === 'initialize')
          return Response.json({ id: request.id, jsonrpc: '2.0', result: {} });
        if (request.method === 'notifications/initialized')
          return new Response(null, { status: 202 });
        return Response.json({ ...body, id: request.id });
      });
      await expect(
        listUserMcpTools({ fetchImpl: list as typeof fetch, headers: {}, url }),
      ).rejects.toMatchObject({ definitive: known });
      expect(list).toHaveBeenCalledTimes(3);
    }
  });

  it.each([
    ['notifications/initialized', undefined, 202, true],
    ['tools/call', undefined, 202, false],
    ['tools/call', 3, 202, false],
    ['tools/list', 3, 204, false],
  ] as const)('checks empty replies to %s id=%s status=%s', async (method, id, status, known) => {
    const f = await releaseFixture();
    const send = vi.fn(async () => new Response(null, { status }));
    await gatewayFetch(url, { ...rpc, body: JSON.stringify({ id, jsonrpc: '2.0', method }) }, send);
    expect(await f.uncertain()).toHaveLength(known ? 0 : 1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(['.', 'mcp-rights', 'sandbox-start/active', 'mcp-rights/uncertain'])(
    'observes %s before a cold standby accepts any request',
    async (relative) => {
      const f = await releaseFixture();
      vi.stubEnv('NEXT_RUNTIME', 'nodejs');
      vi.stubEnv('ARCKEP_SKIP_BACKGROUND_AUTOSTART', '1');
      try {
        const { register } = await import('@/instrumentation');
        await register();
      } finally {
        vi.unstubAllEnvs();
      }
      const dir = path.resolve(f.root, relative);
      await rename(dir, dir + '-retired');
      const work = vi.fn(async () => true);
      await expect(f.gate.run('mcp-rights', work)).rejects.toThrow(TransitionClosed);
      await cp(dir + '-retired', dir, { recursive: true });
      await expect(f.gate.run('sandbox-start', work)).rejects.toThrow(TransitionClosed);
      expect(work).not.toHaveBeenCalled();
    },
  );

  it('retains the original active marker if a dispute cannot be recorded', async () => {
    const f = await releaseFixture();
    await f.gate.run('mcp-rights', async () => {
      const [id] = await f.active('mcp-rights');
      await writeFile(path.join(f.root, 'mcp-rights', 'uncertain', id), 'existing', { flag: 'wx' });
      f.gate.uncertainWrite();
    });
    const [id] = await f.active('mcp-rights');
    expect(await f.uncertain('mcp-rights')).toEqual([id]);
    expect(await readFile(path.join(f.root, 'mcp-rights', 'uncertain', id), 'utf8')).toBe(
      'existing',
    );
  });

  it('does not release a disputed write on close or reopen', async () => {
    const f = await releaseFixture();
    await expect(
      f.gate.run('mcp-rights', async () => {
        throw new Error('disconnected');
      }),
    ).rejects.toThrow('disconnected');
    const disputed = await f.uncertain('mcp-rights');
    expect(disputed).toHaveLength(1);
    await f.close('mcp-rights');
    await expect(f.gate.run('mcp-rights', async () => 1)).rejects.toThrow(TransitionClosed);
    await f.open('mcp-rights');
    await f.gate.run('mcp-rights', async () => 1);
    expect(await f.uncertain('mcp-rights')).toEqual(disputed);
    expect(await f.active('mcp-rights')).toEqual([]);
  });

  it('rejects missing or corrupted state and loss of an installed root', async () => {
    const f = await releaseFixture();
    const work = vi.fn(async () => true);
    await writeFile(path.join(f.root, 'mcp-rights', 'state'), 'open\n');
    await expect(f.gate.run('sandbox-start', work)).rejects.toThrow(TransitionClosed);
    await f.open('mcp-rights');
    await rename(path.join(f.root, 'sandbox-start', 'uncertain'), path.join(f.root, 'moved'));
    await expect(f.gate.run('sandbox-start', work)).rejects.toThrow(TransitionClosed);
    await rename(f.root, f.root + '-removed');
    await expect(f.gate.run('sandbox-start', work)).rejects.toThrow(TransitionClosed);
    expect(work).not.toHaveBeenCalled();
  });
});
