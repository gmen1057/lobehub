import type {
  PinnedTaskRuleCategory,
  PinnedTaskRuleItem,
  TopicPinnedTaskRules,
} from '@lobechat/types';

export interface HeuristicRuleMessageInput {
  content: unknown;
  id?: string;
  role: string;
}

export const MAX_PINNED_RULES_ITEMS = 24;
export const MAX_PINNED_RULES_CHARS = 4500;
export const MAX_CHECKPOINT_RULES_CHARS = 3000;
export const MAX_SINGLE_RULE_CHARS = 320;
export const MAX_HEURISTIC_SUPPLEMENT_ITEMS = 12;

const CATEGORY_PRIORITY: Record<PinnedTaskRuleCategory, number> = {
  calculation: 0,
  constraint: 2,
  scope: 1,
};

const PINNED_RULES_TAG_RE = /<pinned_rules>([\s\S]*?)<\/pinned_rules>/i;
const PINNED_RULES_FENCED_OR_RAW_RE =
  /(?:```(?:xml|markdown|text)?\s*)?<pinned_rules>[\s\S]*?<\/pinned_rules>(?:\s*```)?/i;
const SUMMARY_WRAPPER_TAG_RE = /<summary>([\s\S]*?)<\/summary>/i;
const SOURCE_MESSAGE_ID_RE = /\[source_message_id:\s*([^\s\]][^\]]*)\]/gi;
const XML_RULES_BREAKOUT_RE = /<\/?(?:existing_)?pinned_(?:task_)?rules>/gi;

export const normalizeSourceMessageIds = (raw?: string): string[] => {
  if (!raw || typeof raw !== 'string') return [];
  const ids: string[] = [];
  for (const part of raw.split(/[,;]+/)) {
    const cleaned = part
      .replace(/\s+part\s+\d+\s*\/\s*\d+\s*$/i, '')
      .trim()
      .split(/\s+/)[0];
    if (cleaned && !ids.includes(cleaned)) {
      ids.push(cleaned);
    }
  }
  return ids;
};

const CLARIFYING_QUESTION_RE =
  /(?<![\p{L}\p{N}_])(?:ч[её]\s+эт[оа]?\s+значит|что\s+(?:это\s+)?значит|почему\s+так|почему\s+ты|сколько\s+раз\s+встречается|как\s+принимается|как\s+считается|можешь\s+объяснить|объясни\s+что)(?![\p{L}\p{N}_])/iu;

const ASSISTANT_QUOTE_LEAD_RE =
  /^(?:ты\s+(?:в\s+\S+\s+)?пишешь|ты\s+написал|в\s+ответе\s+написано|цитата)(?![\p{L}\p{N}_])/iu;

const EXPLICIT_FORMULA_RE =
  /=[\p{L}_]+\s*\(|(?<![\p{L}\p{N}_])(?:формул[аы]|прогноз|к\s+заказу|доля\s+заказа|заказ|индекс(?:\s+рынка)?|выручка|маржа|себестоимость|ндс|вес(?:\s+сезона)?|коэффициент(?:\s+спроса)?)(?![\p{L}\p{N}_])[^.!?\n]{0,80}(?:=|равен|равна|составляет|[×*/+-]\s*[\p{L}\p{N}])/iu;

const EXPLICIT_METRIC_THRESHOLD_RE =
  /(?<![\p{L}\p{N}_])(?:групп[аыу]\s*(?:ABC|АВС|[ABCАВС])|(?:ABC|АВС|[ABCАВС])\s+групп[аыу]|(?:ABC|АВС)[\s-]*(?:анализ)?|[ABCАВС]\s+у\s+нас|товар[аы]?\s+(?:группы\s+)?[ABCАВС]|порог\w*|критери[йия]|правило\s+[\p{L}\p{N}]|пик\s+месяца|дол[яию]|вес[ао]?|коэффициент\w*)(?![\p{L}\p{N}_])[^.!?\n]{0,180}(?:\d+(?:[.,]\d+)?\s*(?:%|процент\w*|шт|₽|руб\w*|сдел\w*|дн\w*|мес\w*|лет|год\w*)|≤|>=|<=|≥)/iu;

const EXPLICIT_SCOPE_RULE_RE =
  /(?<![\p{L}\p{N}_])(?:сезон\s*(?:[=—-]|это)\s*[^\s.!?][^.!?\n]*|убери\s+иерархию[^.!?\n]*|оставь\s+только\s+[^\s.!?][^.!?\n]*|только\s+(?:товары|листовые\s+строки|позиции)[^.!?\n]*|(?:не\s+включать|не\s+учитывать|исключить|убрать\s+такие\s+позиции|не\s+нужно\s+заказывать)[^.!?\n]+|всего\s+\d+\s+позиц[^.!?\n]*)/iu;

const EXPLICIT_CONSTRAINT_RULE_RE =
  /(?<![\p{L}\p{N}_])(?:букв[уа]\s+[ёеe](?![\p{L}\p{N}_])[^.!?\n]+|слов[оа]\s+(?:[«"'][^»"'\n]{1,60}[»"']|[^\s«"'.!?]{1,40})\s+(?:нужно\s+убрать|убрать|не\s+использовать|замен\p{L})[^.!?\n]*|[«"'][^»"'\n]{2,60}[»"']\s+(?:поменяй|замени)\s+(?:просто\s+)?на\s+[^\s.!?][^.!?\n]*|без\s+упоминания\s+[^\s.!?][^.!?\n]*|сохранив\s+формулы|не\s+меняй\s+(?:мой\s+ход\s+мыслей|формулы|структуру))/iu;

const adjustSurrogateEnd = (text: string, maxLen: number): number => {
  if (text.length <= maxLen) return text.length;
  const code = text.charCodeAt(maxLen - 1);
  if (code >= 0xd800 && code <= 0xdbff) return maxLen - 1;
  return maxLen;
};

export const sanitizePinnedRuleText = (
  raw: string,
  maxChars: number = MAX_SINGLE_RULE_CHARS,
): string => {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0) continue;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      cleaned += ' ';
      continue;
    }
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue;
    cleaned += ch;
  }
  cleaned = cleaned
    .replaceAll(XML_RULES_BREAKOUT_RE, '')
    .replaceAll(/\s+/g, ' ')
    .replace(/^[-*•\d.)\s]+/, '')
    .trim();

  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  const end = adjustSurrogateEnd(cleaned, Math.max(16, maxChars - 1));
  return `${cleaned.slice(0, end).trimEnd()}…`;
};

export const normalizeRuleFingerprint = (text: string): string =>
  sanitizePinnedRuleText(text, 1000)
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replaceAll(/[«»"'`()[\]{}.,;:!?—–-]/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();

const extractNumbersSignature = (text: string): string[] => {
  const matches = text.replaceAll(',', '.').match(/\d+(?:\.\d+)?%?/g);
  return matches ? [...new Set(matches)] : [];
};

const areRulesNearDuplicate = (a: string, b: string): boolean => {
  const normA = normalizeRuleFingerprint(a);
  const normB = normalizeRuleFingerprint(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (
    normA.length >= 24 &&
    normB.length >= 24 &&
    (normA.includes(normB) || normB.includes(normA))
  ) {
    const numsA = extractNumbersSignature(normA);
    const numsB = extractNumbersSignature(normB);
    if (
      numsA.length === 0 ||
      numsB.length === 0 ||
      numsA.every((n) => numsB.includes(n)) ||
      numsB.every((n) => numsA.includes(n))
    ) {
      return true;
    }
  }

  const tokensA = new Set(normA.split(' ').filter((w) => w.length >= 2));
  const tokensB = new Set(normB.split(' ').filter((w) => w.length >= 2));
  if (tokensA.size < 4 || tokensB.size < 4) return false;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  if (union === 0 || intersection / union < 0.8) return false;

  const numsA = extractNumbersSignature(normA);
  const numsB = extractNumbersSignature(normB);
  return numsA.join('|') === numsB.join('|');
};

export const parseRuleCategoryLabel = (
  rawLabel?: string,
): PinnedTaskRuleCategory | 'revoked' | undefined => {
  if (!rawLabel) return undefined;
  const label = rawLabel.trim().toLowerCase().replaceAll('ё', 'е');
  if (
    label === 'revoked' ||
    label === 'отменено' ||
    label === 'снято' ||
    label === 'удалено' ||
    label.startsWith('revoked:') ||
    label.startsWith('отменено:')
  ) {
    return 'revoked';
  }
  if (
    label === 'calculation' ||
    label === 'calc' ||
    label === 'formula' ||
    label === 'расчет' ||
    label === 'формула' ||
    label === 'метрика'
  ) {
    return 'calculation';
  }
  if (
    label === 'scope' ||
    label === 'dataset' ||
    label === 'filter' ||
    label === 'охват' ||
    label === 'выборка' ||
    label === 'данные' ||
    label === 'фильтр'
  ) {
    return 'scope';
  }
  if (
    label === 'constraint' ||
    label === 'rule' ||
    label === 'format' ||
    label === 'style' ||
    label === 'ограничение' ||
    label === 'требование' ||
    label === 'формат' ||
    label === 'стиль'
  ) {
    return 'constraint';
  }
  return undefined;
};

export const inferPinnedRuleCategory = (text: string): PinnedTaskRuleCategory => {
  if (EXPLICIT_FORMULA_RE.test(text) || EXPLICIT_METRIC_THRESHOLD_RE.test(text)) {
    return 'calculation';
  }
  if (
    EXPLICIT_SCOPE_RULE_RE.test(text) ||
    /(?<![\p{L}\p{N}_])(?:позиц|строк|лист|сезон|период|отдел|исключ|удален|в\s+расч[её]т\s+не\s+вход)/iu.test(
      text,
    )
  ) {
    return 'scope';
  }
  return 'constraint';
};

export interface ParsedPinnedRulesResult {
  hasPinnedBlock: boolean;
  items: Array<{
    category: PinnedTaskRuleCategory;
    id?: string;
    sourceMessageId?: string;
    text: string;
  }>;
  revokedIds: Set<string>;
  summaryContent: string;
}

/**
 * Parses `<pinned_rules>...</pinned_rules>` and optional `<summary>...</summary>` from
 * summarizer output while remaining 100% backward-compatible with plain markdown summaries.
 */
export const parseCompressionOutputWithPinnedRules = (
  rawOutput: string,
): ParsedPinnedRulesResult => {
  const revokedIds = new Set<string>();
  const items: ParsedPinnedRulesResult['items'] = [];

  if (!rawOutput || typeof rawOutput !== 'string') {
    return { hasPinnedBlock: false, items, revokedIds, summaryContent: rawOutput || '' };
  }

  const pinnedMatch = PINNED_RULES_TAG_RE.exec(rawOutput);
  if (!pinnedMatch) {
    const summaryOnlyMatch = SUMMARY_WRAPPER_TAG_RE.exec(rawOutput);
    return {
      hasPinnedBlock: false,
      items,
      revokedIds,
      summaryContent: summaryOnlyMatch ? summaryOnlyMatch[1].trim() || rawOutput : rawOutput,
    };
  }

  const pinnedBody = pinnedMatch[1] ?? '';
  for (const rawLine of pinnedBody.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    let working = trimmed.replace(/^[-*•]\s*/, '').trim();
    if (!working) continue;

    let sourceMessageId: string | undefined;
    working = working.replaceAll(SOURCE_MESSAGE_ID_RE, (_m, id: string) => {
      const normalizedIds = normalizeSourceMessageIds(sanitizePinnedRuleText(id, 160));
      if (normalizedIds.length > 0) {
        sourceMessageId = normalizedIds.join(',');
      }
      return ' ';
    });

    // Match patterns like `[R1 | calculation] text`, `[R1|revoked] ...`, `[calculation] text`, `[R1] text`
    const bracketMatch = /^\[([^\]]+)\](.*)$/.exec(working.trim());
    let ruleId: string | undefined;
    let parsedCategory: PinnedTaskRuleCategory | 'revoked' | undefined;

    if (bracketMatch) {
      const tagInner = bracketMatch[1].trim();
      const remainder = bracketMatch[2].trim();
      const parts = tagInner.split('|').map((p) => p.trim());
      if (parts.length >= 2) {
        if (/^R\d+$/i.test(parts[0])) {
          ruleId = parts[0].toUpperCase();
          parsedCategory = parseRuleCategoryLabel(parts[1]);
        } else {
          parsedCategory = parseRuleCategoryLabel(parts[0]);
          if (/^R\d+$/i.test(parts[1])) ruleId = parts[1].toUpperCase();
        }
      } else if (parts.length === 1) {
        if (/^R\d+$/i.test(parts[0])) {
          ruleId = parts[0].toUpperCase();
        } else {
          parsedCategory = parseRuleCategoryLabel(parts[0]);
        }
      }
      working = remainder;
    }

    if (parsedCategory === 'revoked') {
      if (ruleId) revokedIds.add(ruleId);
      continue;
    }

    const sanitizedText = sanitizePinnedRuleText(working);
    if (!sanitizedText) continue;

    items.push({
      category: parsedCategory ?? inferPinnedRuleCategory(sanitizedText),
      ...(ruleId ? { id: ruleId } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      text: sanitizedText,
    });
  }

  let stripped = rawOutput.replace(PINNED_RULES_FENCED_OR_RAW_RE, '').trim();
  const summaryWrapper = SUMMARY_WRAPPER_TAG_RE.exec(stripped);
  if (summaryWrapper) {
    stripped = summaryWrapper[1].trim();
  }

  if (!stripped && items.length > 0) {
    stripped = items.map((item) => `- ${item.text}`).join('\n');
  }

  return {
    hasPinnedBlock: true,
    items,
    revokedIds,
    summaryContent: stripped || rawOutput,
  };
};

const CONSTRAINT_SECTION_HEADING_RE =
  /^#{2,4}\s*(?:immutable\s+constraints|неизменяемые\s+требования|ограничения\s+и\s+требования|правила\s+расч[её]та|ключевые\s+условия)/i;
const FORMULA_SECTION_HEADING_RE =
  /^#{2,4}\s*(?:decisions|решения\s+и\s+выводы|код\s+и\s+технический|code\s*&\s*technical|ключевая\s+информация|key\s+information)/i;
const ANY_HEADING_RE = /^#{1,4}\s+/;

/**
 * Deterministically seeds pinned task & calculation rules from an existing markdown compression
 * summary (zero LLM cost, immediate backward compatibility for pre-existing 500–800+ msg topics).
 */
export const seedPinnedRulesFromSummary = (summaryText?: string | null): PinnedTaskRuleItem[] => {
  if (!summaryText || typeof summaryText !== 'string') return [];

  const candidates: Array<{ category: PinnedTaskRuleCategory; text: string }> = [];
  let mode: 'none' | 'constraints' | 'formulas' = 'none';

  for (const rawLine of summaryText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    if (ANY_HEADING_RE.test(line)) {
      if (CONSTRAINT_SECTION_HEADING_RE.test(line)) {
        mode = 'constraints';
      } else if (FORMULA_SECTION_HEADING_RE.test(line)) {
        mode = 'formulas';
      } else {
        mode = 'none';
      }
      continue;
    }

    if (line.startsWith('```')) continue;

    if (mode === 'constraints' && /^[-*•]\s+/.test(line)) {
      const cleaned = sanitizePinnedRuleText(line);
      if (cleaned.length >= 10) {
        candidates.push({ category: inferPinnedRuleCategory(cleaned), text: cleaned });
      }
      continue;
    }

    if (mode === 'formulas') {
      const plain = line.replace(/^[-*•]\s+/, '').replaceAll('`', '');
      const looksLikeFormulaOrParam =
        EXPLICIT_FORMULA_RE.test(plain) ||
        /\b[A-Z]\d{1,2}\s*=\s*\d+[.,]?\d*/.test(plain) ||
        /^[^:\n]{2,48}:\s*=[A-Z]+\s*\(/i.test(plain);
      if (looksLikeFormulaOrParam) {
        const cleaned = sanitizePinnedRuleText(plain);
        if (cleaned.length >= 10) {
          candidates.push({ category: 'calculation', text: cleaned });
        }
      }
    }
  }

  const deduped: PinnedTaskRuleItem[] = [];
  for (const cand of candidates) {
    if (deduped.some((existing) => areRulesNearDuplicate(existing.text, cand.text))) continue;
    deduped.push({
      category: cand.category,
      id: `R${deduped.length + 1}`,
      text: cand.text,
    });
    if (deduped.length >= MAX_PINNED_RULES_ITEMS) break;
  }

  return deduped;
};

const extractPlainUserText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return '';
        if (typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
};

const stripInjectedXmlBlocksFromUserText = (text: string): string =>
  text
    .replaceAll(/<system_context>[\s\S]*?<\/system_context>/gi, '')
    .replaceAll(/<pinned_task_rules>[\s\S]*?<\/pinned_task_rules>/gi, '')
    .replaceAll(/<compressed_history_summary>[\s\S]*?<\/compressed_history_summary>/gi, '')
    .replaceAll(/<files_info>[\s\S]*?<\/files_info>/gi, '')
    .replaceAll(/<attachments>[\s\S]*?<\/attachments>/gi, '')
    .trim();

/**
 * Conservative zero-LLM rule extractor from user messages (`role === 'user'`).
 * Captures explicit calculation formulas, cohort/percentage thresholds (e.g. ABC 30%/70%),
 * dataset filters/exclusions, and hard output mandates while skipping clarifying questions.
 */
export const extractHeuristicTaskRulesFromUserMessages = (
  messages: readonly HeuristicRuleMessageInput[],
  maxItems: number = MAX_HEURISTIC_SUPPLEMENT_ITEMS,
): PinnedTaskRuleItem[] => {
  const extracted: Array<{
    category: PinnedTaskRuleCategory;
    sourceMessageId?: string;
    text: string;
  }> = [];

  for (const msg of messages) {
    if (!msg || msg.role !== 'user') continue;
    const raw = stripInjectedXmlBlocksFromUserText(extractPlainUserText(msg.content));
    if (!raw || raw.startsWith('/')) continue;

    // If the entire message is a clarifying question ("че эт значит", "что значит?", etc.), skip it
    // unless it contains multi-line explicit formula definitions without a trailing question mark.
    if (CLARIFYING_QUESTION_RE.test(raw) && (/\?\s*$/.test(raw) || raw.length < 260)) {
      continue;
    }

    const segments = raw
      .split(/\n+|(?<=[.!])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 12 && s.length <= 420);

    for (const seg of segments) {
      if (
        seg.endsWith('?') ||
        CLARIFYING_QUESTION_RE.test(seg) ||
        ASSISTANT_QUOTE_LEAD_RE.test(seg)
      ) {
        continue;
      }

      let category: PinnedTaskRuleCategory | undefined;
      if (EXPLICIT_FORMULA_RE.test(seg) || EXPLICIT_METRIC_THRESHOLD_RE.test(seg)) {
        category = 'calculation';
      } else if (EXPLICIT_SCOPE_RULE_RE.test(seg)) {
        category = 'scope';
      } else if (EXPLICIT_CONSTRAINT_RULE_RE.test(seg)) {
        category = 'constraint';
      }

      if (!category) continue;
      const cleaned = sanitizePinnedRuleText(seg);
      if (cleaned.length < 12) continue;

      const dupIdx = extracted.findIndex((item) => areRulesNearDuplicate(item.text, cleaned));
      if (dupIdx >= 0) {
        // Keep newer wording / updated message reference
        extracted[dupIdx] = {
          category,
          ...(msg.id ? { sourceMessageId: msg.id } : {}),
          text: cleaned,
        };
      } else {
        extracted.push({
          category,
          ...(msg.id ? { sourceMessageId: msg.id } : {}),
          text: cleaned,
        });
      }
    }
  }

  const prioritized = extracted
    .map((item, idx) => ({ idx, item }))
    .sort((a, b) => {
      const catDiff = CATEGORY_PRIORITY[a.item.category] - CATEGORY_PRIORITY[b.item.category];
      if (catDiff !== 0) return catDiff;
      return a.idx - b.idx;
    })
    .slice(0, maxItems)
    .sort((a, b) => a.idx - b.idx)
    .map(({ item }, i) => ({
      category: item.category,
      id: `H${i + 1}`,
      ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
      text: item.text,
    }));

  return prioritized;
};

const enforcePinnedRulesBudget = (items: PinnedTaskRuleItem[]): PinnedTaskRuleItem[] => {
  if (items.length === 0) return [];

  const indexed = items.map((item, index) => ({ index, item }));
  // Sort by category priority first (calculation > scope > constraint), then prefer more recent updates within same category
  const byPriority = [...indexed].sort((a, b) => {
    const catDiff = CATEGORY_PRIORITY[a.item.category] - CATEGORY_PRIORITY[b.item.category];
    if (catDiff !== 0) return catDiff;
    return b.index - a.index;
  });

  const selectedIndices = new Set<number>();
  let totalChars = 0;

  for (const entry of byPriority) {
    if (selectedIndices.size >= MAX_PINNED_RULES_ITEMS) break;
    const lineCost = entry.item.text.length + 28;
    if (totalChars + lineCost > MAX_PINNED_RULES_CHARS && selectedIndices.size > 0) continue;
    selectedIndices.add(entry.index);
    totalChars += lineCost;
  }

  return indexed.filter((entry) => selectedIndices.has(entry.index)).map((entry) => entry.item);
};

const nextRuleId = (usedIds: Set<string>): string => {
  let n = 1;
  while (usedIds.has(`R${n}`)) n += 1;
  const id = `R${n}`;
  usedIds.add(id);
  return id;
};

export interface MergePinnedTaskRulesParams {
  compressedMessages?: readonly HeuristicRuleMessageInput[];
  existingRules?: TopicPinnedTaskRules | null;
  existingSummary?: string | null;
  nowIso?: string;
  parsedOutput: ParsedPinnedRulesResult;
}

/**
 * Deterministic Anti-Erosion Merger for topic pinned task & calculation rules:
 * 1. Never drops an existing pinned rule unless the summarizer explicitly marked `[Rk | revoked]`
 *    when user messages were present in the compressed slice, or replaced `[Rk]` in-place.
 * 2. Seeds from `existingSummary` for legacy pre-existing long topics.
 * 3. Rescues explicit user `calculation` rules (formulas / numeric thresholds like ABC 30%/70%)
 *    from compressed user messages if the summarizer omitted their numbers.
 */
export const mergePinnedTaskRules = ({
  compressedMessages = [],
  existingRules,
  existingSummary,
  nowIso,
  parsedOutput,
}: MergePinnedTaskRulesParams): TopicPinnedTaskRules | undefined => {
  const baseItems: PinnedTaskRuleItem[] =
    existingRules?.items && existingRules.items.length > 0
      ? existingRules.items.map((item) => ({ ...item }))
      : seedPinnedRulesFromSummary(existingSummary);

  const hasUserTurnInBatch = compressedMessages.some((m) => m?.role === 'user');
  const effectiveRevoked = hasUserTurnInBatch ? parsedOutput.revokedIds : new Set<string>();

  const merged: PinnedTaskRuleItem[] = [];
  const usedIds = new Set<string>();

  const updatesById = new Map<
    string,
    { category: PinnedTaskRuleCategory; sourceMessageId?: string; text: string }
  >();
  const unkeyedNewItems: Array<{
    category: PinnedTaskRuleCategory;
    sourceMessageId?: string;
    text: string;
  }> = [];

  for (const item of parsedOutput.items) {
    if (item.id && baseItems.some((b) => b.id.toUpperCase() === item.id!.toUpperCase())) {
      updatesById.set(item.id.toUpperCase(), {
        category: item.category,
        sourceMessageId: item.sourceMessageId,
        text: item.text,
      });
    } else {
      unkeyedNewItems.push(item);
    }
  }

  // 1. Carry forward all non-revoked existing rules (updating in-place when matched by ID or near-duplicate)
  for (const existing of baseItems) {
    const upperId = existing.id.toUpperCase();
    if (effectiveRevoked.has(upperId)) continue;

    usedIds.add(upperId);
    const directUpdate = updatesById.get(upperId);
    if (directUpdate) {
      merged.push({
        category: directUpdate.category,
        id: upperId,
        sourceMessageId: directUpdate.sourceMessageId ?? existing.sourceMessageId,
        text: directUpdate.text,
      });
      continue;
    }

    const nearDupIdx = unkeyedNewItems.findIndex((cand) =>
      areRulesNearDuplicate(existing.text, cand.text),
    );
    if (nearDupIdx >= 0) {
      const [matched] = unkeyedNewItems.splice(nearDupIdx, 1);
      merged.push({
        category: matched.category,
        id: upperId,
        sourceMessageId: matched.sourceMessageId ?? existing.sourceMessageId,
        text: matched.text,
      });
      continue;
    }

    // Deterministic anti-erosion retention: keep existing rule even if summarizer omitted it
    merged.push({
      ...existing,
      id: upperId,
      text: sanitizePinnedRuleText(existing.text),
    });
  }

  // 2. Append genuinely new items from summarizer `<pinned_rules>` (or fallback seed from new summary if summarizer omitted `<pinned_rules>`)
  const additionsSource =
    parsedOutput.hasPinnedBlock || unkeyedNewItems.length > 0
      ? unkeyedNewItems
      : existingRules?.items?.length
        ? []
        : seedPinnedRulesFromSummary(parsedOutput.summaryContent);

  for (const cand of additionsSource) {
    const cleaned = sanitizePinnedRuleText(cand.text);
    if (!cleaned) continue;
    if (merged.some((m) => areRulesNearDuplicate(m.text, cleaned))) continue;
    merged.push({
      category: cand.category,
      id: nextRuleId(usedIds),
      ...(cand.sourceMessageId ? { sourceMessageId: cand.sourceMessageId } : {}),
      text: cleaned,
    });
  }

  // 3. Fallback rescue ONLY when summarizer omitted <pinned_rules> altogether (e.g. plain-text fallback):
  // rescue the latest explicit user calculation rules whose numbers/formulas are missing from the summary,
  // without resurrecting superseded draft numbers when the summarizer already emitted a structured <pinned_rules> block.
  if (!parsedOutput.hasPinnedBlock) {
    const heuristicCalcRules = extractHeuristicTaskRulesFromUserMessages(compressedMessages).filter(
      (item) => item.category === 'calculation',
    );
    const combinedCorpus = `${merged.map((m) => m.text).join('\n')}\n${parsedOutput.summaryContent}`
      .toLowerCase()
      .replaceAll('ё', 'е')
      .replaceAll(',', '.');

    for (const calcRule of heuristicCalcRules) {
      if (merged.some((m) => areRulesNearDuplicate(m.text, calcRule.text))) continue;
      const nums = extractNumbersSignature(calcRule.text);
      const hasUnrepresentedThreshold = nums.some(
        (num) => !combinedCorpus.includes(num.replace(/%$/, '')),
      );
      const hasExplicitFormula = /=[\p{L}_]+\s*\(/iu.test(calcRule.text);
      if (hasUnrepresentedThreshold || (hasExplicitFormula && merged.length === 0)) {
        merged.push({
          category: 'calculation',
          id: nextRuleId(usedIds),
          ...(calcRule.sourceMessageId ? { sourceMessageId: calcRule.sourceMessageId } : {}),
          text: calcRule.text,
        });
      }
    }
  }

  const budgeted = enforcePinnedRulesBudget(merged.filter((item) => Boolean(item.text)));
  if (budgeted.length === 0) return undefined;

  const prevSerialized = JSON.stringify(existingRules?.items ?? []);
  const nextSerialized = JSON.stringify(budgeted);
  const changed = prevSerialized !== nextSerialized;

  return {
    items: budgeted,
    revision: existingRules
      ? changed
        ? (existingRules.revision || 1) + 1
        : existingRules.revision || 1
      : 1,
    updatedAt: changed
      ? (nowIso ?? new Date().toISOString())
      : (existingRules?.updatedAt ?? nowIso ?? new Date().toISOString()),
    version: 1,
  };
};

export const formatExistingPinnedRulesForSummarizer = (
  rules?: TopicPinnedTaskRules | null,
): string => {
  if (!rules?.items || rules.items.length === 0) return '';
  const lines = rules.items
    .map((item) => {
      const cleaned = sanitizePinnedRuleText(item.text);
      if (!cleaned) return '';
      const src = item.sourceMessageId ? ` [source_message_id: ${item.sourceMessageId}]` : '';
      return `- [${item.id} | ${item.category}] ${cleaned}${src}`;
    })
    .filter(Boolean);
  if (lines.length === 0) return '';
  return `<existing_pinned_rules>\n${lines.join('\n')}\n</existing_pinned_rules>`;
};

export const formatPinnedTaskRulesForLLM = (
  items: readonly PinnedTaskRuleItem[],
  options?: { checkpoint?: boolean; maxChars?: number },
): string => {
  if (!Array.isArray(items) || items.length === 0) return '';
  const maxChars = options?.maxChars ?? MAX_PINNED_RULES_CHARS;

  const valid: Array<{ category: PinnedTaskRuleCategory; text: string }> = items
    .map((item) => ({
      category: item.category,
      text: sanitizePinnedRuleText(item.text),
    }))
    .filter((item) => Boolean(item.text));

  if (valid.length === 0) return '';

  // Prioritize calculation > scope > constraint when fitting maxChars, keeping original relative order
  const indexed = valid.map((item, index) => ({ index, item }));
  const byPriority = [...indexed].sort((a, b) => {
    const catDiff = CATEGORY_PRIORITY[a.item.category] - CATEGORY_PRIORITY[b.item.category];
    if (catDiff !== 0) return catDiff;
    return a.index - b.index;
  });

  const keptIndices = new Set<number>();
  let usedChars = 0;
  for (const entry of byPriority) {
    const line = `- [${entry.item.category}] ${entry.item.text}`;
    if (usedChars + line.length + 1 > maxChars && keptIndices.size > 0) continue;
    keptIndices.add(entry.index);
    usedChars += line.length + 1;
  }

  const lines = indexed
    .filter((entry) => keptIndices.has(entry.index))
    .map((entry) => `- [${entry.item.category}] ${entry.item.text}`);

  if (lines.length === 0) return '';

  const headerLine = options?.checkpoint
    ? 'Baseline task conditions & calculation rules from earlier history (if the user explicitly updated or cancelled any item in the visible conversation messages above or below, the newer user instruction always takes precedence):'
    : 'Pinned task conditions & calculation rules (apply strictly unless explicitly changed by the user in a newer message):';

  return ['<pinned_task_rules>', headerLine, ...lines, '</pinned_task_rules>'].join('\n');
};

/**
 * Prunes pinned task rules that originated from messages deleted during rewind / batch deletion.
 */
export const prunePinnedTaskRulesForDeletedMessages = (
  existing: TopicPinnedTaskRules | undefined | null,
  deletedMessageIds: ReadonlySet<string>,
  nowIso?: string,
): { changed: boolean; next: TopicPinnedTaskRules | undefined } => {
  if (!existing?.items || existing.items.length === 0 || deletedMessageIds.size === 0) {
    return { changed: false, next: existing ?? undefined };
  }

  const kept = existing.items.filter((item) => {
    if (!item.sourceMessageId) return true;
    const sourceIds = normalizeSourceMessageIds(item.sourceMessageId);
    if (sourceIds.length === 0) return true;
    return !sourceIds.some((id) => deletedMessageIds.has(id));
  });
  if (kept.length === existing.items.length) {
    return { changed: false, next: existing };
  }

  if (kept.length === 0) {
    return { changed: true, next: undefined };
  }

  return {
    changed: true,
    next: {
      items: kept,
      revision: (existing.revision || 1) + 1,
      updatedAt: nowIso ?? new Date().toISOString(),
      version: 1,
    },
  };
};
