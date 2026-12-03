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
  getToolManifests: (identifiers: string[]) => Promise<ToolManifestInfo[]>;
  markActivated: (identifiers: string[]) => void;
}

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
      const alreadyActive = this.service.getActivatedToolIds();
      const toActivate: string[] = [];
      const alreadyActiveList: string[] = [];

      for (const id of identifiers) {
        if (alreadyActive.includes(id)) {
          alreadyActiveList.push(id);
        } else {
          toActivate.push(id);
        }
      }

      // Fetch manifests for tools to activate
      const manifests = await this.service.getToolManifests(toActivate);

      const foundIdentifiers = new Set(manifests.map((m) => m.identifier));
      const notFound = toActivate.filter((id) => !foundIdentifiers.has(id));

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
