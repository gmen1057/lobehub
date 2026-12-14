import {
  fileReferences,
  formatPinnedTaskRulesForLLM,
  seedPinnedRulesFromSummary,
} from '@lobechat/prompts';
import type { PinnedTaskRuleItem, TopicPinnedTaskRules } from '@lobechat/types';
import debug from 'debug';

import { BaseProcessor } from '../base/BaseProcessor';
import type { Message, PipelineContext, ProcessorOptions } from '../types';
import { rewriteSavedCodeArtifactTagsForLLM } from '../utils/codeArtifactTags';

declare module '../types' {
  interface PipelineContextMetadataOverrides {
    compressedGroupRoleTransformProcessed?: number;
    topicPinnedRulesHeadInjected?: boolean;
  }
}

const log = debug('context-engine:processor:CompressedGroupRoleTransformProcessor');

const MAX_PINNED_FAVORITE_MESSAGES_CHARS = 4000;
const PINNED_MESSAGES_BREAKOUT_RE = /<\/?pinned_messages>/gi;
const WORKSPACE_SENSITIVE_XML_RE =
  /<(?:updated_project_rules|project_rules|workspace_updates|project_workspace_index)\b[\s\S]*?<\/(?:updated_project_rules|project_rules|workspace_updates|project_workspace_index)>/gi;

export interface CompressedGroupRoleTransformConfig {
  blockUnmaskedWorkspace?: boolean;
  topicPinnedRules?: TopicPinnedTaskRules;
}

const formatPinnedFavoriteMessages = (
  pinnedMessages: unknown,
  blockUnmaskedWorkspace: boolean,
): string => {
  if (!Array.isArray(pinnedMessages) || pinnedMessages.length === 0) return '';
  const lines: string[] = [];
  let usedChars = 0;

  for (const item of pinnedMessages) {
    if (!item || typeof item !== 'object') continue;
    const role =
      typeof (item as { role?: unknown }).role === 'string'
        ? (item as { role: string }).role
        : 'user';
    if (blockUnmaskedWorkspace && role === 'tool') continue;

    let rawContent =
      typeof (item as { content?: unknown }).content === 'string'
        ? rewriteSavedCodeArtifactTagsForLLM((item as { content: string }).content)
        : '';
    if (blockUnmaskedWorkspace && rawContent) {
      rawContent = rawContent.replaceAll(WORKSPACE_SENSITIVE_XML_RE, '');
    }
    rawContent = rawContent.replaceAll(PINNED_MESSAGES_BREAKOUT_RE, '').trim();
    if (!rawContent) continue;

    const entry = `[${role}] ${rawContent}`;
    if (usedChars + entry.length > MAX_PINNED_FAVORITE_MESSAGES_CHARS) {
      const remaining = MAX_PINNED_FAVORITE_MESSAGES_CHARS - usedChars;
      if (remaining > 64) {
        lines.push(`${entry.slice(0, remaining).trimEnd()}…`);
      }
      break;
    }
    lines.push(entry);
    usedChars += entry.length + 2;
  }

  if (lines.length === 0) return '';
  return `<pinned_messages>\n${lines.join('\n\n')}\n</pinned_messages>\n`;
};

const resolveGroupPinnedRules = (
  msg: Message,
  sanitizedSummary: unknown,
  configuredRules?: TopicPinnedTaskRules,
): PinnedTaskRuleItem[] => {
  if (configuredRules?.items && configuredRules.items.length > 0) {
    return configuredRules.items;
  }
  const groupRules = (msg.metadata as { pinnedTaskRules?: TopicPinnedTaskRules } | undefined)
    ?.pinnedTaskRules;
  if (groupRules?.items && groupRules.items.length > 0) {
    return groupRules.items;
  }
  if (typeof sanitizedSummary === 'string' && sanitizedSummary) {
    return seedPinnedRulesFromSummary(sanitizedSummary);
  }
  return [];
};

/**
 * Compressed Group Role Transform Processor
 *
 * Transforms messages with role='compressedGroup' to role='user' before
 * sending to the model. The 'compressedGroup' role is used for UI rendering
 * to display compressed/summarized conversation history, but models don't
 * understand this role.
 *
 * The compressed summary content is wrapped in a system context block to
 * provide historical context to the model.
 *
 * Flow:
 * 1. DB stores compression groups with role='compressedGroup'
 * 2. conversation-flow passes them through for UI rendering
 * 3. This processor transforms to role='user' with wrapped content before model API call
 *
 * @example
 * ```typescript
 * const processor = new CompressedGroupRoleTransformProcessor();
 * const result = await processor.process(context);
 * // All compressedGroup messages are now user messages with wrapped content
 * ```
 */
export class CompressedGroupRoleTransformProcessor extends BaseProcessor {
  readonly name = 'CompressedGroupRoleTransformProcessor';

  constructor(
    private config: CompressedGroupRoleTransformConfig = {},
    options: ProcessorOptions = {},
  ) {
    super(options);
  }

  protected async doProcess(context: PipelineContext): Promise<PipelineContext> {
    const clonedContext = this.cloneContext(context);

    let processedCount = 0;
    let headPinnedInjected = false;

    clonedContext.messages = clonedContext.messages.map((msg: Message) => {
      if (msg.role === 'compressedGroup') {
        processedCount++;
        log(`Transforming compressedGroup message to user role`);

        // Wrap the compressed summary content in a context block
        const sanitizedSummary =
          typeof msg.content === 'string'
            ? rewriteSavedCodeArtifactTagsForLLM(msg.content)
            : msg.content;
        const blockUnmasked = Boolean(this.config.blockUnmaskedWorkspace);
        const rawPinnedItems = !headPinnedInjected
          ? resolveGroupPinnedRules(msg, sanitizedSummary, this.config.topicPinnedRules)
          : [];
        const pinnedItems = blockUnmasked
          ? rawPinnedItems
              .map((item) => ({
                ...item,
                text: item.text.replaceAll(WORKSPACE_SENSITIVE_XML_RE, '').trim(),
              }))
              .filter((item) => Boolean(item.text))
          : rawPinnedItems;
        const pinnedRulesBlock =
          pinnedItems.length > 0 ? `${formatPinnedTaskRulesForLLM(pinnedItems)}\n` : '';
        if (pinnedRulesBlock) {
          headPinnedInjected = true;
        }
        const pinnedFavoritesBlock = formatPinnedFavoriteMessages(
          (msg as { pinnedMessages?: unknown }).pinnedMessages,
          blockUnmasked,
        );
        const summaryContent = sanitizedSummary
          ? `<compressed_history_summary>\n${sanitizedSummary}\n</compressed_history_summary>`
          : '';
        const wrappedContent =
          pinnedRulesBlock +
          pinnedFavoritesBlock +
          summaryContent +
          fileReferences([{ fileList: msg.fileList, compressedMessages: msg.compressedMessages }]) +
          (msg.topicId
            ? `\n<original_history>${JSON.stringify({ topicId: msg.topicId })} Use getTopicContext with mode="archive" and query or offset to verify details omitted by this summary.</original_history>`
            : '');

        return {
          ...msg,
          content: wrappedContent,
          meta: {
            ...msg.meta,
            compressedGroup: true,
          },
          role: 'user',
        };
      }

      return msg;
    });

    // Update metadata
    clonedContext.metadata.compressedGroupRoleTransformProcessed = processedCount;
    if (headPinnedInjected) {
      clonedContext.metadata.topicPinnedRulesHeadInjected = true;
    }

    log(`Compressed group role transform completed: ${processedCount} messages processed`);

    return this.markAsExecuted(clonedContext);
  }
}
