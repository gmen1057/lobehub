import { describe, expect, it } from 'vitest';

import {
  isReasoningLevel,
  levelFromCallParams,
  reasoningCallParams,
  resolveReasoningAuto,
  resolveReasoningProfile,
  snapReasoningLevel,
} from '../reasoningLevels';

describe('resolveReasoningProfile (arckep: ступени модели)', () => {
  it('uses the generated GLM-5.4 levels even when the generic control offers medium', () => {
    const id = 'z-ai/glm-5.4';
    const profile = resolveReasoningProfile(id, 'openrouter', ['reasoningEffort'])!;
    expect(profile).toEqual({ kind: 'reasoningEffort', levels: ['low', 'high', 'max'] });
    expect(reasoningCallParams(profile, 'max')).toEqual({ reasoning_effort: 'max' });
    expect(resolveReasoningAuto(id, 'openrouter', {})).toBe('max');
  });

  it('Qwen4 takes native effort levels and default high from the generated passport', () => {
    const profile = resolveReasoningProfile('qwen4-max', 'qwen', ['reasoningEffort'])!;
    expect(profile).toEqual({ kind: 'reasoningEffort', levels: ['none', 'low', 'high', 'xhigh'] });
    expect(reasoningCallParams(profile, 'none')).toEqual({ reasoning_effort: 'none' });
    expect(reasoningCallParams(profile, 'xhigh')).toEqual({ reasoning_effort: 'xhigh' });
    expect(resolveReasoningAuto('qwen4-max', 'qwen', {})).toBe('high');
    expect(resolveReasoningProfile('qwen3.8-max', 'qwen', undefined)?.kind).toBe('budget');
  });

  it('keeps all five Helium levels ahead of the generic Google control', () => {
    const id = 'gemini-helium';
    const profile = resolveReasoningProfile(id, 'google', ['thinkingLevel3'])!;
    expect(profile.levels).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh']);
    for (const level of profile.levels) {
      expect(reasoningCallParams(profile, level)).toEqual({ thinkingLevel: level });
    }
    expect(resolveReasoningAuto(id, 'google', {})).toBe('high');
  });

  it('Hydrogen and Neon use their four-level profile and default high before the legacy thinkingLevel3 control', () => {
    for (const modelId of ['gemini-4-hydrogen', 'gemini-4-neon']) {
      for (const extendParams of [undefined, ['thinkingLevel3', 'urlContext']]) {
        const profile = resolveReasoningProfile(modelId, 'google', extendParams)!;
        expect(profile, modelId).toEqual({
          kind: 'geminiLevel',
          levels: ['low', 'medium', 'high', 'xhigh'],
        });
        expect(snapReasoningLevel('xhigh', profile.levels)).toBe('xhigh');
        expect(snapReasoningLevel('none', profile.levels)).toBe('low');
        expect(snapReasoningLevel('minimal', profile.levels)).toBe('low');
        expect(reasoningCallParams(profile, 'xhigh')).toEqual({ thinkingLevel: 'xhigh' });
      }
      expect(resolveReasoningAuto(modelId, 'google', {})).toBe('high');
      expect(resolveReasoningAuto(modelId, 'google', { thinkingLevel: 'xhigh' })).toBe('xhigh');
    }
  });

  it('по полю карточки: GPT-5.x, GPT-6, Grok, Gemini, o3', () => {
    expect(
      resolveReasoningProfile('gpt-5.5', 'openai', ['gpt5_2ReasoningEffort', 'textVerbosity']),
    ).toEqual({
      kind: 'reasoningEffort',
      levels: ['none', 'low', 'medium', 'high', 'xhigh'],
    });
    expect(
      resolveReasoningProfile('gpt-6-astra', 'openai', ['gpt6ReasoningEffort'])?.levels,
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolveReasoningProfile('grok-4.7', 'xai', ['grok4_20ReasoningEffort'])?.levels).toEqual(
      ['low', 'medium', 'high', 'xhigh'],
    );
    expect(resolveReasoningProfile('gemini-x', 'google', ['thinkingLevel3', 'urlContext'])).toEqual(
      {
        kind: 'geminiLevel',
        levels: ['low', 'medium', 'high'],
      },
    );
    expect(resolveReasoningProfile('o3', 'openai', ['reasoningEffort'])?.levels).toEqual([
      'low',
      'medium',
      'high',
    ]);
  });

  it('Claude 4.6 — effort важнее бюджета; тумблер enableReasoning даёт «не думать»', () => {
    expect(
      resolveReasoningProfile('claude-sonnet-4-6', 'anthropic', [
        'disableContextCaching',
        'enableAdaptiveThinking',
        'enableReasoning',
        'reasoningBudgetToken',
        'effort',
      ]),
    ).toEqual({ kind: 'anthropicEffort', levels: ['none', 'low', 'medium', 'high', 'max'] });
    expect(
      resolveReasoningProfile('claude-haiku-4-5-20251001', 'anthropic', [
        'enableReasoning',
        'reasoningBudgetToken',
      ]),
    ).toEqual({ kind: 'budget', levels: ['none', 'low', 'medium', 'high'] });
    expect(
      resolveReasoningProfile('qwen3.8-max', 'qwen', ['enableReasoning', 'reasoningBudgetToken'])
        ?.kind,
    ).toBe('budget');
  });

  it('таблица студии раньше карточки и для моделей без карточки', () => {
    expect(resolveReasoningProfile('claude-fable-5', 'anthropic', undefined)).toEqual({
      kind: 'anthropicEffort',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(resolveReasoningProfile('claude-fable-5-2', 'anthropic', ['effort'])).toEqual({
      kind: 'anthropicEffort',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(resolveReasoningAuto('claude-fable-5-2', 'anthropic', {})).toBe('high');
    expect(resolveReasoningProfile('claude-opus-5-5', 'anthropic', undefined)?.kind).toBe(
      'anthropicEffort',
    );
    expect(resolveReasoningProfile('gpt-5.6-sol', 'openai', undefined)?.levels).toEqual([
      'none',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    for (const id of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6.1-terra']) {
      expect(resolveReasoningProfile(id, 'openai', undefined)?.levels).toEqual([
        'none',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
    }
    for (const id of [
      'gpt-6-astra',
      'gpt-6.1-sol',
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.2-sol-20261117',
      'gpt-6.2-astra-20261117',
      'gpt-6.3-astra',
      'gpt-6.3-astra-20261211',
    ]) {
      expect(resolveReasoningProfile(id, 'openai', undefined), id).toEqual({
        kind: 'reasoningEffort',
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
    }
    expect(
      snapReasoningLevel(
        'none',
        resolveReasoningProfile('gpt-6.2-sol', 'openai', ['gpt6ReasoningEffort'])!.levels,
      ),
    ).toBe('low');
    expect(
      snapReasoningLevel(
        'minimal',
        resolveReasoningProfile('gpt-6.2-astra', 'openai', ['gpt6ReasoningEffort'])!.levels,
      ),
    ).toBe('low');
    expect(
      resolveReasoningProfile('mistralai/mistral-large-4-0', 'openrouter', [])?.levels,
    ).toEqual(['none', 'high']);
    // У карточки Gemini 3.7 Flash бюджет токенов, студия проверила уровни; Gemini 4 Carbon и Argon в ARCKEP_PROFILES работают и без extendParams.
    for (const id of ['gemini-4-carbon', 'gemini-4-argon']) {
      expect(resolveReasoningProfile(id, 'google', undefined)).toEqual({
        kind: 'geminiLevel',
        levels: ['low', 'medium', 'high'],
      });
    }
    expect(
      resolveReasoningProfile('gemini-3.7-flash', 'google', ['thinkingBudget', 'urlContext']),
    ).toEqual({
      kind: 'geminiLevel',
      levels: ['low', 'medium', 'high'],
    });
    expect(
      resolveReasoningProfile('gemini-3.6-flash', 'google', ['thinkingBudget'])?.levels[0],
    ).toBe('minimal');
    expect(resolveReasoningProfile('grok-4.6', 'xai', [])?.kind).toBe('reasoningEffort');
    expect(resolveReasoningProfile('meta/muse-wonder', 'openrouter', [])?.levels).toHaveLength(6);
    for (const id of [
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'deepseek-flash',
    ]) {
      expect(resolveReasoningProfile(id, 'deepseek', undefined)).toEqual({
        kind: 'deepseek',
        levels: ['none', 'low', 'high', 'max'],
      });
    }
  });

  it('HY4 final only accepts none/low/high, with high as provider default', () => {
    for (const id of ['tencent/hy4', 'tencent/hy4-20261104']) {
      const profile = resolveReasoningProfile(id, 'openrouter', []);
      expect(profile).toEqual({ kind: 'reasoningEffort', levels: ['none', 'low', 'high'] });
      expect(resolveReasoningAuto(id, 'openrouter', {})).toBe('high');
      expect(snapReasoningLevel('medium', profile!.levels)).toBe('low');
      expect(reasoningCallParams(profile!, 'none')).toEqual({ reasoning_effort: 'none' });
    }
  });

  it('OpenRouter — три ступени для любой модели; без модели и неизвестное — нет ступеней', () => {
    expect(resolveReasoningProfile('moonshotai/kimi-k3', 'openrouter', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['low', 'medium', 'high'],
    });
    expect(resolveReasoningProfile('qwen-unknown', 'qwen', undefined)).toBeUndefined();
    expect(resolveReasoningProfile('claude-opus-5', 'openrouter', [])?.levels).toHaveLength(3);
    expect(resolveReasoningProfile(undefined, 'openai', ['reasoningEffort'])).toBeUndefined();
  });

  it('синхронизация со студией (ARCKEP_STUDIO_REASONING_SPECS): нерассуждающие модели и точные шкалы', () => {
    const nonReasoning: ReadonlyArray<[string, string]> = [
      ['openrouter/free', 'openrouter'],
      ['xiaomi/mimo-v2.6-pro', 'openrouter'],
      ['xiaomi/mimo-v2.6-flash', 'openrouter'],
    ];
    for (const [model, provider] of nonReasoning) {
      expect(resolveReasoningProfile(model, provider, []), `${provider}/${model}`).toBeUndefined();
      expect(resolveReasoningAuto(model, provider, {}), `${provider}/${model}`).toBeUndefined();
    }

    expect(resolveReasoningProfile('meta/muse-wonder', 'openrouter', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });

    expect(resolveReasoningProfile('grok-4.7', 'xai', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['low', 'medium', 'high', 'xhigh'],
    });
    expect(resolveReasoningAuto('grok-4.7', 'xai', {})).toBe('high');

    expect(resolveReasoningProfile('minimax/minimax-m3.1-flash', 'openrouter', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(resolveReasoningAuto('minimax/minimax-m3.1-flash', 'openrouter', {})).toBe('medium');

    for (const id of ['minimax/minimax-m4', 'minimax/minimax-m4-20261203']) {
      const m4Profile = resolveReasoningProfile(id, 'openrouter', []);
      expect(m4Profile, id).toEqual({
        kind: 'reasoningEffort',
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(resolveReasoningAuto(id, 'openrouter', {}), id).toBe('high');
      expect(snapReasoningLevel('none', m4Profile!.levels), id).toBe('low');
      expect(snapReasoningLevel('minimal', m4Profile!.levels), id).toBe('low');
      expect(reasoningCallParams(m4Profile!, 'high'), id).toEqual({ reasoning_effort: 'high' });
    }

    expect(resolveReasoningProfile('moonshotai/kimi-k3.2-flash', 'openrouter', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });

    expect(resolveReasoningProfile('moonshotai/kimi-k3.1-pro', 'openrouter', [])).toEqual({
      kind: 'reasoningEffort',
      levels: ['low', 'high', 'max'],
    });

    expect(resolveReasoningProfile('qwen3.8-omni-flash', 'qwen', undefined)).toEqual({
      kind: 'budget',
      levels: ['none', 'low', 'medium', 'high'],
    });
  });
});

describe('snapReasoningLevel', () => {
  it('своя ступень — как есть, чужая — ближайшая, при равенстве меньшая', () => {
    expect(snapReasoningLevel('medium', ['low', 'medium', 'high'])).toBe('medium');
    expect(snapReasoningLevel('max', ['low', 'medium', 'high'])).toBe('high');
    expect(snapReasoningLevel('none', ['low', 'medium', 'high'])).toBe('low');
    expect(snapReasoningLevel('medium', ['low', 'high'])).toBe('low');
    expect(snapReasoningLevel('xhigh', ['minimal', 'high'])).toBe('high');
    expect(snapReasoningLevel('high', [])).toBeUndefined();
  });
});

describe('reasoningCallParams', () => {
  it('поле вызова по семейству', () => {
    expect(reasoningCallParams({ kind: 'reasoningEffort', levels: [] }, 'xhigh')).toEqual({
      reasoning_effort: 'xhigh',
    });
    expect(reasoningCallParams({ kind: 'anthropicEffort', levels: [] }, 'high')).toEqual({
      effort: 'high',
      thinking: { type: 'adaptive' },
    });
    expect(reasoningCallParams({ kind: 'budget', levels: [] }, 'medium')).toEqual({
      thinking: { budget_tokens: 8000, type: 'enabled' },
    });
    expect(reasoningCallParams({ kind: 'budget', levels: [] }, 'none')).toEqual({
      thinking: { budget_tokens: 0, type: 'disabled' },
    });
    expect(reasoningCallParams({ kind: 'geminiLevel', levels: [] }, 'minimal')).toEqual({
      thinkingLevel: 'minimal',
    });
    expect(reasoningCallParams({ kind: 'geminiBudget', levels: [] }, 'high')).toEqual({
      thinkingBudget: 24_000,
    });
    expect(reasoningCallParams({ kind: 'deepseek', levels: [] }, 'max')).toEqual({
      reasoning_effort: 'max',
      thinking: { type: 'enabled' },
    });
    expect(reasoningCallParams({ kind: 'deepseek', levels: [] }, 'none')).toEqual({
      thinking: { type: 'disabled' },
    });
  });

  it('isReasoningLevel — только известные ступени', () => {
    expect(isReasoningLevel('xhigh')).toBe(true);
    expect(isReasoningLevel('ultra')).toBe(false);
    expect(isReasoningLevel(3)).toBe(false);
  });
});

describe('resolveReasoningAuto (что значит «Авто», 19.10)', () => {
  it('то, что шлёт сам движок, важнее умолчания провайдера', () => {
    expect(levelFromCallParams({ thinking: { budget_tokens: 0, type: 'disabled' } })).toBe('none');
    expect(levelFromCallParams({ reasoning_effort: 'high' })).toBe('high');
    expect(levelFromCallParams({ effort: 'max', thinking: { type: 'adaptive' } })).toBe('max');
    expect(levelFromCallParams({ thinkingLevel: 'low' })).toBe('low');
    expect(
      levelFromCallParams({ thinking: { budget_tokens: 2000, type: 'enabled' } }),
    ).toBeUndefined();
    // Claude 4.6 и Qwen: движок по умолчанию выключает рассуждения; Grok 4.7 — всегда high
    expect(
      resolveReasoningAuto('claude-sonnet-4-6', 'anthropic', {
        thinking: { budget_tokens: 0, type: 'disabled' },
      }),
    ).toBe('none');
    expect(resolveReasoningAuto('grok-4.7', 'xai', { reasoning_effort: 'high' })).toBe('high');
  });

  it('умолчания провайдеров по пробам и документации', () => {
    const auto = (model: string, provider: string) => resolveReasoningAuto(model, provider, {});
    expect(auto('gpt-5.4', 'openai')).toBe('none');
    expect(auto('gpt-5.4-nano', 'openai')).toBe('none');
    expect(auto('gpt-5.5', 'openai')).toBe('medium');
    expect(auto('gpt-6-astra', 'openai')).toBe('medium');
    expect(auto('gpt-6-sol', 'openai')).toBe('medium');
    expect(auto('gpt-6.1-sol', 'openai')).toBe('medium');
    expect(auto('gpt-6.1-terra', 'openai')).toBe('medium');
    expect(auto('gpt-6.2-sol', 'openai')).toBe('medium');
    expect(auto('gpt-6.2-astra', 'openai')).toBe('medium');
    expect(auto('gpt-6.2-sol-20261117', 'openai')).toBe('medium');
    expect(auto('gpt-6.2-astra-20261117', 'openai')).toBe('medium');
    expect(auto('gpt-6.3-astra', 'openai')).toBe('medium');
    expect(auto('gpt-6.3-astra-20261211', 'openai')).toBe('medium');
    expect(auto('gpt-5.6-luna', 'openai')).toBe('medium');
    expect(auto('o3', 'openai')).toBe('medium');
    expect(auto('claude-fable-5', 'anthropic')).toBe('high');
    expect(auto('claude-fable-5-1', 'anthropic')).toBe('high');
    expect(auto('claude-sonnet-5-5', 'anthropic')).toBe('high');
    expect(auto('claude-opus-5', 'anthropic')).toBe('high');
    expect(auto('claude-opus-5-5', 'anthropic')).toBe('medium');
    expect(auto('deepseek-v4-pro', 'deepseek')).toBe('high');
    expect(auto('gemini-4-argon', 'google')).toBe('medium');
    expect(auto('gemini-4-carbon', 'google')).toBe('medium');
    expect(auto('gemini-4-hydrogen', 'google')).toBe('high');
    expect(auto('gemini-4-neon', 'google')).toBe('high');
    expect(auto('gemini-3.8-flash', 'google')).toBe('medium');
    expect(auto('gemini-3.6-flash', 'google')).toBe('auto');
    expect(auto('grok-4.6', 'xai')).toBe('auto');
    expect(auto('moonshotai/kimi-k3', 'openrouter')).toBe('auto');
    expect(auto('gpt-7', 'openai')).toBeUndefined();
    expect(auto('mystery', 'qwen')).toBeUndefined();
  });
});
