// @vitest-environment node
import { builtinSkills } from '@lobechat/builtin-skills';
import { ArckepLayoutIdentifier, ArckepLayoutManifest } from '@lobechat/builtin-tool-arckep-layout';
import { hydrateGroupMessages } from '@lobechat/context-engine';
import { parse } from '@lobechat/conversation-flow';
import { LobeOpenAI } from '@lobechat/model-runtime';
import { describe, expect, it, vi } from 'vitest';

import { withSkillTools } from '@/server/services/toolExecution/serverRuntimes/skillTools';

import { serverMessagesEngine } from '../index';

const artifacts = builtinSkills.find((skill) => skill.identifier === 'lobe-artifacts')!;
const activation = withSkillTools(
  {
    content: artifacts.content,
    state: { identifier: artifacts.identifier, name: artifacts.name },
    success: true,
  },
  { [ArckepLayoutIdentifier]: ArckepLayoutManifest as any },
).content as string;
const figmaDocument = `${'y'.repeat(20_559)} https://figma.com/design/x/y`;

/**
 * Форма реального хода, только вызовы и длины: [вызов, длина аргументов, результат или его длина].
 * Текст навыка настоящий, остальные тексты заменены.
 * Расход, который вернул провайдер (gpt-6.3-astra): до подключения навыка чтение кэша 17541; сразу после — 0,
 * запись 20855, системное сообщение длиннее на 1472 знака. Позже в той же теме после пачки параллельных вызовов
 * оно стало на те же 1472 короче: чтение 0, запись 136207.
 */
type Call = readonly [api: string, args: number, result: number | string];
const turn = (activated: Call): Call[][] => [
  [activated],
  [['writeArtifact', 9595, 897]],
  [
    ['estimate_video', 475, 448],
    ['estimate_video', 433, 448],
    ['estimate_video', 434, 450],
  ],
  [['editArtifact', 473, 727]],
];

let clock = 0;
const row = (message: any) => ({ createdAt: ++clock, updatedAt: clock, ...message });
const user = (id: string) => row({ content: 'task', id, role: 'user' });
const step = (id: string, parentId: string, calls: Call[]): any[] => {
  const tools = calls.map(([apiName, args], i) => ({
    apiName,
    arguments: JSON.stringify({ code: 'x'.repeat(args) }),
    id: `call_${id}_${i}`,
    identifier: 'tool',
    type: 'default',
  }));
  return [
    row({ content: '', id, parentId, role: 'assistant', tools }),
    ...calls.map(([apiName, , result], i) =>
      row({
        content: typeof result === 'string' ? result : 'y'.repeat(result),
        id: `${id}_t${i}`,
        parentId: id,
        plugin: { apiName, arguments: tools[i].arguments, identifier: 'tool', type: 'default' },
        role: 'tool',
        tool_call_id: tools[i].id,
      }),
    ),
  ];
};

const send = async (messages: any[]) => {
  const model = 'gpt-6.3-astra';
  const runtime = new LobeOpenAI({ apiKey: 'test' });
  const create = vi
    .spyOn(runtime['client'].responses, 'create')
    .mockResolvedValue(new ReadableStream() as any);
  await runtime.chat({
    messages: (await serverMessagesEngine({
      messages,
      model,
      provider: 'openai',
      systemRole: 'system',
    })) as any,
    model,
  } as any);
  // Метка кэша в кэшируемое содержимое не входит.
  return JSON.parse(
    JSON.stringify((create.mock.calls[0][0] as any).input, (key, value) =>
      key === 'prompt_cache_breakpoint' ? undefined : value,
    ),
  ) as any[];
};

describe('системное сообщение не меняется от текста инструментов (#bug-373)', () => {
  it.each<[string, Call]>([
    ['навык Artifacts упоминает <layout>', ['activateSkill', 20, activation]],
    ['в прочитанном документе ссылка на Figma', ['readKnowledge', 57, figmaDocument]],
  ])('каждый запрос начинается с прошлого: %s', async (_, activated) => {
    const rows = [user('u1')];
    let state = [...rows];
    const requests = [await send(state)];

    for (const [i, calls] of turn(activated).entries()) {
      const added = step(`a${i}`, rows.at(-1).id, calls);
      rows.push(...added);
      // Один вызов дописывается в память, после пачки параллельных история перечитывается из базы группами.
      state =
        calls.length > 1 ? hydrateGroupMessages(parse(rows).flatList, rows) : [...state, ...added];
      requests.push(await send(state));
    }
    // Новый ход: история снова читается построчно.
    rows.push(row({ content: 'done', id: 'end', role: 'assistant' }), user('u2'));
    requests.push(await send(rows));

    for (const [i, request] of requests.entries()) {
      expect(request[0].content).toBe(requests[0][0].content);
      if (i > 0) expect(request.slice(0, requests[i - 1].length)).toEqual(requests[i - 1]);
    }
  });
});
