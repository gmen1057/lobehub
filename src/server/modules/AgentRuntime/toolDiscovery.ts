import { LobeActivatorIdentifier } from '@lobechat/builtin-tool-activator';
import { ArckepLayoutIdentifier } from '@lobechat/builtin-tool-arckep-layout';
import { SkillsIdentifier } from '@lobechat/builtin-tool-skills';
import type { LobeToolManifest } from '@lobechat/context-engine';

import type { OperationToolSet } from '@/server/services/agentRuntime/types';

/**
 * arckep (19.10.2026): манифест есть в карте операции, но в <available_tools> не показывается — модель
 * получает эти инструменты от `activateSkill`, а не выбирает сама. Сейчас так скрыты инструменты навыков
 * и проверка/запись HTML-артефактов (`arckep-layout`).
 */
const HIDDEN_FROM_DISCOVERY = new Set<string>([ArckepLayoutIdentifier, SkillsIdentifier]);

/** Что модель может подключить сама: есть в карте операции, ещё не включено, не выключено человеком. */
export const discoverableToolIds = (
  { disabledToolIds = [], manifestMap }: Pick<OperationToolSet, 'disabledToolIds' | 'manifestMap'>,
  enabledToolIds: readonly string[],
): string[] =>
  Object.keys(manifestMap).filter(
    (id) =>
      !enabledToolIds.includes(id) &&
      !disabledToolIds.includes(id) &&
      !HIDDEN_FROM_DISCOVERY.has(id),
  );

export const toToolDiscoveryMeta = (identifier: string, manifest: LobeToolManifest) => ({
  description: manifest.meta?.description || '',
  identifier,
  name: manifest.meta?.title || identifier,
});

export const buildToolDiscoveryConfig = (
  operationToolSet: OperationToolSet,
  enabledToolIds: string[],
) => {
  if (!enabledToolIds.includes(LobeActivatorIdentifier)) return undefined;

  const { manifestMap, offeredToolIds } = operationToolSet;
  const discoverable = discoverableToolIds(operationToolSet, enabledToolIds);
  // Список стоит перед первым сообщением темы: позже он не растёт и не переставляется (aiAgent/promptTurn.ts).
  const ids = offeredToolIds?.filter((id) => discoverable.includes(id)) ?? discoverable;
  if (ids.length === 0) return undefined;

  return { availableTools: ids.map((id) => toToolDiscoveryMeta(id, manifestMap[id])) };
};
