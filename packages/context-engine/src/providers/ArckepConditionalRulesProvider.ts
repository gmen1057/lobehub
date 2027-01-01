import {
  ARCKEP_FIGMA_PLAYBOOK_PROMPT,
  ARCKEP_MOCKUP_LAYOUT_PROMPT,
  attachedFileTranslationPrompt,
} from '@lobechat/prompts';
import debug from 'debug';

import { BaseSystemRoleProvider } from '../base/BaseSystemRoleProvider';
import type { LobeToolManifest } from '../engine/tools/types';
import { appendToUserMessage } from '../processors/PromptTurn';
import type { PipelineContext, ProcessorOptions } from '../types';

declare module '../types' {
  interface PipelineContextMetadataOverrides {
    arckepConditionalRules?: {
      figmaPlaybook: boolean;
      fileTranslation: boolean;
      mockupLayout: boolean;
    };
  }
}

const log = debug('context-engine:provider:ArckepConditionalRulesProvider');

const LAYOUT_TAG_RE = /<layout(?:\s|>)/;
const FIGMA_LINK_RE =
  /(?<![\w.@/=?&#%-])(?:https?:\/\/)?(?:www\.)?figma\.com\/(?:design|file|proto|board|slides|make)\/[^\s/?#]/i;

export interface ArckepConditionalRulesConfig {
  availableToolIds?: string[];
  enabled?: boolean;
  hasKnowledgeFiles?: boolean;
  manifests?: LobeToolManifest[];
  toolIds?: string[];
}

const extractText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(
      (part): part is { text: string; type: string } =>
        Boolean(part) && typeof part === 'object' && typeof (part as any).text === 'string',
    )
    .map((part) => part.text)
    .join('\n');
};

type RuleName = 'figmaPlaybook' | 'fileTranslation' | 'mockupLayout';

/** Index of the user message that first needs the rule, or `system` when it was needed from the start. */
type RulePlace = number | 'system';

/**
 * Injects heavy situational Arckep instructions ONLY when the person's messages or active tools actually
 * need them (zero tokens on plain text chats):
 * - PDF mockup layout + checkLayout rules when `<layout>` / `metadata.layouts` is present
 * - `<attached_file_translation>` when user-attached files are present in an Arckep/activator chat
 * - `<figma_playbook>` when a Figma URL is present or `mcp-arckep-figma` is active
 *
 * A rule needed from the first message goes into the system message. One needed later goes next to the
 * message that needs it: adding it to the system message would rewrite the request start the provider has
 * cached and re-bill the whole conversation.
 */
export class ArckepConditionalRulesProvider extends BaseSystemRoleProvider {
  readonly name = 'ArckepConditionalRulesProvider';

  private rules: Array<{ name: RuleName; place: RulePlace; text: string }> = [];

  constructor(
    private config: ArckepConditionalRulesConfig = {},
    options: ProcessorOptions = {},
  ) {
    super(options);
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    this.rules = this.config.enabled === false ? [] : this.selectRules(context);
    if (this.rules.length === 0) return this.markAsExecuted(context);

    const clonedContext = this.cloneContext(context);
    for (const { place, text } of this.rules) {
      if (place === 'system') continue;
      clonedContext.messages[place] = appendToUserMessage(clonedContext.messages[place], text);
    }
    clonedContext.metadata.arckepConditionalRules = {
      figmaPlaybook: this.rules.some((rule) => rule.name === 'figmaPlaybook'),
      fileTranslation: this.rules.some((rule) => rule.name === 'fileTranslation'),
      mockupLayout: this.rules.some((rule) => rule.name === 'mockupLayout'),
    };
    log('Injecting conditional rules: %O', clonedContext.metadata.arckepConditionalRules);

    return super.doProcess(clonedContext);
  }

  protected buildSystemRoleContent(): string | null {
    const texts = this.rules.filter((rule) => rule.place === 'system').map((rule) => rule.text);
    return texts.length > 0 ? texts.join('\n\n') : null;
  }

  private selectRules(context: PipelineContext): typeof this.rules {
    const toolIds = this.config.toolIds ?? [];
    const availableToolIds = this.config.availableToolIds ?? [];
    const manifestIds = (this.config.manifests ?? []).map((m) => m.identifier);
    const activeIds = new Set([...toolIds, ...manifestIds]);

    const existingSystem = context.messages
      .filter((m) => m.role === 'system')
      .map((m) => extractText(m.content))
      .join('\n');

    const places = new Map<RuleName, RulePlace>();
    const need = (name: RuleName, place: RulePlace) => {
      if (!places.has(name)) places.set(name, place);
    };
    if (this.config.hasKnowledgeFiles) need('fileTranslation', 'system');
    if (activeIds.has('mcp-arckep-figma')) need('figmaPlaybook', 'system');

    const scanMessage = (raw: unknown, place: RulePlace): void => {
      if (!raw || typeof raw !== 'object') return;
      const m = raw as Record<string, any>;

      if (m.role === 'compressedGroup' && Array.isArray(m.compressedMessages)) {
        for (const inner of m.compressedMessages) scanMessage(inner, 'system');
      }

      // Only what the person sent. Tool results and answers can mention `<layout>` or a Figma link too
      // (the Artifacts skill text does), and a block added because of them rewrites the cached system message.
      if (m.role !== 'user') return;

      const text = extractText(m.content);
      if (
        (Array.isArray(m.metadata?.layouts) && m.metadata.layouts.length > 0) ||
        LAYOUT_TAG_RE.test(text)
      )
        need('mockupLayout', place);
      if (
        (Array.isArray(m.fileList) && m.fileList.length > 0) ||
        (Array.isArray(m.imageList) && m.imageList.length > 0) ||
        text.includes('<attachments>') ||
        text.includes('<files_info>')
      )
        need('fileTranslation', place);
      if (FIGMA_LINK_RE.test(text)) need('figmaPlaybook', place);
    };

    const firstUser = context.messages.findIndex((m) => m.role === 'user');
    for (const [index, message] of context.messages.entries()) {
      scanMessage(message, index === firstUser ? 'system' : index);
    }

    const hasActivator = activeIds.has('lobe-activator');
    const hasArckepContext =
      existingSystem.includes('chat.arckep.ru') ||
      [...activeIds, ...availableToolIds].some(
        (id) => id.startsWith('mcp-arckep-') || id.startsWith('arckep-'),
      );
    const hasSkillStore =
      activeIds.has('lobe-skill-store') || availableToolIds.includes('lobe-skill-store');

    const rules: typeof this.rules = [];
    const add = (name: RuleName, text: string) => {
      const place = places.get(name);
      if (place !== undefined) rules.push({ name, place, text });
    };

    if (!existingSystem.includes('Mockup layout:')) {
      add('mockupLayout', ARCKEP_MOCKUP_LAYOUT_PROMPT);
    }
    if (
      (hasActivator || hasArckepContext) &&
      !existingSystem.includes('<attached_file_translation>') &&
      !existingSystem.includes('Файлы на перевод:')
    ) {
      add('fileTranslation', attachedFileTranslationPrompt(!hasSkillStore));
    }
    if (!existingSystem.includes('<figma_playbook>')) {
      add('figmaPlaybook', ARCKEP_FIGMA_PLAYBOOK_PROMPT);
    }

    return rules;
  }
}
