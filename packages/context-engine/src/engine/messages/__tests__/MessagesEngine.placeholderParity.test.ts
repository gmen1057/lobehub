import { parse } from '@lobechat/conversation-flow';
import { describe, expect, it } from 'vitest';

import type { UIChatMessage } from '@/types/index';

import { MessagesEngine } from '../MessagesEngine';

/**
 * Production incident 2026-12-06 (topic of user 1416): the activateTools result carries the
 * memory tool instructions with `Session date: {{date}}`. Step 0 (flat DB rows) rendered the
 * resolved date, the step after a parallel call_tools_batch (history re-parsed into
 * `assistantGroup`) rendered the raw `{{date}}` — the same old tool result changed from step to
 * step and Claude re-wrote the whole cached history (cache_read 16k of 38k, 19.8k of 58k).
 */
describe('MessagesEngine placeholder parity across flat and grouped history', () => {
  const t0 = 1_765_000_000_000;
  const activationText =
    'Activated tools (their functions are now available as native function calls — call them directly):\n' +
    '- Memory (lobe-user-memory): addContextMemory\n\n' +
    '<tool_instructions identifier="lobe-user-memory">\n<session_context>\nSession date: {{date}}\n</session_context>\n</tool_instructions>';

  const activationCall = {
    apiName: 'activateTools',
    arguments: JSON.stringify({ identifiers: ['lobe-user-memory'] }),
    id: 'call-activate',
    identifier: 'lobe-activator',
    type: 'builtin',
  };

  const history: any[] = [
    {
      content: 'Remember my thesis topic.',
      createdAt: t0,
      id: 'user-1',
      parentId: null,
      role: 'user',
      updatedAt: t0,
    },
    {
      content: null,
      createdAt: t0 + 1000,
      id: 'asst-1',
      parentId: 'user-1',
      role: 'assistant',
      tools: [activationCall],
      updatedAt: t0 + 1000,
    },
    {
      content: activationText,
      createdAt: t0 + 2000,
      id: 'tool-activate',
      parentId: 'asst-1',
      plugin: activationCall,
      role: 'tool',
      tool_call_id: 'call-activate',
      updatedAt: t0 + 2000,
    },
  ];

  const parallelCalls = [
    {
      apiName: 'execute_code',
      arguments: JSON.stringify({ code: 'print(1)' }),
      id: 'call-code',
      identifier: 'mcp-arckep-e2b-sandbox',
      type: 'mcp',
    },
    {
      apiName: 'addContextMemory',
      arguments: JSON.stringify({ title: 'thesis' }),
      id: 'call-memory',
      identifier: 'lobe-user-memory',
      type: 'builtin',
    },
  ];
  const parallelStep: any[] = [
    {
      content: null,
      createdAt: t0 + 3000,
      id: 'asst-2',
      parentId: 'tool-activate',
      role: 'assistant',
      tools: parallelCalls,
      updatedAt: t0 + 3000,
    },
    {
      content: 'Context memory saved',
      createdAt: t0 + 4000,
      id: 'tool-memory',
      parentId: 'asst-2',
      plugin: parallelCalls[1],
      role: 'tool',
      tool_call_id: 'call-memory',
      updatedAt: t0 + 4000,
    },
    {
      content: '1',
      createdAt: t0 + 5000,
      id: 'tool-code',
      parentId: 'asst-2',
      plugin: parallelCalls[0],
      role: 'tool',
      tool_call_id: 'call-code',
      updatedAt: t0 + 5000,
    },
  ];

  const runEngine = (messages: UIChatMessage[]) =>
    new MessagesEngine({
      capabilities: {
        isCanUseFC: () => true,
        isCanUseVision: () => true,
      },
      enableSystemDate: false,
      messages,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      systemRole: 'You are Arckép assistant.',
      variableGenerators: { date: () => 'Sunday, December 6, 2026' },
    }).process();

  const activationWire = (messages: any[]) =>
    messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call-activate')?.content;

  it('renders an old tool result identically whether the history is flat or grouped', async () => {
    const flat = await runEngine(history as UIChatMessage[]);

    const { flatList } = parse([...history, ...parallelStep] as unknown as UIChatMessage[]);
    expect(flatList.some((m) => m.role === 'assistantGroup')).toBe(true);
    const grouped = await runEngine(flatList as unknown as UIChatMessage[]);

    expect(activationWire(flat.messages)).toContain('Session date: Sunday, December 6, 2026');
    expect(activationWire(grouped.messages)).toBe(activationWire(flat.messages));
    expect(JSON.stringify(grouped.messages.slice(0, flat.messages.length))).toBe(
      JSON.stringify(flat.messages),
    );
  });
});
