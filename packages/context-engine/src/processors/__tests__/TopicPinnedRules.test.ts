import type { TopicPinnedTaskRules, UIChatMessage } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import { MessagesEngine } from '../../engine/messages/MessagesEngine';
import { getSlicedMessages } from '../HistoryTruncate';

const makeMessage = (
  overrides: Partial<UIChatMessage> & { id: string; role: UIChatMessage['role'] },
): UIChatMessage =>
  ({
    content: '',
    createdAt: 1_700_000_000_000,
    meta: {},
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }) as UIChatMessage;

describe('Long-chat calculation rules retention in MessagesEngine', () => {
  it('HistoryTruncateProcessor preserves compressedGroup anchors when slicing short historyCount window', () => {
    const messages = [
      makeMessage({
        content: '### Неизменяемые требования и ограничения\n- Сезон = декабрь + январь.',
        id: 'cg-1',
        role: 'compressedGroup',
      }),
      ...Array.from({ length: 10 }, (_, idx) => [
        makeMessage({ content: `Вопрос ${idx + 1}`, id: `u-${idx + 1}`, role: 'user' }),
        makeMessage({ content: `Ответ ${idx + 1}`, id: `a-${idx + 1}`, role: 'assistant' }),
      ]).flat(),
    ];

    const sliced = getSlicedMessages(messages, { enableHistoryCount: true, historyCount: 2 });
    expect(sliced.map((m) => m.id)).toEqual(['cg-1', 'u-10', 'a-10']);
  });

  it('rescues explicit calculation rules from evicted pre-window user turns when enableHistoryCount is active', async () => {
    const messages: UIChatMessage[] = [
      makeMessage({
        content:
          'Добавь каждому товару группу ABC, A группа - входит в 30 процентов товара который образует 70 процентов всей выручки.',
        id: 'u-early-rule',
        role: 'user',
      }),
      makeMessage({ content: 'Принял правило ABC 30/70.', id: 'a-early', role: 'assistant' }),
      makeMessage({
        content: 'Формула. Заказ = количество в последнем сезоне A × индекс рынка × доля заказа.',
        id: 'u-formula',
        role: 'user',
      }),
      makeMessage({ content: 'Формула учтена.', id: 'a-formula', role: 'assistant' }),
      ...Array.from({ length: 12 }, (_, idx) => [
        makeMessage({ content: `Локальный шаг ${idx + 1}`, id: `u-tail-${idx}`, role: 'user' }),
        makeMessage({ content: `Результат ${idx + 1}`, id: `a-tail-${idx}`, role: 'assistant' }),
      ]).flat(),
    ];

    const engine = new MessagesEngine({
      enableHistoryCount: true,
      enableSystemDate: false,
      historyCount: 4,
      messages,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      systemRole: 'Ты аналитик.',
    });

    const result = await engine.process();
    const firstUserWire = result.messages.find((m) => m.role === 'user');
    expect(firstUserWire).toBeDefined();
    expect(String(firstUserWire?.content)).toContain('<pinned_task_rules>');
    expect(String(firstUserWire?.content)).toContain('30 процентов');
    expect(String(firstUserWire?.content)).toContain('70 процентов');
    expect(String(firstUserWire?.content)).toContain('Заказ = количество');
  });

  it('injects deterministic deep-thread stride checkpoints (>=100 msgs) while keeping 100% prefix_intact KV-cache across turns', async () => {
    const topicPinnedRules: TopicPinnedTaskRules = {
      items: [
        {
          category: 'calculation',
          id: 'R1',
          sourceMessageId: 'u-0',
          text: 'ABC-анализ: группа A — 30% товаров, формирующих 70% всей выручки',
        },
        {
          category: 'scope',
          id: 'R2',
          sourceMessageId: 'u-0',
          text: 'Сезон = декабрь + январь; только 337 позиций из «К заказу.xlsx»',
        },
      ],
      revision: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
      version: 1,
    };

    const compressedHead = makeMessage({
      content: '### Контекст\nСводка первых 400 сообщений.',
      id: 'cg-head',
      pinnedMessages: [
        {
          content: 'Важно: себестоимости нет, всё в розничных ценах с НДС.',
          createdAt: new Date(1_700_000_000_000),
          id: 'fav-1',
          model: null,
          provider: null,
          role: 'user',
        },
        {
          content: 'СЕКРЕТНЫЙ_ФАЙЛ_ПРОЕКТА_БЕЗ_МАСКИ',
          createdAt: new Date(1_700_000_001_000),
          id: 'fav-tool',
          model: null,
          provider: null,
          role: 'tool',
        },
      ],
      role: 'compressedGroup',
      topicId: 'tpc-400',
    });

    // Build 130 post-compression messages (~65 user/assistant pairs, crossing the 100-message stride)
    const buildHistory = (pairCount: number): UIChatMessage[] => {
      const rows: UIChatMessage[] = [compressedHead];
      for (let i = 1; i <= pairCount; i++) {
        rows.push(
          makeMessage({
            content:
              i === 10
                ? 'Прогноз = IF(O>0, ROUND((0.6*O + 0.4*N)*0.9, 0), 1)'
                : `Проверка позиции №${i}`,
            id: `u-${i}`,
            role: 'user',
          }),
          makeMessage({
            content: `Расчёт по позиции №${i} выполнен.`,
            id: `a-${i}`,
            role: 'assistant',
          }),
        );
      }
      return rows;
    };

    // Turn T (55 pairs = 110 post-head messages -> crosses stride 100 at u-51)
    const historyTurnT = buildHistory(55);
    const resTurnT = await new MessagesEngine({
      enableHistoryCount: false,
      enableSystemDate: false,
      messages: historyTurnT,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      systemRole: 'Ты аналитик.',
      topicPinnedRules,
    }).process();

    // Head compressedGroup has both <pinned_task_rules> and <pinned_messages>
    const headUser = resTurnT.messages.find((m) => m.role === 'user');
    expect(String(headUser?.content)).toContain('<pinned_task_rules>');
    expect(String(headUser?.content)).toContain('<pinned_messages>');
    expect(String(headUser?.content)).toContain('розничных ценах с НДС');

    // Deep checkpoint injected near message 100+ includes both R1/R2 and heuristic formula from u-10
    expect(resTurnT.metadata.topicPinnedRulesCheckpointsInjected).toBe(1);
    const checkpointMsg = resTurnT.messages.find(
      (m, idx) => idx > 2 && m.role === 'user' && String(m.content).includes('<pinned_task_rules>'),
    );
    expect(checkpointMsg).toBeDefined();
    expect(String(checkpointMsg?.content)).toContain(
      'newer user instruction always takes precedence',
    );
    expect(String(checkpointMsg?.content)).toContain('30% товаров');
    expect(String(checkpointMsg?.content)).toContain('Прогноз = IF');

    // Data Guard unmasked mode must suppress role='tool' entries in <pinned_messages>
    const resDataGuard = await new MessagesEngine({
      deepseekDataGuardProtected: true,
      enableHistoryCount: false,
      enableSystemDate: false,
      messages: buildHistory(2),
      model: 'deepseek-chat',
      provider: 'deepseek',
      systemRole: 'Ты аналитик.',
      topicPinnedRules,
      workspaceDataGuardReady: false,
    }).process();
    const dgHead = resDataGuard.messages.find((m) => m.role === 'user');
    expect(String(dgHead?.content)).toContain('розничных ценах с НДС');
    expect(String(dgHead?.content)).not.toContain('СЕКРЕТНЫЙ_ФАЙЛ_ПРОЕКТА_БЕЗ_МАСКИ');

    // Turn T+1 (65 pairs = 130 post-head messages): prefix up to Turn T MUST be 100% byte-identical!
    const historyTurnTPlus1 = buildHistory(65);
    const resTurnTPlus1 = await new MessagesEngine({
      enableHistoryCount: false,
      enableSystemDate: false,
      messages: historyTurnTPlus1,
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      systemRole: 'Ты аналитик.',
      topicPinnedRules,
    }).process();

    expect(resTurnTPlus1.messages.slice(0, resTurnT.messages.length)).toEqual(resTurnT.messages);
  });
});
