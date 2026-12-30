/**
 * Server-side Agent Tools Engine
 *
 * This module provides the same functionality as the frontend `createAgentToolsEngine`,
 * but fetches data from the database instead of frontend stores.
 *
 * Key differences from frontend:
 * - Gets installed plugins from context (fetched from database)
 * - Gets model capabilities from provided function
 * - No dependency on frontend stores (useToolStore, useAgentStore, etc.)
 */
import { AgentDocumentsManifest } from '@lobechat/builtin-tool-agent-documents';
import { CloudSandboxManifest } from '@lobechat/builtin-tool-cloud-sandbox';
import { KnowledgeBaseManifest } from '@lobechat/builtin-tool-knowledge-base';
import { LocalSystemManifest } from '@lobechat/builtin-tool-local-system';
import { MemoryManifest } from '@lobechat/builtin-tool-memory';
import { MessageManifest } from '@lobechat/builtin-tool-message';
import { RemoteDeviceManifest } from '@lobechat/builtin-tool-remote-device';
import { SkillStoreManifest } from '@lobechat/builtin-tool-skill-store';
import { SkillsManifest, SkillsManifestHeadless } from '@lobechat/builtin-tool-skills';
import { TopicReferenceManifest } from '@lobechat/builtin-tool-topic-reference';
import { WebBrowsingManifest } from '@lobechat/builtin-tool-web-browsing';
import { alwaysOnToolIds, builtinTools, defaultToolIds } from '@lobechat/builtin-tools';
import { createEnableChecker, type LobeToolManifest } from '@lobechat/context-engine';
import { ToolsEngine } from '@lobechat/context-engine';
import debug from 'debug';

import { applyChatFileDeliveryContract } from '@/server/services/mcp/fileDelivery';
import { forUserMcpChat } from '@/server/services/userMcp/toolCatalog';

import {
  type ServerAgentToolsContext,
  type ServerAgentToolsEngineConfig,
  type ServerCreateAgentToolsEngineParams,
} from './types';

export type {
  InstalledPlugin,
  ServerAgentToolsContext,
  ServerAgentToolsEngineConfig,
  ServerCreateAgentToolsEngineParams,
} from './types';

const log = debug('lobe-server:agent-tools-engine');

/**
 * Initialize ToolsEngine with server-side context
 *
 * This is the server-side equivalent of frontend's `createToolsEngine`
 *
 * @param context - Server context with installed plugins and model checker
 * @param config - Optional configuration
 * @returns ToolsEngine instance
 */
export const createServerToolsEngine = (
  context: ServerAgentToolsContext,
  config: ServerAgentToolsEngineConfig = {},
): ToolsEngine => {
  const { enableChecker, additionalManifests = [], defaultToolIds } = config;

  // Get plugin manifests from installed plugins (from database)
  const pluginManifests = context.installedPlugins
    .map((plugin) => plugin.manifest as LobeToolManifest)
    .filter(Boolean)
    .map(forUserMcpChat)
    .map((manifest) => applyChatFileDeliveryContract(manifest, config.nativeToolFiles));

  // Get all builtin tool manifests
  // arckep (19.10.2026): в движке без интерфейса инструменты навыков — вариант без подтверждения человеком
  // и с командами в песочнице E2B (SkillsManifestHeadless); подключает их activateSkill.
  const builtinManifests = builtinTools.map((tool) =>
    isArckepHeadlessTools() && tool.identifier === SkillsManifest.identifier
      ? (SkillsManifestHeadless as LobeToolManifest)
      : (tool.manifest as LobeToolManifest),
  );

  // Combine all manifests
  const allManifests = [...pluginManifests, ...builtinManifests, ...additionalManifests];

  log(
    'Creating ToolsEngine with %d plugin manifests, %d builtin manifests, %d additional manifests',
    pluginManifests.length,
    builtinManifests.length,
    additionalManifests.length,
  );

  return new ToolsEngine({
    defaultToolIds,
    enableChecker,
    functionCallChecker: context.isModelSupportToolUse,
    manifestSchemas: allManifests,
  });
};

/**
 * Create a ToolsEngine for agent chat with server-side context
 *
 * This is the server-side equivalent of frontend's `createAgentToolsEngine`
 *
 * @param context - Server context with installed plugins and model checker
 * @param params - Agent config and model info
 * @returns ToolsEngine instance configured for the agent
 */
/**
 * arckep (17.10.2026): движок без интерфейса (ARCKEP_HEADLESS_TOOLS=1 в .env копии) не навязывает
 * помощникам «skills» и магазин навыков: их команды ждут подтверждения человеком или песочницы,
 * которых в REST-режиме нет, и модель уходит в них вместо встроенного поиска. Активатор остаётся:
 * он подгружает тяжёлые инструменты по требованию (arckepLazyToolIds).
 */
const ARCKEP_HEADLESS_HIDDEN_TOOL_IDS = new Set<string>([
  SkillsManifest.identifier,
  SkillStoreManifest.identifier,
]);
export const isArckepHeadlessTools = () => process.env.ARCKEP_HEADLESS_TOOLS === '1';

export const createServerAgentToolsEngine = (
  context: ServerAgentToolsContext,
  params: ServerCreateAgentToolsEngineParams,
): ToolsEngine => {
  const {
    additionalManifests,
    agentConfig,
    deviceContext,
    globalMemoryEnabled = false,
    hasAgentDocuments = false,
    isBotConversation = false,
    model,
    provider,
  } = params;
  const searchMode = agentConfig.chatConfig?.searchMode ?? 'auto';
  const isSearchEnabled = searchMode !== 'off';
  // arckep (2026-07-16): no SEARCH_PROVIDERS/SEARXNG. Do not auto-enable
  // lobe-web-browsing — native provider search is wired via enabledSearch/:online
  // on the client chat path. Models without native search stay without search.
  const enableAppWebBrowsing = false;

  // Determine runtime mode based on platform
  const isDesktopClient = !!deviceContext?.gatewayConfigured;
  const platform = isDesktopClient ? 'desktop' : 'web';
  const runtimeMode =
    agentConfig.chatConfig?.runtimeEnv?.runtimeMode?.[platform] ??
    (isDesktopClient ? 'local' : 'none');

  log(
    'Creating agent tools engine for model=%s, provider=%s, searchMode=%s, runtimeMode=%s, additionalManifests=%d, deviceGateway=%s',
    model,
    provider,
    searchMode,
    runtimeMode,
    additionalManifests?.length ?? 0,
    !!deviceContext?.gatewayConfigured,
  );

  return createServerToolsEngine(context, {
    nativeToolFiles: provider === 'google' && model === 'gemini-helium',
    // Pass additional manifests (e.g., LobeHub Skills)
    additionalManifests,
    // Add default tools based on configuration
    defaultToolIds,
    enableChecker: createEnableChecker({
      rules: {
        // User-selected plugins
        ...Object.fromEntries((agentConfig.plugins ?? []).map((id) => [id, true])),
        // Always-on builtin tools
        ...Object.fromEntries(
          alwaysOnToolIds.map((id) => [
            id,
            !(isArckepHeadlessTools() && ARCKEP_HEADLESS_HIDDEN_TOOL_IDS.has(id)),
          ]),
        ),
        // System-level rules (may override user selection for specific tools)
        [CloudSandboxManifest.identifier]: runtimeMode === 'cloud',
        [KnowledgeBaseManifest.identifier]: true,
        [TopicReferenceManifest.identifier]: true,
        [LocalSystemManifest.identifier]:
          runtimeMode === 'local' &&
          !!deviceContext?.gatewayConfigured &&
          !!deviceContext?.deviceOnline &&
          !!deviceContext?.autoActivated,
        [MemoryManifest.identifier]: globalMemoryEnabled,
        // Only auto-enable in bot conversations; otherwise let user's plugin selection take effect
        ...(isBotConversation && { [MessageManifest.identifier]: true }),
        [RemoteDeviceManifest.identifier]:
          !!deviceContext?.gatewayConfigured && !deviceContext?.autoActivated,
        [AgentDocumentsManifest.identifier]: hasAgentDocuments,
        [WebBrowsingManifest.identifier]: isSearchEnabled && enableAppWebBrowsing,
      },
    }),
  });
};
