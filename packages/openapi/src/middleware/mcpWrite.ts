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
      const response = await write();
      // Transport errors are tracked by the gateway phase. A closed sandbox
      // may return 503 before even claiming an installation attempt.
      if (response.status === 500 || response.status === 408) releaseTransition.uncertainWrite();
      return response;
    },
    readOnly ??
      (async () => c.json({ error: new TransitionClosed().message, success: false }, 503)),
  );
}
