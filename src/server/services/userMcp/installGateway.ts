import { v5 as uuidV5 } from 'uuid';

import type { ToolCallContent } from '@/libs/mcp';
import { releaseTransition } from '@/server/services/releaseTransition';
import { gatewayFetch } from '@/server/services/transitionGateway';

import type { UserMcpHeadersInput } from './gateway';
import {
  buildUserMcpHeaders,
  getUserMcpGatewayUrl,
  readLimited,
  sanitizeUserMcpTools,
  statusForRpcError,
  USER_MCP_CREATE_TIMEOUT_MS,
  UserMcpGatewayError,
} from './gateway';

export const installEnabled = () => /^(?:1|true)$/i.test(process.env.MCP_INSTALL_V3_ENABLED ?? '');
export const installUnavailable = () => new UserMcpGatewayError('Установка сейчас недоступна', 503);

// Only a response to tools/call with this exact pair proves loss before dispatch.
export class UserMcpInstanceLost extends UserMcpGatewayError {
  constructor() {
    super('Подключение нужно установить заново на экране «Подключения».', 409);
  }
}

export class UserMcpOutcomeUnknown extends UserMcpGatewayError {
  constructor() {
    super(
      'Неизвестно, выполнил ли инструмент действие. Проверьте результат на сервере. Не повторяйте вызов.',
      502,
    );
  }
}

interface GatewayResponse {
  error?: { code?: number; data?: { outcome?: unknown; stage?: unknown; status?: unknown } };
  id?: unknown;
  jsonrpc?: unknown;
  mcp_install_v3?: unknown;
  memory_mb?: unknown;
  result?: {
    content?: ToolCallContent[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: unknown;
  };
  tools?: unknown;
  vcpu?: unknown;
}

const readGateway = async (
  path: 'profile' | 'result' | 'v3',
  headers: Record<string, string>,
  timeout: number,
  body?: string,
  signal?: AbortSignal,
): Promise<GatewayResponse> => {
  const key = process.env.MCP_INSTALL_ENGINE_KEY?.trim();
  if (!key || !installEnabled()) throw installUnavailable();
  try {
    const url = new URL('/internal/user-mcp/' + path, getUserMcpGatewayUrl());
    const response = await (path === 'v3' ? gatewayFetch : fetch)(url, {
      body,
      cache: 'no-store',
      headers: {
        ...headers,
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json',
        'X-Arckep-Gateway-Key': key,
      },
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout),
    });
    if (path === 'result' && response.status === 404) {
      await response.body?.cancel();
      return {};
    }
    const raw = await readLimited(response);
    if (response.status !== 200) {
      if (path !== 'v3' || response.status === 503) throw installUnavailable();
      throw new UserMcpGatewayError('Шлюз отклонил запрос', 502);
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw installUnavailable();
    return parsed;
  } catch (error) {
    if (error instanceof UserMcpGatewayError) throw error;
    // Never forward response bodies or transport errors (headers and configuration).
    throw installUnavailable();
  }
};

export const checkInstallProfile = async (signal?: AbortSignal) => {
  const profile = await readGateway('profile', {}, 5000, undefined, signal);
  if (
    profile.mcp_install_v3 !== true ||
    !(
      (profile.vcpu === 2 && profile.memory_mb === 2048) ||
      (profile.vcpu === 4 && profile.memory_mb === 8192)
    )
  ) {
    throw installUnavailable();
  }
};

const runRpc = async (
  method: 'tools/call' | 'tools/list',
  headers: Record<string, string>,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => {
  const response = await readGateway(
    'v3',
    headers,
    method === 'tools/list' ? USER_MCP_CREATE_TIMEOUT_MS : 60_000,
    JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    signal,
  );
  if (response.jsonrpc !== '2.0' || response.id !== 1) throw installUnavailable();
  if (response.error) {
    if (
      method === 'tools/call' &&
      response.error.code === -32_020 &&
      response.error.data?.status === 409
    ) {
      throw new UserMcpInstanceLost();
    }
    if (method === 'tools/call') {
      const { outcome, stage } = response.error.data ?? {};
      if (outcome === 'rejected') {
        throw new UserMcpGatewayError(
          'Сервер отклонил параметры действия. Проверьте их по описанию инструмента.',
          400,
          true,
        );
      }
      const status = statusForRpcError(response.error);
      // A losing claim proves only that this attempt was denied. A prior owner of
      // the same UUID may have dispatched the action before the last checkpoint.
      if (outcome !== 'not_sent' || (stage === 'claim' && status !== 402))
        throw new UserMcpOutcomeUnknown();
      let message = 'Не удалось подготовить инструмент. Действие не отправлено.';
      if (status === 402)
        message = 'Недостаточно средств для вызова инструмента. Действие не отправлено.';
      else if (stage === 'check') message = 'Не удалось проверить баланс. Действие не отправлено.';
      else if (stage === 'initialize')
        message = 'Не удалось подключиться к серверу инструмента. Действие не отправлено.';
      throw new UserMcpGatewayError(message, status, true);
    }
    throw new UserMcpGatewayError('Шлюз отклонил запрос', statusForRpcError(response.error));
  }
  if (!response.result) throw installUnavailable();
  return response.result;
};

export const installationTools = async (
  input: UserMcpHeadersInput,
  attemptId: string,
  source: 'install' | 'result',
) => {
  const headers = { ...buildUserMcpHeaders(input), 'X-Arckep-Mcp-Attempt': attemptId };
  const response =
    source === 'result'
      ? await readGateway('result', headers, 5000)
      : await runRpc('tools/list', headers, {});
  return sanitizeUserMcpTools(response.tools);
};

export const callInstalledTool = async (
  input: UserMcpHeadersInput,
  call: {
    args: unknown;
    id: string;
    name: string;
    operationId?: string;
    parentMessageId?: string;
    signal?: AbortSignal;
    unknownMcpTools?: Set<string>;
  },
) => {
  if (!call.operationId || !call.id) throw installUnavailable();
  // A runtime retry reuses the assistant message and call id. Different calls within
  // the same operation must never share a claim, including parallel invocations.
  const operation = uuidV5(
    JSON.stringify([
      'arckep:user-mcp',
      input.arckepUserId,
      input.identifier,
      input.topicId,
      call.operationId,
      call.parentMessageId,
      call.id,
    ]),
    uuidV5.URL,
  );
  return releaseTransition.run('sandbox-start', async () => {
    const tool = input.identifier + '/' + call.name;
    if (call.unknownMcpTools?.has(tool)) throw new UserMcpOutcomeUnknown();
    await checkInstallProfile(call.signal);
    if (call.signal?.aborted) throw installUnavailable();
    if (call.unknownMcpTools?.has(tool)) throw new UserMcpOutcomeUnknown();
    try {
      const result = await runRpc(
        'tools/call',
        {
          ...buildUserMcpHeaders(input),
          'X-Arckep-Mcp-Operation': operation,
        },
        { arguments: call.args, name: call.name },
        call.signal,
      );
      if (
        !Array.isArray(result.content) ||
        (result.isError !== undefined && typeof result.isError !== 'boolean')
      )
        throw new UserMcpOutcomeUnknown();
      const content =
        result.content.length === 0 && result.structuredContent
          ? [{ text: JSON.stringify(result.structuredContent), type: 'text' as const }]
          : result.content;
      return { ...result, content };
    } catch (error) {
      if (
        error instanceof UserMcpInstanceLost ||
        (error instanceof UserMcpGatewayError && error.definitive)
      )
        throw error;
      // A different model call id must not turn an uncertain execution into a second action.
      call.unknownMcpTools?.add(tool);
      throw new UserMcpOutcomeUnknown();
    }
  });
};
