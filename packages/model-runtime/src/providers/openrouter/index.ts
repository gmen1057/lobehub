import { ModelProvider } from 'model-bank';

import { isSyntheticToolResultImagesUserMessage } from '../../core/contextBuilders/historicalImages';
import type { OpenAICompatibleFactoryOptions } from '../../core/openaiCompatibleFactory';
import { createOpenAICompatibleRuntime } from '../../core/openaiCompatibleFactory';
import type { OpenAIChatMessage } from '../../types';
import { processMultiProviderModelList } from '../../utils/modelParse';
import type { OpenRouterModelCard, OpenRouterReasoning } from './type';

const OPENROUTER_EXPLICIT_CACHE_MODEL_RE = /^(?:anthropic|amazon|qwen)\//i;
const OPENROUTER_CACHE_CONTROL = { type: 'ephemeral' } as const;

const hasExistingCacheControl = (message: OpenAIChatMessage): boolean =>
  Array.isArray(message.content) &&
  message.content.some((part) => Boolean((part as { cache_control?: unknown })?.cache_control));

const hasMarkableText = (message: OpenAIChatMessage | undefined): boolean => {
  if (!message) return false;
  if (typeof message.content === 'string') return message.content.trim().length > 0;
  if (Array.isArray(message.content)) {
    return message.content.some(
      (part) =>
        part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
    );
  }
  return false;
};

const withOpenRouterCacheControl = (message: OpenAIChatMessage): OpenAIChatMessage => {
  if (hasExistingCacheControl(message)) return message;

  if (typeof message.content === 'string') {
    if (!message.content.trim()) return message;
    return {
      ...message,
      content: [
        {
          cache_control: { ...OPENROUTER_CACHE_CONTROL },
          text: message.content,
          type: 'text',
        },
      ],
    };
  }

  if (Array.isArray(message.content)) {
    const lastTextIdx = message.content.findLastIndex(
      (part) =>
        part?.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
    );
    if (lastTextIdx < 0) return message;

    return {
      ...message,
      content: message.content.map((part, idx) =>
        idx === lastTextIdx && part.type === 'text'
          ? { ...part, cache_control: { ...OPENROUTER_CACHE_CONTROL } }
          : part,
      ),
    };
  }

  return message;
};

/**
 * Inject at most 2 explicit `cache_control: { type: 'ephemeral' }` breakpoints
 * for OpenRouter model families that require explicit cache markers
 * (`anthropic/*`, `amazon/*`, `qwen/*`):
 * 1) `messages[0]` when `role === 'system'` with non-empty text;
 * 2) the latest real `user` message (or non-tool-calling `assistant` fallback)
 *    before any trailing synthetic tool-result images carrier.
 * Never mutates `role === 'tool'` messages or caller inputs.
 */
export const addOpenRouterCacheBreakpoints = (
  messages: OpenAIChatMessage[],
): OpenAIChatMessage[] => {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  const targetIndices = new Set<number>();

  if (messages[0]?.role === 'system' && hasMarkableText(messages[0])) {
    targetIndices.add(0);
  }

  let scanEnd = messages.length - 1;
  while (scanEnd >= 0 && isSyntheticToolResultImagesUserMessage(messages[scanEnd])) {
    scanEnd -= 1;
  }

  const minIdx = targetIndices.has(0) ? 1 : 0;
  let secondIdx = -1;
  for (let i = scanEnd; i >= minIdx; i--) {
    const msg = messages[i];
    if (
      msg?.role === 'user' &&
      !isSyntheticToolResultImagesUserMessage(msg) &&
      hasMarkableText(msg)
    ) {
      secondIdx = i;
      break;
    }
  }

  if (secondIdx === -1) {
    for (let i = scanEnd; i >= minIdx; i--) {
      const msg = messages[i];
      if (msg?.role === 'assistant' && !msg.tool_calls?.length && hasMarkableText(msg)) {
        secondIdx = i;
        break;
      }
    }
  }

  if (secondIdx >= 0) {
    targetIndices.add(secondIdx);
  }

  if (targetIndices.size === 0) return messages;

  return messages.map((msg, idx) =>
    targetIndices.has(idx) ? withOpenRouterCacheControl(msg) : msg,
  );
};

const formatPrice = (price?: string) => {
  if (price === undefined || price === '-1') return undefined;
  return Number((Number(price) * 1e6).toPrecision(5));
};

export const params = {
  baseURL: 'https://openrouter.ai/api/v1',
  chatCompletion: {
    handlePayload: (payload) => {
      const {
        enabledContextCaching,
        reasoning_effort,
        thinking,
        reasoning: _reasoning,
        thinkingLevel,
        imageAspectRatio,
        imageResolution,
        model,
        ...rest
      } = payload;

      let reasoning: OpenRouterReasoning | undefined;

      if (
        thinking?.type ||
        thinking?.budget_tokens !== undefined ||
        reasoning_effort ||
        thinkingLevel
      ) {
        if (thinking?.type === 'disabled') {
          reasoning = { enabled: false };
        } else if (thinking?.budget_tokens !== undefined) {
          reasoning = {
            max_tokens: thinking?.budget_tokens,
          };
        } else if (reasoning_effort) {
          // K3.2 Flash distinguishes xhigh and max. Keep the existing encoding for other routes.
          const supportsMax = model === 'moonshotai/kimi-k3.2-flash';
          reasoning = {
            effort: reasoning_effort === 'max' && !supportsMax ? 'xhigh' : reasoning_effort,
          };
        } else if (thinkingLevel) {
          reasoning = { effort: thinkingLevel };
        }
      }

      // Add modalities and image_config for image generation models
      const isImageModel = model.includes('-image') || model.includes('flux');
      const modalities =
        (payload as any).modalities ?? (isImageModel ? ['image', 'text'] : undefined);

      // Map imageResolution to image_size: '512px' → '0.5K', others pass through
      const imageSizeValue = imageResolution
        ? imageResolution === '512px'
          ? '0.5K'
          : imageResolution
        : undefined;

      // 'auto' means use model default — omit the parameter
      const aspectRatioValue =
        imageAspectRatio && imageAspectRatio !== 'auto' ? imageAspectRatio : undefined;

      const image_config =
        (payload as any).image_config ??
        (isImageModel && (aspectRatioValue || imageSizeValue)
          ? {
              ...(aspectRatioValue && { aspect_ratio: aspectRatioValue }),
              ...(imageSizeValue && { image_size: imageSizeValue }),
            }
          : undefined);

      const messages =
        enabledContextCaching !== false && OPENROUTER_EXPLICIT_CACHE_MODEL_RE.test(model)
          ? addOpenRouterCacheBreakpoints(rest.messages)
          : rest.messages;

      return {
        ...rest,
        ...(image_config && { image_config }),
        ...(messages !== undefined && { messages }),
        ...(modalities && { modalities }),
        model: payload.enabledSearch ? `${payload.model}:online` : payload.model,
        ...(reasoning && { reasoning }),
        stream: payload.stream ?? true,
      } as any;
    },
  },
  constructorOptions: {
    defaultHeaders: {
      'HTTP-Referer': 'https://lobehub.com',
      'X-Title': 'LobeHub',
    },
  },
  debug: {
    chatCompletion: () => process.env.DEBUG_OPENROUTER_CHAT_COMPLETION === '1',
  },
  models: async () => {
    let modelList: OpenRouterModelCard[] = [];

    try {
      const response = await fetch('https://openrouter.ai/api/v1/models');
      if (response.ok) {
        const data = await response.json();
        modelList = data['data'];
      }
    } catch (error) {
      console.error('Failed to fetch OpenRouter frontend models:', error);
      return [];
    }

    // Process the model info fetched from the frontend and convert to standard format
    const formattedModels = modelList.map((model) => {
      const { top_provider, architecture, pricing, supported_parameters } = model;

      const inputModalities = architecture.input_modalities || [];

      // Process the name, by default strip the colon and everything before it
      let displayName = model.name;
      const colonIndex = displayName.indexOf(':');
      if (colonIndex !== -1) {
        const prefix = displayName.slice(0, Math.max(0, colonIndex)).trim();
        const suffix = displayName.slice(Math.max(0, colonIndex + 1)).trim();

        const isDeepSeekPrefix = prefix.toLowerCase() === 'deepseek';
        const suffixHasDeepSeek = suffix.toLowerCase().includes('deepseek');

        if (isDeepSeekPrefix && !suffixHasDeepSeek) {
          displayName = model.name;
        } else {
          displayName = suffix;
        }
      }

      const inputPrice = formatPrice(pricing.prompt);
      const outputPrice = formatPrice(pricing.completion);
      const cachedInputPrice = formatPrice(pricing.input_cache_read);
      const writeCacheInputPrice = formatPrice(pricing.input_cache_write);

      const isFree = inputPrice === 0 && outputPrice === 0 && !displayName.endsWith('(free)');
      if (isFree) {
        displayName += ' (free)';
      }

      const hasReasoning = supported_parameters.includes('reasoning');

      return {
        contextWindowTokens: top_provider.context_length || model.context_length,
        description: model.description,
        displayName,
        functionCall: supported_parameters.includes('tools'),
        id: model.id,
        maxOutput:
          typeof top_provider.max_completion_tokens === 'number'
            ? top_provider.max_completion_tokens
            : typeof model.context_length === 'number'
              ? model.context_length
              : undefined,
        pricing: {
          cachedInput: cachedInputPrice,
          input: inputPrice,
          output: outputPrice,
          writeCacheInput: writeCacheInputPrice,
        },
        reasoning: hasReasoning,
        releasedAt: new Date(model.created * 1000).toISOString().split('T')[0],
        vision: inputModalities.includes('image'),
        // Merge all applicable extendParams for settings
        ...(() => {
          const extendParams: string[] = [];
          if (model.description && model.description.includes('`reasoning` `enabled`')) {
            extendParams.push('enableReasoning');
          }
          if (hasReasoning && (model.id.includes('gpt-5.2') || model.id.includes('gpt-5.4'))) {
            extendParams.push('gpt5_2ReasoningEffort', 'textVerbosity');
          } else if (hasReasoning && model.id.includes('gpt-5.1')) {
            extendParams.push('gpt5_1ReasoningEffort', 'textVerbosity');
          } else if (hasReasoning && model.id.includes('gpt-5')) {
            extendParams.push('gpt5ReasoningEffort', 'textVerbosity');
          } else if (hasReasoning && model.id.includes('openai')) {
            extendParams.push('reasoningEffort', 'textVerbosity');
          }
          if (hasReasoning && model.id.includes('claude')) {
            extendParams.push('enableReasoning', 'reasoningBudgetToken');
          }
          if (model.id.includes('claude') && writeCacheInputPrice && writeCacheInputPrice !== 0) {
            extendParams.push('disableContextCaching');
          }
          if (hasReasoning && model.id.includes('gemini-2.5')) {
            extendParams.push('reasoningBudgetToken');
          }
          if (hasReasoning && model.id.includes('gemini-3-pro')) {
            extendParams.push('thinkingLevel2');
          }
          if (hasReasoning && model.id.includes('gemini-3-flash')) {
            extendParams.push('thinkingLevel');
          }
          return extendParams.length > 0 ? { settings: { extendParams } } : {};
        })(),
      };
    });

    return await processMultiProviderModelList(formattedModels, 'openrouter');
  },
  provider: ModelProvider.OpenRouter,
} satisfies OpenAICompatibleFactoryOptions;

export const LobeOpenRouterAI = createOpenAICompatibleRuntime(params);
