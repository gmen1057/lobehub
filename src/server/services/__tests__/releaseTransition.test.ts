// @vitest-environment node
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ReleaseTransition, TransitionClosed } from '../releaseTransition';
import { gatewayFetch, isTransitionGateway } from '../transitionGateway';
import { listUserMcpTools } from '../userMcp/gateway';
import { releaseFixture } from './releaseFixture';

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

  it('keeps the legacy transport and does not pause Studio-only tools', async () => {
    const { root } = await releaseFixture();
    const gate = new ReleaseTransition(path.join(root, 'not-installed'));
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

  it.each(['lost', 'progress', 'abort', '504', 'wrong-id', 'timeout'])(
    'preserves an uncertain marker on %s',
    async (failure) => {
      const f = await releaseFixture();
      const send = vi.fn(async () => {
        if (failure === 'lost') throw new Error('disconnected');
        if (failure === '504') return Response.json(reply, { status: 504 });
        if (failure === 'wrong-id') return Response.json({ ...reply, id: 4 });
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
    },
  );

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
