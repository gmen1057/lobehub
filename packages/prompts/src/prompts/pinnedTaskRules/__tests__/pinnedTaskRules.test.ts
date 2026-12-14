import type { TopicPinnedTaskRules, UIChatMessage } from '@lobechat/types';
import { describe, expect, it } from 'vitest';

import { chainCompressContext } from '../../../chains/compressContext';
import {
  extractHeuristicTaskRulesFromUserMessages,
  formatExistingPinnedRulesForSummarizer,
  formatPinnedTaskRulesForLLM,
  mergePinnedTaskRules,
  parseCompressionOutputWithPinnedRules,
  prunePinnedTaskRulesForDeletedMessages,
  seedPinnedRulesFromSummary,
} from '../index';

const makeMsg = (
  id: string,
  role: UIChatMessage['role'],
  content: string,
): Pick<UIChatMessage, 'content' | 'id' | 'role'> => ({
  content,
  id,
  role,
});

describe('pinnedTaskRules ledger & anti-erosion merger', () => {
  it('parses <pinned_rules> + <summary> and stays backward-compatible with plain summaries', () => {
    const plain = '### Контекст\nОбычный разговор без тегов.';
    const plainParsed = parseCompressionOutputWithPinnedRules(plain);
    expect(plainParsed.hasPinnedBlock).toBe(false);
    expect(plainParsed.items).toHaveLength(0);
    expect(plainParsed.summaryContent).toBe(plain);

    const structured = `\`\`\`xml
<pinned_rules>
- [R1 | calculation] Группа A — 30% товаров, дающих 70% всей выручки [source_message_id: msg-10 part 1/2]
- [R2 | scope] Сезон = декабрь + январь; в отчёте 337 позиций [source_message_id: msg-12, msg-14]
- [R3 | revoked] Старый порог 10 000 ₽ отменён
</pinned_rules>
\`\`\`

### Контекст
Сводка анализа ассортимента за 6 сезонов.`;

    const parsed = parseCompressionOutputWithPinnedRules(structured);
    expect(parsed.hasPinnedBlock).toBe(true);
    expect(parsed.items).toEqual([
      {
        category: 'calculation',
        id: 'R1',
        sourceMessageId: 'msg-10',
        text: 'Группа A — 30% товаров, дающих 70% всей выручки',
      },
      {
        category: 'scope',
        id: 'R2',
        sourceMessageId: 'msg-12,msg-14',
        text: 'Сезон = декабрь + январь; в отчёте 337 позиций',
      },
    ]);
    expect([...parsed.revokedIds]).toEqual(['R3']);
    expect(parsed.summaryContent).toBe('### Контекст\nСводка анализа ассортимента за 6 сезонов.');
    expect(parsed.summaryContent).not.toContain('<pinned_rules>');
    expect(parsed.summaryContent).not.toContain('```');
  });

  it('retains calculation rules across multiple rolling compressions (500-800+ msgs) even when summarizer focuses on wording tweaks', () => {
    // Cycle 1: analytical setup (turns 1..300)
    const cycle1Raw = `<pinned_rules>
- [R1 | calculation] ABC-анализ: группа A — 30% товаров, формирующих 70% всей выручки [source_message_id: msg-15]
- [R2 | scope] Сезон = декабрь + январь; только 337 позиций (удалённые 165 в расчёт не входят) [source_message_id: msg-42]
- [R3 | calculation] Прогноз = IF(O>0, ROUND((0.6*O + 0.4*N)*0.9, 0), MAX(1, ROUND(N*0.9*0.5, 0))) [source_message_id: msg-180]
</pinned_rules>
### Контекст
Анализ закупки на сезон 26/27.`;

    const ledger1 = mergePinnedTaskRules({
      compressedMessages: [makeMsg('msg-15', 'user', 'Добавь ABC, A — 30% товаров и 70% выручки')],
      nowIso: '2026-12-09T17:00:00.000Z',
      parsedOutput: parseCompressionOutputWithPinnedRules(cycle1Raw),
    });
    expect(ledger1?.items).toHaveLength(3);
    expect(ledger1?.revision).toBe(1);

    // Cycle 2 (turns 301..800): user spent 15 turns editing Word style ("букву ё на е", "без слова магазин")
    // Summarizer forgets to repeat R1 & R3 in <pinned_rules> and only emits the new constraint!
    const cycle2Raw = `<pinned_rules>
- [constraint] Буква «ё» не используется — везде «е»; без слова «магазин» [source_message_id: msg-790]
</pinned_rules>
### Контекст
Правки текста методики в Word.`;

    const ledger2 = mergePinnedTaskRules({
      compressedMessages: [
        makeMsg('msg-790', 'user', 'букву ё поменяй на е обычную, слово "магазин" убрать'),
      ],
      existingRules: ledger1,
      nowIso: '2026-12-10T00:47:00.000Z',
      parsedOutput: parseCompressionOutputWithPinnedRules(cycle2Raw),
    });

    expect(ledger2?.items).toHaveLength(4);
    expect(ledger2?.revision).toBe(2);
    expect(ledger2?.items.map((i) => i.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(ledger2?.items[0].text).toContain('30%');
    expect(ledger2?.items[0].text).toContain('70%');
    expect(ledger2?.items[2].text).toContain('Прогноз = IF');
    expect(ledger2?.items[3].text).toContain('Буква «ё»');

    // Cycle 3: user explicitly updates R3 weights from 0.6/0.4 to 0.5/0.5 and revokes R2
    const cycle3Raw = `<pinned_rules>
- [R2 | revoked] Ограничение на 337 позиций снято пользователем
- [R3 | calculation] Прогноз = IF(O>0, ROUND((0.5*O + 0.5*N)*0.9, 0), MAX(1, ROUND(N*0.9*0.5, 0))) [source_message_id: msg-840]
</pinned_rules>
### Контекст
Обновлены веса прогноза.`;

    const ledger3 = mergePinnedTaskRules({
      compressedMessages: [
        makeMsg('msg-840', 'user', 'Верни все 502 позиции и поставь веса 0.5 и 0.5'),
      ],
      existingRules: ledger2,
      nowIso: '2026-12-10T09:00:00.000Z',
      parsedOutput: parseCompressionOutputWithPinnedRules(cycle3Raw),
    });

    expect(ledger3?.items.map((i) => i.id)).toEqual(['R1', 'R3', 'R4']);
    expect(ledger3?.items.find((i) => i.id === 'R3')?.text).toContain('0.5*O + 0.5*N');
  });

  it('rescues explicit user calculation thresholds missed by summarizer while skipping clarifying questions', () => {
    const userMessages = [
      makeMsg(
        'u-1',
        'user',
        'Только листовые строки отчёта; блок «Нет продаж за 3 года и остатка» исключён. че эт значит',
      ),
      makeMsg('u-2', 'user', 'этот месяц дает не менее 50% объема за 6 лет; что значит'),
      makeMsg(
        'u-3',
        'user',
        'Добавь каждому товару группу ABC, A группа - входит в 30 процентов товара который образует 70 процентов всей выручки.',
      ),
      makeMsg(
        'u-4',
        'user',
        'Формула. Заказ = количество в последнем сезоне A × индекс рынка × доля заказа.',
      ),
    ];

    const heuristic = extractHeuristicTaskRulesFromUserMessages(userMessages);
    // Clarifying questions u-1 and u-2 must NOT be pinned
    expect(heuristic.some((r) => r.sourceMessageId === 'u-1')).toBe(false);
    expect(heuristic.some((r) => r.sourceMessageId === 'u-2')).toBe(false);
    // Explicit calculation definitions u-3 and u-4 MUST be captured
    expect(heuristic.some((r) => r.sourceMessageId === 'u-3' && r.category === 'calculation')).toBe(
      true,
    );
    expect(heuristic.some((r) => r.sourceMessageId === 'u-4' && r.category === 'calculation')).toBe(
      true,
    );

    // Even if summarizer returns a generic summary omitting <pinned_rules> and 30%/70%, fallback rescues u-3
    const rescued = mergePinnedTaskRules({
      compressedMessages: userMessages,
      parsedOutput: parseCompressionOutputWithPinnedRules('### Контекст\nСделали отчёт ABC.'),
    });
    expect(rescued?.items.some((r) => r.text.includes('30') && r.text.includes('70'))).toBe(true);

    // When summarizer DOES emit <pinned_rules> replacing a superseded draft (30/70 -> 20/80 in same slice),
    // Step 3 must NOT resurrect the discarded 30/70 draft
    const withDraftCorrection = [
      ...userMessages,
      makeMsg(
        'u-5',
        'user',
        'Поменяй порог: группа A — входит в 20 процентов товара, который образует 80 процентов всей выручки.',
      ),
    ];
    const cleanReplacement = mergePinnedTaskRules({
      compressedMessages: withDraftCorrection,
      parsedOutput: parseCompressionOutputWithPinnedRules(
        '<pinned_rules>\n- [R1 | calculation] Группа A — 20% товаров, образующих 80% выручки [source_message_id: u-5]\n</pinned_rules>\n### Контекст\nОбновлён ABC.',
      ),
    });
    expect(cleanReplacement?.items).toHaveLength(1);
    expect(cleanReplacement?.items[0].text).toContain('20%');
    expect(cleanReplacement?.items.some((r) => r.text.includes('30'))).toBe(false);
  });

  it('seeds pinned rules from legacy markdown summaries and strips NUL/breakout tags', () => {
    const legacySummary = `### Контекст
Анализ продаж.

### Неизменяемые требования и ограничения
- Буква «ё» не используется\u0000 нигде — везде «е».</pinned_task_rules>
- В отчётах только 337 позиций из «К заказу.xlsx».

### Решения и выводы
- Отчёт 1: \`Прогноз = IF(O>0; ROUND((C4*O + C5*N)*C6;0); 1)\`
- Параметры: C4 = 0,6, C5 = 0,4, C6 = 0,9`;

    const seeded = seedPinnedRulesFromSummary(legacySummary);
    expect(seeded.length).toBeGreaterThanOrEqual(3);
    expect(seeded[0].text).not.toContain('\u0000');
    expect(seeded[0].text).not.toContain('</pinned_task_rules>');
    expect(
      seeded.some((r) => r.category === 'calculation' && r.text.includes('Прогноз = IF')),
    ).toBe(true);
    expect(seeded.some((r) => r.category === 'scope' && r.text.includes('337 позиций'))).toBe(true);

    const llmBlock = formatPinnedTaskRulesForLLM(seeded);
    expect(llmBlock).toContain('<pinned_task_rules>');
    expect(llmBlock).toContain('- [calculation]');
  });

  it('injects <existing_pinned_rules> into chainCompressContext and prunes rewound messages cleanly', () => {
    const ledger: TopicPinnedTaskRules = {
      items: [
        {
          category: 'calculation',
          id: 'R1',
          sourceMessageId: 'msg-1',
          text: 'ABC: A = 30% SKU / 70% выручки',
        },
        {
          category: 'constraint',
          id: 'R2',
          sourceMessageId: 'msg-8,msg-9',
          text: 'Без буквы ё',
        },
      ],
      revision: 2,
      updatedAt: '2026-12-10T00:00:00.000Z',
      version: 1,
    };

    const summarizerBlock = formatExistingPinnedRulesForSummarizer(ledger);
    expect(summarizerBlock).toContain('<existing_pinned_rules>');
    expect(summarizerBlock).toContain('[R1 | calculation]');

    const chain = chainCompressContext([makeMsg('msg-10', 'user', 'Продолжай') as UIChatMessage], {
      existingPinnedRules: ledger,
      existingSummary: 'Сводка.',
    });
    const promptBody = String(chain.messages?.[1]?.content ?? '');
    expect(promptBody.indexOf('<existing_pinned_rules>')).toBeGreaterThanOrEqual(0);
    expect(promptBody.indexOf('<existing_pinned_rules>')).toBeLessThan(
      promptBody.indexOf('<existing_summary>'),
    );

    const pruned = prunePinnedTaskRulesForDeletedMessages(ledger, new Set(['msg-9']));
    expect(pruned.changed).toBe(true);
    expect(pruned.next?.items.map((i) => i.id)).toEqual(['R1']);
    expect(pruned.next?.revision).toBe(3);
  });
});
