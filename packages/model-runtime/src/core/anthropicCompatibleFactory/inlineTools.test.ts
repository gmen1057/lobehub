// @vitest-environment node
import { ARCKEP_STUDIO_MODEL_CARDS } from 'model-bank';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LobeAnthropicAI } from '../../providers/anthropic';
import { buildDefaultAnthropicPayload } from './index';
import {
  ANTHROPIC_INLINE_TOOLS_BETA,
  buildAnthropicInlineToolsRequestHeaders,
  isAnthropicInlineToolsRejection,
  mergeAnthropicBetaHeader,
  resetAnthropicInlineToolsRejection,
  supportsAnthropicInlineTools,
} from './inlineTools';

vi.mock('@lobechat/const', () => ({
  CURRENT_VERSION: '1.0.0-test',
}));

const fnTool = (name: string) => ({
  function: {
    description: `${name} description`,
    name,
    parameters: { properties: { q: { type: 'string' } }, type: 'object' },
  },
  type: 'function' as const,
});

const activateTool = fnTool('lobe-activator____activateTools____builtin');
const executeCode = fnTool('mcp-arckep-e2b-sandbox____execute_code____mcp');
const readFile = fnTool('mcp-arckep-e2b-sandbox____read_file____mcp');

const system = { content: 'Stable system prompt.', role: 'system' as const };
const user = { content: 'Analyse my files.', role: 'user' as const };
const activationCall = {
  content: '',
  role: 'assistant' as const,
  tool_calls: [
    {
      function: {
        arguments: '{"identifiers":["mcp-arckep-e2b-sandbox"]}',
        name: activateTool.function.name,
      },
      id: 'toolu_activate',
      type: 'function' as const,
    },
  ],
};
const activationResult = {
  content: 'Activated tools: execute_code, read_file',
  role: 'tool' as const,
  tool_call_id: 'toolu_activate',
};
const codeCall = {
  content: '',
  role: 'assistant' as const,
  tool_calls: [
    {
      function: { arguments: '{"q":"print(1)"}', name: executeCode.function.name },
      id: 'toolu_code',
      type: 'function' as const,
    },
  ],
};
const codeResult = { content: '1', role: 'tool' as const, tool_call_id: 'toolu_code' };

const additionalTools = [{ afterToolCallId: 'toolu_activate', tools: [executeCode, readFile] }];
const operationStartTools = [activateTool];
const allTools = [activateTool, executeCode, readFile];

const stripCacheControl = (value: unknown) =>
  JSON.parse(JSON.stringify(value, (key, val) => (key === 'cache_control' ? undefined : val)));

const build = (messages: any[], extra: Record<string, unknown> = {}, direct = true) =>
  buildDefaultAnthropicPayload(
    {
      enabledSearch: true,
      messages,
      model: 'claude-sonnet-5-5',
      tools: allTools,
      ...extra,
    } as any,
    undefined,
    undefined,
    direct,
  );

describe('supportsAnthropicInlineTools', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('accepts Claude models with mid-conversation tool changes and rejects the rest', () => {
    for (const model of [
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-opus-4-8',
    ]) {
      expect(supportsAnthropicInlineTools(model)).toBe(true);
    }
    for (const model of [
      'claude-sonnet-5',
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'gpt-6.2-sol',
      '',
    ]) {
      expect(supportsAnthropicInlineTools(model)).toBe(false);
    }
    expect(supportsAnthropicInlineTools(undefined)).toBe(false);
  });

  it('is disabled by ARCKEP_ANTHROPIC_INLINE_TOOLS=0', () => {
    vi.stubEnv('ARCKEP_ANTHROPIC_INLINE_TOOLS', '0');
    expect(supportsAnthropicInlineTools('claude-sonnet-5-5')).toBe(false);
  });
});

describe('anthropic-beta header', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('merges without duplicates', () => {
    expect(mergeAnthropicBetaHeader(undefined, ANTHROPIC_INLINE_TOOLS_BETA)).toBe(
      ANTHROPIC_INLINE_TOOLS_BETA,
    );
    expect(
      mergeAnthropicBetaHeader(`a, ${ANTHROPIC_INLINE_TOOLS_BETA}`, ANTHROPIC_INLINE_TOOLS_BETA),
    ).toBe(`a,${ANTHROPIC_INLINE_TOOLS_BETA}`);
  });

  it('keeps the process-wide and caller betas next to the inline-tools beta', () => {
    vi.stubEnv('ANTHROPIC_BETA_HEADERS', 'context-1m-2025-08-07');
    expect(
      buildAnthropicInlineToolsRequestHeaders({ 'Anthropic-Beta': 'x-beta', 'x-topic-id': 't1' }),
    ).toEqual({
      'anthropic-beta': `context-1m-2025-08-07,x-beta,${ANTHROPIC_INLINE_TOOLS_BETA}`,
      'x-topic-id': 't1',
    });
  });
});

describe('buildDefaultAnthropicPayload with activated tools', () => {
  it('keeps top-level tools at the operation-start list and adds activated tools after the activation result', async () => {
    const before = await build([system, user], { tools: operationStartTools });
    const activation = await build([system, user, activationCall, activationResult], {
      additionalTools,
      operationStartTools,
    });
    const next = await build(
      [system, user, activationCall, activationResult, codeCall, codeResult],
      {
        additionalTools,
        operationStartTools,
      },
    );

    // tools[] (incl. the trailing web_search server tool) never changes across activation
    expect(activation.tools).toEqual(before.tools);
    expect(next.tools).toEqual(before.tools);
    expect((activation.tools ?? []).map((tool: any) => tool.name)).toEqual([
      activateTool.function.name,
      'web_search',
    ]);
    expect(activation.system).toEqual(before.system);

    const additionIndex = activation.messages.findIndex((m: any) => m.role === 'system');
    expect(additionIndex).toBe(activation.messages.length - 1);
    const addition = activation.messages[additionIndex] as any;
    expect(addition.content.map((block: any) => block.type)).toEqual([
      'tool_addition',
      'tool_addition',
    ]);
    expect(addition.content[0].tool).toEqual({
      definition: {
        description: executeCode.function.description,
        input_schema: executeCode.function.parameters,
        name: executeCode.function.name,
      },
      type: 'tool_definition',
    });
    // The tail breakpoint moves from the anchoring result to the last addition (block, not
    // definition), so a large toolset cannot push the next step out of the 20-position lookback
    const anchor = activation.messages[additionIndex - 1] as any;
    expect(JSON.stringify(anchor)).not.toContain('cache_control');
    expect(addition.content[0].cache_control).toBeUndefined();
    expect(addition.content[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(JSON.stringify(addition.content[1].tool)).not.toContain('cache_control');
    const breakpoints = (payload: any) =>
      (
        JSON.stringify([payload.system, payload.tools, payload.messages]).match(
          /"cache_control"/g,
        ) ?? []
      ).length;
    expect(breakpoints(activation)).toBeLessThanOrEqual(4);
    const nextAddition = next.messages.find((m: any) => m.role === 'system') as any;
    expect(JSON.stringify(nextAddition)).not.toContain('cache_control');

    // The activation request is a byte prefix of the next step once moving breakpoints are ignored
    expect(stripCacheControl(next.messages.slice(0, activation.messages.length))).toEqual(
      stripCacheControl(activation.messages),
    );
    expect(next.messages[additionIndex + 1].role).toBe('assistant');
    expect(next.messages.filter((m: any) => m.role === 'system')).toHaveLength(1);
  });

  it('keeps the 1h anchor and the 1h-before-5m order on a long-conversation activation step', async () => {
    const earlierTurn = [
      { content: 'Earlier question.', role: 'user' as const },
      { content: 'Earlier answer.', role: 'assistant' as const },
    ];
    const longConversation = {
      cacheTTLEstimatedInputTokens: 50_000,
      cacheTTLUserTurnCount: 2,
    };
    const activation = await build(
      [system, ...earlierTurn, user, activationCall, activationResult],
      { additionalTools, operationStartTools, ...longConversation },
    );

    const marks: Array<Record<string, unknown>> = [];
    const collect = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if (record.cache_control) marks.push(record.cache_control as Record<string, unknown>);
        // `tool` nests the definition: a mark there would be a second one for the same block
        for (const [key, inner] of Object.entries(record))
          if (key !== 'cache_control') collect(inner);
      }
    };
    // Render order: tools → system → messages
    collect(activation.tools);
    collect(activation.system);
    collect(activation.messages);

    expect(marks.length).toBeLessThanOrEqual(4);
    const ttls = marks.map((mark) => (mark.ttl === '1h' ? 1 : 0));
    expect(ttls).toEqual([...ttls].sort((a, b) => b - a)); // no 1h after a 5m
    expect(marks[0]).toEqual({ ttl: '1h', type: 'ephemeral' });

    const messageMarks: Array<Record<string, unknown>> = [];
    const before = marks.length;
    collect(activation.messages);
    messageMarks.push(...marks.slice(before));
    // turn-start anchor survives next to the moved tail mark
    expect(messageMarks).toHaveLength(2);
    const addition = activation.messages.at(-1) as any;
    expect(addition.role).toBe('system');
    expect(addition.content.at(-1).cache_control).toEqual(messageMarks.at(-1));
  });

  it('keeps tail cache_control on tool_result before merged dynamic tool images instead of stealing it onto tool_addition', async () => {
    const tinyPngDataUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const syntheticToolImages = {
      content: [
        { text: 'Images returned by tool execute_code (step 1):', type: 'text' as const },
        { image_url: { url: tinyPngDataUri }, type: 'image_url' as const },
      ],
      role: 'user' as const,
    };

    const payload = await build(
      [system, user, activationCall, activationResult, syntheticToolImages],
      { additionalTools, operationStartTools },
    );

    const addition = payload.messages.at(-1) as any;
    expect(addition.role).toBe('system');
    expect(addition.content.map((block: any) => block.type)).toEqual([
      'tool_addition',
      'tool_addition',
    ]);
    expect(JSON.stringify(addition)).not.toContain('cache_control');

    const anchor = payload.messages.at(-2) as any;
    expect(anchor.role).toBe('user');
    expect(anchor.content[0]).toMatchObject({
      cache_control: { type: 'ephemeral' },
      tool_use_id: 'toolu_activate',
      type: 'tool_result',
    });
    expect(anchor.content[1]).toEqual({
      text: 'Images returned by tool execute_code (step 1):',
      type: 'text',
    });
    expect(anchor.content[2]).toMatchObject({ type: 'image' });
    expect(anchor.content[2].cache_control).toBeUndefined();

    const breakpointCount = (
      JSON.stringify([payload.tools, payload.system, payload.messages]).match(/"cache_control"/g) ??
      []
    ).length;
    expect(breakpointCount).toBeLessThanOrEqual(4);
  });

  it('falls back to top-level tools when the activation anchor is missing', async () => {
    const payload = await build([system, user], {
      additionalTools: [{ afterToolCallId: 'toolu_missing', tools: [executeCode] }],
      operationStartTools,
    });

    expect((payload.tools ?? []).map((tool: any) => tool.name)).toEqual([
      activateTool.function.name,
      executeCode.function.name,
      'web_search',
    ]);
    expect(payload.messages.some((m: any) => m.role === 'system')).toBe(false);
  });

  it('does not repeat a tool that is already top-level', async () => {
    const payload = await build([system, user, activationCall, activationResult], {
      additionalTools: [{ afterToolCallId: 'toolu_activate', tools: [activateTool, executeCode] }],
      operationStartTools,
    });
    const addition = payload.messages.find((m: any) => m.role === 'system') as any;
    expect(addition.content.map((block: any) => block.tool.definition.name)).toEqual([
      executeCode.function.name,
    ]);
  });

  it('keeps the legacy full tools list for unsupported models and non-direct providers', async () => {
    const messages = [system, user, activationCall, activationResult];
    const legacyModel = await build(messages, {
      additionalTools,
      model: 'claude-sonnet-5',
      operationStartTools,
    });
    const proxied = await build(messages, { additionalTools, operationStartTools }, false);

    for (const payload of [legacyModel, proxied]) {
      expect((payload.tools ?? []).map((tool: any) => tool.name)).toEqual([
        activateTool.function.name,
        executeCode.function.name,
        readFile.function.name,
        'web_search',
      ]);
      expect(payload.messages.some((m: any) => m.role === 'system')).toBe(false);
    }
  });
});

describe('chat() with the inline-tools beta', () => {
  const messages = [system, user, activationCall, activationResult] as any[];
  const chatPayload = {
    additionalTools,
    messages,
    model: 'claude-sonnet-5-5',
    operationStartTools,
    temperature: 1,
    tools: allTools,
  } as any;

  afterEach(() => {
    resetAnthropicInlineToolsRejection();
    vi.restoreAllMocks();
  });

  it('sends the beta header and the tool_addition message to the direct Claude API', async () => {
    const runtime = new LobeAnthropicAI({ apiKey: 'test' });
    const create = vi
      .spyOn(runtime['client'].messages, 'create')
      .mockResolvedValue(new ReadableStream() as any);

    await runtime.chat(chatPayload);

    const [body, requestOptions] = create.mock.calls[0] as any[];
    expect(requestOptions.headers['anthropic-beta']).toContain(ANTHROPIC_INLINE_TOOLS_BETA);
    expect(body.tools.map((tool: any) => tool.name)).toEqual([activateTool.function.name]);
    expect(body.messages.at(-1).role).toBe('system');
  });

  it('falls back to the legacy request once the API rejects the beta, and stays there', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runtime = new LobeAnthropicAI({ apiKey: 'test' });
    const rejection = Object.assign(new Error('400 invalid_request_error'), {
      error: {
        error: {
          message: `Unexpected value(s) \`${ANTHROPIC_INLINE_TOOLS_BETA}\` for the \`anthropic-beta\` header.`,
          type: 'invalid_request_error',
        },
        type: 'error',
      },
      status: 400,
    });
    const create = vi
      .spyOn(runtime['client'].messages, 'create')
      .mockRejectedValueOnce(rejection)
      .mockImplementation(async () => new ReadableStream() as any);

    await runtime.chat(chatPayload);
    await runtime.chat(chatPayload);

    expect(create).toHaveBeenCalledTimes(3);
    for (const [body, requestOptions] of create.mock.calls.slice(1) as any[][]) {
      expect(requestOptions.headers?.['anthropic-beta']).toBeUndefined();
      expect(body.tools.map((tool: any) => tool.name)).toEqual(
        allTools.map((tool) => tool.function.name),
      );
      expect(body.messages.some((m: any) => m.role === 'system')).toBe(false);
    }
  });

  it('does not treat unrelated 400s as a beta rejection', () => {
    expect(
      isAnthropicInlineToolsRejection({ error: { message: 'prompt is too long' }, status: 400 }),
    ).toBe(false);
    expect(isAnthropicInlineToolsRejection({ message: 'anthropic-beta', status: 500 })).toBe(false);
  });
});

describe('every Claude chat model is classified', () => {
  // Without it an activated tool edits top-level `tools[]` and the whole conversation is paid for again.
  // Claude Sonnet 5.6 and Opus 5.6 went live that way: https://github.com/gmen1057/lobehub/pull/105
  // Before adding a model to the unsupported list, check
  // https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
  const unsupported: string[] = [];

  it.each(ARCKEP_STUDIO_MODEL_CARDS.anthropic.map((card) => card.id))('%s', (model) => {
    expect(supportsAnthropicInlineTools(model)).toBe(!unsupported.includes(model));
  });
});
