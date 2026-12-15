import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';

import { getAllScopePermissions, getScopePermissions } from '@/utils/rbac';

import { AgentController } from '../controllers/agent.controller';
import { ArckepController } from '../controllers/arckep.controller';
import { requireAuth } from '../middleware/auth';
import { mcpWrite } from '../middleware/mcpWrite';
import { requireAnyPermission } from '../middleware/permission-check';
import { PaginationQuerySchema } from '../types';
import {
  AgentIdParamSchema,
  CreateAgentRequestSchema,
  UpdateAgentPluginsRequestSchema,
  UpdateAgentRequestSchema,
} from '../types/agent.type';

// Agent-related routes
const AgentRoutes = new Hono();

/**
 * Get the list of Agents in the system
 * GET /api/v1/agents
 * Requires Agent read permission
 */
AgentRoutes.get(
  '/',
  requireAuth,
  requireAnyPermission(
    getScopePermissions('AGENT_READ', ['ALL', 'OWNER']),
    'You do not have permission to view the Agent list',
  ),
  zValidator('query', PaginationQuerySchema),
  async (c) => {
    const controller = new AgentController();
    return await controller.queryAgents(c);
  },
);

/**
 * Create an Agent
 * POST /api/v1/agents
 * Requires Agent create permission
 */
AgentRoutes.post(
  '/',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_CREATE'),
    'You do not have permission to create Agent',
  ),
  zValidator('json', CreateAgentRequestSchema),
  async (c) => {
    const controller = new AgentController();
    return mcpWrite(c, () => controller.createAgent(c));
  },
);

/**
 * arckep: помощник по умолчанию («Arckep Помощник»), создаётся при первом обращении.
 * GET /api/v1/agents/inbox — объявлен до '/:id', иначе его перехватит параметр.
 * Requires Agent read permission
 */
AgentRoutes.get(
  '/inbox',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_READ'),
    'You do not have permission to view the Agent details',
  ),
  async (c) => {
    const controller = new ArckepController();
    return await controller.getInboxAgent(c);
  },
);

// arckep: базы знаний помощника (Phase 4). Объявлены до '/:id', как и '/inbox'.
AgentRoutes.get(
  '/:id/knowledge-bases',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_READ'),
    'You do not have permission to view the Agent details',
  ),
  async (c) => {
    const controller = new ArckepController();
    return await controller.getAgentKnowledgeBases(c);
  },
);
AgentRoutes.post(
  '/:id/knowledge-bases',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_UPDATE'),
    'You do not have permission to update Agent',
  ),
  async (c) => {
    const controller = new ArckepController();
    return await controller.linkAgentKnowledgeBase(c);
  },
);
AgentRoutes.delete(
  '/:id/knowledge-bases/:kbId',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_UPDATE'),
    'You do not have permission to update Agent',
  ),
  async (c) => {
    const controller = new ArckepController();
    return await controller.unlinkAgentKnowledgeBase(c);
  },
);

/**
 * Get Agent details by ID
 * GET /api/v1/agents/:id
 * Requires Agent read permission
 */
AgentRoutes.get(
  '/:id',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_READ'),
    'You do not have permission to view the Agent details',
  ),
  zValidator('param', AgentIdParamSchema),
  async (c) => {
    const controller = new AgentController();
    return await controller.getAgentById(c);
  },
);

// Keep this route separate. Older engines would strip preserveUserMcp from a regular PATCH.
AgentRoutes.patch(
  '/:id/plugins',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_UPDATE'),
    'You do not have permission to update Agent',
  ),
  zValidator('param', AgentIdParamSchema),
  zValidator('json', UpdateAgentPluginsRequestSchema),
  async (c) => mcpWrite(c, () => new AgentController().updateAgentPlugins(c)),
);

/**
 * Update an Agent
 * PATCH /api/v1/agents/:id
 * Requires Agent update permission
 */
AgentRoutes.patch(
  '/:id',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_UPDATE'),
    'You do not have permission to update Agent',
  ),
  zValidator('param', AgentIdParamSchema),
  zValidator('json', UpdateAgentRequestSchema),
  async (c) => {
    const controller = new AgentController();
    return c.req.valid('json').plugins === undefined
      ? controller.updateAgent(c)
      : mcpWrite(c, () => controller.updateAgent(c));
  },
);

/**
 * Delete an Agent
 * DELETE /api/v1/agents/:id
 * Requires Agent delete permission (admin only)
 */
AgentRoutes.delete(
  '/:id',
  requireAuth,
  requireAnyPermission(
    getAllScopePermissions('AGENT_DELETE'),
    'You do not have permission to delete Agent',
  ),
  zValidator('param', AgentIdParamSchema),
  async (c) => {
    const controller = new AgentController();
    return mcpWrite(c, () => controller.deleteAgent(c));
  },
);

export default AgentRoutes;
