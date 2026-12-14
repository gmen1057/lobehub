import { ARCKEP_FIGMA_PLAYBOOK_PROMPT } from '@lobechat/prompts';
import type { BuiltinServerRuntimeOutput } from '@lobechat/types';

import type { ActivatedToolInfo, ActivateSkillParams, ActivateToolsParams } from '../types';

export interface ToolManifestInfo {
  apiDescriptions: Array<{ description: string; name: string }>;
  avatar?: string;
  identifier: string;
  name: string;
  systemRole?: string;
}

export interface ActivatorRuntimeService {
  activateSkill?: (args: ActivateSkillParams) => Promise<BuiltinServerRuntimeOutput>;
  getActivatedToolIds: () => string[];
  /**
   * Read-only list of discoverable tool manifests in the current operation.
   * Used solely to resolve unambiguous function names (e.g. "web_search" -> "mcp-arckep-studio-web")
   * without triggering activation side effects on unrequested connectors.
   */
  getAvailableToolManifests?: () => Promise<ToolManifestInfo[]>;
  getToolManifests: (identifiers: string[]) => Promise<ToolManifestInfo[]>;
  markActivated: (identifiers: string[]) => void;
}

const pushUnique = (list: string[], value: string) => {
  if (!list.includes(value)) list.push(value);
};

const resolveFunctionToManifests = (
  requested: string,
  availableManifests: ToolManifestInfo[],
): ToolManifestInfo[] => {
  const trimmed = requested.trim();
  if (!trimmed) return [];

  const exactApiMatches = availableManifests.filter((manifest) =>
    manifest.apiDescriptions.some((api) => api.name === trimmed),
  );
  if (exactApiMatches.length > 0) return exactApiMatches;

  const byIdentifier = new Map(
    availableManifests.map((manifest) => [manifest.identifier, manifest]),
  );
  for (const sep of ['____', '/', '.', ':'] as const) {
    const sepIdx = trimmed.indexOf(sep);
    if (sepIdx <= 0) continue;
    const prefix = trimmed.slice(0, sepIdx);
    const rest = trimmed.slice(sepIdx + sep.length);
    const apiName = sep === '____' ? rest.split('____')[0] : rest;
    if (!apiName) continue;
    const candidate = byIdentifier.get(prefix);
    if (candidate && candidate.apiDescriptions.some((api) => api.name === apiName)) {
      return [candidate];
    }
  }

  return [];
};

export interface ActivatorExecutionRuntimeOptions {
  service: ActivatorRuntimeService;
}

export class ActivatorExecutionRuntime {
  private service: ActivatorRuntimeService;

  constructor(options: ActivatorExecutionRuntimeOptions) {
    this.service = options.service;
  }

  async activateSkill(args: ActivateSkillParams): Promise<BuiltinServerRuntimeOutput> {
    if (!this.service.activateSkill) {
      return {
        content: 'Skill activation is not available.',
        success: false,
      };
    }

    return this.service.activateSkill(args);
  }

  async activateTools(args: ActivateToolsParams): Promise<BuiltinServerRuntimeOutput> {
    const { identifiers } = args;

    if (!identifiers || identifiers.length === 0) {
      return {
        content: 'No tool identifiers provided. Please specify which tools to activate.',
        success: false,
      };
    }

    try {
      const alreadyActiveSet = new Set(this.service.getActivatedToolIds());
      const toActivate: string[] = [];
      const alreadyActiveList: string[] = [];

      for (const id of identifiers) {
        if (alreadyActiveSet.has(id)) {
          pushUnique(alreadyActiveList, id);
        } else {
          pushUnique(toActivate, id);
        }
      }

      // Fetch manifests for tools matching direct identifiers first
      const directManifests =
        toActivate.length > 0 ? await this.service.getToolManifests(toActivate) : [];

      const foundIdentifiers = new Set(directManifests.map((m) => m.identifier));
      const unresolved = toActivate.filter((id) => !foundIdentifiers.has(id));
      const manifests = [...directManifests];
      const notFound: string[] = [];
      const ambiguousMatches: Array<{ candidates: string[]; requested: string }> = [];

      if (unresolved.length > 0) {
        const availableManifests = this.service.getAvailableToolManifests
          ? await this.service.getAvailableToolManifests()
          : [];
        const fallbackToActivate: string[] = [];
        const fallbackRequestedMap = new Map<string, string[]>();

        for (const rawName of unresolved) {
          const matches =
            availableManifests.length > 0
              ? resolveFunctionToManifests(rawName, availableManifests)
              : [];

          if (matches.length === 1) {
            const parentId = matches[0].identifier;
            if (alreadyActiveSet.has(parentId)) {
              pushUnique(alreadyActiveList, parentId);
            } else if (!foundIdentifiers.has(parentId)) {
              pushUnique(fallbackToActivate, parentId);
              const existingReqs = fallbackRequestedMap.get(parentId) ?? [];
              existingReqs.push(rawName);
              fallbackRequestedMap.set(parentId, existingReqs);
            }
          } else if (matches.length > 1) {
            pushUnique(notFound, rawName);
            ambiguousMatches.push({
              candidates: matches.map((m) => m.identifier),
              requested: rawName,
            });
          } else {
            pushUnique(notFound, rawName);
          }
        }

        if (fallbackToActivate.length > 0) {
          const fallbackManifests = await this.service.getToolManifests(fallbackToActivate);
          for (const manifest of fallbackManifests) {
            if (!foundIdentifiers.has(manifest.identifier)) {
              foundIdentifiers.add(manifest.identifier);
              manifests.push(manifest);
            }
          }
          for (const parentId of fallbackToActivate) {
            if (!foundIdentifiers.has(parentId)) {
              for (const orig of fallbackRequestedMap.get(parentId) ?? [parentId]) {
                pushUnique(notFound, orig);
              }
            }
          }
        }
      }

      const activatedTools: ActivatedToolInfo[] = manifests.map((m) => ({
        apiCount: m.apiDescriptions.length,
        avatar: m.avatar,
        identifier: m.identifier,
        name: m.name,
      }));

      // Mark newly activated tools
      if (manifests.length > 0) {
        this.service.markActivated(manifests.map((m) => m.identifier));
      }

      // Build response content
      const parts: string[] = [];

      // arckep (18.10.2026): инструкция плагина (systemRole) и описания функций сюда не копируются —
      // после подключения они приходят модели в системной части и схемах функций, а копия в ответе
      // оставалась в переписке и оплачивалась в каждом следующем сообщении (16 тыс. знаков у «Мои сайты»).
      // arckep (03.12.2026): systemRole теперь приходит именно здесь, в хвосте tool-результата. Это
      // позволяет не менять верхний system-промпт посреди хода (и не сбрасывать префиксный кэш);
      // на следующем холодном ходе инструкция поднимется в system, а этот результат сожмётся.
      if (activatedTools.length > 0) {
        parts.push(
          'Activated tools (their functions are now available as native function calls — call them directly):',
        );
        for (const manifest of manifests) {
          const names = manifest.apiDescriptions.map((api) => api.name).join(', ');
          parts.push(`- ${manifest.name} (${manifest.identifier})${names ? `: ${names}` : ''}`);
        }

        const instructionBlocks = manifests
          .filter((manifest) => manifest.systemRole?.trim())
          .map(
            (manifest) =>
              `<tool_instructions identifier="${manifest.identifier}">\n${manifest.systemRole!.trim()}\n</tool_instructions>`,
          );
        if (instructionBlocks.length > 0) {
          parts.push(`\nTool instructions (now active):\n${instructionBlocks.join('\n')}`);
        }

        if (manifests.some((manifest) => manifest.identifier === 'mcp-arckep-figma')) {
          parts.push(`\n${ARCKEP_FIGMA_PLAYBOOK_PROMPT}`);
        }
      }

      if (alreadyActiveList.length > 0) {
        parts.push(`\nAlready active: ${alreadyActiveList.join(', ')}`);
      }

      if (notFound.length > 0) {
        parts.push(`\nNot found: ${notFound.join(', ')}`);
        for (const item of ambiguousMatches) {
          parts.push(
            `Function "${item.requested}" exists in multiple tools — pass the exact tool identifier instead: ${item.candidates.join(', ')}`,
          );
        }
        parts.push(
          'These tools are unavailable in this turn; no provider call was attempted. Do not retry absent identifiers. If the connection is installed but disabled, ask the person to enable it through "+" in the chat; do not enable it yourself or override exclusions. This does not mean the platform cannot edit images or create files.',
        );
      }

      return {
        content: parts.join('\n'),
        state: {
          activatedTools,
          alreadyActive: alreadyActiveList,
          notFound,
        },
        success: true,
      };
    } catch (e) {
      return {
        content: `Failed to activate tools: ${(e as Error).message}`,
        success: false,
      };
    }
  }
}
