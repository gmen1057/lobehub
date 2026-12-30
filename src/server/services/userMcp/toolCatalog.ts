import { isArckepUserMcpId } from '@lobechat/builtin-tools';
import type { LobeToolManifest } from '@lobechat/context-engine';
import type { ChatToolPayload } from '@lobechat/types';
import { safeParseJSON } from '@lobechat/utils';

import type { UserMcpTool } from './gateway';

export const INLINE_LIMIT = 60;
const INDEX_LIMIT = 24_000;

interface Catalog {
  call: string;
  describe: string;
  names: string[];
}

interface CatalogManifest extends LobeToolManifest {
  userMcpCatalog?: Catalog;
}

export const getUserMcpCatalog = (manifest?: CatalogManifest) =>
  manifest?.type === 'mcp' && isArckepUserMcpId(manifest.identifier)
    ? manifest.userMcpCatalog
    : undefined;

/** Older engine slots only read api. They keep their original safe inline list on rollback. */
export const userMcpTools = (value: unknown): UserMcpTool[] => {
  const manifest = value as { api?: unknown; arckepExtraTools?: unknown } | null;
  if (!Array.isArray(manifest?.api)) return [];
  return Array.isArray(manifest.arckepExtraTools)
    ? [...manifest.api, ...manifest.arckepExtraTools]
    : manifest.api;
};

const freeName = (base: string, names: string[]) => {
  let name = base;
  for (let i = 2; names.includes(name); i++) name = `${base}_${i}`;
  return name;
};

/** Stable definitions across calls, including providers that invalidate the cache on tool changes. */
export const forUserMcpChat = (stored: LobeToolManifest): CatalogManifest => {
  if (stored.type !== 'mcp' || !isArckepUserMcpId(stored.identifier)) return stored;
  const tools = userMcpTools(stored);
  if (tools.length <= INLINE_LIMIT) return stored;

  const names = tools.map((tool) => tool.name);
  const call = freeName('callAction', names);
  const describe = freeName('describeAction', names);
  const signatures = tools
    .map(({ name, parameters }) => {
      const keys = parameters?.required;
      return Array.isArray(keys) &&
        keys.length &&
        keys.every((k) => typeof k === 'string' && /^[\w-]+$/.test(k))
        ? `${name}(${keys.join(',')})`
        : name;
    })
    .join('\n');
  const index = signatures.length <= INDEX_LIMIT ? signatures : names.join('\n');
  const { arckepExtraTools: _extra, ...manifest } = stored as LobeToolManifest & {
    arckepExtraTools?: unknown;
  };
  return {
    ...manifest,
    api: [
      {
        description: `Call one action on this server. Use ${describe} for details before using unfamiliar actions. Actions (required keys in parentheses when shown):\n${index}`,
        name: call,
        parameters: {
          properties: {
            argumentsJson: {
              description: 'A JSON object encoded as a string. Use "{}" for no arguments.',
              type: 'string',
            },
            name: { description: 'Exact action name without parentheses.', type: 'string' },
          },
          required: ['name', 'argumentsJson'],
          type: 'object',
        },
      },
      {
        description: `Read the description and full input schema for one exact action name listed in ${call}. Does not run it.`,
        name: describe,
        parameters: {
          properties: { name: { type: 'string' } },
          required: ['name'],
          type: 'object',
        },
      },
    ],
    userMcpCatalog: { call, describe, names },
  };
};

/**
 * Only expand the execution copy, before intervention checks and retry guards. Preserve the
 * provider's original call in history. Invalid envelopes stay local and cannot name a real action.
 */
export const expandUserMcpCall = (
  tool: ChatToolPayload,
  manifest?: LobeToolManifest,
): ChatToolPayload => {
  const catalog = getUserMcpCatalog(manifest);
  if (
    !catalog ||
    tool.identifier !== manifest?.identifier ||
    tool.apiName !== catalog.call ||
    tool.type !== 'mcp'
  )
    return tool;
  const args = safeParseJSON<{ argumentsJson?: string; name?: string }>(tool.arguments);
  if (!args?.name || !catalog.names.includes(args.name) || typeof args.argumentsJson !== 'string')
    return tool;
  const input = safeParseJSON(args.argumentsJson);
  if (!input || typeof input !== 'object' || Array.isArray(input)) return tool;
  return { ...tool, apiName: args.name, arguments: args.argumentsJson };
};
