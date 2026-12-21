import type Anthropic from '@anthropic-ai/sdk';
import debug from 'debug';
import type { Pricing } from 'model-bank';

import type { GenerateObjectOptions, GenerateObjectPayload } from '../../types';
import {
  assertAnthropicRequestSize,
  buildAnthropicMessages,
  buildAnthropicTools,
} from '../contextBuilders/anthropic';
import { buildAnthropicInitialUsage } from '../usageConverters/anthropic';
import { withUsageCost } from '../usageConverters/utils/withUsageCost';
import { isClaude56 } from './claude56';

const log = debug('lobe-model-runtime:anthropic:generate-object');

/**
 * Generate structured output using Anthropic Claude API with Function Calling
 */
export const createAnthropicGenerateObject = async (
  client: Anthropic,
  payload: GenerateObjectPayload,
  options?: GenerateObjectOptions,
  pricing?: Pricing,
  directRequestLimit?: number,
) => {
  const { schema, messages, model, tools } = payload;

  log('generateObject called with model: %s', model);
  log('schema: %O', schema);
  log('messages count: %d', messages.length);

  // Convert messages to Anthropic format.
  // Filter out empty/whitespace-only system prompts — Anthropic API rejects them.
  const system_message = messages.find((m) => m.role === 'system')?.content;
  const systemPromptText =
    typeof system_message === 'string' && system_message.trim() ? system_message : undefined;
  const user_messages = messages.filter((m) => m.role !== 'system');
  const anthropicMessages = await buildAnthropicMessages(user_messages, {
    directAnthropic: directRequestLimit !== undefined,
    signal: options?.signal,
  });

  log('converted %d messages to Anthropic format', anthropicMessages.length);

  const systemPrompts = systemPromptText
    ? [
        {
          text: systemPromptText,
          type: 'text' as const,
        },
      ]
    : undefined;

  let finalTools;
  let tool_choice: Anthropic.ToolChoiceAny | Anthropic.ToolChoiceTool;
  if (tools) {
    finalTools = buildAnthropicTools(tools);
    tool_choice = { type: 'any' };
  } else if (schema) {
    // Convert OpenAI-style schema to Anthropic tool format
    const tool: Anthropic.ToolUnion = {
      description:
        schema.description || 'Generate structured output according to the provided schema',
      input_schema: schema.schema as any,
      name: schema.name || 'structured_output',
    };
    log('converted tool: %O', tool);

    finalTools = [tool];
    tool_choice = { name: tool.name, type: 'tool' };
  } else {
    throw new Error('tools or schema is required');
  }

  try {
    log('calling Anthropic API with max_tokens: %d', 64_000);

    const requestBody: Anthropic.MessageCreateParamsNonStreaming = {
      max_tokens: 64_000,
      messages: anthropicMessages,
      model,
      system: systemPrompts,
      ...(isClaude56(model) && schema && !tools
        ? { output_config: { format: { schema: schema.schema, type: 'json_schema' as const } } }
        : {
            tool_choice: isClaude56(model) ? { type: 'auto' as const } : tool_choice,
            tools: finalTools,
          }),
    };
    if (directRequestLimit !== undefined)
      assertAnthropicRequestSize(requestBody, directRequestLimit);
    const response = await client.messages.create(requestBody, { signal: options?.signal });

    log('received response with %d content blocks', response.content.length);
    log('response: %O', response);

    const initialUsage = buildAnthropicInitialUsage(response.usage);
    if (initialUsage) {
      await options?.onUsage?.(withUsageCost(initialUsage, pricing));
    }

    if (isClaude56(model)) {
      if (String(response.stop_reason) === 'schema_enforcement_failed') {
        throw new Error('schema_enforcement_failed');
      }
      if (schema && !tools) {
        const text = response.content.find((block) => block.type === 'text');
        return text && response.stop_reason === 'end_turn' ? JSON.parse(text.text) : undefined;
      }
    }

    // Extract the tool use result
    if (tool_choice.type === 'tool') {
      const toolUseBlock = response.content.find(
        (block) => block.type === 'tool_use' && block.name === tool_choice.name,
      );

      if (!toolUseBlock || toolUseBlock.type !== 'tool_use') {
        log('no tool use found in response (expected tool: %s)', tool_choice.name);
        return undefined;
      }

      log('extracted tool input: %O', toolUseBlock.input);
      return toolUseBlock.input;
    }

    return response.content
      .filter((block) => block.type === 'tool_use')
      .map((block) => ({ arguments: block.input, name: block.name }));
  } catch (error) {
    log('generateObject error: %O', error);
    throw error;
  }
};
