import { ModelProvider } from 'model-bank';

import type { OpenAICompatibleFactoryOptions } from '../../core/openaiCompatibleFactory';
import { createOpenAICompatibleRuntime } from '../../core/openaiCompatibleFactory';
import { MODEL_LIST_CONFIGS, processModelList } from '../../utils/modelParse';

export interface DeepSeekModelCard {
  id: string;
}

export const params = {
  baseURL: 'https://api.deepseek.com/v1',
  chatCompletion: {
    handlePayload: (payload) => {
      const isThinkingDisabled =
        payload.thinking?.type === 'disabled' || payload.reasoning_effort === 'none';
      const isThinkingModel =
        payload.model === 'deepseek-reasoner' ||
        payload.model === 'deepseek-v4-pro' ||
        payload.model === 'deepseek-flash';
      const shouldForceAssistantReasoningContent =
        !isThinkingDisabled && (payload.thinking?.type === 'enabled' || isThinkingModel);

      // Transform reasoning object to reasoning_content string for multi-turn conversations
      const messages = payload.messages.map((message: any) => {
        const { reasoning, ...rest } = message;

        const reasoningContent =
          typeof rest.reasoning_content === 'string'
            ? rest.reasoning_content
            : typeof reasoning?.content === 'string'
              ? reasoning.content
              : undefined;

        // DeepSeek thinking mode requires assistant messages in the active chain to carry reasoning_content
        if (message.role === 'assistant' && shouldForceAssistantReasoningContent) {
          return {
            ...rest,
            reasoning_content: reasoningContent ?? '',
          };
        }

        if (reasoningContent !== undefined) {
          return {
            ...rest,
            reasoning_content: reasoningContent,
          };
        }

        return rest;
      });

      const { enabledSearch, read_url, safety_check, ...restPayload } = payload;
      const native = payload.model === 'deepseek-flash';
      if (!native && (read_url || safety_check))
        throw new Error('DeepSeek application tools require deepseek-flash');
      const tools: any[] = [...(payload.tools ?? [])];
      // arckep (26.12.2026, #bug-333): без размышлений DeepSeek не принимает встроенный поиск рядом с
      // функциями клиента — HTTP 400 «tools: client tools can only be used together with
      // `deepseek_web_search` in thinking mode» (ответ API 26.12.2026, в справке запрета нет). Без функций
      // поиск разрешён: https://api-docs.deepseek.com/guides/web_tools. В чате взамен подключается
      // «Поиск Arckep» — resolveArckepSearchPluginIds, условие «размышления выключены» там то же.
      const searchRejected = isThinkingDisabled && tools.some((tool) => tool.type === 'function');
      if (
        native &&
        enabledSearch &&
        !searchRejected &&
        !tools.some((tool) => tool.type === 'deepseek_web_search')
      )
        tools.push({ type: 'deepseek_web_search' });
      if (native && read_url && !tools.some((tool) => tool.type === 'deepseek_read_url'))
        tools.push({ type: 'deepseek_read_url' });
      return {
        ...restPayload,
        ...(tools.length ? { tools } : {}),
        ...(native && safety_check ? { safety_check: { level: 'high' } } : {}),
        messages,
        stream: payload.stream ?? true,
      } as any;
    },
  },
  debug: {
    chatCompletion: () => process.env.DEBUG_DEEPSEEK_CHAT_COMPLETION === '1',
  },
  // Deepseek don't support json format well
  // use Tools calling to simulate
  generateObject: {
    useToolsCalling: true,
  },
  models: async ({ client }) => {
    const modelsPage = (await client.models.list()) as any;
    const modelList: DeepSeekModelCard[] = modelsPage.data;

    return processModelList(modelList, MODEL_LIST_CONFIGS.deepseek, 'deepseek');
  },
  provider: ModelProvider.DeepSeek,
} satisfies OpenAICompatibleFactoryOptions;

export const LobeDeepSeekAI = createOpenAICompatibleRuntime(params);
