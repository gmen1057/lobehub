// @vitest-environment node
import type { LobeChatDatabase } from '@lobechat/database';
import { topics, users } from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createRuntimeExecutors } from '@/server/modules/AgentRuntime/RuntimeExecutors';

import { ToolExecutionService } from '../index';
import {
  ARCKEP_GITHUB_CONNECTOR_ID,
  ARCKEP_GITLAB_CONNECTOR_ID,
  decideConfirmation,
  gatePaidToolCall,
  isArckepAlwaysConfirmWriteTool,
  readConfirmation,
  summarizeRepoWriteCall,
} from '../topicTrust';

/**
 * arckep (03.12.2026): fail-closed подтверждение пишущих инструментов `mcp-arckep-github` и
 * `mcp-arckep-gitlab` через `ARCKEP_CONFIRM`, защита контекстов (`threadId`, `cron`, `bot`,
 * отсутствие темы/БД), блокировка при `Data Guard` (флаг контекста и `topics.metadata`) и
 * приоритет целевых координат + `[CI workflow]` в `summarizeRepoWriteCall`.
 */

const GITHUB_READ_TOOLS = [
  'whoami',
  'ping',
  'list_repos',
  'get_file_or_tree',
  'search_code',
  'list_issues_and_prs',
  'get_issue_or_pr',
  'list_workflow_runs',
] as const;

const GITHUB_WRITE_TOOLS = [
  'create_branch',
  'upsert_file',
  'create_issue',
  'create_pull_request',
  'add_comment',
] as const;

const GITLAB_READ_TOOLS = [
  'whoami',
  'ping',
  'list_projects',
  'get_file_or_tree',
  'search_project',
  'list_issues_and_mrs',
  'get_issue_or_mr',
  'list_pipelines',
] as const;

const GITLAB_WRITE_TOOLS = [
  'create_branch',
  'upsert_file',
  'create_issue',
  'create_merge_request',
  'add_note',
] as const;

const parseConfirmMarker = (content: string) => {
  const line = content.split('\n').find((item) => item.startsWith('ARCKEP_CONFIRM '));
  if (!line) return null;
  return JSON.parse(line.slice('ARCKEP_CONFIRM '.length)) as {
    id: string;
    summary: string;
    tool: string;
  };
};

describe('isArckepAlwaysConfirmWriteTool (fail-closed предикат GitHub/GitLab)', () => {
  it('пропускает только белый список чтения (8 GitHub + 8 GitLab), всё остальное требует подтверждения', () => {
    for (const tool of GITHUB_READ_TOOLS) {
      expect(isArckepAlwaysConfirmWriteTool(ARCKEP_GITHUB_CONNECTOR_ID, tool), tool).toBe(false);
    }
    for (const tool of GITLAB_READ_TOOLS) {
      expect(isArckepAlwaysConfirmWriteTool(ARCKEP_GITLAB_CONNECTOR_ID, tool), tool).toBe(false);
    }

    for (const tool of GITHUB_WRITE_TOOLS) {
      expect(isArckepAlwaysConfirmWriteTool(ARCKEP_GITHUB_CONNECTOR_ID, tool), tool).toBe(true);
    }
    for (const tool of GITLAB_WRITE_TOOLS) {
      expect(isArckepAlwaysConfirmWriteTool(ARCKEP_GITLAB_CONNECTOR_ID, tool), tool).toBe(true);
    }

    // Неизвестные, пустые, регистровые и перекрёстные имена — строго fail-closed (true)
    for (const badName of [
      undefined,
      '',
      '   ',
      'delete_repo',
      'WHOAMI',
      ' whoami ',
      'list_projects', // GitLab read tool on GitHub
      'list_pipelines',
    ]) {
      expect(
        isArckepAlwaysConfirmWriteTool(ARCKEP_GITHUB_CONNECTOR_ID, badName),
        `github:${String(badName)}`,
      ).toBe(true);
    }
    for (const badName of [
      undefined,
      '',
      'delete_project',
      'PING',
      'list_repos', // GitHub read tool on GitLab
      'list_workflow_runs',
    ]) {
      expect(
        isArckepAlwaysConfirmWriteTool(ARCKEP_GITLAB_CONNECTOR_ID, badName),
        `gitlab:${String(badName)}`,
      ).toBe(true);
    }

    // Посторонние коннекторы не затрагиваются
    expect(isArckepAlwaysConfirmWriteTool('mcp-arckep-figma', 'whoami')).toBe(false);
    expect(isArckepAlwaysConfirmWriteTool('mcp-arckep-studio-images', 'create_image')).toBe(false);
    expect(isArckepAlwaysConfirmWriteTool(undefined, 'create_issue')).toBe(false);
  });
});

describe('summarizeRepoWriteCall (приоритет адреса записи и [CI workflow])', () => {
  it('ставит repo, branch и path [CI workflow] в самое начало и не даёт длинному content/message вытеснить их', () => {
    const summary = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      branch: 'main',
      content: `name: deploy\n${'run: echo secret\n'.repeat(200)}`,
      message: `chore: update pipeline ${'очень длинное описание '.repeat(30)}`,
      path: '.github/workflows/deploy.yml',
      repo: 'acme/platform',
    });

    expect(summary.length).toBeLessThanOrEqual(560);
    expect(summary).not.toContain('\n');
    expect(
      summary.startsWith(
        'acme/platform, ветка main, файл .github/workflows/deploy.yml [CI workflow]',
      ),
    ).toBe(true);
    // Человек видит размер и начало содержимого, а не подтверждает файл вслепую
    expect(summary).toContain(
      'содержимое (строк: 201, знаков: 3413): «name: deploy run: echo secret',
    );
  });

  it('показывает текст комментария/описания и содержимое файла: короткое — целиком, длинное — с полным размером', () => {
    const shortFile = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      branch: 'main',
      content: 'export const token = process.env.X;\n',
      message: 'fix typo',
      path: 'src/auth.ts',
      repo: 'acme/app',
    });
    expect(shortFile).toBe(
      'acme/app, ветка main, файл src/auth.ts, коммит «fix typo», содержимое (строк: 1, знаков: 36): «export const token = process.env.X;»',
    );

    const longComment = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'add_comment', {
      body: `Спасибо, посмотрю. ${'секрет '.repeat(100)}`,
      number: 7,
      repo: 'acme/app',
    });
    expect(
      longComment.startsWith('acme/app, #7, (всего знаков: 719) «Спасибо, посмотрю. секрет'),
    ).toBe(true);
    expect(longComment.endsWith('…»')).toBe(true);

    const emptyFile = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'upsert_file', {
      branch: 'main',
      content: '',
      path: '.keep',
      project: 'corp/api',
    });
    expect(emptyFile).toBe('corp/api, ветка main, файл .keep, пустой файл');
  });

  it('подсвечивает [CI workflow] для .gitlab-ci.yml (включая ведущие слеши/подпапки) и не метит обычные файлы', () => {
    const gitlabCi = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'upsert_file', {
      branch: 'release/1.0',
      commit_message: 'ci update',
      content: 'stages: [deploy]',
      path: './.gitlab-ci.yml',
      project: 'team/backend',
    });
    expect(gitlabCi).toContain(
      'team/backend, ветка release/1.0, файл ./.gitlab-ci.yml [CI workflow]',
    );

    const nestedCi = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'upsert_file', {
      branch: 'main',
      commit_message: 'ci',
      content: 'x',
      path: 'services/api/.gitlab-ci.yml',
      project: 'team/mono',
    });
    expect(nestedCi).toContain('[CI workflow]');

    const normalFile = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      branch: 'feat/docs',
      content: '# Hi',
      message: 'docs',
      path: 'README.md',
      repo: 'acme/platform',
    });
    expect(normalFile).toContain('acme/platform, ветка feat/docs, файл README.md');
    expect(normalFile).not.toContain('[CI workflow]');
  });

  it('форматирует PR (head -> base), MR (source_branch -> target_branch), ветки и комментарии (#number / MR !iid)', () => {
    const pr = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'create_pull_request', {
      base: 'main',
      body: 'Подробное описание '.repeat(40),
      draft: true,
      head: 'feat/github-mcp',
      repo: 'acme/studio',
      title: 'Подключить GitHub',
    });
    expect(
      pr.startsWith('acme/studio, feat/github-mcp -> main, «Подключить GitHub», черновик'),
    ).toBe(true);
    expect(pr).toContain('(всего знаков: 760) «Подробное описание');
    expect(pr.length).toBeLessThanOrEqual(560);

    const mr = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'create_merge_request', {
      description: 'Описание MR '.repeat(40),
      project: 'corp/api',
      source_branch: 'fix/auth',
      target_branch: 'develop',
      title: 'Починить вход',
    });
    expect(mr.startsWith('corp/api, fix/auth -> develop, «Починить вход»')).toBe(true);
    expect(mr.length).toBeLessThanOrEqual(560);

    const branch = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'create_branch', {
      branch: 'hotfix/1',
      project: 'corp/api',
      ref: 'main',
    });
    expect(branch).toBe('corp/api, ветка hotfix/1 (от main)');

    const note = summarizeRepoWriteCall(ARCKEP_GITLAB_CONNECTOR_ID, 'add_note', {
      body: 'Готово к выкладке',
      iid: 42,
      kind: 'mr',
      project: 'corp/api',
    });
    expect(note).toBe('corp/api, MR !42, «Готово к выкладке»');

    const comment = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'add_comment', {
      body: 'Проверено',
      number: 108,
      repo: 'acme/studio',
    });
    expect(comment).toBe('acme/studio, #108, «Проверено»');
  });

  it('при экстремально длинных repo/branch/path всё равно сохраняет [CI workflow] внутри лимита 560 знаков', () => {
    const summary = summarizeRepoWriteCall(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      branch: 'b'.repeat(150),
      content: 'c'.repeat(5000),
      message: 'm'.repeat(300),
      path: `${'a'.repeat(120)}/.github/workflows/prod.yml`,
      repo: 'r'.repeat(150),
    });
    expect(summary.length).toBeLessThanOrEqual(560);
    expect(summary).toContain('[CI workflow]');
  });
});

describe('executeTool + gatePaidToolCall: GitHub/GitLab fail-closed confirm (PGlite)', () => {
  let db: LobeChatDatabase;
  let service: ToolExecutionService;
  let builtinExecute: ReturnType<typeof vi.fn>;
  let callTool: ReturnType<typeof vi.fn>;
  let me: string;
  let other: string;
  let topicId: string;

  const manifests = () => ({
    [ARCKEP_GITHUB_CONNECTOR_ID]: {
      api: [...GITHUB_READ_TOOLS, ...GITHUB_WRITE_TOOLS].map((name) => ({
        description: '',
        name,
        parameters: { type: 'object' },
      })),
      identifier: ARCKEP_GITHUB_CONNECTOR_ID,
      mcpParams: { type: 'http', url: 'http://127.0.0.1:8410/mcp/github' },
      meta: { title: 'GitHub' },
      type: 'mcp',
    },
    [ARCKEP_GITLAB_CONNECTOR_ID]: {
      api: [...GITLAB_READ_TOOLS, ...GITLAB_WRITE_TOOLS].map((name) => ({
        description: '',
        name,
        parameters: { type: 'object' },
      })),
      identifier: ARCKEP_GITLAB_CONNECTOR_ID,
      mcpParams: { type: 'http', url: 'http://127.0.0.1:8410/mcp/gitlab' },
      meta: { title: 'GitLab' },
      type: 'mcp',
    },
    'mcp-arckep-studio-images': {
      api: [{ description: '', name: 'create_image', parameters: { type: 'object' } }],
      identifier: 'mcp-arckep-studio-images',
      mcpParams: { type: 'http', url: 'http://127.0.0.1:8422/mcp' },
      meta: { title: 'Картинки' },
      type: 'mcp',
    },
  });

  const ctx = (extra: Record<string, unknown> = {}) =>
    ({
      serverDB: db,
      toolManifestMap: manifests(),
      topicId,
      userId: me,
      ...extra,
    }) as any;

  const exec = (
    identifier: string,
    apiName: string,
    args: Record<string, unknown> | string = {},
    extraCtx: Record<string, unknown> = {},
  ) =>
    service.executeTool(
      {
        apiName,
        arguments: typeof args === 'string' ? args : JSON.stringify(args),
        id: 'tc_1',
        identifier,
        type: 'mcp',
      } as any,
      ctx(extraCtx),
    );

  const topicMetadata = async (id = topicId) =>
    (await db.select({ metadata: topics.metadata }).from(topics).where(eq(topics.id, id)))[0]
      ?.metadata as Record<string, any> | null;

  beforeEach(async () => {
    process.env.ARCKEP_INTERNAL_TOKEN = 'internal-secret';
    db = await getTestDB();
    await db.delete(users);
    me = `me-${Date.now()}`;
    other = `other-${Date.now()}`;
    topicId = `tpc_${Date.now()}`;
    await db.insert(users).values([{ id: me }, { id: other }]);
    await db.insert(topics).values([
      { id: topicId, title: 'репозитории', userId: me },
      { id: 'tpc_theirs', title: 'чужой чат', userId: other },
    ]);
    builtinExecute = vi.fn().mockResolvedValue({ content: 'готово', success: true });
    callTool = vi.fn().mockResolvedValue({ content: 'ok', state: { content: [] }, success: true });
    service = new ToolExecutionService({
      builtinToolsExecutor: { execute: builtinExecute } as any,
      mcpService: { callTool } as any,
    });
  });

  it('read-only инструменты GitHub и GitLab проходят сразу и НЕ помечают тему arckepUntrusted', async () => {
    for (const apiName of GITHUB_READ_TOOLS) {
      const res = await exec(ARCKEP_GITHUB_CONNECTOR_ID, apiName, { repo: 'acme/app' });
      expect(res.success, `github:${apiName}`).toBe(true);
    }
    for (const apiName of GITLAB_READ_TOOLS) {
      const res = await exec(ARCKEP_GITLAB_CONNECTOR_ID, apiName, { project: 'team/app' });
      expect(res.success, `gitlab:${apiName}`).toBe(true);
    }
    expect(callTool).toHaveBeenCalledTimes(GITHUB_READ_TOOLS.length + GITLAB_READ_TOOLS.length);
    expect((await topicMetadata())?.arckepUntrusted).toBeUndefined();

    // Платный инструмент студии после чтения GitHub/GitLab по-прежнему идёт без подтверждения
    const img = await service.executeTool(
      {
        apiName: 'createImage',
        arguments: JSON.stringify({ prompt: 'кот' }),
        id: 'tc_img',
        identifier: 'arckep-studio',
        type: 'builtin',
      } as any,
      ctx(),
    );
    expect(img.success).toBe(true);
    expect(builtinExecute).toHaveBeenCalledTimes(1);
  });

  it('все 5 write-инструментов GitHub, все 5 GitLab и неизвестный/пустой apiName требуют ARCKEP_CONFIRM с префиксом identifier/apiName', async () => {
    for (const apiName of [...GITHUB_WRITE_TOOLS, 'future_write_tool', '']) {
      const held = await exec(ARCKEP_GITHUB_CONNECTOR_ID, apiName, {
        branch: 'main',
        repo: 'acme/app',
        title: 'Task',
      });
      expect(held.success, `github:${apiName}`).toBe(false);
      expect(held.error).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED', kind: 'stop' });
      expect(held.content).toContain('GitHub');
      expect(held.content).toContain('Подтверждаю запуск');
      expect(held.content).not.toContain('платный запуск');

      const card = parseConfirmMarker(held.content);
      expect(card, `github:${apiName}`).not.toBeNull();
      expect(card!.tool).toBe(`${ARCKEP_GITHUB_CONNECTOR_ID}/${apiName}`);
      expect(card!.summary).toContain('acme/app');
    }

    for (const apiName of [...GITLAB_WRITE_TOOLS, 'delete_branch']) {
      const held = await exec(ARCKEP_GITLAB_CONNECTOR_ID, apiName, {
        branch: 'main',
        project: 'team/app',
        title: 'Task',
      });
      expect(held.success, `gitlab:${apiName}`).toBe(false);
      expect(held.error).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED', kind: 'stop' });
      expect(held.content).toContain('GitLab');
      expect(held.content).not.toContain('платный запуск');

      const card = parseConfirmMarker(held.content);
      expect(card, `gitlab:${apiName}`).not.toBeNull();
      expect(card!.tool).toBe(`${ARCKEP_GITLAB_CONNECTOR_ID}/${apiName}`);
      expect(card!.summary).toContain('team/app');
    }

    expect(callTool).not.toHaveBeenCalled();
    expect((await topicMetadata())?.arckepUntrusted).toBeUndefined();
  });

  it('одобрение и одноразовый повтор по argsHash проходят 1 раз; смена branch/content снова требует подтверждения; отказ блокирует', async () => {
    const payloadA = {
      branch: 'feat/one',
      content: 'console.log(1);',
      message: 'add file',
      path: 'src/a.ts',
      repo: 'acme/app',
    };

    const held = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', payloadA);
    expect(held.success).toBe(false);
    const card = parseConfirmMarker(held.content)!;
    expect(card.tool).toBe('mcp-arckep-github/upsert_file');

    expect(await decideConfirmation(db, me, topicId, card.id, 'approve')).toEqual({
      ok: true,
      status: 'approved',
    });

    // Изменённый branch — другой argsHash → снова требует подтверждения, прежнее одобрение не тратится
    const diffBranch = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      ...payloadA,
      branch: 'main',
    });
    expect(diffBranch.success).toBe(false);
    expect(diffBranch.error).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED' });
    expect(parseConfirmMarker(diffBranch.content)!.id).not.toBe(card.id);
    expect(callTool).not.toHaveBeenCalled();

    // Изменённый content — другой argsHash → снова требует подтверждения
    const diffContent = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', {
      ...payloadA,
      content: 'console.log(2);',
    });
    expect(diffContent.success).toBe(false);
    expect(diffContent.error).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED' });
    expect(callTool).not.toHaveBeenCalled();

    // Повтор с теми же аргументами (в другом порядке ключей) → выполняется ровно 1 раз
    const reorderedArgs = JSON.stringify({
      repo: 'acme/app',
      path: 'src/a.ts',
      message: 'add file',
      content: 'console.log(1);',
      branch: 'feat/one',
    });
    const ok = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', reorderedArgs);
    expect(ok.success).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect((await readConfirmation(db, me, topicId, card.id))?.status).toBe('consumed');

    // Повторный вызов после погашения снова просит подтверждение
    const secondTry = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', payloadA);
    expect(secondTry.success).toBe(false);
    expect(secondTry.error).toMatchObject({ code: 'ARCKEP_CONFIRMATION_REQUIRED' });
    expect(callTool).toHaveBeenCalledTimes(1);

    // Отказ по новому запросу
    const toReject = await exec(ARCKEP_GITLAB_CONNECTOR_ID, 'create_issue', {
      project: 'team/app',
      title: 'Не создавать',
    });
    const rejectCard = parseConfirmMarker(toReject.content)!;
    expect(await decideConfirmation(db, me, topicId, rejectCard.id, 'reject')).toEqual({
      ok: true,
      status: 'rejected',
    });
    const rejectedRetry = await exec(ARCKEP_GITLAB_CONNECTOR_ID, 'create_issue', {
      project: 'team/app',
      title: 'Не создавать',
    });
    expect(rejectedRetry.success).toBe(false);
    expect(rejectedRetry.error).toMatchObject({
      code: 'ARCKEP_CONFIRMATION_REJECTED',
      kind: 'stop',
    });
    expect(parseConfirmMarker(rejectedRetry.content)).toBeNull();
    expect(rejectedRetry.content).toContain('отказался от записи в GitLab');
  });

  it('fail-closed при отсутствии serverDB, userId, topicId или чужой/несуществующей теме — без ARCKEP_CONFIRM', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['без topicId', { topicId: undefined }],
      ['без userId', { userId: undefined }],
      ['без serverDB', { serverDB: undefined }],
      ['чужая тема', { topicId: 'tpc_theirs' }],
      ['несуществующая тема', { topicId: 'tpc_missing' }],
    ];

    for (const [label, override] of cases) {
      const res = await exec(
        ARCKEP_GITHUB_CONNECTOR_ID,
        'create_issue',
        { repo: 'acme/app', title: 'Test' },
        override,
      );
      expect(res.success, label).toBe(false);
      expect(res.error, label).toMatchObject({
        code: 'ARCKEP_CONFIRMATION_UNAVAILABLE',
        kind: 'stop',
      });
      expect(parseConfirmMarker(res.content), label).toBeNull();
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it('P0-3: threadId, trigger=cron и trigger=bot жёстко блокируют запись без ARCKEP_CONFIRM и без записей в БД', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['subagent threadId', { threadId: 'thd_subagent_1' }],
      ['cron trigger', { trigger: 'cron' }],
      ['bot trigger', { trigger: 'bot' }],
      ['BOT trigger uppercase', { trigger: 'BOT' }],
    ];

    for (const [label, extra] of cases) {
      const res = await exec(
        ARCKEP_GITHUB_CONNECTOR_ID,
        'create_pull_request',
        { base: 'main', head: 'feat/x', repo: 'acme/app', title: 'Auto PR' },
        extra,
      );
      expect(res.success, label).toBe(false);
      expect(res.error, label).toMatchObject({
        code: 'ARCKEP_WRITE_REQUIRES_DIRECT_CHAT',
        kind: 'stop',
      });
      expect(res.content, label).toContain(
        'Запись в GitHub/GitLab недоступна в фоновых задачах, ботах и подзадачах',
      );
      expect(parseConfirmMarker(res.content), label).toBeNull();
    }

    // Read-only в cron/bot/subagent продолжает работать
    const readInCron = await exec(
      ARCKEP_GITHUB_CONNECTOR_ID,
      'list_workflow_runs',
      { repo: 'acme/app' },
      { trigger: 'cron' },
    );
    expect(readInCron.success).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect((await topicMetadata())?.arckepConfirmations).toBeUndefined();
  });

  it('P0-4: Data Guard (флаг контекста и topics.metadata.dataGuardProtected) жёстко блокирует запись без ARCKEP_CONFIRM', async () => {
    // 1) Флаг контекста dataGuardProtected: true
    const byFlag = await exec(
      ARCKEP_GITHUB_CONNECTOR_ID,
      'upsert_file',
      { branch: 'main', content: 'hi', message: 'msg', path: 'a.txt', repo: 'acme/app' },
      { dataGuardProtected: true },
    );
    expect(byFlag.success).toBe(false);
    expect(byFlag.error).toMatchObject({
      code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
      kind: 'stop',
    });
    expect(byFlag.content).toContain(
      'В чате с защитой данных запись во внешние репозитории отключена',
    );
    expect(parseConfirmMarker(byFlag.content)).toBeNull();

    // 2) Сначала создаём и одобряем подтверждение в обычной теме, затем включаем dataGuardProtected в metadata темы
    const args = { project: 'team/app', title: 'Задача с [ЛИЦО_1]' };
    const held = await exec(ARCKEP_GITLAB_CONNECTOR_ID, 'create_issue', args);
    const card = parseConfirmMarker(held.content)!;
    await decideConfirmation(db, me, topicId, card.id, 'approve');

    await db
      .update(topics)
      .set({
        metadata: {
          ...(await topicMetadata()),
          dataGuardProtected: true,
        } as any,
      })
      .where(eq(topics.id, topicId));

    // Даже при dataGuardProtected=false в контексте и ранее одобренном запросе — жёсткий отказ по metadata темы!
    const byTopicMeta = await exec(ARCKEP_GITLAB_CONNECTOR_ID, 'create_issue', args, {
      dataGuardProtected: false,
    });
    expect(byTopicMeta.success).toBe(false);
    expect(byTopicMeta.error).toMatchObject({
      code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
      kind: 'stop',
    });
    expect(parseConfirmMarker(byTopicMeta.content)).toBeNull();
    expect(callTool).not.toHaveBeenCalled();

    // Прямой вызов gatePaidToolCall также уважает topics.metadata.dataGuardProtected
    const directGate = await gatePaidToolCall(db, me, topicId, {
      apiName: 'create_issue',
      arguments: JSON.stringify(args),
      identifier: ARCKEP_GITLAB_CONNECTOR_ID,
    });
    expect(directGate).toMatchObject({
      action: 'blocked',
      code: 'ARCKEP_WRITE_BLOCKED_BY_DATA_GUARD',
    });
  });

  it('невалидные не-JSON аргументы на write-инструменте отклоняются без ARCKEP_CONFIRM', async () => {
    for (const raw of ['не json', '[]', '123']) {
      const res = await exec(ARCKEP_GITHUB_CONNECTOR_ID, 'upsert_file', raw);
      expect(res.success, raw).toBe(false);
      expect(res.error, raw).toMatchObject({
        code: 'ARCKEP_CONFIRMATION_UNSUPPORTED',
        kind: 'stop',
      });
      expect(parseConfirmMarker(res.content), raw).toBeNull();
    }
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe('RuntimeExecutors -> ToolExecutionService: проброс threadId и trigger', () => {
  it('пробрасывает threadId и trigger из state.metadata в executeTool для call_tool и call_tools_batch', async () => {
    const executeTool = vi.fn().mockResolvedValue({
      content: 'ok',
      executionTime: 5,
      success: true,
    });
    const ctx: any = {
      messageModel: {
        create: vi.fn().mockResolvedValue({ id: 'msg_tool_1' }),
        query: vi.fn().mockResolvedValue([]),
        update: vi.fn(),
        updatePluginError: vi.fn(),
        updatePluginState: vi.fn(),
      },
      operationId: 'op_test_1',
      serverDB: undefined,
      stepIndex: 0,
      streamManager: {
        publishStreamChunk: vi.fn(),
        publishStreamEvent: vi.fn(),
      },
      toolExecutionService: { executeTool },
      topicId: 'tpc_1',
      userId: 'usr_1',
    };
    const executors = createRuntimeExecutors(ctx);
    const makeState = (metadata: Record<string, unknown>): any => ({
      cost: {
        calculatedAt: new Date().toISOString(),
        currency: 'USD',
        llm: { byModel: [], currency: 'USD', total: 0 },
        tools: { byTool: [], currency: 'USD', total: 0 },
        total: 0,
      },
      createdAt: new Date().toISOString(),
      lastModified: new Date().toISOString(),
      maxSteps: 10,
      messages: [],
      metadata: {
        agentId: 'agt_1',
        topicId: 'tpc_1',
        ...metadata,
      },
      operationId: 'op_test_1',
      status: 'running',
      stepCount: 0,
      toolManifestMap: {},
      usage: {
        humanInteraction: {
          approvalRequests: 0,
          promptRequests: 0,
          selectRequests: 0,
          totalWaitingTimeMs: 0,
        },
        llm: { apiCalls: 0, processingTimeMs: 0, tokens: { input: 0, output: 0, total: 0 } },
        tools: { byTool: [], totalCalls: 0, totalTimeMs: 0 },
      },
    });

    const toolCalling = {
      apiName: 'create_issue',
      arguments: '{"repo":"acme/app","title":"Hi"}',
      id: 'tc_1',
      identifier: ARCKEP_GITHUB_CONNECTOR_ID,
      type: 'mcp' as const,
    };

    await executors.call_tool!(
      {
        payload: { parentMessageId: 'msg_asst_1', toolCalling },
        type: 'call_tool',
      } as any,
      makeState({ threadId: 'thd_sub_1', trigger: 'cron' }),
    );
    expect(executeTool).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiName: 'create_issue', identifier: ARCKEP_GITHUB_CONNECTOR_ID }),
      expect.objectContaining({ threadId: 'thd_sub_1', trigger: 'cron' }),
    );

    await executors.call_tools_batch!(
      {
        payload: { parentMessageId: 'msg_asst_2', toolsCalling: [toolCalling] },
        type: 'call_tools_batch',
      } as any,
      makeState({ threadId: undefined, trigger: 'bot' }),
    );
    expect(executeTool).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiName: 'create_issue', identifier: ARCKEP_GITHUB_CONNECTOR_ID }),
      expect.objectContaining({ threadId: undefined, trigger: 'bot' }),
    );
  });
});
