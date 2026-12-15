import type { Context } from 'hono';

import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';

// Only handlers that can mutate connection settings, installation or assignment.
// A response is owned by the engine even if the calling HTTP client has gone away.
export function mcpWrite(
  c: Context,
  write: () => Promise<Response>,
  readOnly?: () => Promise<Response>,
) {
  return releaseTransition.optional(
    'mcp-rights',
    async () => {
      try {
        const response = await write();
        // Gateway rejection/timeout is tracked by its own phase. A closed
        // sandbox may reject an installation before even claiming an attempt.
        if (response.status === 500) releaseTransition.uncertainWrite();
        return response;
      } catch (error) {
        releaseTransition.uncertainWrite();
        throw error;
      }
    },
    readOnly ??
      (async () => c.json({ error: new TransitionClosed().message, success: false }, 503)),
  );
}
