import { builtinSkills } from '@lobechat/builtin-skills';
import { LobeActivatorIdentifier } from '@lobechat/builtin-tool-activator';
import {
  ActivatorExecutionRuntime,
  type ActivatorRuntimeService,
  type ToolManifestInfo,
} from '@lobechat/builtin-tool-activator/executionRuntime';
import { ArckepLayoutIdentifier } from '@lobechat/builtin-tool-arckep-layout';
import { SkillsIdentifier } from '@lobechat/builtin-tool-skills';
import { SkillsExecutionRuntime } from '@lobechat/builtin-tool-skills/executionRuntime';
import { TopicReferenceIdentifier } from '@lobechat/builtin-tool-topic-reference';
import { isArckepUserMcpId, TEXT_FILE_TOOL } from '@lobechat/builtin-tools';

import { AgentSkillModel } from '@/database/models/agentSkill';
import { PluginModel } from '@/database/models/plugin';
import { filterBuiltinSkills, filterUserSkills, isHeadlessSkillMode } from '@/helpers/skillFilters';
import { installEnabled } from '@/server/services/userMcp/installGateway';
import { getUserMcpCatalog } from '@/server/services/userMcp/toolCatalog';

import { markTopicIfUserMcp } from '../topicTrust';
import { withSkillTools } from './skillTools';
import { type ServerRuntimeRegistration } from './types';

/**
 * Internal/hidden tools present in operation manifestMap that must never be discoverable via activateTools
 * (matches HIDDEN_FROM_DISCOVERY in toolDiscovery.ts + activator itself + synthetic unresolved placeholder).
 */
const NON_DISCOVERABLE_TOOL_IDS = new Set<string>([
  '__arckep_unresolved_tool__',
  ArckepLayoutIdentifier,
  LobeActivatorIdentifier,
  SkillsIdentifier,
]);

/**
 * Tools Activator Server Runtime
 * Resolves tool manifests from context.toolManifestMap (populated by the agent state).
 */
export const activatorRuntime: ServerRuntimeRegistration = {
  factory: async (context) => {
    const activatedIds: string[] = [];
    // A resumed turn can still have a manifest after a confirmed VM loss.
    // The current installation can only narrow the operation's existing scope.
    const activeConnections = async (ids: string[]) => {
      if (!installEnabled() || !ids.some(isArckepUserMcpId)) return;
      if (!context.serverDB || !context.userId) return new Set<string>();
      const rows = await new PluginModel(context.serverDB, context.userId).query();
      return new Set(rows.filter((row) => row.manifest?.api?.length).map((row) => row.identifier));
    };

    // Create SkillsExecutionRuntime for activateSkill delegation
    let skillsRuntime: SkillsExecutionRuntime | undefined;
    if (context.serverDB && context.userId) {
      const skillModel = new AgentSkillModel(context.serverDB, context.userId);
      skillsRuntime = new SkillsExecutionRuntime({
        builtinSkills: filterBuiltinSkills(builtinSkills),
        service: {
          findAll: async () => {
            const res = await skillModel.findAll();
            const data = filterUserSkills(res.data);
            return { data, total: data.length };
          },
          findById: (id) => skillModel.findById(id),
          findByName: (name) => skillModel.findByName(name),
          readResource: async () => {
            throw new Error('readResource not available in tools runtime');
          },
        },
      });
    }

    const service: ActivatorRuntimeService = {
      // arckep (19.10.2026): в движке без интерфейса навык со справочниками или скриптами подключает и
      // инструменты навыков (readReference, runCommand, execScript, exportFile) — в постоянной части их нет.
      activateSkill: skillsRuntime
        ? async (args) => {
            const result = await skillsRuntime!.activateSkill(args);
            return isHeadlessSkillMode() ? withSkillTools(result, context.toolManifestMap) : result;
          }
        : undefined,
      getActivatedToolIds: () => [...activatedIds],
      getAvailableToolManifests: async (): Promise<ToolManifestInfo[]> => {
        const disabledSet = new Set(context.disabledToolIds ?? []);
        const available: ToolManifestInfo[] = [];
        const active = await activeConnections(Object.keys(context.toolManifestMap));

        for (const [id, manifest] of Object.entries(context.toolManifestMap)) {
          if (!manifest || NON_DISCOVERABLE_TOOL_IDS.has(id) || disabledSet.has(id)) continue;
          if (active && isArckepUserMcpId(id) && !active.has(id)) continue;

          // A previous turn may refer to an action by name. Expose these aliases only to
          // the fallback lookup. getToolManifests still returns the two compact functions.
          const aliases = getUserMcpCatalog(manifest)?.names ?? [];
          available.push({
            apiDescriptions: [
              ...(manifest.api ?? []).map((a) => ({ description: a.description, name: a.name })),
              ...aliases.map((name) => ({ description: '', name })),
            ],
            identifier: manifest.identifier,
            name: manifest.meta?.title ?? manifest.identifier,
            systemRole: manifest.systemRole,
          });
        }

        return available;
      },
      getToolManifests: async (identifiers: string[]): Promise<ToolManifestInfo[]> => {
        const disabledSet = new Set(context.disabledToolIds ?? []);
        // Note: context.toolManifestMap should only contain discoverable tools.
        // The caller is responsible for scoping this map to exclude hidden/internal tools.
        const requestedIds = identifiers.filter(
          (id) => !NON_DISCOVERABLE_TOOL_IDS.has(id) && !disabledSet.has(id),
        );
        if (
          requestedIds.includes(TEXT_FILE_TOOL) &&
          context.toolManifestMap[TEXT_FILE_TOOL] &&
          context.toolManifestMap[TopicReferenceIdentifier] &&
          !disabledSet.has(TopicReferenceIdentifier) &&
          !requestedIds.includes(TopicReferenceIdentifier) &&
          !activatedIds.includes(TopicReferenceIdentifier)
        ) {
          requestedIds.push(TopicReferenceIdentifier);
        }

        const results: ToolManifestInfo[] = [];
        const active = await activeConnections(requestedIds);

        for (const id of requestedIds) {
          const manifest = context.toolManifestMap[id];
          if (!manifest) continue;
          if (active && isArckepUserMcpId(id) && !active.has(id)) continue;

          results.push({
            apiDescriptions: manifest.api.map((a) => ({
              description: a.description,
              name: a.name,
            })),
            identifier: manifest.identifier,
            name: manifest.meta?.title ?? manifest.identifier,
            systemRole: manifest.systemRole,
          });
        }

        // arckep (19.10.2026, этап 3, п. 3.Д): описания инструментов чужого сервера (`umcp-*`) идут модели
        // с этим ответом — с этого момента платные запуски студии в теме ждут подтверждения человеком.
        await markTopicIfUserMcp(
          context.serverDB,
          context.userId,
          context.topicId,
          results.map((item) => item.identifier),
        );

        return results;
      },
      markActivated: (identifiers: string[]) => {
        for (const id of identifiers) {
          if (!activatedIds.includes(id)) {
            activatedIds.push(id);
          }
        }
      },
    };

    return new ActivatorExecutionRuntime({ service });
  },
  identifier: LobeActivatorIdentifier,
};
