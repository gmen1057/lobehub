import type { ChatTopicMetadata, TopicPinnedTaskRules } from '@lobechat/types';
import { describe, expect, it, vi } from 'vitest';

import {
  loadTopicPinnedTaskRules,
  loadTopicRollingSummaryWithPinnedRules,
  persistTopicPinnedTaskRules,
  pruneTopicPinnedTaskRulesBeforeDelete,
} from '../pinnedTaskRules';

const extractSqlChunksString = (sqlObj: unknown): string => {
  if (!sqlObj || typeof sqlObj !== 'object') return String(sqlObj ?? '');
  const chunks = (sqlObj as { queryChunks?: unknown[] }).queryChunks;
  if (!Array.isArray(chunks)) return JSON.stringify(sqlObj);
  return chunks
    .map((c) => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object' && 'value' in c) {
        const val = (c as { value: unknown }).value;
        return Array.isArray(val) ? val.join('') : String(val);
      }
      return '';
    })
    .join('');
};

const createMockTopicDb = (params: {
  compressionSummaries?: string[];
  initialMeta?: ChatTopicMetadata;
  remainingAfterDelete?: Array<{ id: string }>;
  targetMessages?: Array<{ id: string; topicId: string }>;
}) => {
  const state = {
    compressionSummaries: params.compressionSummaries ?? [],
    lastUpdateSqlText: '',
    remainingAfterDelete: params.remainingAfterDelete ?? [{ id: 'msg-still-there' }],
    targetMessages: params.targetMessages ?? [],
    topicMeta: params.initialMeta ? { ...params.initialMeta } : ({} as ChatTopicMetadata),
  };

  let lastTable: 'topics' | 'messagesTarget' | 'messagesRemaining' | 'messageGroups' = 'topics';

  const db: any = {
    select: vi.fn((cols?: Record<string, unknown>) => {
      if (cols && 'topicId' in cols) {
        lastTable = 'messagesTarget';
      } else if (cols && 'id' in cols && Object.keys(cols).length === 1) {
        lastTable = 'messagesRemaining';
      } else if (cols && 'content' in cols) {
        lastTable = 'messageGroups';
      } else {
        lastTable = 'topics';
      }
      return {
        from: vi.fn(() => ({
          where: vi.fn(() => {
            if (lastTable === 'messagesTarget') {
              return Promise.resolve(state.targetMessages);
            }
            if (lastTable === 'messagesRemaining') {
              return {
                limit: vi.fn(() => Promise.resolve(state.remainingAfterDelete)),
              };
            }
            if (lastTable === 'messageGroups') {
              return {
                orderBy: vi.fn(() =>
                  Promise.resolve(state.compressionSummaries.map((content) => ({ content }))),
                ),
              };
            }
            return {
              limit: vi.fn(() => Promise.resolve([{ metadata: state.topicMeta }])),
            };
          }),
        })),
      };
    }),
    update: vi.fn(() => ({
      set: vi.fn((patch: { metadata?: unknown }) => ({
        where: vi.fn(async () => {
          const sqlText = extractSqlChunksString(patch.metadata);
          state.lastUpdateSqlText = sqlText;
          if (sqlText.includes('jsonb_set')) {
            const jsonMatch = /\{"items":[\s\S]*?"version":1\}/.exec(sqlText);
            if (jsonMatch) {
              state.topicMeta = {
                ...state.topicMeta,
                pinnedTaskRules: JSON.parse(jsonMatch[0]) as TopicPinnedTaskRules,
              };
            }
          } else if (sqlText.includes("- 'pinnedTaskRules'")) {
            const next = { ...state.topicMeta };
            delete next.pinnedTaskRules;
            state.topicMeta = next;
          }
        }),
      })),
    })),
  };

  return { db, state };
};

describe('server topic pinnedTaskRules atomic persistence, summary recall & rewind pruning', () => {
  it('persists pinnedTaskRules via atomic SQL jsonb_set without clobbering sibling metadata keys', async () => {
    const { db, state } = createMockTopicDb({
      initialMeta: {
        cronJobId: 'cron-42',
        userMemoryExtractStatus: 'completed',
      },
    });

    const rules: TopicPinnedTaskRules = {
      items: [
        {
          category: 'calculation',
          id: 'R1',
          sourceMessageId: 'msg-10',
          text: 'ABC: группа A — 30% товаров / 70% выручки',
        },
      ],
      revision: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
      version: 1,
    };

    await persistTopicPinnedTaskRules(db, 'user-400', 'tpc-400', rules);
    expect(state.lastUpdateSqlText).toContain('jsonb_set');
    expect(state.topicMeta.cronJobId).toBe('cron-42');
    expect(state.topicMeta.userMemoryExtractStatus).toBe('completed');
    expect(state.topicMeta.pinnedTaskRules).toEqual(rules);

    const loaded = await loadTopicPinnedTaskRules(db, 'user-400', 'tpc-400');
    expect(loaded).toEqual(rules);
  });

  it('prunes rules originating from rewound messages and clears all rules when rewind empties the entire topic', async () => {
    const initialRules: TopicPinnedTaskRules = {
      items: [
        {
          category: 'calculation',
          id: 'R1',
          // Seeded from legacy summary without sourceMessageId
          text: 'Сезон = декабрь + январь',
        },
        {
          category: 'constraint',
          id: 'R2',
          sourceMessageId: 'msg-rewound',
          text: 'Без буквы ё',
        },
      ],
      revision: 2,
      updatedAt: '2026-12-10T00:00:00.000Z',
      version: 1,
    };

    // Partial rewind: earlier messages remain -> only R2 is pruned, R1 stays
    const partial = createMockTopicDb({
      initialMeta: { cronJobId: 'keep-me', pinnedTaskRules: initialRules },
      remainingAfterDelete: [{ id: 'msg-1' }],
      targetMessages: [{ id: 'msg-rewound', topicId: 'tpc-400' }],
    });

    await pruneTopicPinnedTaskRulesBeforeDelete(partial.db, 'user-400', ['msg-rewound']);
    expect(partial.state.topicMeta.pinnedTaskRules?.items.map((i) => i.id)).toEqual(['R1']);
    expect(partial.state.topicMeta.pinnedTaskRules?.revision).toBe(3);

    // Full rewind to message #1: 0 messages remain -> even unanchored R1 is cleared via `- 'pinnedTaskRules'`
    const fullRewind = createMockTopicDb({
      initialMeta: { cronJobId: 'keep-me', pinnedTaskRules: initialRules },
      remainingAfterDelete: [],
      targetMessages: [
        { id: 'msg-1', topicId: 'tpc-400' },
        { id: 'msg-rewound', topicId: 'tpc-400' },
      ],
    });

    await pruneTopicPinnedTaskRulesBeforeDelete(fullRewind.db, 'user-400', [
      'msg-1',
      'msg-rewound',
    ]);
    expect(fullRewind.state.lastUpdateSqlText).toContain("- 'pinnedTaskRules'");
    expect(fullRewind.state.topicMeta.pinnedTaskRules).toBeUndefined();
    expect(fullRewind.state.topicMeta.cronJobId).toBe('keep-me');
  });

  it('combines <pinned_task_rules> with rolling compression summary for getTopicContext recall', async () => {
    const rules: TopicPinnedTaskRules = {
      items: [
        {
          category: 'calculation',
          id: 'R1',
          text: 'Прогноз = IF(O>0, ROUND((0.6*O + 0.4*N)*0.9, 0), 1)',
        },
      ],
      revision: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
      version: 1,
    };
    const { db } = createMockTopicDb({
      compressionSummaries: ['### Контекст\nСводка 796 сообщений.'],
      initialMeta: { pinnedTaskRules: rules },
    });

    const combined = await loadTopicRollingSummaryWithPinnedRules(db, 'user-400', 'tpc-400', rules);
    expect(combined).toContain('<pinned_task_rules>');
    expect(combined).toContain('Прогноз = IF');
    expect(combined).toContain('Сводка 796 сообщений.');
  });
});
