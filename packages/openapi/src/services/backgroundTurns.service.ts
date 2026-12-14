import { createHash } from 'node:crypto';

import { BUILTIN_AGENT_SLUGS, getAgentRuntimeConfig } from '@lobechat/builtin-agents';
import { AGENT_DOCUMENT_INJECTION_POSITIONS } from '@lobechat/context-engine';
import type { UIChatMessage } from '@lobechat/types';
import { isVisionImageMime } from '@lobechat/utils/isVisionImage';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';

import { FileModel } from '@/database/models/file';
import { MessageModel } from '@/database/models/message';
import {
  agents,
  agentsToSessions,
  files,
  messages,
  messagesFiles,
  sessions,
  type TopicItem,
  topics,
} from '@/database/schemas';
import type { Transaction } from '@/database/type';
import { serverMessagesEngine } from '@/server/modules/Mecha/ContextEngineering';
import { getModelCapabilities } from '@/server/modules/Mecha/ContextEngineering/modelCapabilities';
import { type AgentConfigWithId, AgentService } from '@/server/services/agent';
import { AgentDocumentsService } from '@/server/services/agentDocuments';
import { fileAddress } from '@/server/services/aiAgent/fileAddress';
import { loadUserContextSettings, loadUserMemory } from '@/server/services/aiAgent/userContext';
import { DocumentService } from '@/server/services/document';
import { FileService } from '@/server/services/file';
import {
  hasEverHadAgentsMd,
  isWorkspaceEnabled,
  resolveTopicWorkspaceSnapshot,
} from '@/server/services/projectWorkspace';
import { isChunkingUnsupported } from '@/utils/isChunkingUnsupported';

import { BaseService } from '../common/base.service';
import type {
  BackgroundCommit,
  BackgroundPrepare,
  CommittedTurn,
  PreparedTurn,
} from '../types/backgroundTurns.type';
import type { InputContentPart } from '../types/responses.type';
import { ResponsesService } from './responses.service';

const missing = () => new HTTPException(404, { message: 'Conversation resource not found' });
const conflict = () => new HTTPException(409, { message: 'Background turn or topic changed' });
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export class BackgroundTurnsService extends BaseService {
  private async sessionAgent(sessionId: string) {
    const bindings = await this.db
      .select({ id: agentsToSessions.agentId })
      .from(agentsToSessions)
      .innerJoin(sessions, eq(sessions.id, agentsToSessions.sessionId))
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.type, 'agent'),
          eq(sessions.userId, this.userId),
          eq(agentsToSessions.userId, this.userId),
        ),
      )
      .limit(2);
    if (bindings.length !== 1) throw missing();
    return bindings[0].id;
  }

  private async resolveAgent(body: BackgroundPrepare, topic?: TopicItem) {
    if (topic?.groupId || (body.sessionId && topic && body.sessionId !== topic.sessionId))
      throw missing();
    const sessionId = topic?.sessionId ?? body.sessionId;
    const sessionAgent = sessionId ? await this.sessionAgent(sessionId) : undefined;
    const agent = await new AgentService(this.db, this.userId).getAgentConfig(
      body.agentId ?? sessionAgent!,
    );
    if (
      !agent ||
      (sessionAgent && sessionAgent !== agent.id) ||
      (topic?.agentId && topic.agentId !== agent.id) ||
      (topic && !topic.agentId && !sessionAgent && agent.slug !== BUILTIN_AGENT_SLUGS.inbox)
    )
      throw missing();

    // Protected turns require a durable masking map in Studio before they can be submitted.
    const config = agent.chatConfig;
    if (
      body.dataGuardProtected ||
      config?.dataGuardProtected ||
      config?.deepseekDataGuardProtected ||
      (topic?.metadata as Record<string, unknown> | undefined)?.dataGuardProtected
    )
      throw new HTTPException(409, { message: 'Background masking unavailable' });
    return agent;
  }

  private async resolveInput(body: BackgroundPrepare) {
    const fileService = new FileService(this.db, this.userId);
    const fileModel = new FileModel(this.db, this.userId);
    const parts: InputContentPart[] = [];
    const ids = new Set<string>();
    const input =
      typeof body.input === 'string'
        ? [{ type: 'input_text' as const, text: body.input }]
        : body.input;
    for (const part of input) {
      if (part.type === 'input_text') parts.push(part);
      else if (part.type === 'input_file') ids.add(part.file_id);
      else {
        // Resolve to an owned, durable file rather than persisting a signed image URL.
        const key = await fileService.getKeyFromFullUrl(part.image_url);
        if (!key) throw missing();
        let file = await fileModel.findByKey(key);
        if (!file) {
          try {
            file = await fileModel.findByKey(decodeURIComponent(key));
          } catch (error) {
            if (error instanceof URIError) throw missing();
            throw error;
          }
        }
        if (!file || !isVisionImageMime(file.fileType)) throw missing();
        ids.add(file.id);
      }
    }
    for (const id of body.fileIds) ids.add(id);
    for (const id of ids) parts.push({ type: 'input_file', file_id: id });
    const turn = await new ResponsesService(this.db, this.userId).resolveTurnInput({
      model: body.model,
      instructions: body.instructions,
      input: [{ type: 'message', role: 'user', content: parts }],
    });
    if (!turn.prompt.trim() && !ids.size)
      throw new HTTPException(400, { message: 'Empty background turn' });
    return {
      ...turn,
      attachments: turn.attachments.map((file) => ({ ...file, fileId: file.fileId! })),
    };
  }

  private async projectContext(
    agent: AgentConfigWithId,
    body: BackgroundPrepare,
    history: UIChatMessage[],
    topicId?: string,
  ) {
    const builtin =
      !!agent.slug && (Object.values(BUILTIN_AGENT_SLUGS) as string[]).includes(agent.slug);
    const workspace = isWorkspaceEnabled() && !builtin && !agent.virtual;
    let systemRole: string | undefined = agent.systemRole;
    if (builtin && !systemRole)
      systemRole = getAgentRuntimeConfig(agent.slug!, {
        model: body.model,
        plugins: agent.plugins ?? [],
      })?.systemRole;
    if (workspace && (await hasEverHadAgentsMd(this.db, this.userId, agent.id))) systemRole = '';
    const compressed = history.findLast((m) => m.role === 'compressedGroup');
    const snapshot = workspace
      ? await resolveTopicWorkspaceSnapshot({
          agentId: agent.id,
          db: this.db,
          userId: this.userId,
          topicId,
          persist: false,
          forceRebuild: !history.length,
          compressionSignature: compressed
            ? compressed.id +
              ':' +
              new Date(compressed.updatedAt ?? compressed.createdAt).toISOString()
            : null,
        })
      : undefined;
    const docs = workspace
      ? []
      : await new AgentDocumentsService(this.db, this.userId).getAgentDocuments(agent.id);
    return {
      agentDocuments: docs.map((doc) => ({
        content: doc.content,
        filename: doc.filename,
        id: doc.id,
        loadRules: doc.loadRules,
        title: doc.title,
        description: doc.description ?? undefined,
        policyId: doc.templateId,
        policyLoad: doc.policyLoad as 'always' | 'progressive',
        policyLoadFormat: doc.policy?.context?.policyLoadFormat || doc.policyLoadFormat,
        loadPosition: AGENT_DOCUMENT_INJECTION_POSITIONS.find(
          (position) => position === (doc.policy?.context?.position || doc.policyLoadPosition),
        ),
      })),
      knowledge: {
        fileContents: workspace
          ? undefined
          : agent.files
              ?.filter((f) => f.enabled)
              .map((f) => ({
                content: f.content ?? '',
                fileId: f.id,
                filename: f.name,
              })),
        knowledgeBases: agent.knowledgeBases
          ?.filter((k) => k.enabled)
          .map((k) => ({ id: k.id, name: k.name })),
      },
      systemRole: systemRole ?? undefined,
      workspaceIndexBlock: snapshot?.indexBlock,
      workspaceRulesBlock: snapshot?.rulesBlock,
      workspaceDelta: snapshot?.workspaceDelta,
    };
  }

  // Read existing upload preparation only. peek verifies ownership of every derived file
  // (pages, embedded images and crops) before resolving any address.
  private async includePreparedPdfs(
    turns: UIChatMessage[],
    body: BackgroundPrepare,
    storage: FileService,
  ) {
    const candidates = turns.flatMap((message) =>
      message.role === 'user'
        ? (message.fileList ?? [])
            .filter((file) => file.fileType === 'application/pdf' || /\.pdf$/i.test(file.name))
            .map((file) => ({ file, message }))
        : [],
    );
    if (!candidates.length) return;
    const { PdfPrepareService, pdfPrepareOptions } =
      await import('@/server/services/aiAgent/pdfPrepare');
    const { modelHasVision } = await import('@/server/services/aiAgent/modelVision');
    const options = pdfPrepareOptions();
    const vision = options.pageImages && (await modelHasVision(body.model, body.provider));
    const records = await PdfPrepareService.forUser(this.db, this.userId).peek(
      candidates.map(({ file }) => file.id),
    );
    for (const { file, message } of candidates) {
      const record = records.get(file.id);
      if (!record) continue;
      if (vision) {
        const images = (message.imageList ??= []);
        for (const page of record.pages ?? []) {
          if (images.some((image) => image.id === page.fileId)) continue;
          images.push({
            alt: [
              file.name,
              page.page + '/' + record.pageCount,
              page.index + '/' + page.total,
            ].join(' '),
            id: page.fileId,
            url: await storage.getFullFileUrl(page.key),
          });
        }
      }
      const attachments = [...(message.metadata?.attachments ?? [])];
      if (options.embeddedImages) {
        for (const image of record.images ?? []) {
          const url = fileAddress(image.fileId);
          if (!attachments.some((ref) => ref.url === url))
            attachments.push({
              name: file.name + ' #' + image.index,
              mime: image.mime,
              url,
              height: image.height,
              width: image.width,
            });
        }
      }
      const metadata = { ...message.metadata, attachments };
      if (options.pageImages && options.layout && record.layout?.pages.length) {
        const layouts = (message.metadata as { layouts?: unknown[] })?.layouts ?? [];
        Object.assign(metadata, {
          layouts: [
            ...layouts,
            {
              file: file.name,
              pageCount: record.pageCount,
              pageImages: vision,
              pages: record.layout.pages.map((page) => ({
                ...page,
                crops: page.crops.map((crop) => ({ ...crop, url: fileAddress(crop.fileId) })),
              })),
            },
          ],
        });
      }
      message.metadata = metadata;
    }
  }

  // Include edits and rewinds, which need not bump topics.updatedAt.
  private async revision(topic: TopicItem | undefined, db: Transaction | typeof this.db = this.db) {
    if (!topic) return 'new';
    const rows = await db
      .select({ id: messages.id, updated: messages.updatedAt })
      .from(messages)
      .where(and(eq(messages.userId, this.userId), eq(messages.topicId, topic.id)))
      .orderBy(messages.id);
    return digest([topic.id, topic.updatedAt, rows]);
  }

  async prepare(body: BackgroundPrepare): Promise<PreparedTurn> {
    const userId = this.userId;
    const prefix = 'bg:' + body.jobId;
    const clientId = prefix + ':user';
    const topicScope = and(
      eq(topics.userId, userId),
      body.topicId ? eq(topics.id, body.topicId) : eq(topics.clientId, prefix + ':topic'),
    );
    const [topic] = await this.db.select().from(topics).where(topicScope);
    if (body.topicId && !topic) throw missing();
    const agent = await this.resolveAgent(body, topic);
    const { attachments, instructions, prompt } = await this.resolveInput(body);
    const fileIds = attachments.map((a) => a.fileId);
    const disabledTools = [...new Set(body.disabledTools)].sort();
    const requestHash = digest([
      agent.id,
      body.model,
      body.provider,
      body.params,
      prompt,
      instructions,
      fileIds,
      ...disabledTools,
    ]);
    const revision = await this.revision(topic);
    const service = new FileService(this.db, userId);
    const history = topic
      ? await new MessageModel(this.db, userId).queryWithWhere({
          topicId: topic.id,
          where: and(
            eq(messages.topicId, topic.id),
            isNull(messages.threadId),
            isNull(messages.groupId),
          ),
          postProcessUrl: (path) => service.getFullFileUrl(path),
        })
      : [];
    // A lost ACK must never feed the same question or its answer back into the prompt.
    const userScope = and(eq(messages.userId, userId), eq(messages.clientId, clientId));
    const existing = topic
      ? await this.db.query.messages.findFirst({ where: userScope })
      : undefined;
    if (existing) {
      const index = history.findIndex((m) => m.id === existing.id);
      if (
        index < 0 ||
        existing.content !== prompt ||
        existing.topicId !== topic?.id ||
        existing.agentId !== agent.id ||
        existing.role !== 'user' ||
        (existing.metadata as { requestHash?: string })?.requestHash !== requestHash
      )
        throw conflict();
      history.splice(index);
    }
    const { workspaceDelta, ...project } = await this.projectContext(
      agent,
      body,
      history,
      topic?.id,
    );
    const topicVersion =
      (existing?.metadata as { topicVersion?: string })?.topicVersion ??
      digest([revision, agent.id, project, workspaceDelta, requestHash]);
    if (!existing && body.expectedTopicVersion && body.expectedTopicVersion !== topicVersion)
      throw conflict();
    const metadata = {
      attachmentOrder: fileIds,
      attachments: attachments.map((a) => ({
        mime: a.mimeType,
        name: a.name,
        url: fileAddress(a.fileId),
      })),
      ...(workspaceDelta ? { workspaceDelta } : {}),
      requestHash,
      topicVersion,
    };
    const fileList = await Promise.all(
      attachments
        .filter((a) => !isVisionImageMime(a.mimeType))
        .map(async (a) => {
          const doc =
            a.url.startsWith('arckep-media://') || (a.mimeType && isChunkingUnsupported(a.mimeType))
              ? undefined
              : await new DocumentService(this.db, userId)
                  .parseFile(a.fileId)
                  .catch(() => undefined);
          return {
            content: doc?.content ?? undefined,
            fileType: a.mimeType,
            id: a.fileId,
            name: a.name,
            size: a.size,
            url: a.url,
          };
        }),
    );
    const current = {
      createdAt: Date.now(),
      updatedAt: Date.now(),
      content: prompt,
      role: 'user',
      id: existing?.id ?? clientId,
      metadata,
      fileList,
      imageList: attachments
        .filter((a) => isVisionImageMime(a.mimeType))
        .map((a) => ({ alt: a.name, id: a.fileId, url: a.url })),
    } as UIChatMessage;
    await this.includePreparedPdfs([...history, current], body, service);
    for (const image of current.imageList ?? []) {
      if (!fileIds.includes(image.id)) fileIds.push(image.id);
    }
    const { globalMemoryEnabled, userTimezone } = await loadUserContextSettings(
      this.db,
      userId,
      agent.chatConfig?.memory?.enabled,
    );
    const topicPinnedRules = topic?.metadata?.pinnedTaskRules;
    const wire = await serverMessagesEngine({
      ...project,
      capabilities: await getModelCapabilities(),
      userMemory: await loadUserMemory(
        this.db,
        userId,
        globalMemoryEnabled && !disabledTools.includes('lobe-user-memory'),
      ),
      userTimezone,
      dynamicSystemAppend: instructions,
      messages: [...history, current],
      enableHistoryCount: agent.chatConfig?.enableHistoryCount,
      historyCount: agent.chatConfig?.historyCount,
      model: body.model,
      provider: body.provider,
      ...(topicPinnedRules ? { topicPinnedRules } : {}),
    });
    const result: PreparedTurn = {
      agentId: agent.id,
      attachments,
      instructions: wire
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n'),
      messages: wire.filter((m) => m.role !== 'system'),
      model: body.model,
      provider: body.provider,
      params: body.params ?? {},
      topicId: topic?.id ?? null,
      topicVersion,
      userMessageId: existing?.id ?? null,
    };
    if (body.preview || existing) return result;

    // No network or document processing inside the transaction. Serialize duplicate first sends,
    // then recheck the snapshot under the same topic lock used by commit and DELETE.
    return this.db.transaction(async (tx) => {
      const [owner] = await tx
        .select({ id: agents.id, chatConfig: agents.chatConfig })
        .from(agents)
        .where(and(eq(agents.id, agent.id), eq(agents.userId, userId)))
        .for('update');
      if (!owner) throw missing();
      if (owner.chatConfig?.dataGuardProtected || owner.chatConfig?.deepseekDataGuardProtected)
        throw conflict();
      let [locked] = await tx.select().from(topics).where(topicScope).for('update');
      const duplicate = await tx.query.messages.findFirst({ where: userScope });
      if (duplicate) {
        if (
          !locked ||
          duplicate.content !== prompt ||
          duplicate.topicId !== locked.id ||
          duplicate.agentId !== agent.id ||
          duplicate.role !== 'user' ||
          (duplicate.metadata as { requestHash?: string })?.requestHash !== requestHash
        )
          throw conflict();
        return { ...result, topicId: locked.id, userMessageId: duplicate.id };
      }
      if (topic && !locked) throw missing();
      if ((await this.revision(locked, tx)) !== revision) throw conflict();
      if (fileIds.length) {
        const owned = await tx
          .select({ id: files.id })
          .from(files)
          .where(and(eq(files.userId, userId), inArray(files.id, fileIds)))
          .for('share');
        if (owned.length !== fileIds.length) throw missing();
      }
      if (!locked) {
        [locked] = await tx
          .insert(topics)
          .values({
            agentId: agent.id,
            sessionId: body.sessionId,
            clientId: prefix + ':topic',
            userId,
            title: prompt.slice(0, 50) + (prompt.length > 50 ? '...' : ''),
          })
          .onConflictDoNothing()
          .returning();
        if (!locked) throw conflict();
      }
      const topicId = locked.id;
      const [question] = await tx
        .insert(messages)
        .values({
          agentId: agent.id,
          clientId,
          content: prompt,
          metadata,
          role: 'user',
          topicId,
          userId,
        })
        .onConflictDoNothing()
        .returning({ id: messages.id });
      if (!question) throw conflict();
      if (fileIds.length)
        await tx
          .insert(messagesFiles)
          .values(fileIds.map((fileId) => ({ fileId, messageId: question.id, userId })));
      await tx.update(topics).set({ updatedAt: new Date() }).where(eq(topics.id, topicId));
      return { ...result, topicId, userMessageId: question.id };
    });
  }

  async commit(body: BackgroundCommit): Promise<CommittedTurn> {
    const { agentId, jobId, topicId, userMessageId: parentId } = body;
    const userId = this.userId;
    return this.db.transaction(async (tx) => {
      const [topic] = await tx
        .select()
        .from(topics)
        .where(and(eq(topics.id, topicId), eq(topics.userId, userId)))
        .for('update');
      if (!topic) return { status: 'topic_deleted' };
      if (topic.groupId || (topic.agentId && topic.agentId !== agentId)) throw missing();
      const [parent] = await tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(agents, and(eq(agents.id, messages.agentId), eq(agents.userId, userId)))
        .where(
          and(
            eq(messages.userId, userId),
            eq(messages.topicId, topicId),
            eq(messages.agentId, agentId),
            eq(messages.id, parentId),
            eq(messages.role, 'user'),
            eq(messages.clientId, 'bg:' + jobId + ':user'),
          ),
        )
        .for('share');
      if (!parent) throw missing();
      const clientId = 'bg:' + jobId + ':assistant';
      const identity = { agentId, clientId, parentId, role: 'assistant', topicId, userId };
      const previous = await tx.query.messages.findFirst({
        columns: { id: true, metadata: true },
        where: and(
          eq(messages.userId, userId),
          eq(messages.clientId, clientId),
          eq(messages.parentId, parentId),
          eq(messages.role, 'assistant'),
          eq(messages.topicId, topicId),
          eq(messages.agentId, agentId),
        ),
      });
      const resultHash = digest(body);
      const prior = previous?.metadata as { resultHash?: string; status?: string } | undefined;
      // An ACK retry must not reorder topics. A delayed stop must not replace a completed answer.
      if (
        previous &&
        (prior?.resultHash === resultHash ||
          (prior?.status === 'completed' && body.status !== 'completed'))
      ) {
        return { status: 'committed', assistantMessageId: previous.id };
      }
      const payload = {
        content: body.text,
        model: body.model,
        provider: body.provider,
        error: body.error ?? null,
        metadata: {
          ...prior,
          backgroundJobId: jobId,
          resultHash,
          status: body.status,
          usage: body.usage,
          finishReason: body.finishReason ?? body.status,
        },
      };
      const [row] = await tx
        .insert(messages)
        .values({ ...identity, ...payload })
        .onConflictDoUpdate({
          target: [messages.clientId, messages.userId],
          set: payload,
          setWhere: and(
            eq(messages.topicId, topicId),
            eq(messages.agentId, agentId),
            eq(messages.parentId, parentId),
            eq(messages.role, 'assistant'),
          ),
        })
        .returning({ id: messages.id });
      if (!row) throw conflict();
      await tx.update(topics).set({ updatedAt: new Date() }).where(eq(topics.id, topicId));
      return { status: 'committed', assistantMessageId: row.id };
    });
  }
}
