import {
  ARCKEP_STUDIO_CONNECTOR_PREFIX,
  ARCKEP_USER_MCP_PREFIX,
  isArckepUserMcpId,
} from '@lobechat/builtin-tools';
import { INBOX_SESSION_ID } from '@lobechat/const';
import { and, count, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';

import { AgentModel } from '@/database/models/agent';
import type { NewAgent } from '@/database/schemas';
import { agents, agentsToSessions, userInstalledPlugins } from '@/database/schemas';
import type { LobeChatDatabase, Transaction } from '@/database/type';
import { idGenerator, randomSlug } from '@/database/utils/idGenerator';
import {
  cleanupAgentWorkspaceBeforeDelete,
  isWorkspaceEnabled,
  ProjectWorkspaceStore,
  resolveAgentSystemRoleFromWorkspace,
  WorkspaceError,
} from '@/server/services/projectWorkspace';
import { sanitizeUserMcpTools } from '@/server/services/userMcp/gateway';

import { BaseService } from '../common/base.service';
import { processPaginationConditions } from '../helpers/pagination';
import type { ServiceResult } from '../types';
import type {
  AgentDeleteRequest,
  AgentDetailResponse,
  AgentListResponse,
  AgentPatch,
  CreateAgentRequest,
  GetAgentsRequest,
  UpdateAgentPluginsRequest,
  UpdateAgentRequest,
} from '../types/agent.type';
import { mergeChatConfig, normalizeChatConfig } from './chatConfig';
import { ARCKEP_CONNECTOR_PREFIX } from './plugin.service';

const MAX_AGENT_PLUGINS = 40;

const isConnection = (id: string) =>
  isArckepUserMcpId(id) ||
  (id.startsWith(ARCKEP_CONNECTOR_PREFIX) && !id.startsWith(ARCKEP_STUDIO_CONNECTOR_PREFIX));

// The caller holds the owner's agent row lock. A skipped sync or retry needs no write.
async function resolveAgentPlugins(
  tx: Transaction,
  agent: AgentDetailResponse,
  patch: UpdateAgentPluginsRequest,
): Promise<string[] | undefined> {
  const current = agent.plugins ?? [];
  if ('preserveUserMcp' in patch) {
    return [
      ...patch.plugins.filter((id) => !id.startsWith(ARCKEP_USER_MCP_PREFIX)),
      ...current.filter((id) => id.startsWith(ARCKEP_USER_MCP_PREFIX)),
    ];
  }

  const { enabled, identifier, source } = patch.userMcpChange;
  // Removal sync runs after uninstall. All other changes require a current installation.
  if (enabled || source !== 'sync') {
    const { customParams, manifest } = userInstalledPlugins;
    const [installed] = await tx
      .select({
        api: sql<unknown>`${manifest} -> 'api'`,
        installVersion: sql<unknown>`${customParams} -> 'arckepUserMcp' -> 'installVersion'`,
        kind: sql<string | null>`${customParams} -> 'arckepUserMcp' ->> 'kind'`,
      })
      .from(userInstalledPlugins)
      .where(
        and(
          eq(userInstalledPlugins.userId, agent.userId),
          eq(userInstalledPlugins.identifier, identifier),
        ),
      )
      .for('share');

    const kind = installed?.kind;
    const allowed =
      (kind === 'remote' && (source === 'remote' || source === 'sync')) ||
      ((kind === 'catalog' || kind === 'github') && (source === 'isolated' || source === 'sync'));
    // Drafts and disconnected VMs have no usable tools. They can still be removed.
    if (!allowed || (enabled && sanitizeUserMcpTools(installed?.api).length === 0)) {
      throw new HTTPException(404, { message: 'MCP connection not found' });
    }

    // Completing a v3 installation never grants access, even in the inbox.
    if (source === 'sync' && installed.installVersion === 3) return;
  }

  if (current.includes(identifier) === enabled) return;
  if (!enabled) return current.filter((id) => id !== identifier);
  if (
    source === 'sync' &&
    agent.slug !== INBOX_SESSION_ID &&
    (agent.virtual || !current.some(isConnection))
  ) {
    return;
  }

  return [...current, identifier];
}

/**
 * Agent service implementation class
 */
export class AgentService extends BaseService {
  constructor(db: LobeChatDatabase, userId: string | null) {
    super(db, userId);
  }

  /**
   * Get the user's Agent list
   * @param page Page number, starting from 1
   * @param pageSize Items per page, maximum 100
   * @returns The user's Agent list
   */
  async queryAgents(request: GetAgentsRequest): ServiceResult<AgentListResponse> {
    this.log('info', '获取 Agent 列表', { request });

    const { keyword } = request;

    try {
      // Base filter: current user + exclude virtual agents (inbox, supervisor, etc.)
      const baseConditions = and(
        eq(agents.userId, this.userId),
        or(eq(agents.virtual, false), isNull(agents.virtual)),
      );

      const whereConditions = keyword
        ? and(baseConditions, ilike(agents.title, `%${keyword}%`))
        : baseConditions;

      const query = this.db.query.agents.findMany({
        ...processPaginationConditions(request),
        orderBy: desc(agents.createdAt),
        where: whereConditions,
      });

      const countQuery = this.db.select({ count: count() }).from(agents).where(whereConditions);

      const [agentsList, totalResult] = await Promise.all([query, countQuery]);

      this.log('info', `查询到 ${agentsList.length} 个 Agent`);

      return {
        agents: agentsList,
        total: totalResult[0]?.count ?? 0,
      };
    } catch (error) {
      this.handleServiceError(error, '获取 Agent 列表');
    }
  }

  /**
   * Create an agent
   * @param request Create request parameters
   * @returns Created Agent info
   */
  async createAgent(request: CreateAgentRequest): ServiceResult<AgentDetailResponse> {
    this.log('info', '创建智能体', { title: request.title });

    const workspaceEnabled = isWorkspaceEnabled();
    const hasInitialInstruction = Boolean(request.systemRole?.trim());

    try {
      const createdAgent = await this.db.transaction(async (tx) => {
        // Prepare creation data
        const newAgentData: NewAgent = {
          accessedAt: new Date(),
          avatar: request.avatar || null,
          chatConfig: (normalizeChatConfig(
            request.chatConfig as unknown as Record<string, unknown> | null | undefined,
          ) || null) as NewAgent['chatConfig'],
          createdAt: new Date(),
          description: request.description || null,
          id: idGenerator('agents'),
          model: request.model || null,
          openingMessage: request.openingMessage || null,
          openingQuestions: request.openingQuestions ?? [],
          params: request.params ?? {},
          plugins: request.plugins ?? [],
          provider: request.provider || null,
          slug: randomSlug(4), // Auto-generated slug
          systemRole: workspaceEnabled ? null : request.systemRole || null,
          title: request.title,
          updatedAt: new Date(),
          userId: this.userId,
        };

        // Insert into database
        const [inserted] = await tx.insert(agents).values(newAgentData).returning();
        this.log('info', 'Agent 创建成功', { id: inserted.id, slug: inserted.slug });

        return inserted;
      });

      if (workspaceEnabled && hasInitialInstruction) {
        try {
          const store = new ProjectWorkspaceStore(this.db, this.userId);
          await store.syncAgentInstructionFromAgentApi(createdAgent.id, request.systemRole, {
            isCreate: true,
          });
          return {
            ...createdAgent,
            systemRole: request.systemRole ?? null,
          };
        } catch (syncError) {
          await this.db
            .delete(agents)
            .where(and(eq(agents.id, createdAgent.id), eq(agents.userId, this.userId)));
          throw syncError;
        }
      }

      return createdAgent;
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new HTTPException(error.httpStatus, { message: error.message });
      }
      if (error instanceof HTTPException) {
        throw error;
      }
      this.handleServiceError(error, '创建 Agent');
    }
  }

  /**
   * Update an agent
   * @param request Update request parameters
   * @returns Updated Agent info
   */
  async updateAgent(request: UpdateAgentRequest): ServiceResult<AgentDetailResponse> {
    return this.applyAgentUpdate(request);
  }

  async updateAgentPlugins(
    id: string,
    patch: UpdateAgentPluginsRequest,
  ): ServiceResult<AgentDetailResponse> {
    const fields = 'userMcpChange' in patch ? {} : patch;
    return this.applyAgentUpdate({ ...fields, id }, patch);
  }

  private async applyAgentUpdate(
    request: UpdateAgentRequest | (AgentPatch & { id: string }),
    pluginPatch?: UpdateAgentPluginsRequest,
  ): ServiceResult<AgentDetailResponse> {
    this.log('info', '更新智能体', { id: request.id, title: request.title });

    const workspaceEnabled = isWorkspaceEnabled();

    try {
      // Plugin changes always target the current owner's rows, even with global update rights.
      const permissionResult = await this.resolveOperationPermission(
        'AGENT_UPDATE',
        pluginPatch ? { targetUserId: this.userId } : { targetAgentId: request.id },
      );

      if (!permissionResult.isPermitted) {
        throw this.createAuthorizationError(permissionResult.message || '无权更新此 Agent');
      }

      const { isInboxOrVirtual, updatedAgent } = await this.db.transaction(async (tx) => {
        const ownerId = pluginPatch ? this.userId : permissionResult.condition?.userId;
        const where = and(
          eq(agents.id, request.id),
          ownerId === undefined ? undefined : eq(agents.userId, ownerId),
        );
        const existingAgent = pluginPatch
          ? (await tx.select().from(agents).where(where).for('update'))[0]
          : await tx.query.agents.findFirst({ where });

        if (!existingAgent) {
          if (pluginPatch) throw this.createNotFoundError('Agent not found');
          throw this.createBusinessError(`Agent ID "${request.id}" 不存在`);
        }

        const isBuiltinInboxOrVirtual =
          existingAgent.slug === INBOX_SESSION_ID || existingAgent.virtual === true;

        if (request.systemRole !== undefined && isBuiltinInboxOrVirtual) {
          throw this.createBusinessError(
            'System instructions cannot be modified for inbox or virtual agents',
          );
        }

        // Only update fields actually provided in the request to avoid overwriting existing values with undefined
        const updateData: Record<string, unknown> = { updatedAt: new Date() };

        if (request.avatar !== undefined) updateData.avatar = request.avatar ?? null;
        // arckep (chat-next-redesign, E1): PATCH chatConfig — частичная правка поверх сохранённого
        if (request.chatConfig !== undefined)
          updateData.chatConfig = mergeChatConfig(
            existingAgent.chatConfig as Record<string, unknown> | null | undefined,
            request.chatConfig as unknown as Record<string, unknown> | null | undefined,
          );
        if (request.description !== undefined) updateData.description = request.description ?? null;
        if (request.model !== undefined) updateData.model = request.model ?? null;
        if (request.openingMessage !== undefined)
          updateData.openingMessage = request.openingMessage ?? null;
        if (request.openingQuestions !== undefined)
          updateData.openingQuestions = request.openingQuestions ?? [];
        if (pluginPatch) {
          const plugins = await resolveAgentPlugins(tx, existingAgent, pluginPatch);
          if (!plugins) {
            return { isInboxOrVirtual: isBuiltinInboxOrVirtual, updatedAgent: existingAgent };
          }
          // Older agents can exceed the limit. Let each targeted revocation reduce that list.
          const isRevocation =
            'userMcpChange' in pluginPatch &&
            !pluginPatch.userMcpChange.enabled &&
            plugins.length < (existingAgent.plugins?.length ?? 0);
          if (plugins.length > MAX_AGENT_PLUGINS && !isRevocation) {
            throw this.createBusinessError(
              `An agent can have at most ${MAX_AGENT_PLUGINS} plugins`,
            );
          }
          updateData.plugins = plugins;
        } else if (request.plugins !== undefined) updateData.plugins = request.plugins ?? [];
        if (request.provider !== undefined) updateData.provider = request.provider ?? null;
        if (request.systemRole !== undefined) {
          updateData.systemRole = workspaceEnabled ? null : (request.systemRole ?? null);
        }
        if (request.title !== undefined) updateData.title = request.title;

        // Merge params instead of fully overwriting
        if (request.params !== undefined) {
          const existingParams = (existingAgent.params as Record<string, unknown>) ?? {};
          const incomingParams = request.params ?? {};
          const mergedParams = { ...existingParams };

          for (const [key, value] of Object.entries(incomingParams)) {
            if (value === undefined) {
              delete mergedParams[key];
            } else {
              mergedParams[key] = value;
            }
          }

          updateData.params = mergedParams;
        }

        // Update database
        const [updated] = await tx.update(agents).set(updateData).where(where).returning();

        this.log('info', 'Agent 更新成功', { id: updated.id, slug: updated.slug });
        return { isInboxOrVirtual: isBuiltinInboxOrVirtual, updatedAgent: updated };
      });

      if (workspaceEnabled && !isInboxOrVirtual) {
        const ownerUserId = updatedAgent.userId || this.userId;
        if (request.systemRole !== undefined) {
          const store = new ProjectWorkspaceStore(this.db, ownerUserId);
          const syncRes = await store.syncAgentInstructionFromAgentApi(
            request.id,
            request.systemRole,
          );
          const effectiveSystemRole =
            !request.systemRole ||
            !request.systemRole.trim() ||
            syncRes.file?.loadMode === 'disabled'
              ? null
              : request.systemRole;
          return {
            ...updatedAgent,
            systemRole: effectiveSystemRole,
          };
        }

        const resolved = await resolveAgentSystemRoleFromWorkspace(
          this.db,
          ownerUserId,
          updatedAgent.id,
          updatedAgent.systemRole,
        );
        return {
          ...updatedAgent,
          systemRole: resolved.systemRole,
        };
      }

      return updatedAgent;
    } catch (error) {
      if (error instanceof WorkspaceError) {
        throw new HTTPException(error.httpStatus, { message: error.message });
      }
      if (error instanceof HTTPException) {
        throw error;
      }
      this.handleServiceError(error, '更新 Agent');
    }
  }

  /**
   * Delete an agent
   * @param request Delete request parameters
   */
  async deleteAgent(request: AgentDeleteRequest): ServiceResult<void> {
    this.log('info', '删除智能体', {
      agentId: request.agentId,
      migrateSessionTo: request.migrateSessionTo,
    });

    try {
      // Permission validation
      const permissionResult = await this.resolveOperationPermission('AGENT_DELETE', {
        targetAgentId: request.agentId,
      });

      if (!permissionResult.isPermitted) {
        throw this.createAuthorizationError(permissionResult.message || '无权删除此 Agent');
      }

      // Check if the Agent to be deleted exists
      const targetAgent = await this.db.query.agents.findFirst({
        where: eq(agents.id, request.agentId),
      });

      if (!targetAgent) {
        throw this.createBusinessError(`Agent ID ${request.agentId} 不存在`);
      }

      if (request.migrateSessionTo) {
        // Validate that the migration target Agent exists and belongs to the current user
        const migrateTarget = await this.db.query.agents.findFirst({
          where: and(eq(agents.id, request.migrateSessionTo), eq(agents.userId, this.userId)),
        });

        if (!migrateTarget) {
          throw this.createBusinessError(`迁移目标 Agent ID ${request.migrateSessionTo} 不存在`);
        }

        // B-1: Always clean up workspace files, revisions, proposals, managed KB, and S3 objects BEFORE deleting the agent
        await cleanupAgentWorkspaceBeforeDelete(
          this.db,
          targetAgent.userId || this.userId,
          request.agentId,
        );

        // Migrate session associations to the target Agent
        await this.migrateAgentSessions(request.agentId, request.migrateSessionTo);

        this.log('info', '会话迁移完成', {
          from: request.agentId,
          to: request.migrateSessionTo,
        });

        // After migration, delete the agent itself directly; sessions have been transferred so cascade delete is not needed
        await this.db
          .delete(agents)
          .where(and(eq(agents.id, request.agentId), eq(agents.userId, this.userId)));
      } else {
        // B-1: Always clean up workspace files, revisions, proposals, managed KB, and S3 objects BEFORE cascade deleting the agent
        await cleanupAgentWorkspaceBeforeDelete(
          this.db,
          targetAgent.userId || this.userId,
          request.agentId,
        );

        // No migration: reuse AgentModel.delete, which cascades deletion of associated sessions, messages, topics, etc.
        const agentModel = new AgentModel(this.db, this.userId);
        await agentModel.delete(request.agentId);
      }

      this.log('info', 'Agent 删除成功', { agentId: request.agentId });
    } catch (error) {
      this.handleServiceError(error, '删除 Agent');
    }
  }

  /**
   * Get Agent details by ID
   * @param agentId Agent ID
   * @returns Agent details
   */
  async getAgentById(agentId: string): ServiceResult<AgentDetailResponse | null> {
    this.log('info', '根据 ID 获取 Agent 详情', { agentId });

    try {
      // Permission validation
      const permissionResult = await this.resolveOperationPermission('AGENT_READ', {
        targetAgentId: agentId,
      });

      if (!permissionResult.isPermitted) {
        throw this.createAuthorizationError(permissionResult.message || '无权访问此 Agent');
      }

      if (!this.userId) {
        throw this.createAuthError('未登录，无法获取 Agent 详情');
      }

      // Reuse AgentModel methods to get the full Agent configuration
      const agentModel = new AgentModel(this.db, this.userId);
      const agent = await agentModel.getAgentConfigById(agentId);

      if (!agent || !agent.id) {
        this.log('warn', 'Agent 不存在', { agentId });
        return null;
      }

      if (isWorkspaceEnabled()) {
        const isBuiltinInboxOrVirtual = agent.slug === INBOX_SESSION_ID || agent.virtual === true;
        const resolved = isBuiltinInboxOrVirtual
          ? { systemRole: agent.systemRole }
          : await resolveAgentSystemRoleFromWorkspace(
              this.db,
              this.userId,
              agentId,
              agent.systemRole,
            );

        const rawAgent = agent as AgentDetailResponse & {
          knowledgeBases?: Array<{ type?: string | null }>;
        };
        const filteredKnowledgeBases = Array.isArray(rawAgent.knowledgeBases)
          ? rawAgent.knowledgeBases.filter((kb) => kb?.type !== 'project_workspace')
          : rawAgent.knowledgeBases;

        return {
          ...rawAgent,
          ...(filteredKnowledgeBases !== undefined
            ? { knowledgeBases: filteredKnowledgeBases }
            : {}),
          systemRole: resolved.systemRole,
        } as AgentDetailResponse;
      }

      return agent as AgentDetailResponse;
    } catch (error) {
      this.handleServiceError(error, '获取 Agent 详情');
    }
  }

  /**
   * Migrate an Agent's sessions to another Agent
   * @param fromAgentId Source Agent ID
   * @param toAgentId Target Agent ID
   * @private
   */
  private async migrateAgentSessions(fromAgentId: string, toAgentId: string): Promise<void> {
    this.log('info', '开始迁移会话', { fromAgentId, toAgentId });

    try {
      await this.db.transaction(async (tx) => {
        // Get all sessionIds associated with the source Agent
        const links = await tx
          .select({ sessionId: agentsToSessions.sessionId })
          .from(agentsToSessions)
          .where(
            and(
              eq(agentsToSessions.agentId, fromAgentId),
              eq(agentsToSessions.userId, this.userId),
            ),
          );

        if (links.length === 0) return;

        const sessionIds = links.map((l) => l.sessionId);

        // Delete source agent's association records, then insert new records pointing to the target agent
        // Directly updating agentId may violate the unique constraint, so use delete + insert instead
        await tx
          .delete(agentsToSessions)
          .where(
            and(
              eq(agentsToSessions.agentId, fromAgentId),
              eq(agentsToSessions.userId, this.userId),
            ),
          );

        // Check if the target agent is already associated with these sessions to avoid duplicate inserts
        const existingLinks = await tx
          .select({ sessionId: agentsToSessions.sessionId })
          .from(agentsToSessions)
          .where(
            and(
              eq(agentsToSessions.agentId, toAgentId),
              inArray(agentsToSessions.sessionId, sessionIds),
            ),
          );

        const existingSessionIds = new Set(existingLinks.map((l) => l.sessionId));
        const newSessionIds = sessionIds.filter((id) => !existingSessionIds.has(id));

        if (newSessionIds.length > 0) {
          await tx.insert(agentsToSessions).values(
            newSessionIds.map((sessionId) => ({
              agentId: toAgentId,
              sessionId,
              userId: this.userId,
            })),
          );
        }

        this.log('info', '迁移会话完成', { count: newSessionIds.length });
      });

      this.log('info', '会话迁移成功', { fromAgentId, toAgentId });
    } catch (error) {
      this.handleServiceError(error, '会话迁移');
    }
  }
}
