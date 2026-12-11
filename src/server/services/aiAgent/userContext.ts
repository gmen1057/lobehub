import type { LobeChatDatabase } from '@lobechat/database';
import debug from 'debug';

import { UserModel } from '@/database/models/user';
import { UserPersonaModel } from '@/database/models/userMemory/persona';
import {
  estimateMemoryRuleTokens,
  MAX_MEMORY_RULES,
  MAX_MEMORY_RULES_TOKENS,
  type MemoryRuleRow,
  normalizeMemoryRuleText,
  UserMemoryPreferenceModel,
} from '@/database/models/userMemory/preference';
import type { ServerUserMemoryConfig } from '@/server/modules/Mecha/ContextEngineering/types';

const log = debug('lobe-server:ai-agent-service');

export async function loadUserContextSettings(
  db: LobeChatDatabase,
  userId: string,
  agentMemoryEnabled?: boolean,
) {
  try {
    const settings = await new UserModel(db, userId).getUserSettings();
    const memory = settings?.memory as { enabled?: boolean } | undefined;
    const general = settings?.general as { timezone?: string } | undefined;
    return {
      globalMemoryEnabled: agentMemoryEnabled ?? memory?.enabled !== false,
      userTimezone: general?.timezone,
    };
  } catch (error) {
    log('Failed to fetch user settings: %O', error);
    // A failed read is distinct from a user who has never configured memory.
    return { globalMemoryEnabled: agentMemoryEnabled ?? false, userTimezone: undefined };
  }
}

function buildUserMemory(
  persona: Awaited<ReturnType<UserPersonaModel['getLatestPersonaDocument']>>,
  rules: MemoryRuleRow[],
  fetchedAt: number,
): ServerUserMemoryConfig | undefined {
  const preferences: Array<{ conclusionDirectives: string; id: string }> = [];
  let usedRuleTokens = 0;
  for (const rule of rules) {
    const directive = normalizeMemoryRuleText(rule.conclusionDirectives ?? '');
    if (!directive) continue;
    const ruleTokens = estimateMemoryRuleTokens(directive);
    if (
      preferences.length >= MAX_MEMORY_RULES ||
      usedRuleTokens + ruleTokens > MAX_MEMORY_RULES_TOKENS
    ) {
      break;
    }
    usedRuleTokens += ruleTokens;
    preferences.push({ conclusionDirectives: directive, id: rule.id });
  }

  const profile = persona?.persona?.trim()
    ? { narrative: persona.persona, tagline: persona.tagline }
    : undefined;
  if (!profile && !preferences.length) return;

  return {
    fetchedAt,
    memories: {
      contexts: [],
      experiences: [],
      ...(profile && { persona: profile }),
      preferences,
    },
  };
}

export async function loadUserMemory(
  db: LobeChatDatabase,
  userId: string,
  enabled: boolean,
): Promise<ServerUserMemoryConfig | undefined> {
  if (!enabled) return;

  try {
    const [persona, rules] = await Promise.all([
      new UserPersonaModel(db, userId).getLatestPersonaDocument(),
      new UserMemoryPreferenceModel(db, userId).queryRules(),
    ]);
    return buildUserMemory(persona, rules, Date.now());
  } catch (error) {
    log('Failed to fetch user memory: %O', error);
  }
}
