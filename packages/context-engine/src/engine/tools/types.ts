import type {
  ChatToolPayload,
  ExtendedHumanInterventionConfig,
  MessageToolCall,
} from '@/types/index';

export interface LobeChatPluginApi {
  description: string;
  /**
   * Human intervention configuration
   * Controls when and how the tool requires human approval/selection
   *
   * Can be either:
   * - Simple: A policy string ('never', 'always', 'first')
   * - Complex: Array of rules for parameter-level control
   *
   * Examples:
   * - 'always' - always require intervention
   * - [{ match: { command: "git add:*" }, policy: "never" }, { policy: "always" }]
   */
  humanIntervention?: ExtendedHumanInterventionConfig;
  name: string;
  parameters: Record<string, any>;
  url?: string;
}

export interface LobeToolManifest {
  api: LobeChatPluginApi[];
  identifier: string;
  meta: any;
  systemRole?: string;
  type?: 'default' | 'standalone' | 'markdown' | 'mcp' | 'builtin';
}

/**
 * Tools generation context
 */
export interface ToolsGenerationContext {
  /** Additional extension context */
  [key: string]: any;
  /** Whether image generation is allowed */
  allowImageGeneration?: boolean;
  /** Environment information */
  environment?: 'desktop' | 'web';
  /** Whether search is enabled */
  isSearchEnabled?: boolean;
  /** Model name for context-aware plugin filtering */
  model?: string;
  /** Provider name for context-aware plugin filtering */
  provider?: string;
}

/**
 * Plugin enable checker function
 */
export type PluginEnableChecker = (params: {
  context?: ToolsGenerationContext;
  manifest: LobeToolManifest;
  model: string;
  pluginId: string;
  provider: string;
}) => boolean;

/**
 * Function calling support checker function
 */
export type FunctionCallChecker = (model: string, provider: string) => boolean;

/**
 * Tools generation parameters
 */
export interface GenerateToolsParams {
  /** Additional context information */
  context?: ToolsGenerationContext;
  /**
   * Tool IDs to exclude from the default tools list.
   * These IDs will be filtered out from defaultToolIds before merging.
   * Useful for manual skill mode where only discovery tools should be excluded.
   */
  excludeDefaultToolIds?: string[];
  /** Model name */
  model: string;
  /** Provider name */
  provider: string;
  /**
   * Whether to skip merging default tools.
   * When true, only the explicitly provided toolIds will be used.
   * Useful for broadcast scenarios where tools should be completely disabled.
   */
  skipDefaultTools?: boolean;
  /** List of tool IDs to enable */
  toolIds?: string[];
}

/**
 * Tool name generator function
 */
export type ToolNameGenerator = (identifier: string, apiName: string, type?: string) => string;

/**
 * ToolsEngine configuration options
 */
export interface ToolsEngineOptions {
  /** Default tool IDs that will always be added to the end of the tools list */
  defaultToolIds?: string[];
  /** Optional plugin enable checker function */
  enableChecker?: PluginEnableChecker;
  /** Optional function calling support checker function */
  functionCallChecker?: FunctionCallChecker;
  /** Optional tool name generator function */
  generateToolName?: ToolNameGenerator;
  /** Statically injected manifest schemas */
  manifestSchemas: LobeToolManifest[];
}

/**
 * Tools generation result
 */
export interface ToolsGenerationResult {
  /** List of enabled manifests with systemRole and other metadata */
  enabledManifests: LobeToolManifest[];
  /** List of enabled tool IDs */
  enabledToolIds: string[];
  /** Filtered plugins and their reasons */
  filteredTools: Array<{
    id: string;
    reason: 'not_found' | 'disabled' | 'incompatible';
  }>;
  /** Generated tools array */
  tools?: UniformTool[];
}

export interface UniformFunctions {
  /**
   * The description of what the function does.
   * @type {string}
   * @memberof UniformFunctions
   */
  description?: string;
  /**
   * The name of the function to be called. Must be a-z, A-Z, 0-9, or contain underscores and dashes, with a maximum length of 64.
   * @type {string}
   * @memberof UniformFunctions
   */
  name: string;
  /**
   * The parameters the functions accepts, described as a JSON Schema object. See the [guide](/docs/guides/gpt/function-calling) for examples, and the [JSON Schema reference](https://json-schema.org/understanding-json-schema/) for documentation about the format.
   * @type {{ [key: string]: any }}
   * @memberof UniformFunctions
   */
  parameters?: {
    [key: string]: any;
  };
}

export interface UniformTool {
  function: UniformFunctions;

  /**
   * The type of the tool. Currently, only `function` is supported.
   */
  type: 'function';
}

// ---- Tool Lifecycle Types ----

export type ToolSource = 'builtin' | 'client' | 'plugin' | 'mcp' | 'klavis' | 'lobehubSkill';

/**
 * How a tool was activated at step level
 */
export type ActivationSource = 'active_tools' | 'mention' | 'device' | 'discovery';

/**
 * Operation-level tool set: determined at createOperation time, immutable during execution.
 */
export interface OperationToolSet {
  disabledToolIds?: string[];
  enabledToolIds: string[];
  manifestMap: Record<string, LobeToolManifest>;
  /** arckep: the list for activation as the conversation start shows it; without it, everything available now. */
  offeredToolIds?: string[];
  sourceMap: Record<string, ToolSource>;
  tools: UniformTool[];
}

export type UnresolvedToolCallReason =
  'disabled' | 'ambiguous_bare_name' | 'inactive_or_unknown' | 'invalid_format';

export interface UnresolvedToolCall {
  rawName: string;
  reason: UnresolvedToolCallReason;
  toolCall: MessageToolCall;
}

export interface ResolveToolCallsOptions {
  disabledToolIds?: Iterable<string>;
  enforceActiveManifests?: boolean;
  passthroughIdentifiers?: Iterable<string>;
}

export interface ToolResolveDiagnostics {
  /** Positions in resolved whose arguments may still be an incomplete envelope. */
  pendingArgumentIndices: Set<number>;
  /** Unwrapped arguments by the call itself: parallel calls can share an id. */
  repairedArguments: Map<MessageToolCall, string>;
  repairedNames: Record<string, string>;
  resolved: ChatToolPayload[];
  unresolved: UnresolvedToolCall[];
}

/**
 * Record of a tool activated at step level.
 */
export interface ActivatedStepTool {
  activatedAtStep: number;
  /** Added by this user message (`metadata.promptTurn.tools`), not by an activation call. */
  afterUserMessageId?: string;
  id: string;
  manifest?: LobeToolManifest;
  /** Restored from topic history at operation start (not activated in this operation). */
  seededFromHistory?: boolean;
  source: ActivationSource;
}

/**
 * Declarative delta describing tool changes for a single step.
 * Built by `buildStepToolDelta`, consumed by `ToolResolver.resolve`.
 */
export interface StepToolDelta {
  activatedTools: Array<{
    id: string;
    manifest?: LobeToolManifest;
    source: ActivationSource;
  }>;
  deactivatedToolIds?: string[];
}

/**
 * Final resolved tool set ready for LLM call.
 */
export interface ResolvedToolSet {
  enabledToolIds: string[];
  manifestMap: Record<string, LobeToolManifest>;
  sourceMap: Record<string, ToolSource>;
  tools: UniformTool[];
}
