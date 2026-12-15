import { releaseTransition } from './releaseTransition';

// Only the shared gateway is paused. The Studio MCP endpoint is independent.
export function isTransitionGateway(url: unknown) {
  if (typeof url !== 'string' && !(url instanceof URL)) return false;
  const origin = URL.parse(String(url))?.origin;
  return Boolean(
    origin &&
    [
      'http://127.0.0.1:8410',
      process.env.ARCKEP_MCP_GATEWAY_URL_PREFIX,
      process.env.USER_MCP_GATEWAY_URL,
      process.env.E2B_GATEWAY_URL,
    ].some((candidate) => candidate && URL.parse(candidate)?.origin === origin),
  );
}

function parse(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

// The shared gateway's user-mcp-errors contract pairs a code with a status.
// A definitive rejection ends observation, but never authorizes a replay.
export function definitiveError(code: number, status: unknown, method: string) {
  switch (code) {
    case -32_700:
    case -32_600:
    case -32_601:
    case -32_602: {
      return status === undefined || status === 400;
    }
    case -32_010: // configuration
    case -32_012: {
      // forbidden address
      return status === 400;
    }
    case -32_011: {
      // balance
      return status === 402;
    }
    case -32_017: {
      // busy
      return status === 429;
    }
    case -32_019: {
      // completed list, no tools
      return status === 422 && method === 'tools/list';
    }
    case -32_020: {
      // missing VM before the call
      return status === 409 && method === 'tools/call';
    }
    default: {
      // Includes -32603 (internal exception even without data), timeouts,
      // a startup still running in the background and unknown error codes.
      return false;
    }
  }
}

// Observe the same bytes as the caller without cloning or eagerly draining a
// response. The SDK can resolve on a complete SSE event before the stream ends.
function observe(
  response: Response,
  request: { id: unknown; method: string },
  finish: (known: boolean) => Promise<void>,
) {
  const sse = response.headers.get('content-type')?.includes('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal = false;
  const inspect = async (raw: string) => {
    const reply = parse(raw);
    if (
      reply?.jsonrpc !== '2.0' ||
      reply.id !== request.id ||
      reply.method ||
      ('error' in reply && 'result' in reply)
    )
      return;
    const error = reply.error;
    if (error && Number.isInteger(error.code) && typeof error.message === 'string') {
      terminal = true;
      const status = error.data?.status ?? error.data?.httpStatus;
      await finish(definitiveError(error.code, status, request.method));
    } else if (
      reply.result &&
      typeof reply.result === 'object' &&
      (request.method !== 'tools/list' || Array.isArray(reply.result.tools)) &&
      (request.method !== 'tools/call' || Array.isArray(reply.result.content))
    ) {
      terminal = true;
      await finish(true);
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async cancel(reason) {
      await finish(false);
      await reader.cancel(reason);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!terminal) {
          buffer += decoder.decode(value, { stream: !done });
          // Larger replies still go through the caller's existing bounds.
          if (buffer.length > 36 * 1024 * 1024) {
            await finish(false);
            terminal = true;
            buffer = '';
          } else if (sse) {
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = frames.pop()!;
            for (const frame of frames) {
              await inspect(
                frame
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith('data:'))
                  .map((line) => line.slice(5).trimStart())
                  .join('\n'),
              );
            }
          } else if (done) {
            await inspect(buffer);
          }
        }
        if (!done) return controller.enqueue(value);
        if (!terminal)
          throw new Error('Не удалось подтвердить завершение операции. Не повторяйте вызов.');
        controller.close();
      } catch (error) {
        await finish(false);
        controller.error(error);
      }
    },
  });
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

// Both gateway versions send these HTTP statuses only before handleMCP.
// Tool failures use JSON-RPC over 200. Other 4xx, notably 408, are ambiguous.
export const rejectedBeforeDispatch = (url: string | URL, response: Response) =>
  !response.redirected &&
  isTransitionGateway(url) &&
  [400, 403, 404, 413].includes(response.status);

export const gatewayFetch = (
  url: string | URL,
  init: RequestInit = {},
  send: (url: string | URL, init: RequestInit) => Promise<Response> = fetch,
) =>
  releaseTransition.run('sandbox-start', async () => {
    const finish = releaseTransition.holdGateway();
    if (!finish) return send(url, init);
    try {
      const response = await send(url, init);
      // GET streams do not dispatch work. A notification has no response id.
      if (init.method?.toUpperCase() !== 'POST') {
        await finish(true);
        return response;
      }
      const request = typeof init.body === 'string' && parse(init.body);
      if (response.status >= 500) {
        await finish(false);
        await response.body?.cancel();
        throw new Error('Шлюз не подтвердил завершение операции. Не повторяйте вызов.');
      }
      if (!response.ok) {
        await finish(rejectedBeforeDispatch(url, response));
        return response;
      }
      if (response.status !== 200 || !response.body || request?.id == null) {
        await finish(
          response.status === 202 &&
            request?.id === undefined &&
            request?.method === 'notifications/initialized',
        );
        return response;
      }
      return observe(response, request, finish);
    } catch (error) {
      await finish(false);
      throw error;
    }
  });
