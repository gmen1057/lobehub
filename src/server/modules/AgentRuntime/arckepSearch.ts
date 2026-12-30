import type { LobeToolManifest } from '@lobechat/context-engine';

import { levelFromCallParams } from './reasoningLevels';
import { resolveServerModelParams } from './serverModelParams';

/**
 * arckep (19.10.2026): поиск в интернете в чате студии — две ветки.
 *
 * 1. Встроенный поиск модели (`enabledSearch`): у всех моделей провайдеров из
 *    ARCKEP_NATIVE_SEARCH_PROVIDERS. Проверено живыми вызовами 19.10: OpenAI gpt-5.4-nano и gpt-5.6
 *    luna/terra/sol (web_search_call), xAI grok-4.3 / 4.20 / build (web_search_call), Google
 *    gemini-3.1-flash-lite и 3.7-flash (groundingMetadata), Qwen qwen3.7-flash / 3.5-flash (свежий
 *    факт из поиска); Claude — Models API Anthropic (web_search.supported у всех наших шести). Раньше
 *    список провайдеров брался из model-bank (DEFAULT_MODEL_PROVIDER_LIST), но индекс model-bank его не
 *    экспортирует: список был пуст, и поиск включался только у моделей с пометкой в карточке (21 из 48).
 * 2. «Поиск Arckep» (подключение студии mcp-arckep-studio-web → публичный API /tools/search и
 *    /tools/fetch, платный по вызову) — моделям без встроенного поиска: OpenRouter и DeepSeek Pro напрямую; Flash использует native tools,
 *    а с выключенными размышлениями — тоже «Поиск Arckep» (см. isFlashThinkingDisabled).
 *    OpenRouter `:online` не подходит: он ищет в каждом сообщении (не по выбору модели), стоит ≈0,007 $
 *    вне цены ответа (проба 19.10: usage.cost 0,0072 $ при ответе на копейки). Раньше такие модели
 *    искали через песочницу с кодом — 11–55 с и 34–71 тыс. входных токенов.
 */
export const ARCKEP_NATIVE_SEARCH_PROVIDERS = new Set([
  'anthropic',
  'google',
  'openai',
  'qwen',
  'xai',
]);

/**
 * arckep (19.10.2026, владелец: «где оптимально — дать модели выбор, какой поиск запустить»): у этих
 * провайдеров человек платит за каждый вызов встроенного поиска (backend/app/services/provider_search_fees.py,
 * курс чата 110 ₽/$): Claude и GPT ≈1,10 ₽, Gemini ≈1,54 ₽, Grok ≈0,55 ₽ — против 0,10 ₽ у «Поиска Arckep».
 * У Qwen встроенный поиск отдельно не оплачивается — второй ему не нужен.
 */
export const ARCKEP_PAID_NATIVE_SEARCH_PROVIDERS = new Set([
  'anthropic',
  'google',
  'openai',
  'xai',
]);

/** Подключение студии с двумя инструментами web_search / web_fetch (mcp_service/chat_connectors.py). */
export const ARCKEP_WEB_SEARCH_CONNECTOR = 'mcp-arckep-studio-web';

type SearchChatConfig =
  | {
      arckepReasoningLevel?: string;
      deepseekDataGuardProtected?: boolean;
      searchMode?: string;
      useModelBuiltinSearch?: boolean;
    }
  | undefined;

const isSearchOff = (chatConfig: SearchChatConfig): boolean => {
  const mode = chatConfig?.searchMode ?? 'auto';
  return mode === 'off' || mode === 'disabled';
};

/**
 * arckep (26.11.2026): у Gemini 4 добавление нативного `{ googleSearch: {} }` +
 * `toolConfig.includeServerSideToolInvocations: true` ломает неявный prompt cache на границе
 * минуты `:00` (подтверждено A/B-пробой на carbon/neon/argon: 0% hit и сброс `contents[]`
 * против 100% hit без `googleSearch`). Эти модели ходят через обычный function tool
 * `mcp-arckep-studio-web` («Поиск Arckep», 0,10 ₽ vs 1,54 ₽ у Google), который полностью
 * cache-safe.
 */
const isGemini4NativeSearchDisabled = (
  model: string | undefined,
  provider: string | undefined,
): boolean => provider === 'google' && Boolean(model && /^gemini-4-/i.test(model));

/** Есть ли у модели встроенный поиск провайдера (без учёта выключателей помощника). */
export const modelHasBuiltinSearch = async (
  model: string | undefined,
  provider: string | undefined,
): Promise<boolean> => {
  if (!model || !provider) return false;
  if (isGemini4NativeSearchDisabled(model, provider)) return false;
  if (provider === 'deepseek') return model === 'deepseek-flash';
  if (ARCKEP_NATIVE_SEARCH_PROVIDERS.has(provider)) return true;
  // OpenRouter сознательно без встроенного поиска (см. выше, п. 2).
  if (provider === 'openrouter') return false;
  try {
    const bank: any = await import('model-bank');
    const modelCard = (bank.LOBE_DEFAULT_MODEL_LIST ?? []).find(
      (item: any) => item.id === model && item.providerId === provider,
    );
    return !!(modelCard?.abilities?.search || modelCard?.settings?.searchImpl);
  } catch {
    // Нет справочника моделей (например, подменён в тестах) — без поиска, как раньше.
    return false;
  }
};

/**
 * arckep (17.10.2026): встроенный поиск провайдера для серверных прогонов (REST-движок студии,
 * боты, cron): searchMode агента не 'off'/'disabled', useModelBuiltinSearch ?? true и у модели он есть.
 * Раньше серверный контур поиск не включал вовсе, и модель уходила в «skills/runCommand» (curl), который
 * ждёт подтверждения человеком.
 */
export const resolveServerEnabledSearch = async (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  model: string | undefined,
  provider: string | undefined,
): Promise<boolean> => {
  if (!model || !provider) return false;
  const chatConfig = agentConfig?.chatConfig;
  if (isSearchOff(chatConfig)) return false;
  if (!(chatConfig?.useModelBuiltinSearch ?? true)) return false;
  return modelHasBuiltinSearch(model, provider);
};

/**
 * arckep (26.12.2026, #bug-333): DeepSeek Flash с выключенными размышлениями не принимает встроенный поиск
 * рядом с инструментами чата — HTTP 400 «tools: client tools can only be used together with
 * `deepseek_web_search` in thinking mode». Смотрим на те же итоговые параметры, что уйдут в вызов
 * (`call_llm` → resolveServerModelParams); 'none' здесь — то же условие, по которому deepseek/index.ts
 * (handlePayload) не добавляет встроенный поиск.
 */
const isFlashThinkingDisabled = async (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  model: string,
  provider: string,
): Promise<boolean> => {
  if (provider !== 'deepseek' || model !== 'deepseek-flash') return false;
  const callParams = await resolveServerModelParams(
    agentConfig as Parameters<typeof resolveServerModelParams>[0],
    model,
    provider,
  );
  return levelFromCallParams(callParams) === 'none';
};

/**
 * Какое подключение «Поиск Arckep» включить сразу (не по activateTools) на этот вызов: поиск не выключен, а
 * встроенного поиска у модели нет, человек от него отказался или провайдер не примет его в этом режиме
 * (isFlashThinkingDisabled). Пусто — ничего добавлять не надо.
 * Если подключение у человека не установлено (удалил на странице «Подключения»), движок инструмента не найдёт и
 * просто пойдёт без него.
 */
export const resolveArckepSearchPluginIds = async (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  model: string | undefined,
  provider: string | undefined,
): Promise<string[]> => {
  if (!model || !provider) return [];
  if (isSearchOff(agentConfig?.chatConfig)) return [];
  if (
    (await resolveServerEnabledSearch(agentConfig, model, provider)) &&
    !(await isFlashThinkingDisabled(agentConfig, model, provider))
  )
    return [];
  return [ARCKEP_WEB_SEARCH_CONNECTOR];
};

/**
 * Запуск по расписанию (мониторинг новостей и т. п.) идёт без человека и повторяется: вместо платного
 * встроенного поиска модели — только «Поиск Arckep». true — выключить встроенный на этот запуск
 * (useModelBuiltinSearch: false), дальше resolveArckepSearchPluginIds и resolveServerEnabledSearch работают как
 * у DeepSeek. Поиск выключен или встроенный уже снят — менять нечего.
 */
export const prefersArckepSearchOnSchedule = (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  provider: string | undefined,
  model?: string,
): boolean => {
  if (!provider || !ARCKEP_PAID_NATIVE_SEARCH_PROVIDERS.has(provider)) return false;
  if (isGemini4NativeSearchDisabled(model, provider)) return false;
  const chatConfig = agentConfig?.chatConfig;
  if (isSearchOff(chatConfig)) return false;
  return chatConfig?.useModelBuiltinSearch ?? true;
};

/**
 * Обычный чат у модели с платным встроенным поиском: «Поиск Arckep» — вторым, по требованию (в
 * <available_tools>, подключается activateTools). Модель выбирает сама: один вопрос — встроенным, много запросов
 * подряд (новости, списки, сравнения) — дешёвым. Сразу в набор не кладём: два описания инструментов легли бы в
 * каждый шаг, а нужны они редко.
 */
export const offersArckepSearchChoice = async (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  model: string | undefined,
  provider: string | undefined,
): Promise<boolean> => {
  if (!provider || !ARCKEP_PAID_NATIVE_SEARCH_PROVIDERS.has(provider)) return false;
  return resolveServerEnabledSearch(agentConfig, model, provider);
};

/**
 * arckep (30.12.2026, #bug-406): DeepSeek Flash с размышлениями ищет встроенным поиском, поэтому «Поиск Arckep» ему не
 * включался и не предлагался: на `activateTools` приходило «Not found», и адрес из сообщения открыть было нечем.
 * Встроенный открывает страницы, найденные поиском (https://api-docs.deepseek.com/guides/web_tools, Deep Thinking
 * Search), прямое чтение адреса там не обещано. true — предложить по требованию чтение страниц
 * (buildPageReadingManifest); бесплатный поиск остаётся встроенным.
 */
export const offersArckepPageReading = async (
  agentConfig: { chatConfig?: SearchChatConfig } | undefined,
  model: string | undefined,
  provider: string | undefined,
): Promise<boolean> => {
  if (!model || provider !== 'deepseek') return false;
  return (
    (await resolveServerEnabledSearch(agentConfig, model, provider)) &&
    !(await isFlashThinkingDisabled(agentConfig, model, provider))
  );
};

/** Копия манифеста «Поиска Arckep» только с `web_fetch`; исходный не меняется. Чтения страниц в нём нет — undefined. */
export const buildPageReadingManifest = (
  manifest: LobeToolManifest,
): LobeToolManifest | undefined => {
  const api = manifest.api.filter((item) => item.name === 'web_fetch');
  if (api.length === 0) return undefined;
  return {
    ...manifest,
    api,
    meta: {
      ...manifest.meta,
      description:
        'Открывает страницу по адресу (web_fetch), платно за успешный вызов. Искать в интернете — встроенным поиском.',
    },
  };
};

export const resolveSandboxAllowInternet = async (params: {
  agentConfig?: { chatConfig?: SearchChatConfig };
  dataGuardProtected?: boolean;
  disabledToolIds?: readonly string[];
  model?: string;
  provider?: string;
}): Promise<boolean> => {
  if (
    params.dataGuardProtected === true ||
    params.agentConfig?.chatConfig?.deepseekDataGuardProtected === true
  ) {
    return false;
  }
  const { agentConfig, disabledToolIds, model, provider } = params;
  // Явно выключенный тумблер «Поиск в интернете» (searchMode === 'off' | 'disabled') всегда закрывает сеть E2B
  // на всех моделях, даже если mcp-arckep-studio-web установлен у пользователя в БД.
  if (isSearchOff(agentConfig?.chatConfig)) return false;
  // Встроенный поиск модели включён (Claude, Gemini 3, OpenAI, Qwen, xAI, DeepSeek Flash).
  if (await resolveServerEnabledSearch(agentConfig, model, provider)) return true;
  // Модели без встроенного поиска (Gemini 4, DeepSeek Pro, OpenRouter) и cron с useModelBuiltinSearch: false
  // работают через mcp-arckep-studio-web: сеть разрешена, если этот инструмент не выключен явно.
  return !(disabledToolIds ?? []).includes(ARCKEP_WEB_SEARCH_CONNECTOR);
};
