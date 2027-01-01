import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk';
import type { Stream } from '@anthropic-ai/sdk/streaming';
import { CURRENT_VERSION } from '@lobechat/const';
import type { ChatModelCard } from '@lobechat/types';
import debug from 'debug';
import type { Pricing } from 'model-bank';

import { DEFAULT_LLM_REQUEST_TIMEOUT_MS } from '../../const/timeout';
import type {
  ChatCompletionErrorPayload,
  ChatMethodOptions,
  ChatStreamCallbacks,
  ChatStreamPayload,
  GenerateObjectOptions,
  GenerateObjectPayload,
} from '../../types';
import type { ILobeAgentRuntimeErrorType } from '../../types/error';
import { AgentRuntimeErrorType } from '../../types/error';
import { AgentRuntimeError } from '../../utils/createError';
import { debugStream } from '../../utils/debugStream';
import { desensitizeUrl } from '../../utils/desensitizeUrl';
import { getModelPricing } from '../../utils/getModelPricing';
import { isExceededContextWindowError } from '../../utils/isExceededContextWindowError';
import { isQuotaLimitError } from '../../utils/isQuotaLimitError';
import { MODEL_LIST_CONFIGS, processModelList } from '../../utils/modelParse';
import { StreamingResponse } from '../../utils/response';
import type { LobeRuntimeAI } from '../BaseAI';
import {
  ANTHROPIC_MAX_CACHE_CONTROL_BLOCKS,
  ANTHROPIC_REQUEST_LIMIT_BYTES,
  type AnthropicCacheControlOptions,
  AnthropicRequestTooLarge,
  assertAnthropicRequestSize,
  buildAnthropicCacheControl,
  buildAnthropicMessages,
  buildAnthropicTools,
  buildSearchTool,
  capAnthropicMessageCacheControlBlocks,
} from '../contextBuilders/anthropic';
import { isSyntheticToolResultImagesUserMessage } from '../contextBuilders/historicalImages';
import { resolveModelSamplingParameters } from '../parameterResolver';
import { AnthropicStream } from '../streams';
import { type ComputeChatCostOptions } from '../usageConverters/utils/computeChatCost';
import { assertClaudeRoute, isClaude56 } from './claude56';
import { createAnthropicGenerateObject } from './generateObject';
import { handleAnthropicError } from './handleAnthropicError';
import {
  buildAnthropicInlineToolsRequestHeaders,
  disableAnthropicInlineTools,
  excludeAdditionalAnthropicTools,
  insertAnthropicToolAdditions,
  isAnthropicInlineToolsRejection,
  supportsAnthropicInlineTools,
} from './inlineTools';
import {
  type AnthropicCachePayload,
  resolveCacheTTL,
  selectAnthropicCacheTTL,
} from './resolveCacheTTL';
import { resolveMaxTokens } from './resolveMaxTokens';

type ConstructorOptions<T extends Record<string, any> = any> = ClientOptions & T;

const isEngineRetryOwner = (
  baseURL?: string | null,
  defaultHeaders?: Record<string, any>,
): boolean => {
  if (!baseURL || !defaultHeaders) return false;
  try {
    const headers = new Headers(defaultHeaders);
    return Boolean(
      headers.get('x-arckep-token') && headers.get('x-arckep-retry-owner') === 'engine',
    );
  } catch {
    return false;
  }
};

type AnthropicTools = Anthropic.Tool | Anthropic.WebSearchTool20250305;

export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';

export interface CustomClientOptions<T extends Record<string, any> = any> {
  createClient?: (options: ConstructorOptions<T>) => Anthropic;
}

export interface AnthropicCompatibleFactoryOptions<T extends Record<string, any> = any> {
  apiKey?: string;
  baseURL?: string;
  chatCompletion?: {
    /**
     * Build an Anthropic Messages API payload from ChatStreamPayload.
     * This is required because Anthropic-compatible providers have different
     * parameter constraints than OpenAI-compatible ones.
     */
    getPricingOptions?: (
      payload: ChatStreamPayload,
      anthropicPayload: Anthropic.MessageCreateParams,
    ) => Promise<ComputeChatCostOptions | undefined> | ComputeChatCostOptions | undefined;
    handleError?: (
      error: any,
      options: ConstructorOptions<T>,
    ) => Omit<ChatCompletionErrorPayload, 'provider'> | undefined;
    handlePayload?: (
      payload: ChatStreamPayload,
      options: ConstructorOptions<T>,
      requestOptions?: Pick<ChatMethodOptions, 'signal'>,
    ) => Promise<Anthropic.MessageCreateParams> | Anthropic.MessageCreateParams;
    handleStream?: (
      stream: Stream<Anthropic.MessageStreamEvent> | ReadableStream,
      {
        callbacks,
        inputStartAt,
        payload,
      }: { callbacks?: ChatStreamCallbacks; inputStartAt?: number; payload?: ChatStreamPayload },
    ) => ReadableStream;
  };
  constructorOptions?: ConstructorOptions<T>;
  customClient?: CustomClientOptions<T>;
  debug?: {
    chatCompletion?: () => boolean;
  };
  errorType?: {
    bizError: ILobeAgentRuntimeErrorType;
    invalidAPIKey: ILobeAgentRuntimeErrorType;
  };
  generateObject?: (
    client: Anthropic,
    payload: GenerateObjectPayload,
    options?: GenerateObjectOptions,
    pricing?: Pricing,
  ) => Promise<any>;
  models?: (params: {
    apiKey?: string;
    baseURL: string;
    client: Anthropic;
  }) => Promise<ChatModelCard[]>;
  provider: string;
  requestLimitBytes?: number;
}

export interface AnthropicCompatibleParamsInput<T extends Record<string, any> = any> extends Omit<
  AnthropicCompatibleFactoryOptions<T>,
  'chatCompletion' | 'customClient' | 'generateObject' | 'models'
> {
  chatCompletion?: Partial<NonNullable<AnthropicCompatibleFactoryOptions<T>['chatCompletion']>>;
  customClient?: CustomClientOptions<T>;
  generateObject?: AnthropicCompatibleFactoryOptions<T>['generateObject'];
  models?: AnthropicCompatibleFactoryOptions<T>['models'];
}

/**
 * Build the default Anthropic Messages payload with LobeChat normalization.
 */
export const buildDefaultAnthropicPayload = async (
  payload: AnthropicCachePayload,
  _options?: Record<string, any>,
  requestOptions?: Pick<ChatMethodOptions, 'signal'>,
  directAnthropic = false,
): Promise<Anthropic.MessageCreateParams> => {
  const {
    messages,
    model,
    max_tokens,
    temperature,
    top_p,
    tools,
    thinking,
    effort,
    enabledContextCaching = true,
    enabledSearch,
    additionalTools,
    operationStartTools,
  } = payload;

  // Mid-conversation tool activations go into `tool_addition` blocks; top-level tools stay as
  // they were at operation start so the cached prefix (tools → system → history) survives.
  const useInlineToolAdditions =
    directAnthropic && supportsAnthropicInlineTools(model) && (additionalTools?.length ?? 0) > 0;
  const operationStartTopLevelTools =
    operationStartTools ?? excludeAdditionalAnthropicTools(tools, additionalTools);
  // An operation that started without tools sent no `tools` key; keep that shape (not `[]`).
  const topLevelTools = useInlineToolAdditions
    ? operationStartTopLevelTools?.length
      ? operationStartTopLevelTools
      : undefined
    : tools;

  const { anthropic: anthropicModels } = await import('model-bank');

  const resolvedMaxTokens = await resolveMaxTokens({
    max_tokens,
    model,
    providerModels: anthropicModels,
    thinking,
  });

  // Compute a single uniform cache TTL across system, tools, and messages so
  // Anthropic never rejects a request for placing a '1h' breakpoint after '5m'.
  const cacheTTL = selectAnthropicCacheTTL({ ...payload, enabledContextCaching });
  const cacheControl = cacheTTL ? buildAnthropicCacheControl(cacheTTL) : undefined;
  const isToolResultMessage = (message: (typeof messages)[number] | undefined) =>
    message?.role === 'tool' ||
    (Array.isArray(message?.content) &&
      message.content.some((part: any) => part?.type === 'tool_result'));
  // Skip trailing synthetic tool-result images carrier(s) so a tool step
  // accompanied by dynamic tool images is still recognized as a tool-loop continuation.
  let lastEffectiveIndex = messages.length - 1;
  while (
    lastEffectiveIndex >= 0 &&
    isSyntheticToolResultImagesUserMessage(messages[lastEffectiveIndex])
  ) {
    lastEffectiveIndex -= 1;
  }
  const lastEffectiveMessage = lastEffectiveIndex >= 0 ? messages[lastEffectiveIndex] : undefined;
  let prevEffectiveIndex = lastEffectiveIndex - 1;
  while (
    prevEffectiveIndex >= 0 &&
    isSyntheticToolResultImagesUserMessage(messages[prevEffectiveIndex])
  ) {
    prevEffectiveIndex -= 1;
  }
  const prevEffectiveMessage = prevEffectiveIndex >= 0 ? messages[prevEffectiveIndex] : undefined;
  const isToolLoopContinuation = isToolResultMessage(lastEffectiveMessage);
  const isToolLoopFollowUp =
    !isToolLoopContinuation &&
    lastEffectiveMessage?.role === 'user' &&
    isToolResultMessage(prevEffectiveMessage);
  const hasExplicitCacheTTL = payload.cacheTTL === '5m' || payload.cacheTTL === '1h';
  const tailCacheTTL =
    !hasExplicitCacheTTL && cacheTTL === '1h' && isToolLoopContinuation ? '5m' : undefined;
  const anchorCacheTTL =
    !hasExplicitCacheTTL && cacheTTL === '1h' && (isToolLoopContinuation || isToolLoopFollowUp)
      ? '1h'
      : undefined;
  const cacheOptions: AnthropicCacheControlOptions =
    cacheTTL === '1h' ? { cacheTTL, enabledContextCaching } : { enabledContextCaching };
  const messageBuildOptions: AnthropicCacheControlOptions = {
    ...cacheOptions,
    ...(anchorCacheTTL ? { anchorCacheTTL } : {}),
    ...(tailCacheTTL ? { tailCacheTTL } : {}),
    ...(requestOptions?.signal ? { signal: requestOptions.signal } : {}),
  };

  // Filter out empty/whitespace-only system prompts — Anthropic API rejects them
  const systemMessage = messages.find((message) => message.role === 'system');
  const userMessages = messages.filter((message) => message.role !== 'system');
  const systemPromptText =
    typeof systemMessage?.content === 'string' && systemMessage.content.trim()
      ? systemMessage.content
      : undefined;

  const systemPrompts = systemPromptText
    ? ([
        {
          cache_control: cacheControl,
          text: systemPromptText,
          type: 'text',
        },
      ] as Anthropic.TextBlockParam[])
    : undefined;

  const toolAnchors = new Map<string, number>();
  let postMessages = await buildAnthropicMessages(
    userMessages,
    directAnthropic
      ? { ...messageBuildOptions, directAnthropic, toolAnchors }
      : messageBuildOptions,
  );

  // Claude 4.6+ and Claude 5.x models reject trailing assistant prefill with HTTP 400
  if (
    (model.includes('-4-6') ||
      model.includes('-4-7') ||
      /^claude-(?:fable|opus|sonnet|haiku)-5(?:-|$)/.test(model)) &&
    postMessages.length > 1
  ) {
    while (postMessages.length > 1 && postMessages.at(-1)?.role === 'assistant') {
      postMessages.pop();
    }
  }

  let resolvedTopLevelTools = topLevelTools;
  if (useInlineToolAdditions) {
    const topLevelNames = new Set((topLevelTools ?? []).map((tool) => tool.function.name));
    if (enabledSearch) topLevelNames.add(buildSearchTool().name);
    const placement = insertAnthropicToolAdditions(
      postMessages,
      additionalTools,
      topLevelNames,
      toolAnchors,
    );
    postMessages = placement.messages;
    if (placement.unplacedTools.length > 0) {
      resolvedTopLevelTools = [...(topLevelTools ?? []), ...placement.unplacedTools];
    }
  }

  let postTools = buildAnthropicTools(resolvedTopLevelTools, cacheOptions) as
    AnthropicTools[] | undefined;

  if (enabledSearch) {
    const webSearchTool = buildSearchTool();
    postTools = postTools?.length ? [...postTools, webSearchTool] : [webSearchTool];
  }

  if (postTools?.length) {
    const seenToolNames = new Set<string>();
    postTools = postTools.filter((tool) => {
      const name = (tool as { name?: string }).name;
      if (!name) return true;
      if (seenToolNames.has(name)) return false;
      seenToolNames.add(name);
      return true;
    });
  }

  const systemCacheBreakpoints =
    systemPrompts?.filter((block) => Boolean(block.cache_control)).length ?? 0;
  const toolCacheBreakpoints =
    postTools?.filter((tool) => 'cache_control' in tool && Boolean(tool.cache_control)).length ?? 0;
  capAnthropicMessageCacheControlBlocks(
    postMessages,
    ANTHROPIC_MAX_CACHE_CONTROL_BLOCKS - systemCacheBreakpoints - toolCacheBreakpoints,
  );

  // Claude 5.x adaptive-only models: legacy budgets and sampling (temperature/top_p) are rejected.
  // In Claude 5.x thinking.display defaults to "omitted" unless "summarized" is explicitly requested.
  // Anthropic rejects `display` when thinking.type is "between_tools" (HTTP 400), so only attach
  // `display` on the adaptive branch while honoring an explicit "omitted" override.
  // Claude 5.6 sends a summary only after the thinking ends, so it streams short titles instead.
  // The Studio proxy adds their beta header and falls back to a summary without a stream.
  if (
    isClaude56(model) ||
    model === 'claude-sonnet-5-5' ||
    model === 'claude-opus-5-5' ||
    model === 'claude-fable-5-2' ||
    model === 'claude-fable-5-1'
  ) {
    const adaptiveThinking =
      !isClaude56(model) && thinking?.type === 'between_tools'
        ? ({ type: 'between_tools' } as unknown as Anthropic.MessageCreateParams['thinking'])
        : ({
            display:
              thinking?.display === 'omitted'
                ? 'omitted'
                : isClaude56(model)
                  ? 'titles'
                  : 'summarized',
            type: 'adaptive',
          } as unknown as Anthropic.MessageCreateParams['thinking']);
    return {
      max_tokens: resolvedMaxTokens,
      messages: postMessages,
      model,
      ...(effort ? { output_config: { effort } } : {}),
      system: systemPrompts,
      thinking: adaptiveThinking,
      tools: postTools as Anthropic.MessageCreateParams['tools'],
    } as Anthropic.MessageCreateParams;
  }

  if (!!thinking && (thinking.type === 'enabled' || thinking.type === 'adaptive')) {
    const isOpus4 = model.includes('claude-opus-4');
    const resolvedThinking: Anthropic.MessageCreateParams['thinking'] =
      thinking.type === 'enabled' && !isOpus4
        ? {
            budget_tokens: Math.min(thinking?.budget_tokens || 1024, resolvedMaxTokens - 1),
            type: 'enabled',
          }
        : ({
            ...(thinking.display ? { display: thinking.display } : {}),
            type: 'adaptive',
          } as unknown as Anthropic.MessageCreateParams['thinking']);

    const resolvedEffort = isOpus4 ? effort || 'medium' : effort;

    return {
      max_tokens: resolvedMaxTokens,
      messages: postMessages,
      model,
      ...(resolvedEffort ? { output_config: { effort: resolvedEffort } } : {}),
      system: systemPrompts,
      thinking: resolvedThinking,
      tools: postTools as Anthropic.MessageCreateParams['tools'],
    } as Anthropic.MessageCreateParams;
  }

  // Resolve temperature/top_p: Claude 4+ doesn't allow both simultaneously.
  // normalizeTemperature divides by 2 to map LobeChat's 0-2 range to Anthropic's 0-1 range.
  const resolvedSamplingParams = resolveModelSamplingParameters(
    model,
    { temperature, top_p },
    { normalizeTemperature: true, preferTemperature: true },
  );

  // Support effort parameter even without thinking (per Claude 4.6 guidance)
  const basePayload: Anthropic.MessageCreateParams = {
    max_tokens: resolvedMaxTokens,
    messages: postMessages,
    model,
    system: systemPrompts,
    temperature: resolvedSamplingParams.temperature,
    tools: postTools as Anthropic.MessageCreateParams['tools'],
    top_p: resolvedSamplingParams.top_p,
  };

  // If effort is specified without thinking mode, add output_config
  if (effort) {
    return {
      ...basePayload,
      output_config: { effort },
    } as Anthropic.MessageCreateParams;
  }

  return basePayload;
};

/**
 * Resolve cache-aware pricing options for usage cost calculation.
 */
export const resolveDefaultAnthropicPricingOptions = (
  requestPayload: AnthropicCachePayload,
  anthropicPayload: Anthropic.MessageCreateParams,
): ComputeChatCostOptions | undefined => {
  const cacheTTL = resolveCacheTTL(requestPayload, {
    messages: anthropicPayload.messages,
    system: anthropicPayload.system,
    tools: anthropicPayload.tools,
  });

  if (!cacheTTL) return undefined;

  return { lookupParams: { ttl: cacheTTL } };
};

/**
 * Create Anthropic SDK client with optional beta headers.
 */
export const createDefaultAnthropicClient = <T extends Record<string, any> = any>(
  options: ConstructorOptions<T>,
) => {
  const betaHeaders = process.env.ANTHROPIC_BETA_HEADERS;
  const defaultHeaders = {
    'User-Agent': `lobehub/${CURRENT_VERSION}`,
    ...options.defaultHeaders,
    ...(betaHeaders ? { 'anthropic-beta': betaHeaders } : {}),
  };

  const resolvedMaxRetries =
    options.maxRetries ?? (isEngineRetryOwner(options.baseURL, defaultHeaders) ? 0 : undefined);

  return new Anthropic({
    ...options,
    defaultHeaders,
    ...(resolvedMaxRetries !== undefined ? { maxRetries: resolvedMaxRetries } : {}),
    timeout: options.timeout ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  });
};

/**
 * Default Anthropic error handler with desensitized endpoint.
 */
export const handleDefaultAnthropicError = <T extends Record<string, any> = any>(
  error: any,
  options: ConstructorOptions<T>,
): Omit<ChatCompletionErrorPayload, 'provider'> => {
  const baseURL =
    typeof options.baseURL === 'string' && options.baseURL
      ? options.baseURL
      : DEFAULT_ANTHROPIC_BASE_URL;
  const desensitizedEndpoint =
    baseURL !== DEFAULT_ANTHROPIC_BASE_URL ? desensitizeUrl(baseURL) : baseURL;

  if ('status' in (error as any)) {
    switch ((error as Response).status) {
      case 401: {
        return {
          endpoint: desensitizedEndpoint,
          error: error as any,
          errorType: AgentRuntimeErrorType.InvalidProviderAPIKey,
        };
      }
      case 403: {
        return {
          endpoint: desensitizedEndpoint,
          error: error as any,
          errorType: AgentRuntimeErrorType.LocationNotSupportError,
        };
      }
      default: {
        break;
      }
    }
  }

  const { errorResult } = handleAnthropicError(error);

  const errorMsg = errorResult.message || errorResult.error?.message;
  if (isExceededContextWindowError(errorMsg)) {
    return {
      endpoint: desensitizedEndpoint,
      error: errorResult,
      errorType: AgentRuntimeErrorType.ExceededContextWindow,
    };
  }

  if (isQuotaLimitError(errorMsg)) {
    return {
      endpoint: desensitizedEndpoint,
      error: errorResult,
      errorType: AgentRuntimeErrorType.QuotaLimitReached,
    };
  }

  return {
    endpoint: desensitizedEndpoint,
    error: errorResult,
    errorType: AgentRuntimeErrorType.ProviderBizError,
  };
};

/**
 * Default Anthropic models list fetcher.
 */
export const createDefaultAnthropicModels = async ({
  apiKey,
  baseURL,
}: {
  apiKey?: string;
  baseURL: string;
  client?: Anthropic;
}): Promise<ChatModelCard[]> => {
  if (!apiKey) {
    throw new Error('Missing Anthropic API key for model listing');
  }

  const response = await fetch(`${baseURL}/v1/models`, {
    headers: {
      'anthropic-version': '2023-06-01',
      'x-api-key': `${apiKey}`,
    },
    method: 'GET',
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch Anthropic models: ${response.status} ${response.statusText}`);
  }

  const json = await response.json();
  const modelList = (json['data'] || []) as Array<{
    created_at: string;
    display_name: string;
    id: string;
  }>;

  const standardModelList = modelList.map((model) => ({
    created: model.created_at,
    displayName: model.display_name,
    id: model.id,
  }));

  return processModelList(standardModelList, MODEL_LIST_CONFIGS.anthropic, 'anthropic');
};

/**
 * Build provider params by merging overrides with Anthropic defaults.
 */
export const createAnthropicCompatibleParams = <T extends Record<string, any> = any>(
  options: AnthropicCompatibleParamsInput<T>,
): AnthropicCompatibleFactoryOptions<T> => {
  const {
    baseURL = DEFAULT_ANTHROPIC_BASE_URL,
    chatCompletion,
    customClient,
    generateObject,
    models,
    ...rest
  } = options;

  const directAnthropic = options.provider === 'anthropic';
  const directRequestLimit = directAnthropic
    ? Math.min(
        options.requestLimitBytes ?? ANTHROPIC_REQUEST_LIMIT_BYTES,
        ANTHROPIC_REQUEST_LIMIT_BYTES,
      )
    : undefined;

  return {
    ...rest,
    baseURL,
    chatCompletion: {
      getPricingOptions: resolveDefaultAnthropicPricingOptions,
      handleError: handleDefaultAnthropicError,
      handlePayload: (payload, clientOptions, requestOptions) =>
        buildDefaultAnthropicPayload(payload, clientOptions, requestOptions, directAnthropic),
      ...chatCompletion,
    },
    customClient: customClient ?? { createClient: createDefaultAnthropicClient },
    generateObject:
      generateObject ??
      ((client, payload, objectOptions, pricing) =>
        createAnthropicGenerateObject(client, payload, objectOptions, pricing, directRequestLimit)),
    models: models ?? createDefaultAnthropicModels,
  } as AnthropicCompatibleFactoryOptions<T>;
};

export const createAnthropicCompatibleRuntime = <T extends Record<string, any> = any>({
  provider,
  requestLimitBytes = ANTHROPIC_REQUEST_LIMIT_BYTES,
  baseURL: DEFAULT_BASE_URL = DEFAULT_ANTHROPIC_BASE_URL,
  apiKey: DEFAULT_API_KEY,
  errorType,
  debug: debugParams,
  constructorOptions,
  chatCompletion,
  customClient,
  models,
  generateObject,
}: AnthropicCompatibleFactoryOptions<T>) => {
  const ErrorType = {
    bizError: errorType?.bizError || AgentRuntimeErrorType.ProviderBizError,
    invalidAPIKey: errorType?.invalidAPIKey || AgentRuntimeErrorType.InvalidProviderAPIKey,
  };

  return class LobeAnthropicCompatibleAI implements LobeRuntimeAI {
    client!: Anthropic;

    private id: string;
    private logPrefix: string;

    baseURL!: string;
    protected _options: ConstructorOptions<T>;

    constructor(options: ClientOptions & Record<string, any> = {}) {
      const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : options.apiKey;
      const baseURL =
        typeof options.baseURL === 'string' ? options.baseURL.trim() : options.baseURL;

      const resolvedOptions = {
        ...options,
        apiKey: apiKey || DEFAULT_API_KEY,
        baseURL: baseURL || DEFAULT_BASE_URL,
      };
      const {
        apiKey: finalApiKey,
        baseURL: finalBaseURL = DEFAULT_BASE_URL,
        ...rest
      } = resolvedOptions;
      this._options = resolvedOptions as ConstructorOptions<T>;

      if (!finalApiKey) throw AgentRuntimeError.createError(ErrorType.invalidAPIKey);

      const resolvedMaxRetries =
        rest.maxRetries ??
        constructorOptions?.maxRetries ??
        (isEngineRetryOwner(
          finalBaseURL,
          (rest.defaultHeaders ?? constructorOptions?.defaultHeaders) as
            Record<string, any> | undefined,
        )
          ? 0
          : undefined);
      const initOptions = {
        apiKey: finalApiKey,
        baseURL: finalBaseURL,
        ...constructorOptions,
        ...rest,
        ...(resolvedMaxRetries !== undefined ? { maxRetries: resolvedMaxRetries } : {}),
        timeout: rest.timeout ?? constructorOptions?.timeout ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS,
      };

      if (customClient?.createClient) {
        this.client = customClient.createClient(initOptions as ConstructorOptions<T>);
      } else {
        this.client = new Anthropic(initOptions as ConstructorOptions<T>);
      }

      this.baseURL = baseURL || this.client.baseURL;
      this.id = options.id || provider;
      this.logPrefix = `lobe-model-runtime:${this.id}`;
    }

    async chat(payload: ChatStreamPayload, options?: ChatMethodOptions) {
      assertClaudeRoute(payload.model, provider, this.client.baseURL);
      try {
        if (!chatCompletion?.handlePayload) {
          throw new Error('Anthropic-compatible runtime requires chatCompletion.handlePayload');
        }

        const log = debug(`${this.logPrefix}:chat`);
        const inputStartAt = Date.now();

        log('chat called with model: %s, stream: %s', payload.model, payload.stream ?? true);

        const preparePayload = async () => {
          const prepared = await chatCompletion.handlePayload!(
            payload,
            this._options,
            options?.signal ? { signal: options.signal } : undefined,
          );
          const prepareStream = prepared.stream ?? payload.stream ?? true;
          const prepareFinal = {
            ...prepared,
            metadata: options?.user
              ? { user_id: options.user }
              : provider === 'anthropic'
                ? prepared.metadata
                : undefined,
            stream: prepareStream,
          };
          if (provider === 'anthropic') {
            assertAnthropicRequestSize(
              prepareFinal,
              Math.min(requestLimitBytes, ANTHROPIC_REQUEST_LIMIT_BYTES),
            );
          }

          if (debugParams?.chatCompletion?.()) {
            // eslint-disable-next-line no-console
            console.log('[requestPayload]');
            // eslint-disable-next-line no-console
            console.log(JSON.stringify(prepareFinal), '\n');
          }

          const inlineTools =
            provider === 'anthropic' && supportsAnthropicInlineTools(payload.model);
          return {
            finalPayload: prepareFinal,
            inlineTools,
            postPayload: prepared,
            requestHeaders: inlineTools
              ? buildAnthropicInlineToolsRequestHeaders(options?.requestHeaders)
              : options?.requestHeaders,
            shouldStream: prepareStream,
          };
        };

        let prepared = await preparePayload();
        let response;
        try {
          response = await this.client.messages.create(prepared.finalPayload, {
            headers: prepared.requestHeaders,
            signal: options?.signal,
          });
        } catch (error) {
          // arckep (06.12.2026): the API refused the inline-tools beta or its blocks — fall back to
          // the legacy request for this and every later call of the process instead of failing chats.
          if (!prepared.inlineTools || !isAnthropicInlineToolsRejection(error)) throw error;
          disableAnthropicInlineTools();
          console.warn(
            '[anthropic] inline-tools request rejected (HTTP 400); this process falls back to top-level tools:',
            String((error as { message?: unknown })?.message ?? '').slice(0, 300),
          );
          prepared = await preparePayload();
          response = await this.client.messages.create(prepared.finalPayload, {
            headers: prepared.requestHeaders,
            signal: options?.signal,
          });
        }
        const { postPayload, shouldStream } = prepared;

        const pricing = await getModelPricing(payload.model, this.id);
        const pricingOptions = await chatCompletion?.getPricingOptions?.(payload, postPayload);
        const streamOptions = {
          callbacks: options?.callback,
          payload: {
            model: payload.model,
            pricing,
            pricingOptions,
            provider: this.id,
          },
        };

        if (shouldStream) {
          const streamResponse = response as Stream<Anthropic.MessageStreamEvent>;
          const [prod, useForDebug] = streamResponse.tee();

          if (debugParams?.chatCompletion?.()) {
            const useForDebugStream =
              useForDebug instanceof ReadableStream ? useForDebug : useForDebug.toReadableStream();

            debugStream(useForDebugStream).catch(console.error);
          }

          return StreamingResponse(
            chatCompletion?.handleStream
              ? chatCompletion.handleStream(prod, {
                  callbacks: streamOptions.callbacks,
                  inputStartAt,
                  payload,
                })
              : AnthropicStream(prod, { ...streamOptions, inputStartAt }),
            {
              headers: options?.headers,
            },
          );
        }

        if (payload.responseMode === 'json') {
          return Response.json(response);
        }

        const stream = new ReadableStream<Anthropic.MessageStreamEvent>({
          start(controller) {
            const message = response as Anthropic.Message;

            controller.enqueue({
              message,
              type: 'message_start',
            } satisfies Anthropic.MessageStreamEvent);

            message.content?.forEach((block, index) => {
              if (block.type === 'tool_use' || block.type === 'server_tool_use') {
                controller.enqueue({
                  content_block: block,
                  index,
                  type: 'content_block_start',
                } satisfies Anthropic.MessageStreamEvent);

                controller.enqueue({
                  delta: {
                    partial_json: JSON.stringify(block.input ?? {}),
                    type: 'input_json_delta',
                  },
                  index,
                  type: 'content_block_delta',
                } satisfies Anthropic.MessageStreamEvent);
              }

              if (block.type === 'thinking' || block.type === 'redacted_thinking') {
                controller.enqueue({
                  content_block: block,
                  index,
                  type: 'content_block_start',
                } satisfies Anthropic.MessageStreamEvent);
              }

              if (block.type === 'text') {
                controller.enqueue({
                  delta: { text: block.text, type: 'text_delta' },
                  index,
                  type: 'content_block_delta',
                } satisfies Anthropic.MessageStreamEvent);
              }
            });

            controller.enqueue({
              delta: {
                stop_reason: message.stop_reason,
                stop_sequence: message.stop_sequence ?? null,
              },
              type: 'message_delta',
              usage: {
                cache_creation_input_tokens: message.usage?.cache_creation_input_tokens ?? null,
                cache_read_input_tokens: message.usage?.cache_read_input_tokens ?? null,
                input_tokens: message.usage?.input_tokens ?? null,
                output_tokens: 0,
                server_tool_use: message.usage?.server_tool_use ?? null,
              },
            } satisfies Anthropic.MessageStreamEvent);

            controller.enqueue({ type: 'message_stop' } satisfies Anthropic.MessageStreamEvent);
            controller.close();
          },
        });

        return StreamingResponse(
          chatCompletion?.handleStream
            ? chatCompletion.handleStream(stream, {
                callbacks: streamOptions.callbacks,
                inputStartAt,
                payload,
              })
            : AnthropicStream(stream, {
                ...streamOptions,
                enableStreaming: false,
                inputStartAt,
              }),
          {
            headers: options?.headers,
          },
        );
      } catch (error) {
        throw this.handleError(error);
      }
    }

    async generateObject(payload: GenerateObjectPayload, options?: GenerateObjectOptions) {
      assertClaudeRoute(payload.model, provider, this.client.baseURL);
      if (!generateObject) {
        throw new Error('GenerateObject is not supported by this provider');
      }

      try {
        const pricing = await getModelPricing(payload.model, this.id);
        return await generateObject(this.client, payload, options, pricing);
      } catch (error) {
        throw this.handleError(error);
      }
    }

    async models() {
      if (!models) return [];
      return models({
        apiKey: (this._options.apiKey as string) ?? undefined,
        baseURL: this.baseURL,
        client: this.client,
      });
    }

    protected handleError(error: any): ChatCompletionErrorPayload {
      if (error instanceof AnthropicRequestTooLarge) {
        return AgentRuntimeError.chat({
          error: {
            code: 'request_too_large',
            message: error.message,
            retrySafe: false,
            status: error.status,
          },
          errorType: AgentRuntimeErrorType.ProviderBizError,
          provider: this.id,
          status: error.status,
        });
      }
      const log = debug(`${this.logPrefix}:error`);
      log('handling error: %O', error);

      let desensitizedEndpoint = this.baseURL;
      if (this.baseURL !== DEFAULT_BASE_URL) {
        desensitizedEndpoint = desensitizeUrl(this.baseURL);
      }

      if (chatCompletion?.handleError) {
        const errorResult = chatCompletion.handleError(error, this._options);
        if (errorResult)
          return AgentRuntimeError.chat({
            ...errorResult,
            provider: this.id,
          } as ChatCompletionErrorPayload);
      }

      if ('status' in (error as any)) {
        switch ((error as Response).status) {
          case 401: {
            return AgentRuntimeError.chat({
              endpoint: desensitizedEndpoint,
              error: error as any,
              errorType: ErrorType.invalidAPIKey,
              provider: this.id,
            });
          }
          case 403: {
            return AgentRuntimeError.chat({
              endpoint: desensitizedEndpoint,
              error: error as any,
              errorType: AgentRuntimeErrorType.LocationNotSupportError,
              provider: this.id,
            });
          }
          default: {
            break;
          }
        }
      }

      const errorResult = (() => {
        if (error?.error) {
          const innerError = error.error;
          if ('error' in innerError) {
            return innerError.error;
          }
          return innerError;
        }

        return {
          ...(error?.cause ? { cause: error.cause } : {}),
          headers: error?.headers,
          ...(typeof error?.message === 'string' && error.message
            ? { message: error.message }
            : {}),
          stack: error?.stack,
          status: error?.status,
        };
      })();

      const errorMsg = errorResult.message || errorResult.error?.message;
      if (isExceededContextWindowError(errorMsg)) {
        return AgentRuntimeError.chat({
          endpoint: desensitizedEndpoint,
          error: errorResult,
          errorType: AgentRuntimeErrorType.ExceededContextWindow,
          provider: this.id,
        });
      }

      if (isQuotaLimitError(errorMsg)) {
        return AgentRuntimeError.chat({
          endpoint: desensitizedEndpoint,
          error: errorResult,
          errorType: AgentRuntimeErrorType.QuotaLimitReached,
          provider: this.id,
        });
      }

      return AgentRuntimeError.chat({
        endpoint: desensitizedEndpoint,
        error: errorResult,
        errorType: ErrorType.bizError,
        provider: this.id,
      });
    }
  };
};
