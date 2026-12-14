import { CompressionRepository, type LobeChatDatabase } from '@lobechat/database';
import {
  type ChatToolPayload,
  type CreateMessageParams,
  type UIChatMessage,
  type UpdateMessageParams,
} from '@lobechat/types';
import { nanoid } from '@lobechat/utils';
import { TRPCError } from '@trpc/server';
import debug from 'debug';

import { MessageModel } from '@/database/models/message';
import { SandboxJobModel } from '@/database/server/models/sandboxJob';
import { sanitizeFileName } from '@/utils/sanitizeFileName';
import { buildXlsxFile, EXCEL_MIME_TYPE, extractSpreadsheetRows } from '@/utils/spreadsheet';

import { FileService } from '../file';
import { pruneTopicPinnedTaskRulesBeforeDelete } from '../topic/pinnedTaskRules';

const log = debug('lobe-server:message-service');

/**
 * Builtin tool identifier for cloud sandbox. When the LLM returns a tool_call
 * with this identifier, MessageService.updateMessage atomically enqueues a
 * sandbox_jobs row so the durable worker can pick it up regardless of whether
 * the client browser stays open. See docs/specs/sandbox-async-runner-plan-2026-05-02.md
 */
const CLOUD_SANDBOX_IDENTIFIER = 'lobe-cloud-sandbox';

interface QueryOptions {
  agentId?: string | null;
  groupId?: string | null;
  sessionId?: string | null;
  threadId?: string | null;
  topicId?: string | null;
}

interface CreateMessageResult {
  id: string;
  messages: any[];
}

/**
 * Message Service
 *
 * Encapsulates repeated "mutation + conditional query" logic.
 * After performing update/delete operations, conditionally returns message list based on sessionId/topicId.
 */
export class MessageService {
  private db: LobeChatDatabase;
  private messageModel: MessageModel;
  private fileService: FileService;
  private compressionRepository: CompressionRepository;
  private sandboxJobModel: SandboxJobModel;
  private userId: string;

  constructor(db: LobeChatDatabase, userId: string) {
    this.db = db;
    this.messageModel = new MessageModel(db, userId);
    this.fileService = new FileService(db, userId);
    this.compressionRepository = new CompressionRepository(db, userId);
    this.sandboxJobModel = new SandboxJobModel(db, userId);
    this.userId = userId;
  }

  /**
   * Unified URL processing function
   */
  private get postProcessUrl() {
    return (path: string | null) => this.fileService.getFullFileUrl(path);
  }

  /**
   * Unified query options
   */
  private getQueryOptions() {
    return {
      groupAssistantMessages: false,
      postProcessUrl: this.postProcessUrl,
    };
  }

  /**
   * Query messages and return response with success status (used after mutations)
   * Prioritize agentId, fallback to sessionId if not provided (for backwards compatibility)
   */
  private async queryWithSuccess(
    options?: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    if (
      !options ||
      (options.agentId === undefined &&
        options.sessionId === undefined &&
        options.topicId === undefined)
    ) {
      return { success: true };
    }

    const { agentId, sessionId, topicId, groupId, threadId } = options;

    const messages = await this.messageModel.query(
      { agentId, groupId, sessionId, threadId, topicId },
      this.getQueryOptions(),
    );

    return { messages, success: true };
  }

  /**
   * Create a new message and return the complete message list
   * Pattern: create + query
   *
   * This method combines message creation and querying into a single operation,
   * reducing the need for separate refresh calls and improving performance.
   */
  async createMessage(params: CreateMessageParams): Promise<CreateMessageResult> {
    // 1. Create the message (using agentId)
    const item = await this.messageModel.create(params);

    // 2. Query all messages for this agent/topic
    // Use agentId field for query
    const messages = await this.messageModel.query(
      {
        agentId: params.agentId,
        current: 0,
        groupId: params.groupId,
        pageSize: 9999,
        threadId: params.threadId,
        topicId: params.topicId,
      },
      {
        postProcessUrl: this.postProcessUrl,
      },
    );

    // 3. Return the result
    return {
      id: item.id,
      messages,
    };
  }

  /**
   * Remove messages with optional message list return
   * Pattern: delete + conditional query
   */
  async removeMessages(ids: string[], options?: QueryOptions) {
    await pruneTopicPinnedTaskRulesBeforeDelete(this.db, this.userId, ids);
    await this.messageModel.deleteMessages(ids);
    return this.queryWithSuccess(options);
  }

  /**
   * Remove single message with optional message list return
   * Pattern: delete + conditional query
   */
  async removeMessage(id: string, options?: QueryOptions) {
    await pruneTopicPinnedTaskRulesBeforeDelete(this.db, this.userId, [id]);
    await this.messageModel.deleteMessage(id);
    return this.queryWithSuccess(options);
  }

  /**
   * Update message RAG with optional message list return
   * Pattern: update + conditional query
   */
  async updateMessageRAG(id: string, value: any, options?: QueryOptions) {
    await this.messageModel.updateMessageRAG(id, value);
    return this.queryWithSuccess(options);
  }

  /**
   * Update plugin error with optional message list return
   * Pattern: update + conditional query
   */
  async updatePluginError(id: string, value: any, options?: QueryOptions) {
    await this.messageModel.updateMessagePlugin(id, { error: value });
    return this.queryWithSuccess(options);
  }

  /**
   * Update plugin state and return message list
   * Pattern: update + conditional query
   */
  async updatePluginState(
    id: string,
    value: any,
    options: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    await this.messageModel.updatePluginState(id, value);
    return this.queryWithSuccess(options);
  }

  /**
   * Update message plugin and return message list
   * Pattern: update + conditional query
   */
  async updateMessagePlugin(
    id: string,
    value: any,
    options: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    await this.messageModel.updateMessagePlugin(id, value);
    return this.queryWithSuccess(options);
  }

  /**
   * Update message and return message list
   * Pattern: update + conditional query
   *
   * Side-effect: when value.tools contains cloud-sandbox tool_calls, atomically
   * enqueues sandbox_jobs rows so the durable worker picks them up. Idempotent
   * via UNIQUE(tool_call_id). See docs/specs/sandbox-async-runner-plan-2026-05-02.md.
   */
  async updateMessage(
    id: string,
    value: UpdateMessageParams,
    options: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    await this.messageModel.update(id, value as any);
    await this.enqueueSandboxJobsFromUpdate(id, value, options);
    return this.queryWithSuccess(options);
  }

  /**
   * Extract cloud-sandbox tool_calls from a message update and enqueue them as
   * durable sandbox_jobs rows. Called from updateMessage after the row commit.
   *
   * Failures here MUST NOT propagate — they would block legitimate message
   * updates. We log and continue; the worker resume logic will detect missing
   * jobs on topic remount and synthesize an error.
   */
  private async enqueueSandboxJobsFromUpdate(
    parentMessageId: string,
    value: UpdateMessageParams,
    options: QueryOptions,
  ): Promise<void> {
    const tools = (value as { tools?: ChatToolPayload[] | null }).tools;
    if (!tools || tools.length === 0) return;

    const sandboxTools = tools.filter((t) => t?.identifier === CLOUD_SANDBOX_IDENTIFIER);
    if (sandboxTools.length === 0) return;

    const topicId = options.topicId;
    if (!topicId) {
      log(
        'enqueueSandboxJobs: topicId missing for parent=%s, skipping enqueue (resume will surface)',
        parentMessageId,
      );
      return;
    }

    for (const tool of sandboxTools) {
      let parsedArgs: Record<string, unknown>;
      try {
        parsedArgs = tool.arguments ? JSON.parse(tool.arguments) : {};
      } catch (err) {
        log(
          'enqueueSandboxJobs: failed to parse args for tool_call_id=%s parent=%s err=%O',
          tool.id,
          parentMessageId,
          err,
        );
        parsedArgs = { _rawArguments: tool.arguments ?? '' };
      }

      try {
        const job = await this.sandboxJobModel.create({
          apiName: tool.apiName,
          args: parsedArgs,
          identifier: tool.identifier,
          parentMessageId,
          toolCallId: tool.id,
          topicId,
        });
        log(
          'enqueueSandboxJobs: enqueued job_id=%s tool_call_id=%s parent=%s state=%s',
          job.id,
          tool.id,
          parentMessageId,
          job.state,
        );
      } catch (err) {
        log(
          'enqueueSandboxJobs: failed to enqueue tool_call_id=%s parent=%s err=%O',
          tool.id,
          parentMessageId,
          err,
        );
      }
    }
  }

  /**
   * Update message metadata with optional message list return
   * Pattern: update + conditional query
   */
  async updateMetadata(id: string, value: any, options?: QueryOptions) {
    await this.messageModel.updateMetadata(id, value);
    return this.queryWithSuccess(options);
  }

  /**
   * Update tool message with content, metadata, pluginState, and pluginError in a single transaction
   * This prevents race conditions when updating multiple fields
   * Pattern: update + conditional query
   */
  async updateToolMessage(
    id: string,
    value: {
      content?: string;
      metadata?: Record<string, any>;
      pluginError?: any;
      pluginState?: Record<string, any>;
    },
    options?: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    const result = await this.messageModel.updateToolMessage(id, value);
    if (!result.success) {
      return { success: false };
    }
    return this.queryWithSuccess(options);
  }

  /**
   * Add files to a message
   * Pattern: update + conditional query
   */
  async addFilesToMessage(
    messageId: string,
    fileIds: string[],
    options?: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    const result = await this.messageModel.addFiles(messageId, fileIds);
    if (!result.success) {
      return { success: false };
    }
    return this.queryWithSuccess(options);
  }

  /**
   * Build an XLSX file from spreadsheet-like assistant content, upload it to storage,
   * and attach it to the target message.
   */
  async createSpreadsheetFile(
    messageId: string,
    params?: {
      filename?: string;
    } & QueryOptions,
  ): Promise<{
    fileId: string;
    messages?: UIChatMessage[];
    success: boolean;
    url: string;
  }> {
    const message = await this.messageModel.findById(messageId);

    if (!message) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Message not found' });
    }

    const rows = extractSpreadsheetRows(message.content ?? '');

    if (!rows) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No spreadsheet content found in message',
      });
    }

    const filenameBase = sanitizeFileName(
      params?.filename?.replace(/\.xlsx$/i, '') || 'spreadsheet',
      'spreadsheet',
    );
    const filename = `${filenameBase}.xlsx`;
    const pathname = `files/${this.userId}/${nanoid()}/${filename}`;
    const buffer = Buffer.from(buildXlsxFile(rows, { sheetName: filenameBase }));
    const { fileId, url } = await this.fileService.uploadFromBuffer(
      buffer,
      EXCEL_MIME_TYPE,
      pathname,
    );

    const { filename: _filename, ...queryOptions } = params ?? {};
    const result = await this.addFilesToMessage(messageId, [fileId], queryOptions);

    return {
      ...result,
      fileId,
      url,
    };
  }

  /**
   * Update tool arguments by toolCallId - updates both tool message plugin.arguments
   * and parent assistant message tools[].arguments atomically
   *
   * This method uses toolCallId (the stable identifier from AI response) instead of
   * tool message ID, which allows updating arguments even when the tool message
   * hasn't been persisted yet (e.g., during intervention pending state).
   *
   * @param toolCallId - The tool call ID (stable identifier from AI response)
   * @param args - The new arguments value (will be stringified if object)
   * @param options - Query options for returning updated messages
   */
  async updateToolArguments(
    toolCallId: string,
    args: string | Record<string, unknown>,
    options?: QueryOptions,
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    const argsString = typeof args === 'string' ? args : JSON.stringify(args);

    const result = await this.messageModel.updateToolArguments(toolCallId, argsString);
    if (!result.success) {
      return { success: false };
    }
    return this.queryWithSuccess(options);
  }

  // =============== Compression Methods ===============

  /**
   * Create a compression group for messages
   * Stores the summary and marks its source messages together. Interactive callers
   * may omit content to create a placeholder before finalizeCompression.
   *
   * @param topicId - The topic ID
   * @param messageIds - IDs of messages to compress
   * @param options - Query options for returning updated messages
   */
  async createCompressionGroup(
    topicId: string,
    messageIds: string[],
    options?: QueryOptions,
    content = '...',
  ): Promise<{
    messageGroupId: string;
    messages?: UIChatMessage[];
    messagesToSummarize: UIChatMessage[];
    success: boolean;
  }> {
    // 1. Get messages that need to be summarized (before marking them as compressed)
    const allMessages = await this.messageModel.query(
      { topicId, ...options },
      this.getQueryOptions(),
    );

    const messagesToSummarize = allMessages.filter((msg) => messageIds.includes(msg.id));

    // 2. Store content and mark the exact source IDs in a single transaction.
    const messageGroupId = await this.compressionRepository.createCompressionGroup({
      content,
      messageIds,
      metadata: {
        originalMessageCount: messageIds.length,
      },
      topicId,
    });

    // 3. Query updated messages (compressed messages will be grouped)
    const messages = await this.messageModel.query({ topicId, ...options }, this.getQueryOptions());

    return {
      messageGroupId,
      messages,
      messagesToSummarize,
      success: true,
    };
  }

  /**
   * Upsert a single rolling compression group for a topic and return updated messages.
   * Consolidates any prior compression groups in-place without deleting messages rows.
   */
  async upsertRollingCompressionGroup(
    topicId: string,
    messageIds: string[],
    options: QueryOptions = {},
    content?: string,
  ): Promise<{ messageGroupId: string; messages: UIChatMessage[] }> {
    if (!content?.trim()) {
      throw new Error('Compression summary must not be empty');
    }

    const messageGroupId = await this.compressionRepository.upsertRollingCompressionGroup({
      content,
      messageIds,
      metadata: {
        compressionStrategy: 'summarize',
        originalMessageCount: messageIds.length,
      },
      topicId,
    });

    const messages = await this.messageModel.query({ topicId, ...options }, this.getQueryOptions());

    return {
      messageGroupId,
      messages,
    };
  }

  /**
   * Finalize compression by updating the group with actual summary content
   *
   * @param messageGroupId - The compression group ID
   * @param content - The generated summary content
   * @param params - Parameters for querying messages
   */
  async finalizeCompression(
    messageGroupId: string,
    content: string,
    params: {
      agentId: string;
      groupId?: string | null;
      threadId?: string | null;
      topicId: string;
    },
  ): Promise<{ messages?: UIChatMessage[]; success: boolean }> {
    const { agentId, groupId, threadId, topicId } = params;

    // 1. Update compression group with actual content
    await this.compressionRepository.updateCompressionContent(messageGroupId, content);

    // 2. Query final messages
    const queryOptions = { agentId, groupId, threadId, topicId };
    const finalMessages = await this.messageModel.query(queryOptions, this.getQueryOptions());

    return {
      messages: finalMessages,
      success: true,
    };
  }

  /**
   * Update message group metadata (e.g., expanded state)
   */
  async updateMessageGroupMetadata(
    messageGroupId: string,
    metadata: { expanded?: boolean },
    context: QueryOptions,
  ): Promise<{ messages: UIChatMessage[] }> {
    await this.compressionRepository.updateMetadata(messageGroupId, metadata);

    const messages = await this.messageModel.query(context, this.getQueryOptions());

    return { messages };
  }

  /**
   * Cancel compression by deleting the compression group and restoring original messages
   *
   * @param messageGroupId - The compression group ID to cancel
   * @param context - Query options for returning updated messages
   */
  async cancelCompression(
    messageGroupId: string,
    context: QueryOptions,
  ): Promise<{ messages: UIChatMessage[]; success: boolean }> {
    // Delete compression group (this also unmarks messages)
    await this.compressionRepository.deleteCompressionGroup(messageGroupId);

    // Query updated messages
    const messages = await this.messageModel.query(context, this.getQueryOptions());

    return { messages, success: true };
  }
}
