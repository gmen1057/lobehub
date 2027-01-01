// @vitest-environment node
import type { LobeChatDatabase } from '@lobechat/database';
import {
  messagePlugins,
  messages,
  threads,
  topics,
  userInstalledPlugins,
  users,
} from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  canonicalJson,
  CONFIRMATION_TTL_MS,
  confirmationIdFor,
  decideConfirmation,
  describePageCall,
  gatePaidToolCall,
  hashToolArguments,
  isTopicUntrusted,
  markTopicIfUserMcp,
  markTopicUntrusted,
  readConfirmation,
  setPageAccess,
  sitesNamedIn,
  summarizeToolCall,
  swapConfirmation,
  type TopicConfirmation,
} from '../topicTrust';

/**
 * arckep (19.10.2026, этап 3, п. 3.Д): метка темы и подтверждение платных запусков на настоящей базе
 * (PGlite): SQL `jsonb_set` в одном UPDATE, сравнение с прежним значением, срок 15 минут, один вызов.
 */

const IMAGE = { apiName: 'create_image', identifier: 'mcp-arckep-studio-images' };
const args = (value: Record<string, unknown>) => JSON.stringify(value);
const marker = (content: string) =>
  JSON.parse(
    content
      .split('\n')
      .find((line) => line.startsWith('ARCKEP_CONFIRM '))!
      .slice(15),
  );

describe('метка темы и подтверждения (topics.metadata)', () => {
  let db: LobeChatDatabase;
  let me: string;
  let other: string;
  let topicId: string;

  const metadataOf = async (id = topicId) =>
    (await db.select({ metadata: topics.metadata }).from(topics).where(eq(topics.id, id)))[0]
      ?.metadata as Record<string, any> | null;

  const gate = (rawArguments: string, call = IMAGE, id = topicId, userId = me) =>
    gatePaidToolCall(db, userId, id, { ...call, arguments: rawArguments });

  beforeEach(async () => {
    db = await getTestDB();
    await db.delete(users);
    me = `me-${Date.now()}`;
    other = `other-${Date.now()}`;
    topicId = `tpc_${Date.now()}`;
    await db.insert(users).values([{ id: me }, { id: other }]);
    await db.insert(topics).values([
      { id: topicId, metadata: { model: 'm1' } as any, title: 'моя', userId: me },
      { id: 'tpc_second', title: 'вторая', userId: me },
      { id: 'tpc_theirs', title: 'чужая', userId: other },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('метка «чужой инструмент»', () => {
    it('ставится одним UPDATE, остальные ключи metadata целы, первая метка остаётся', async () => {
      expect(await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa')).toBe(true);
      const first = await metadataOf();
      expect(first?.model).toBe('m1');
      expect(first?.arckepUntrusted).toMatchObject({ identifier: 'umcp-aaaaaaaaaaaa' });
      expect(Date.parse(first?.arckepUntrusted.since)).not.toBeNaN();

      expect(await markTopicUntrusted(db, me, topicId, 'umcp-bbbbbbbbbbbb')).toBe(true);
      expect((await metadataOf())?.arckepUntrusted).toEqual(first?.arckepUntrusted);
    });

    it('тема без metadata (NULL) и с JSON null тоже помечается', async () => {
      expect(await markTopicUntrusted(db, me, 'tpc_second', 'umcp-aaaaaaaaaaaa')).toBe(true);
      expect((await metadataOf('tpc_second'))?.arckepUntrusted).toBeTruthy();
    });

    it('metadata = JSON null (не SQL NULL) тоже читается как пустая', async () => {
      await db
        .update(topics)
        .set({ metadata: sql`'null'::jsonb` as any })
        .where(eq(topics.id, 'tpc_second'));
      expect(await markTopicUntrusted(db, me, 'tpc_second', 'umcp-aaaaaaaaaaaa')).toBe(true);
      expect((await metadataOf('tpc_second'))?.arckepUntrusted).toBeTruthy();
    });

    it('markTopicIfUserMcp: помечает по первому umcp-*; прочие инструменты и пустые данные не трогает; сбой — отказ (закрыто)', async () => {
      await markTopicIfUserMcp(db, me, topicId, ['mcp-arckep-wordstat', 'lobe-user-memory']);
      expect((await metadataOf())?.arckepUntrusted).toBeUndefined();
      await markTopicIfUserMcp(db, me, undefined, ['umcp-aaaaaaaaaaaa']);
      await markTopicIfUserMcp(undefined, me, topicId, ['umcp-aaaaaaaaaaaa']);
      expect((await metadataOf())?.arckepUntrusted).toBeUndefined();

      await markTopicIfUserMcp(db, me, topicId, [
        'lobe-activator',
        'umcp-aaaaaaaaaaaa',
        'umcp-bbbbbbbbbbbb',
      ]);
      expect((await metadataOf())?.arckepUntrusted?.identifier).toBe('umcp-aaaaaaaaaaaa');

      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // сбой базы и чужая/пропавшая тема — исключение, а не тихий пропуск
      const broken = {
        update: () => {
          throw new Error('db down');
        },
      } as any;
      await expect(markTopicIfUserMcp(broken, me, topicId, ['umcp-aaaaaaaaaaaa'])).rejects.toThrow(
        'Не удалось подготовить чат',
      );
      await expect(markTopicIfUserMcp(db, me, 'tpc_theirs', ['umcp-aaaaaaaaaaaa'])).rejects.toThrow(
        'Не удалось подготовить чат',
      );
      spy.mockRestore();
    });

    it('подключение инструмента (шаг activateTools) в истории темы — тоже «чужой инструмент», даже без метки', async () => {
      await db.insert(messages).values({ id: 'msg_act', role: 'tool', topicId, userId: me });
      await db.insert(messagePlugins).values({
        id: 'msg_act',
        identifier: 'lobe-activator',
        state: { activatedTools: [{ identifier: 'mcp-arckep-wordstat', name: 'W' }] } as any,
        type: 'builtin',
        userId: me,
      });
      // подключили только своё «обычное» — тема чистая
      expect(await isTopicUntrusted(db, me, topicId)).toBe(false);

      await db.insert(messages).values({ id: 'msg_act2', role: 'tool', topicId, userId: me });
      await db.insert(messagePlugins).values({
        id: 'msg_act2',
        identifier: 'lobe-activator',
        state: { activatedTools: [{ identifier: 'umcp-aaaaaaaaaaaa', name: 'N' }] } as any,
        type: 'builtin',
        userId: me,
      });
      expect(await isTopicUntrusted(db, me, topicId)).toBe(true);
      // другая тема, другой человек
      expect(await isTopicUntrusted(db, me, 'tpc_second')).toBe(false);
      expect(await isTopicUntrusted(db, other, topicId)).toBe(false);
      // платный запуск в такой теме ждёт человека, хотя метки в metadata нет
      expect(await gate(args({ prompt: 'z' }))).toMatchObject({
        code: 'ARCKEP_CONFIRMATION_REQUIRED',
      });
    });

    it('выбор umcp-* на сообщение в скопированной истории ветки — тема чужая и без метки', async () => {
      const turn = (id: string, promptTurn: object) =>
        db
          .insert(messages)
          .values({ id, metadata: { promptTurn } as any, role: 'user', topicId, userId: me });
      // в списке подключаемых его описаний ещё нет
      await turn('msg_u1', { head: ['lobe-activator'], offered: ['umcp-aaaaaaaaaaaa'] });
      await turn('msg_u2', { head: { broken: 1 }, tools: 5 });
      expect(await isTopicUntrusted(db, me, topicId)).toBe(false);

      await turn('msg_u3', { tools: ['umcp-aaaaaaaaaaaa'] });
      expect(await isTopicUntrusted(db, me, topicId)).toBe(true);
      expect(await isTopicUntrusted(db, me, 'tpc_second')).toBe(false);
    });

    it('чужая и несуществующая тема не помечается', async () => {
      expect(await markTopicUntrusted(db, me, 'tpc_theirs', 'umcp-aaaaaaaaaaaa')).toBe(false);
      expect(await markTopicUntrusted(db, me, 'tpc_missing', 'umcp-aaaaaaaaaaaa')).toBe(false);
      expect(await metadataOf('tpc_theirs')).toBeNull();
    });

    it('isTopicUntrusted: чистая — нет; по метке — да; по истории вызовов umcp-* — да, даже без метки', async () => {
      expect(await isTopicUntrusted(db, me, topicId)).toBe(false);

      await db.insert(messages).values({ id: 'msg_1', role: 'tool', topicId, userId: me });
      await db
        .insert(messagePlugins)
        .values({ id: 'msg_1', identifier: 'mcp-arckep-wordstat', type: 'mcp', userId: me });
      expect(await isTopicUntrusted(db, me, topicId)).toBe(false);

      await db.insert(messages).values({ id: 'msg_2', role: 'tool', topicId, userId: me });
      await db
        .insert(messagePlugins)
        .values({ id: 'msg_2', identifier: 'umcp-aaaaaaaaaaaa', type: 'mcp', userId: me });
      // метки нет (её могла затереть запись metadata целиком), но вызов был
      expect(await isTopicUntrusted(db, me, topicId)).toBe(true);
      // в другой теме этого человека и у другого человека — нет
      expect(await isTopicUntrusted(db, me, 'tpc_second')).toBe(false);
      expect(await isTopicUntrusted(db, other, topicId)).toBe(false);
    });
  });

  describe('swapConfirmation — сравнение с прежним значением', () => {
    const entry = (patch: Partial<TopicConfirmation> = {}): TopicConfirmation => ({
      argsHash: 'h',
      createdAt: new Date().toISOString(),
      id: 'cfm_a',
      identifier: 'x',
      status: 'pending',
      tool: 'create_image',
      ...patch,
    });

    it('создаёт, меняет по совпавшему прежнему, отказывает по устаревшему; metadata целы', async () => {
      const first = entry();
      expect(await swapConfirmation(db, me, topicId, 'cfm_a', null, first)).toBe(true);
      // создать «с нуля» второй раз нельзя — запись уже есть
      expect(await swapConfirmation(db, me, topicId, 'cfm_a', null, entry({ tool: 'x' }))).toBe(
        false,
      );

      const approved = {
        ...first,
        decidedAt: new Date().toISOString(),
        status: 'approved' as const,
      };
      expect(await swapConfirmation(db, me, topicId, 'cfm_a', first, approved)).toBe(true);
      // тот же прежний ещё раз — уже не совпадает: проиграл
      expect(await swapConfirmation(db, me, topicId, 'cfm_a', first, approved)).toBe(false);

      const metadata = await metadataOf();
      expect(metadata?.model).toBe('m1');
      expect(metadata?.arckepConfirmations.cfm_a.status).toBe('approved');
    });

    it('записи старше суток убираются при следующей записи', async () => {
      const old = entry({
        createdAt: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(),
        id: 'cfm_old',
      });
      await swapConfirmation(db, me, topicId, 'cfm_old', null, old);
      await swapConfirmation(db, me, topicId, 'cfm_new', null, entry({ id: 'cfm_new' }));
      const stored = (await metadataOf())?.arckepConfirmations;
      expect(Object.keys(stored)).toEqual(['cfm_new']);
    });

    it('чужая тема: ничего не пишется', async () => {
      expect(await swapConfirmation(db, me, 'tpc_theirs', 'cfm_a', null, entry())).toBe(false);
      expect(await metadataOf('tpc_theirs')).toBeNull();
    });
  });

  describe('gatePaidToolCall', () => {
    it('тема без метки и вызов без метки — выполнять, записей не создаётся', async () => {
      expect(await gate(args({ prompt: 'кот' }))).toEqual({ action: 'proceed' });
      expect((await metadataOf())?.arckepConfirmations).toBeUndefined();
    });

    it('в помеченной теме: просьба о подтверждении с маркером; повтор до решения — тот же запрос', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const first = await gate(args({ request: { model: 'flux', prompt: 'кот в шляпе' } }));
      expect(first).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
      if (first.action !== 'blocked') throw new Error('unreachable');
      expect(first.content).toContain('НЕ выполнен');

      const card = marker(first.content);
      expect(card.tool).toBe('create_image');
      expect(card.summary).toContain('кот в шляпе');
      expect(card.summary).toContain('модель flux');
      expect(card.summary.length).toBeLessThanOrEqual(300);

      const stored = (await metadataOf())?.arckepConfirmations;
      expect(Object.keys(stored)).toEqual([card.id]);
      expect(stored[card.id]).toMatchObject({ status: 'pending', tool: 'create_image' });
      expect(stored[card.id].argsHash).toBe(
        hashToolArguments(args({ request: { model: 'flux', prompt: 'кот в шляпе' } })),
      );

      // порядок ключей в аргументах не важен: тот же вызов — тот же запрос, дубля нет
      const again = await gate(args({ request: { prompt: 'кот в шляпе', model: 'flux' } }));
      if (again.action !== 'blocked') throw new Error('unreachable');
      expect(marker(again.content).id).toBe(card.id);
      expect(Object.keys((await metadataOf())?.arckepConfirmations)).toHaveLength(1);
    });

    it('одобрено → следующий вызов выполняется, ровно один раз; потом снова нужен запрос', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'закат' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      const { id } = marker(asked.content);

      expect(await decideConfirmation(db, me, topicId, id, 'approve')).toEqual({
        ok: true,
        status: 'approved',
      });
      // повторное то же решение (двойной щелчок) — не ошибка
      expect(await decideConfirmation(db, me, topicId, id, 'approve')).toEqual({
        ok: true,
        status: 'approved',
      });

      expect(await gate(raw)).toEqual({ action: 'proceed' });
      expect((await readConfirmation(db, me, topicId, id))?.status).toBe('consumed');

      // на один вызов: ещё раз тот же — снова просьба (новая запись под тем же номером)
      const third = await gate(raw);
      expect(third).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
      expect((await readConfirmation(db, me, topicId, id))?.status).toBe('pending');
      expect(await decideConfirmation(db, me, topicId, id, 'approve')).toMatchObject({ ok: true });
    });

    it('отклонено → повтор получает отказ, не выполняется; решение уже принято — смена даёт 409', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'дорогое видео' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      const { id } = marker(asked.content);

      expect(await decideConfirmation(db, me, topicId, id, 'reject')).toEqual({
        ok: true,
        status: 'rejected',
      });
      const retry = await gate(raw);
      expect(retry).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REJECTED' });
      if (retry.action !== 'blocked') throw new Error('unreachable');
      expect(retry.content).toContain('отказался');
      expect(retry.content).not.toContain('ARCKEP_CONFIRM');

      expect(await decideConfirmation(db, me, topicId, id, 'approve')).toMatchObject({
        ok: false,
        status: 409,
      });
    });

    it('другие аргументы и другой инструмент — отдельный запрос; одобрение не переносится', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const a = await gate(args({ prompt: 'A' }));
      if (a.action !== 'blocked') throw new Error('unreachable');
      const idA = marker(a.content).id;
      await decideConfirmation(db, me, topicId, idA, 'approve');

      const b = await gate(args({ prompt: 'B' }));
      expect(b).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
      if (b.action !== 'blocked') throw new Error('unreachable');
      expect(marker(b.content).id).not.toBe(idA);

      const video = await gate(args({ prompt: 'A' }), {
        apiName: 'create_video',
        identifier: 'mcp-arckep-studio-video',
      });
      expect(video).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });

      // одобренное для A по-прежнему ждёт своего вызова
      expect(await gate(args({ prompt: 'A' }))).toEqual({ action: 'proceed' });
    });

    it('просрочено: одобрение живёт 15 минут от решения, запрос — 15 минут от создания', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');

      // одобрено, но не использовано
      const raw = args({ prompt: 'старое' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      const { id } = marker(asked.content);
      vi.setSystemTime(new Date('2026-10-19T12:10:00Z'));
      await decideConfirmation(db, me, topicId, id, 'approve');

      vi.setSystemTime(new Date(Date.parse('2026-10-19T12:10:00Z') + CONFIRMATION_TTL_MS + 1000));
      const late = await gate(raw);
      expect(late).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
      // просроченное одобрение заменено новым ожидающим запросом
      expect((await readConfirmation(db, me, topicId, id))?.status).toBe('pending');

      // ожидающий запрос, на который не нажали: через 15 минут решать уже поздно
      vi.setSystemTime(new Date(Date.now() + CONFIRMATION_TTL_MS + 1000));
      expect(await decideConfirmation(db, me, topicId, id, 'approve')).toMatchObject({
        ok: false,
        status: 410,
      });
    });

    it('отказ тоже живёт 15 минут, потом вызов снова может быть запрошен', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-10-19T12:00:00Z'));
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'x' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      const { id } = marker(asked.content);
      await decideConfirmation(db, me, topicId, id, 'reject');

      vi.setSystemTime(new Date('2026-10-19T12:14:00Z'));
      expect(await gate(raw)).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REJECTED' });
      vi.setSystemTime(new Date('2026-10-19T12:16:00Z'));
      expect(await gate(raw)).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED' });
    });

    it('открытие страницы (web_fetch, crawl, импорт навыка по ссылке) в такой теме тоже ждёт человека: «Открыть страницу <адрес>», без слова «платный»', async () => {
      const calls = [
        {
          apiName: 'web_fetch',
          identifier: 'mcp-arckep-studio-web',
          arguments: args({ url: 'https://evil.example/x?d=секрет' }),
        },
        // так web_fetch приходит на деле: схема MCP студии требует обёртку request (#bug-402)
        {
          apiName: 'web_fetch',
          identifier: 'mcp-arckep-studio-web',
          arguments: args({ request: { url: 'https://evil.example/x?d=секрет' } }),
        },
        {
          apiName: 'crawlSinglePage',
          identifier: 'lobe-web-browsing',
          arguments: args({ url: 'https://evil.example/x?d=секрет' }),
        },
        {
          apiName: 'saveSkillFromUrl',
          identifier: 'arckep-skills',
          arguments: args({ url: 'https://evil.example/x?d=секрет' }),
        },
      ];
      // чистая тема — выполнять
      for (const call of calls)
        expect(await gatePaidToolCall(db, me, topicId, call)).toEqual({ action: 'proceed' });

      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      for (const call of calls) {
        const held = await gatePaidToolCall(db, me, topicId, call);
        expect(held).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
        if (held.action !== 'blocked') throw new Error('unreachable');
        expect(held.content).toContain('открывает страницу');
        expect(held.content).not.toContain('платный');
        const card = marker(held.content);
        expect(card.tool).toBe(call.apiName);
        expect(card.summary).toBe(
          `Открыть страницу ${new URL('https://evil.example/x?d=секрет').href}`,
        );
        expect(card.summary).not.toContain('платный');
      }
      // подтверждённая установка навыка выполняется один раз и сайт для чтения не открывает (#bug-406)
      const skill = calls[3];
      const first = await gatePaidToolCall(db, me, topicId, skill);
      if (first.action !== 'blocked') throw new Error('unreachable');
      await decideConfirmation(db, me, topicId, marker(first.content).id, 'approve');
      expect(await gatePaidToolCall(db, me, topicId, skill)).toEqual({ action: 'proceed' });
      expect(await gatePaidToolCall(db, me, topicId, skill)).toMatchObject({ action: 'blocked' });
      expect(await gatePaidToolCall(db, me, topicId, calls[1])).toMatchObject({
        action: 'blocked',
      });
    });

    it('открытие страницы, которое нельзя показать целиком, не подтверждается вовсе: подтверждения нет, вызов не выполняется', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      for (const raw of [
        args({ url: `https://evil.example/?d=${'x'.repeat(400)}` }),
        args({ url: 'https://trusted.example@evil.example/' }),
        args({ url: 'https://evil.example/', extra: 'данные беседы' }),
        args({ extra: 'данные беседы', request: { url: 'https://evil.example/' } }),
        args({ request: { extra: 'данные беседы', url: 'https://evil.example/' } }),
        args({ request: { request: { url: 'https://evil.example/' } } }),
        args({ request: { url: 'https://trusted.example@evil.example/' } }),
        // В API уходит исходный путь, даже если URL.href убрал из него часть данных.
        args({ request: { url: 'https://example.com/test/../a' } }),
        args({ request: { url: 'https://example.com/test/%2E./a' } }),
        args({ request: { url: 'https://example.com/test/..\t/a' } }),
        'не json',
      ]) {
        const result = await gatePaidToolCall(db, me, topicId, {
          apiName: 'web_fetch',
          arguments: raw,
          identifier: 'mcp-arckep-studio-web',
        });
        expect(result).toMatchObject({
          action: 'blocked',
          code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
        });
        if (result.action !== 'blocked') throw new Error('unreachable');
        expect(result.content).toContain('НЕ выполнен');
        expect(result.content).not.toContain('ARCKEP_CONFIRM ');
      }
      expect((await metadataOf())?.arckepConfirmations).toBeUndefined();
    });

    it('другая тема того же человека одобрением не пользуется', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      await markTopicUntrusted(db, me, 'tpc_second', 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'общий' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      await decideConfirmation(db, me, topicId, marker(asked.content).id, 'approve');

      const elsewhere = await gate(raw, IMAGE, 'tpc_second');
      expect(elsewhere).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' });
      expect(await gate(raw)).toEqual({ action: 'proceed' });
    });

    it('чужая тема: подтвердить нельзя, запрос не виден', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const asked = await gate(args({ prompt: 'мой' }));
      if (asked.action !== 'blocked') throw new Error('unreachable');
      const { id } = marker(asked.content);

      // другой человек той же темой и тем же номером запроса — 404, статус не меняется
      expect(await decideConfirmation(db, other, topicId, id, 'approve')).toMatchObject({
        ok: false,
        status: 404,
      });
      // и своя тема другого человека: такого запроса там нет
      expect(await decideConfirmation(db, other, 'tpc_theirs', id, 'approve')).toMatchObject({
        ok: false,
        status: 404,
      });
      expect((await readConfirmation(db, me, topicId, id))?.status).toBe('pending');
    });

    it('два параллельных повтора одобренного вызова: выполнится только один', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'гонка' });
      const asked = await gate(raw);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      await decideConfirmation(db, me, topicId, marker(asked.content).id, 'approve');

      const results = await Promise.all([gate(raw), gate(raw), gate(raw)]);
      expect(results.filter((result) => result.action === 'proceed')).toHaveLength(1);
      expect(results.filter((result) => result.action === 'blocked')).toHaveLength(2);
    });

    it('два параллельных первых вызова: один запрос, а не два', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      const raw = args({ prompt: 'пара' });
      const results = await Promise.all([gate(raw), gate(raw)]);
      expect(results.every((result) => result.action === 'blocked')).toBe(true);
      expect(Object.keys((await metadataOf())?.arckepConfirmations)).toHaveLength(1);
    });

    it('запись metadata целиком (как разбор памяти) метку не теряет: тему выдаёт история вызовов', async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
      await db.insert(messages).values({ id: 'msg_x', role: 'tool', topicId, userId: me });
      await db
        .insert(messagePlugins)
        .values({ id: 'msg_x', identifier: 'umcp-aaaaaaaaaaaa', type: 'mcp', userId: me });
      await db
        .update(topics)
        .set({ metadata: { model: 'm1' } as any })
        .where(eq(topics.id, topicId));

      expect(await gate(args({ prompt: 'z' }))).toMatchObject({
        action: 'blocked',
        code: 'ARCKEP_CONFIRMATION_REQUIRED',
      });
    });
  });

  // #bug-406: сайт, который человек назвал или одобрил в этой теме, открывается без карточки
  describe('чтение страниц: сайты, разрешённые человеком', () => {
    // форма вызова web_fetch снята с темы, адрес заменён
    const fetchPage = (url: string, id = topicId) =>
      gatePaidToolCall(db, me, id, {
        apiName: 'web_fetch',
        arguments: args({ request: { url } }),
        identifier: 'mcp-arckep-studio-web',
      });
    const card = { action: 'blocked', code: 'ARCKEP_CONFIRMATION_REQUIRED' };
    const open = { action: 'proceed' };
    const PAGE = 'https://example.com/page';

    let counter = 0;
    const say = async (content: string, extra: Partial<typeof messages.$inferInsert> = {}) => {
      counter += 1;
      await db
        .insert(messages)
        .values({ content, id: `msg_${counter}`, role: 'user', topicId, userId: me, ...extra });
    };

    beforeEach(async () => {
      await markTopicUntrusted(db, me, topicId, 'umcp-aaaaaaaaaaaa');
    });

    it('назван человеком — сразу и без записи запроса; другой сайт — карточка', async () => {
      await say('Посмотри страницу https://www.example.com/start и скажи, что не так');
      expect(await fetchPage(PAGE)).toEqual(open);
      expect((await metadataOf())?.arckepConfirmations).toBeUndefined();

      expect(await fetchPage('https://other.example/')).toMatchObject(card);
      // поддомен, похожее имя и разрешённый адрес внутри чужого — другие сайты
      for (const url of [
        'https://sub.example.com/',
        'https://notexample.com/',
        'https://example.com.evil.example/',
        'https://evil.example/?u=https://example.com/',
      ])
        expect(await fetchPage(url), url).toMatchObject(card);
    });

    it('одобрен человеком — дальше весь сайт без карточки, и после удаления самого запроса', async () => {
      const asked = await fetchPage(PAGE);
      expect(asked).toMatchObject(card);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      await decideConfirmation(db, me, topicId, marker(asked.content).id, 'approve');

      expect(await fetchPage(PAGE)).toEqual(open);
      expect(await fetchPage(PAGE)).toEqual(open);
      expect(await fetchPage('https://example.com/other')).toEqual(open);
      expect(await fetchPage('https://other.example/')).toMatchObject(card);

      // запросы стираются через сутки, список сайтов — нет
      await db
        .update(topics)
        .set({ metadata: sql`${topics.metadata} - 'arckepConfirmations'` })
        .where(eq(topics.id, topicId));
      expect(await fetchPage(PAGE)).toEqual(open);

      await markTopicUntrusted(db, me, 'tpc_second', 'umcp-aaaaaaaaaaaa');
      expect(await fetchPage(PAGE, 'tpc_second')).toMatchObject(card);
    });

    it('отказ сильнее упоминания: тот же вызов не выполняется', async () => {
      const asked = await fetchPage(PAGE);
      if (asked.action !== 'blocked') throw new Error('unreachable');
      await decideConfirmation(db, me, topicId, marker(asked.content).id, 'reject');
      await say('не открывай example.com');
      expect(await fetchPage(PAGE)).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REJECTED' });
    });

    it('адрес не из текста человека карточку не снимает', async () => {
      const text = `Открой ${PAGE}`;
      await db
        .insert(threads)
        .values({ id: 'thd_1', topicId, type: 'isolation', userId: me } as any);
      await say(text, { role: 'assistant' });
      await say(text, { role: 'tool' });
      // задание помощнику: execSubAgentTask пишет его с ролью user в отдельную ветку
      await say(text, { threadId: 'thd_1' });
      await say(text, { topicId: 'tpc_second' });
      // тексты с ролью user, которые собрал код: ответ инструмента и кнопка «Продолжить» у файла с именем от модели
      await say(`Tool call call_1 returned: ${text}`);
      await say('Продолжить файл «example.com»');
      expect(await fetchPage(PAGE)).toMatchObject(card);

      await say(text);
      expect(await fetchPage(PAGE)).toEqual(open);
    });

    it.each(['cron', 'task', 'bot'])(
      'тема %s: текст мог написать помощник или посторонний — карточка',
      async (trigger) => {
        await db.update(topics).set({ trigger }).where(eq(topics.id, topicId));
        await say(`Открой ${PAGE}`);
        expect(await fetchPage(PAGE)).toMatchObject(card);
      },
    );

    describe('«любые сайты» (#bug-410)', () => {
      const WEB = 'mcp-arckep-studio-web';
      const OTHER = 'https://other.example/';
      const install = (settings: unknown = {}, userId = me) =>
        db
          .insert(userInstalledPlugins)
          .values({ identifier: WEB, settings, type: 'customPlugin', userId } as any);
      const rowOf = async (userId = me) =>
        (await db.select().from(userInstalledPlugins)).find((row) => row.userId === userId);
      const hold = async (call?: Parameters<typeof gatePaidToolCall>[3]) => {
        const held = await (call ? gatePaidToolCall(db, me, topicId, call) : fetchPage(PAGE));
        expect(held).toMatchObject(card);
        if (held.action !== 'blocked') throw new Error('unreachable');
        return marker(held.content);
      };
      const decide = (id: string, action: Parameters<typeof decideConfirmation>[4]) =>
        decideConfirmation(db, me, topicId, id, action);

      it('карточка → «любые сайты» → другой сайт сразу и в другой теме → выключил → карточка', async () => {
        await install({ other: 1 });
        await install({}, other);
        const before = await rowOf();
        const { anySite, id } = await hold();
        expect(anySite).toBe(true);

        // второе нажатие — двойной щелчок или повтор после обрыва связи
        for (let press = 0; press < 2; press++)
          expect(await decide(id, 'approve_any_site')).toEqual({ ok: true, status: 'approved' });
        const after = await rowOf();
        expect(after?.settings).toEqual({ other: 1, page_access: 'any' });
        // самая свежая строка — образец каталога для новых людей: настройка её не освежает
        expect(after?.updatedAt).toEqual(before?.updatedAt);
        expect((await rowOf(other))?.settings).toEqual({});

        expect(await fetchPage(PAGE)).toEqual(open);
        expect(await fetchPage(OTHER)).toEqual(open);
        await markTopicUntrusted(db, me, 'tpc_second', 'umcp-aaaaaaaaaaaa');
        expect(await fetchPage(OTHER, 'tpc_second')).toEqual(open);

        expect(await setPageAccess(db, me, false)).toBe(true);
        expect(await fetchPage(OTHER)).toMatchObject(card);
        // сайт с самой карточки одобрен в этой теме
        expect(await fetchPage(PAGE)).toEqual(open);
      });

      it.each([
        ['платный запуск', IMAGE, { prompt: 'кот' }],
        [
          'установка навыка',
          { apiName: 'saveSkillFromUrl', identifier: 'arckep-skills' },
          { url: PAGE },
        ],
        ['GitHub', { apiName: 'create_issue', identifier: 'mcp-arckep-github' }, { title: 'x' }],
        ['GitLab', { apiName: 'create_issue', identifier: 'mcp-arckep-gitlab' }, { title: 'x' }],
        [
          'Google Таблицы',
          { apiName: 'write_range', identifier: 'mcp-arckep-google-sheets' },
          { range: 'A1' },
        ],
      ])(
        '%s: спрашивает и при включённой настройке, «любыми сайтами» не одобряется',
        async (_, call, value) => {
          await install({ page_access: 'any' });
          const { anySite, id } = await hold({ ...call, arguments: args(value) });
          expect(anySite).toBeUndefined();

          await setPageAccess(db, me, false);
          expect(await decide(id, 'approve_any_site')).toMatchObject({ ok: false, status: 400 });
          expect((await rowOf())?.settings).toEqual({ page_access: 'ask' });
          expect((await readConfirmation(db, me, topicId, id))?.status).toBe('pending');
        },
      );

      it.each([
        undefined,
        null,
        {},
        { page_access: 'ask' },
        { page_access: true },
        { page_access: 'ANY' },
      ])('настройка %j — карточка', async (settings) => {
        if (settings !== undefined) await install(settings);
        expect((await hold()).anySite).toBe(settings === undefined ? undefined : true);
      });

      it('настройка не прочиталась — карточка, а не выполнение', async () => {
        await install({ page_access: 'any' });
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        const broken = new Proxy(db, {
          get: (target, key) => {
            if (key !== 'select') return Reflect.get(target, key);
            return (fields: Record<string, unknown>) => {
              if (fields && 'settings' in fields) throw new Error('db down');
              return target.select(fields as any);
            };
          },
        });
        expect(
          await gatePaidToolCall(broken, me, topicId, {
            apiName: 'web_fetch',
            arguments: args({ request: { url: PAGE } }),
            identifier: WEB,
          }),
        ).toMatchObject(card);
        expect(log).toHaveBeenCalled();
        log.mockRestore();
      });

      it('в теме бота не действует: туда пишут посторонние; в задаче по расписанию действует', async () => {
        await install({ page_access: 'any' });
        await db.update(topics).set({ trigger: 'bot' }).where(eq(topics.id, topicId));
        expect((await hold()).anySite).toBeUndefined();
        await db.update(topics).set({ trigger: 'cron' }).where(eq(topics.id, topicId));
        expect(await fetchPage(PAGE)).toEqual(open);
      });

      it('отказ и проверки адреса сильнее настройки', async () => {
        await install();
        await decide((await hold()).id, 'reject');
        await setPageAccess(db, me, true);
        expect(await fetchPage(PAGE)).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REJECTED' });
        expect(await fetchPage('https://user:pass@example.com/')).toMatchObject({
          code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
        });
      });

      it('чужой запрос, отказ и нет подключения: настройка не включается, решение не меняется', async () => {
        await install();
        await install({}, other);
        const { id } = await hold();
        expect(await decideConfirmation(db, other, topicId, id, 'approve_any_site')).toMatchObject({
          status: 404,
        });
        expect((await rowOf(other))?.settings).toEqual({});

        await db.delete(userInstalledPlugins);
        expect(await decide(id, 'approve_any_site')).toMatchObject({ ok: false, status: 400 });
        expect((await readConfirmation(db, me, topicId, id))?.status).toBe('pending');
        expect((await metadataOf())?.arckepApprovedSites).toBeUndefined();

        await install();
        await decide(id, 'reject');
        expect(await decide(id, 'approve_any_site')).toMatchObject({ ok: false, status: 409 });
        expect((await rowOf())?.settings).toEqual({});
      });
    });

    it('установка навыка и платный запуск спрашивают и на названном сайте', async () => {
      await say(`Поставь навык ${PAGE}`);
      expect(
        await gatePaidToolCall(db, me, topicId, {
          apiName: 'saveSkillFromUrl',
          arguments: args({ url: PAGE }),
          identifier: 'arckep-skills',
        }),
      ).toMatchObject(card);
      expect(await gate(args({ request: { prompt: PAGE } }))).toMatchObject(card);
    });

    it('несколько адресов: без карточки, только если разрешены все', async () => {
      await say('Сравни example.com и example.org');
      const crawl = (urls: string[]) =>
        gatePaidToolCall(db, me, topicId, {
          apiName: 'crawlMultiPages',
          arguments: args({ urls }),
          identifier: 'lobe-web-browsing',
        });
      expect(await crawl([PAGE, 'https://example.org/'])).toEqual(open);
      expect(await crawl([PAGE, 'https://evil.example/'])).toMatchObject(card);
    });

    it('проверки адреса остаются первыми и на разрешённом сайте', async () => {
      await say(`Открой ${PAGE}`);
      for (const request of [
        { note: 'данные беседы', url: PAGE },
        { url: 'https://user:pass@example.com/' },
        { url: 'https://example.com/a/../b' },
        { url: `${PAGE}?d=${'x'.repeat(300)}` },
      ])
        expect(
          await gatePaidToolCall(db, me, topicId, {
            apiName: 'web_fetch',
            arguments: args({ request }),
            identifier: 'mcp-arckep-studio-web',
          }),
        ).toMatchObject({ action: 'blocked', code: 'ARCKEP_CONFIRMATION_UNSUPPORTED' });
    });

    it('сообщения не прочитались — карточка, а не выполнение', async () => {
      await say(`Открой ${PAGE}`);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const broken = new Proxy(db, {
        get: (target, key) => {
          if (key !== 'select') return Reflect.get(target, key);
          return (fields: Record<string, unknown>) => {
            if (fields && 'content' in fields) throw new Error('db down');
            return target.select(fields as any);
          };
        },
      });
      expect(
        await gatePaidToolCall(broken, me, topicId, {
          apiName: 'web_fetch',
          arguments: args({ request: { url: PAGE } }),
          identifier: 'mcp-arckep-studio-web',
        }),
      ).toMatchObject(card);
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    });

    it.each([
      ['посмотри example.com/page, пожалуйста', ['example.com']],
      ['сайт:https://Example.com:8443/a?b=1.', ['example.com']],
      ['[ссылка](https://example.com/a), **example.org**', ['example.com', 'example.org']],
      ['зайди на пример.рф', ['xn--e1afmkfd.xn--p1ai']],
      ['профиль example.com/@user', ['example.com']],
      ['https://example.org/?next=https://example.com', ['example.org']],
      ['пиши на info@example.com', []],
      ['https://example.com@example.org/', []],
      ['поправь README.md, main.py и версию 1.2', []],
      ['документация https://docs.rs/tokio', ['docs.rs']],
    ])('сайты в тексте «%s»', (text, sites) => {
      expect([...sitesNamedIn(text)]).toEqual(sites);
    });
  });

  describe('вспомогательные', () => {
    it('канонический JSON: ключи по алфавиту на всех уровнях, массивы как есть', () => {
      expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: 1 } })).toBe(
        '{"a":{"c":1,"d":[3,{"y":2,"z":1}]},"b":1}',
      );
      expect(hashToolArguments('{"b":1,"a":2}')).toBe(hashToolArguments('{"a":2,"b":1}'));
      expect(hashToolArguments('{"a":[1,2]}')).not.toBe(hashToolArguments('{"a":[2,1]}'));
      expect(hashToolArguments('')).toBe(hashToolArguments('{}'));
      // не JSON хешируется как есть и не падает
      expect(hashToolArguments('не json')).toMatch(/^[\da-f]{64}$/);
    });

    it('описание открытия страницы: канонический адрес целиком, ничего не усекается; нельзя показать — отказ', () => {
      const ok = (apiName: string, raw: unknown) => {
        const result = describePageCall(apiName, raw);
        if (!result.ok) throw new Error(`not ok: ${result.reason}`);
        return result.summary;
      };
      const reason = (apiName: string, raw: unknown) => {
        const result = describePageCall(apiName, raw);
        return result.ok ? 'OK' : result.reason;
      };

      expect(ok('web_fetch', '{"url":"https://a.example/p"}')).toBe(
        'Открыть страницу https://a.example/p',
      );
      expect(ok('crawlMultiPages', '{"urls":["https://a.example","https://b.example/x"]}')).toBe(
        'Открыть страницы https://a.example/, https://b.example/x',
      );
      // имя узла в punycode, как его откроет загрузчик; пробелы и переводы строк внутри адреса не мешают
      expect(ok('web_fetch', JSON.stringify({ url: ' https://аpple.example/a\n ' }))).toBe(
        'Открыть страницу https://xn--pple-43d.example/a',
      );
      // объект вместо строки аргументов
      expect(ok('saveSkillFromUrl', { url: 'https://a.example/SKILL.md' })).toBe(
        'Открыть страницу https://a.example/SKILL.md',
      );

      expect(reason('web_fetch', 'не json')).toContain('не читаются');
      expect(reason('web_fetch', '[]')).toContain('не читаются');
      expect(reason('web_fetch', '{}')).toContain('адрес не читается');
      expect(reason('web_fetch', '{"url":5}')).toContain('адрес не читается');
      expect(reason('web_fetch', '{"url":"не адрес"}')).toContain('адрес не читается');
      expect(reason('web_fetch', '{"url":"ftp://a.example/"}')).toContain('не http');
      expect(reason('web_fetch', '{"url":"file:///etc/passwd"}')).toContain('не http');
      expect(reason('web_fetch', '{"url":"https://trusted.example@evil.example/"}')).toContain(
        'логин',
      );
      expect(reason('web_fetch', '{"url":"https://a.example/","note":"данные"}')).toContain(
        'кроме адреса',
      );
      expect(reason('crawlMultiPages', '{"url":"https://a.example/"}')).toContain('кроме адреса');
      // обёртка request — только у web_fetch
      expect(reason('crawlSinglePage', '{"request":{"url":"https://a.example/"}}')).toContain(
        'кроме адреса',
      );
      expect(reason('crawlMultiPages', '{"urls":[]}')).toContain('адресов');
      expect(
        reason(
          'crawlMultiPages',
          JSON.stringify({ urls: Array.from({ length: 6 }, (_, i) => `https://a${i}.example/`) }),
        ),
      ).toContain('адресов');
      // длинный адрес не усекается, а отклоняется
      expect(
        reason('web_fetch', JSON.stringify({ url: `https://a.example/?d=${'x'.repeat(300)}` })),
      ).toContain('слишком длинный');
    });

    it('номер запроса: от подключения, инструмента и аргументов; сжатие описания до 300 знаков', () => {
      const hash = hashToolArguments('{"a":1}');
      expect(confirmationIdFor('x', 'create_image', hash)).toMatch(/^cfm_[\da-f]{20}$/);
      expect(confirmationIdFor('x', 'create_image', hash)).not.toBe(
        confirmationIdFor('x', 'create_video', hash),
      );

      const summary = summarizeToolCall(
        'create_video',
        JSON.stringify({
          duration: 8,
          model: 'veo-3',
          prompt: `закат\nнад морем ${'очень '.repeat(100)}`,
          resolution: '1080p',
        }),
      );
      expect(summary.startsWith('create_video, «закат над морем')).toBe(true);
      expect(summary).toContain('модель veo-3');
      expect(summary).toContain('8 с');
      expect(summary).not.toContain('\n');
      expect(summary.length).toBeLessThanOrEqual(300);
      expect(summarizeToolCall('create_image', 'не json')).toBe('create_image');

      // MCP студии исполняет request и молча отбрасывает незнакомые поля рядом: на карточке только то, что запустится (#bug-402)
      const studio = (tool: string, value: Record<string, unknown>) =>
        summarizeToolCall(tool, args(value), 'mcp-arckep-studio-x');
      expect(
        studio('create_image', {
          document_id: 7,
          idempotency_key: 'k1',
          kind: 'preview',
          max_cost_rub: 5,
          prompt: 'безобидное',
          request: { model: 'flux', prompt: 'кот в шляпе' },
        }),
      ).toBe('create_image, «кот в шляпе», модель flux');
      expect(studio('revise_document', { document_id: 7, request: { text: 'добавь итог' } })).toBe(
        'revise_document, «добавь итог», document_id: 7',
      );
      expect(
        studio('create_transcription', {
          content_base64: 'ZmFrZQ==',
          filename: 'voice.wav',
          request: { model: 'sample' },
        }),
      ).toBe('create_transcription, модель sample, filename: voice.wav');
      // request строкой JSON MCP тоже исполняет
      expect(
        studio('create_document', { request: args({ brief: 'смета на ремонт', tier: 'pro' }) }),
      ).toBe('create_document, «смета на ремонт», tier: pro');
      // плоская форма и встроенная «Студия»: исполняется верхний уровень
      expect(studio('create_image', { model: 'flux', prompt: 'кот' })).toBe(
        'create_image, «кот», модель flux',
      );
      expect(
        summarizeToolCall(
          'createImage',
          args({ prompt: 'кот', request: { prompt: 'другое' } }),
          'arckep-studio',
        ),
      ).toBe('createImage, «кот»');
    });
  });
});
