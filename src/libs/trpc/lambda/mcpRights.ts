// Mounted names in the authenticated lambda and mobile routers. Queries and
// ordinary chat/session metadata are independent of connector provisioning.
const operations = new Set([
  'agent.createAgent',
  'agent.createAgentOnly',
  'agent.duplicateAgent',
  'agent.getBuiltinAgent', // Query with a read-only fallback in loadBuiltin.
  'agent.removeAgent',
  'group.batchCreateAgentsInGroup',
  'group.createGroupWithMembers',
  'group.deleteGroup',
  'group.duplicateGroup',
  'group.removeAgentsFromGroup',
  'group.updateAgentInGroup',
  'session.batchCreateSessions',
  'session.cloneSession',
  'session.createSession',
  'session.removeAllSessions',
  'session.removeSession',
  'session.updateSessionConfig',
  'user.updateSettings',
]);

export const changesMcpRights = (path: string) =>
  path.startsWith('plugin.') ||
  path.startsWith('klavis.') ||
  path.startsWith('importer.') ||
  operations.has(path);
