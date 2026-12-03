import type { LobeToolManifest } from '@lobechat/context-engine';
import { describe, expect, it } from 'vitest';

import {
  collectActivatedToolIdsFromMessages,
  seedActivatedStepToolsFromHistory,
} from '../activatedToolsFromHistory';

// arckep (19.10.2026): подключённое остаётся подключённым в пределах темы — записи activatedStepTools
// восстанавливаются из истории сообщений новой операции.

const activatorMessage = (
  identifiers: string[],
  { plugin = 'lobe-activator' }: { plugin?: string } = {},
) => ({
  plugin: { apiName: 'activateTools', identifier: plugin },
  pluginState: {
    activatedTools: identifiers.map((identifier) => ({ identifier, name: identifier })),
  },
  role: 'tool',
});

const manifest = (identifier: string): LobeToolManifest =>
  ({
    api: [{ description: 'do it', name: 'run', parameters: { properties: {}, type: 'object' } }],
    identifier,
    meta: { title: identifier },
    type: 'default',
  }) as unknown as LobeToolManifest;

describe('collectActivatedToolIdsFromMessages', () => {
  it('собирает идентификаторы из tool-сообщений активатора, без повторов и в порядке подключения', () => {
    const ids = collectActivatedToolIdsFromMessages([
      { content: 'привет', role: 'user' },
      activatorMessage(['mcp-arckep-studio-images', 'arckep-sites']),
      { content: 'ответ', role: 'assistant' },
      activatorMessage(['arckep-sites', 'lobe-notebook']),
    ]);

    expect(ids).toEqual(['mcp-arckep-studio-images', 'arckep-sites', 'lobe-notebook']);
  });

  it('понимает и старое имя активатора lobe-tools', () => {
    expect(
      collectActivatedToolIdsFromMessages([
        activatorMessage(['lobe-calculator'], { plugin: 'lobe-tools' }),
      ]),
    ).toEqual(['lobe-calculator']);
  });

  it('собирает активации из assistantGroup children tools после call_tools_batch', () => {
    const group = {
      children: [
        {
          tools: [
            {
              apiName: 'activateTools',
              id: 'call_activate_1',
              identifier: 'lobe-activator',
              result: {
                state: {
                  activatedTools: [{ identifier: 'arckep-sites', name: 'Sites' }],
                },
              },
            },
          ],
        },
      ],
      content: '',
      role: 'assistantGroup',
    };

    expect(collectActivatedToolIdsFromMessages([group])).toEqual(['arckep-sites']);
  });

  it('игнорирует чужие инструменты, не-tool сообщения и сообщения без activatedTools', () => {
    const ids = collectActivatedToolIdsFromMessages([
      // результат другого инструмента с таким же полем состояния
      { ...activatorMessage(['lobe-notebook'], { plugin: 'lobe-user-memory' }) },
      // не tool
      { ...activatorMessage(['lobe-creds']), role: 'assistant' },
      // активатор без activatedTools (activateSkill) и с неверной формой
      { plugin: { identifier: 'lobe-activator' }, pluginState: { name: 'skill' }, role: 'tool' },
      {
        plugin: { identifier: 'lobe-activator' },
        pluginState: { activatedTools: 'oops' },
        role: 'tool',
      },
      { plugin: { identifier: 'lobe-activator' }, pluginState: null, role: 'tool' },
      { role: 'tool' },
      // запись без идентификатора
      {
        plugin: { identifier: 'lobe-activator' },
        pluginState: { activatedTools: [{ name: 'x' }, null, { identifier: 7 }] },
        role: 'tool',
      },
    ] as any);

    expect(ids).toEqual([]);
  });

  it('пустая и отсутствующая история — пустой результат', () => {
    expect(collectActivatedToolIdsFromMessages([])).toEqual([]);
    expect(collectActivatedToolIdsFromMessages(undefined)).toEqual([]);
  });

  it('отцепляет инструмент, который не подключался и не вызывался за последние 3 хода человека (+ текущий запрос)', () => {
    const messages = [
      { content: 'Ход 1: нарисуй и сделай сайт', role: 'user' },
      activatorMessage(['mcp-arckep-studio-images', 'arckep-sites']),
      { content: 'Готово', role: 'assistant' },
      { content: 'Ход 2', role: 'user' },
      { content: 'Ответ 2', role: 'assistant' },
      { content: 'Ход 3: обнови сайт', role: 'user' },
      {
        content: 'Обновляю',
        role: 'assistant',
        tools: [{ identifier: 'arckep-sites' }],
      },
      { content: 'Ход 4', role: 'user' },
      { content: 'Ответ 4', role: 'assistant' },
      { content: 'Ход 5 (текущий)', role: 'user' },
    ];

    // mcp-arckep-studio-images не вызывался с 1-го хода — отцепляется; arckep-sites вызывался на 3-м ходе — остаётся
    expect(collectActivatedToolIdsFromMessages(messages)).toEqual(['arckep-sites']);
  });

  it('на тёплом кэше не отцепляет инструменты по окну ходов, но после компрессии снова чистит', () => {
    const messages = [
      { content: 'Ход 1: нарисуй и сделай сайт', role: 'user' },
      activatorMessage(['mcp-arckep-studio-images', 'arckep-sites']),
      { content: 'Готово', role: 'assistant' },
      { content: 'Ход 2', role: 'user' },
      { content: 'Ответ 2', role: 'assistant' },
      { content: 'Ход 3', role: 'user' },
      { content: 'Ответ 3', role: 'assistant' },
      { content: 'Ход 4', role: 'user' },
      { content: 'Ответ 4', role: 'assistant' },
      { content: 'Ход 5 (текущий)', role: 'user' },
    ];

    expect(collectActivatedToolIdsFromMessages(messages, { topicCacheWarm: true })).toEqual([
      'mcp-arckep-studio-images',
      'arckep-sites',
    ]);

    // Компрессия до активации: инструмент подключён уже после сжатия на тёплой серии — остаётся.
    const compressedBeforeActivation = [
      { content: '<compressed_history_summary>старое</compressed_history_summary>', role: 'user' },
      ...messages,
    ];
    expect(
      collectActivatedToolIdsFromMessages(compressedBeforeActivation, { topicCacheWarm: true }),
    ).toEqual(['mcp-arckep-studio-images', 'arckep-sites']);

    // Компрессия после активации: префикс инвалидирован, старый инструмент снова чистится.
    const compressedAfterActivation = [
      messages[0],
      messages[1],
      { content: 'summary', role: 'compressedGroup' },
      ...messages.slice(2),
    ];
    expect(
      collectActivatedToolIdsFromMessages(compressedAfterActivation, { topicCacheWarm: true }),
    ).toEqual([]);

    // Повторная активация после компрессии защищает инструмент, даже если она вне recent-окна.
    const reactivatedAfterCompression = [
      { content: 'Ход 1', role: 'user' },
      activatorMessage(['mcp-arckep-studio-images']),
      { content: 'summary', role: 'compressedGroup' },
      activatorMessage(['mcp-arckep-studio-images']),
      { content: 'Ход 2', role: 'user' },
      { content: 'Ход 3', role: 'user' },
      { content: 'Ход 4', role: 'user' },
      { content: 'Ход 5', role: 'user' },
    ];
    expect(
      collectActivatedToolIdsFromMessages(reactivatedAfterCompression, { topicCacheWarm: true }),
    ).toEqual(['mcp-arckep-studio-images']);
  });
});

describe('seedActivatedStepToolsFromHistory', () => {
  const toolSet = {
    enabledToolIds: ['lobe-activator', 'mcp-arckep-e2b-sandbox'],
    manifestMap: {
      'arckep-sites': manifest('arckep-sites'),
      'lobe-activator': manifest('lobe-activator'),
      'mcp-arckep-e2b-sandbox': manifest('mcp-arckep-e2b-sandbox'),
      'mcp-arckep-studio-images': manifest('mcp-arckep-studio-images'),
    },
  };

  it('кладёт записи той же формы, что пишет RuntimeExecutors, с манифестом из набора операции', () => {
    const seeded = seedActivatedStepToolsFromHistory(
      [activatorMessage(['mcp-arckep-studio-images'])],
      toolSet,
    );

    expect(seeded).toEqual([
      {
        activatedAtStep: 0,
        id: 'mcp-arckep-studio-images',
        manifest: toolSet.manifestMap['mcp-arckep-studio-images'],
        seededFromHistory: true,
        source: 'discovery',
      },
    ]);
  });

  it('не возвращает то, чего нет в наборе операции: выключенное человеком, память, удалённые подключения', () => {
    const seeded = seedActivatedStepToolsFromHistory(
      [
        activatorMessage(['lobe-user-memory', 'mcp-removed-connection', 'arckep-sites']),
        activatorMessage(['lobe-calculator']),
      ],
      toolSet,
    );

    // у lobe-user-memory (память выключена), mcp-removed-connection и lobe-calculator манифеста нет
    expect(seeded.map((tool) => tool.id)).toEqual(['arckep-sites']);
  });

  it('не дублирует то, что и так включено с первого шага', () => {
    const seeded = seedActivatedStepToolsFromHistory(
      [activatorMessage(['mcp-arckep-e2b-sandbox', 'lobe-activator', 'arckep-sites'])],
      toolSet,
    );

    expect(seeded.map((tool) => tool.id)).toEqual(['arckep-sites']);
  });

  it('без истории, без активаций и без набора инструментов — пусто', () => {
    expect(seedActivatedStepToolsFromHistory([], toolSet)).toEqual([]);
    expect(seedActivatedStepToolsFromHistory([{ content: 'hi', role: 'user' }], toolSet)).toEqual(
      [],
    );
    expect(
      seedActivatedStepToolsFromHistory([activatorMessage(['arckep-sites'])], undefined),
    ).toEqual([]);
    expect(
      seedActivatedStepToolsFromHistory([activatorMessage(['arckep-sites'])], {
        enabledToolIds: [],
        manifestMap: undefined as any,
      }),
    ).toEqual([]);
  });

  it('keeps arckep-text-file active within the 4-turn window and co-activates lobe-topic-reference when present', () => {
    const richToolSet = {
      enabledToolIds: ['lobe-activator'],
      manifestMap: {
        'arckep-text-file': manifest('arckep-text-file'),
        'lobe-activator': manifest('lobe-activator'),
        'lobe-topic-reference': manifest('lobe-topic-reference'),
      },
    };

    const recentHistory = [
      { content: 'Поправь модуль', role: 'user' },
      activatorMessage(['arckep-text-file']),
      { content: 'Готово', role: 'assistant' },
      { content: 'Поправь ещё строку 500', role: 'user' },
    ];

    const seeded = seedActivatedStepToolsFromHistory(recentHistory, richToolSet);
    expect(seeded.map((t) => t.id)).toEqual(['arckep-text-file', 'lobe-topic-reference']);

    // Does not duplicate either tool if already in enabledToolIds
    const withAlreadyEnabled = seedActivatedStepToolsFromHistory(recentHistory, {
      ...richToolSet,
      enabledToolIds: ['lobe-activator', 'arckep-text-file', 'lobe-topic-reference'],
    });
    expect(withAlreadyEnabled).toEqual([]);

    // Does not co-activate lobe-topic-reference if arckep-text-file is absent from manifestMap (e.g. Data Guard)
    const underDataGuard = seedActivatedStepToolsFromHistory(recentHistory, {
      enabledToolIds: ['lobe-activator'],
      manifestMap: {
        'lobe-activator': manifest('lobe-activator'),
        'lobe-topic-reference': manifest('lobe-topic-reference'),
      },
    });
    expect(underDataGuard).toEqual([]);

    // Drops arckep-text-file after 4 idle user turns
    const staleHistory = [
      { content: 'Ход 1', role: 'user' },
      activatorMessage(['arckep-text-file']),
      { content: 'Ответ 1', role: 'assistant' },
      { content: 'Ход 2', role: 'user' },
      { content: 'Ответ 2', role: 'assistant' },
      { content: 'Ход 3', role: 'user' },
      { content: 'Ответ 3', role: 'assistant' },
      { content: 'Ход 4', role: 'user' },
      { content: 'Ответ 4', role: 'assistant' },
      { content: 'Ход 5 (текущий)', role: 'user' },
    ];
    expect(seedActivatedStepToolsFromHistory(staleHistory, richToolSet)).toEqual([]);
  });
});
