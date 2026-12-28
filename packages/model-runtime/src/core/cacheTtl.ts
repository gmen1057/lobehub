import type { ChatStreamPayload } from '../types';
import type { CacheTTL } from './anthropicCompatibleFactory/resolveCacheTTL';
import { selectAnthropicCacheTTL } from './anthropicCompatibleFactory/resolveCacheTTL';

export { countAnthropicUserTurns } from './anthropicCompatibleFactory/resolveCacheTTL';

export const TOPIC_CACHE_TTL_MS = {
  '5m': 5 * 60 * 1000,
  '10m': 10 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
} as const;

export interface TopicCacheTtlInput {
  cacheTTL?: CacheTTL;
  enabledContextCaching?: boolean;
  /** Pre-computed estimate (aiAgent includes workspace/system blocks). */
  estimatedInputTokens?: number;
  messages?: ChatStreamPayload['messages'];
  model: string;
  provider?: string;
  tools?: ChatStreamPayload['tools'];
  /** Pre-computed user-turn count. */
  userTurnCount?: number;
}

const parseGptVersion = (model: string): { major: number; minor: number } | undefined => {
  const match = /^gpt-(\d+)(?:\.(\d+))?/.exec(model);
  if (!match) return undefined;

  return { major: Number(match[1]), minor: Number(match[2] ?? 0) };
};

/** OpenAI GPT-5.6+: кэш пишется в явные метки `prompt_cache_breakpoint` и в конец последнего сообщения. */
export const supportsOpenAICacheBreakpoints = (model: string): boolean => {
  const version = parseGptVersion(model);
  return !!version && (version.major > 5 || (version.major === 5 && version.minor >= 6));
};

/**
 * Single source of truth for the provider/model prompt-cache TTL used by
 * `topicCacheWarm` and `ArckepToolResultTrimProcessor`.
 *
 * Anthropic (including Claude via OpenRouter) delegates to
 * `selectAnthropicCacheTTL`, so the warm-cache window always matches the TTL
 * actually sent to the provider.
 */
export const resolveTopicCacheTtlMs = ({
  cacheTTL,
  enabledContextCaching,
  estimatedInputTokens,
  messages,
  model,
  provider,
  tools,
  userTurnCount,
}: TopicCacheTtlInput): number => {
  const normalizedProvider = provider?.toLowerCase();
  const normalizedModel = model.toLowerCase();
  const bareModel = normalizedModel.includes('/')
    ? normalizedModel.slice(normalizedModel.lastIndexOf('/') + 1)
    : normalizedModel;

  if (normalizedProvider === 'anthropic' || normalizedModel.includes('claude')) {
    const ttl = selectAnthropicCacheTTL(
      {
        cacheTTL,
        enabledContextCaching,
        messages: messages ?? [],
        tools,
      },
      { estimatedInputTokens, userTurnCount },
    );

    return ttl === '1h' ? TOPIC_CACHE_TTL_MS['1h'] : TOPIC_CACHE_TTL_MS['5m'];
  }

  if (normalizedProvider === 'openai') {
    const version = parseGptVersion(bareModel);

    if (version && (version.major > 5 || (version.major === 5 && version.minor >= 6))) {
      return TOPIC_CACHE_TTL_MS['30m'];
    }

    if (version?.major === 5 && (version.minor === 4 || version.minor === 5)) {
      return TOPIC_CACHE_TTL_MS['10m'];
    }

    return TOPIC_CACHE_TTL_MS['5m'];
  }

  if (normalizedProvider === 'deepseek') return TOPIC_CACHE_TTL_MS['1h'];
  if (normalizedProvider === 'xai') return TOPIC_CACHE_TTL_MS['15m'];

  if (normalizedProvider === 'google') {
    return bareModel.startsWith('gemini-4') ? TOPIC_CACHE_TTL_MS['10m'] : TOPIC_CACHE_TTL_MS['5m'];
  }

  // qwen, OpenRouter (non-Claude), and everything else.
  return TOPIC_CACHE_TTL_MS['5m'];
};
