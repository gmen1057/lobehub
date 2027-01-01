/* eslint-disable perfectionist/sort-interfaces */
import type {
  AgentBuilderContext,
  AgentContextDocument,
  AgentManagementContext,
  ArckepToolResultTrimConfig,
  BotPlatformContext,
  DiscordContext,
  EvalContext,
  FileContent,
  FileContextConfig,
  KnowledgeBaseInfo,
  LobeToolManifest,
  SkillMeta,
  ToolDiscoveryConfig,
  ToolResultImagesConfig,
  TopicReferenceItem,
  UserMemoryData,
} from '@lobechat/context-engine';
import type { PageContentContext } from '@lobechat/prompts';
import type { TopicPinnedTaskRules, UIChatMessage } from '@lobechat/types';

/**
 * Model capability checker functions for server-side
 */
export interface ServerModelCapabilities {
  /** Check if function calling is supported */
  isCanUseFC?: (model: string, provider: string) => boolean;
  /** Check if video is supported */
  isCanUseVideo?: (model: string, provider: string) => boolean;
  /** Check if vision is supported */
  isCanUseVision?: (model: string, provider: string) => boolean;
}

/**
 * Knowledge configuration for server context engineering
 */
export interface ServerKnowledgeConfig {
  /** File contents to inject */
  fileContents?: FileContent[];
  /** Knowledge base metadata to inject */
  knowledgeBases?: KnowledgeBaseInfo[];
}

/**
 * Tools configuration for server context engineering
 */
export interface ServerToolsConfig {
  /** Disabled tool identifiers (stripped from historical tool calls) */
  disabledToolIdentifiers?: string[];
  /** See ToolsConfig.lateToolInstructions */
  lateToolInstructions?: Record<string, string>;
  /** Tool manifests with systemRole and API definitions */
  manifests?: LobeToolManifest[];
  /** Enabled tool IDs (kept for compatibility) */
  tools?: string[];
}

/**
 * User memory configuration for server context engineering
 */
export interface ServerUserMemoryConfig {
  /** When the memories were fetched */
  fetchedAt?: number;
  /** User memories data */
  memories?: UserMemoryData;
}

/**
 * Server-side messages engine parameters
 *
 * Unlike frontend, backend receives all data as parameters
 * instead of fetching from stores
 */
export interface ServerMessagesEngineParams {
  /** Match the assembled prompt to its sources without including internal IDs in provider requests. */
  onSourceIds?: (ids: (string | undefined)[]) => void;
  /** Additional variable values to merge with defaults (e.g. device paths) */
  additionalVariables?: Record<string, string>;
  /** Agent documents to inject into context based on load rules and positions */
  agentDocuments?: AgentContextDocument[];
  /** User's timezone for time-related variables (e.g. 'Asia/Shanghai') */
  userTimezone?: string;
  // ========== Extended contexts ==========
  /** Agent Builder context (optional, for editing agents) */
  agentBuilderContext?: AgentBuilderContext;
  /** Agent Management context (optional, available models and plugins) */
  agentManagementContext?: AgentManagementContext;
  // ========== Capability injection ==========
  /** Model capability checkers */
  capabilities?: ServerModelCapabilities;
  /** Bot platform context for injecting platform capabilities (e.g. markdown support) */
  botPlatformContext?: BotPlatformContext;
  /** Discord context for injecting channel/guild info */
  discordContext?: DiscordContext;
  // ========== Eval context ==========
  /** Eval context for injecting environment prompts into system message */
  evalContext?: EvalContext;

  // ========== Agent configuration ==========
  /** Whether to enable history message count limit */
  enableHistoryCount?: boolean;

  /** Force finish flag: when true, injects summary prompt for max-steps completion */
  forceFinish?: boolean;
  /** Optional custom system prompt for forceFinish (e.g. tool-error circuit breaker) */
  forceFinishPrompt?: string;

  /** Function to format history summary */
  formatHistorySummary?: (summary: string) => string;
  /** History message count limit */
  historyCount?: number;
  /** History summary content */
  historySummary?: string;
  /** Durable pinned task conditions & calculation rules for the current topic */
  topicPinnedRules?: TopicPinnedTaskRules;
  /** Input template */
  inputTemplate?: string;
  // ========== Knowledge ==========
  /** Knowledge configuration */
  knowledge?: ServerKnowledgeConfig;
  // ========== Required parameters ==========
  /** Original message list */
  messages: UIChatMessage[];

  /** Model ID */
  model: string;

  /** Page content context (optional, for document editing) */
  pageContentContext?: PageContentContext;

  /** Provider ID */
  provider: string;

  /** System role */
  systemRole?: string;
  /** Pre-formatted `<project_rules>` block injected in Breakpoint 1 right after systemRole */
  workspaceRulesBlock?: string;
  /** Per-turn dynamic system additions (`instructions`, `resumeRule`, `setupHints`, `codeSourceRules`) injected after `<project_rules>` */
  dynamicSystemAppend?: string;
  /** Pre-formatted `<project_workspace_index>` block injected in Phase 3 after KnowledgeInjector */
  workspaceIndexBlock?: string;
  /** When true, suppresses unmasked workspace rules/index/deltas and masks historical workspace & searchKnowledgeBase tool outputs */
  deepseekDataGuardProtected?: boolean;
  /** When true on a protected project (all active files scrubbed), enables scrubbed workspace rules/index/deltas & tools */
  workspaceDataGuardReady?: boolean;

  // ========== Skills ==========
  /** Skills configuration for <available_skills> injection */
  skillsConfig?: { enabledSkills?: SkillMeta[] };
  /** Tool discovery configuration for <available_tools> injection */
  toolDiscoveryConfig?: ToolDiscoveryConfig;
  // ========== Tools ==========
  /** Tools configuration */
  toolsConfig?: ServerToolsConfig;
  studioVideo?: FileContextConfig['studioVideo'];
  /**
   * arckep (19.10.2026): картинки результатов инструментов текущего хода — моделям со зрением
   * (ToolResultImagesProcessor). Без этого параметра картинки инструментов до модели не доходят.
   */
  toolResultImages?: Pick<ToolResultImagesConfig, 'collectFile' | 'maxImages' | 'resolveImageUrl'>;
  /** Stale tool result trimming configuration (cache-aware sticky boundary) */
  toolResultTrim?: ArckepToolResultTrimConfig;
  // ========== Topic References ==========
  /** Topic reference summaries to inject into last user message */
  topicReferences?: TopicReferenceItem[];
  // ========== User memory ==========
  /** User memory configuration */
  userMemory?: ServerUserMemoryConfig;
}

// Re-export types for convenience

export {
  type AgentBuilderContext,
  type AgentContextDocument,
  type AgentManagementContext,
  type ArckepToolResultTrimConfig,
  type BotPlatformContext,
  type DiscordContext,
  type EvalContext,
  type FileContent,
  type KnowledgeBaseInfo,
  type TopicReferenceItem,
  type UserMemoryData,
  type WorkspaceDeltaItem,
  type WorkspaceDeltaPayload,
  type WorkspaceIndexEntryInput,
  type WorkspaceRuleFileInput,
} from '@lobechat/context-engine';
export type { PageContentContext } from '@lobechat/prompts';
