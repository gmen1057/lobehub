import { TRPCError } from '@trpc/server';

import type { AgentModel } from '@/database/models/agent';
import type { LobeChatDatabase } from '@/database/type';
import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';

// AgentModel.getBuiltinAgent can migrate a legacy session or insert a new agent.
// During a pause only a row already provisioned for this owner can be read.
export const findStoredBuiltin = (db: LobeChatDatabase, userId: string, slug: string) =>
  db.query.agents.findFirst({
    where: (agent, { and, eq }) => and(eq(agent.slug, slug), eq(agent.userId, userId)),
  });

export function loadBuiltin(db: LobeChatDatabase, userId: string, model: AgentModel, slug: string) {
  return releaseTransition.optional(
    'mcp-rights',
    () => model.getBuiltinAgent(slug),
    async () => {
      const stored = await findStoredBuiltin(db, userId, slug);
      if (stored) return stored;
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: new TransitionClosed().message });
    },
  );
}
