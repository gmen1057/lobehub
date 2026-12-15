import { TRPCError } from '@trpc/server';

import { releaseTransition, TransitionClosed } from '@/server/services/releaseTransition';

/**
 * This is your entry point to setup the root configuration for tRPC on the server.
 * - `initTRPC` should only be used once per app.
 * - We export only the functionality that we use so we can enforce which base procedures should be used
 *
 * Learn how to create protected base procedures and other things below:
 * @link https://trpc.io/docs/v11/router
 * @link https://trpc.io/docs/v11/procedures
 */
import { openTelemetry } from '../middleware/openTelemetry';
import { userAuth } from '../middleware/userAuth';
import { trpc } from './init';
import { changesMcpRights } from './mcpRights';
import { oidcAuth } from './middleware/oidcAuth';

/**
 * Create a router
 * @link https://trpc.io/docs/v11/router
 */
export const router = trpc.router;

/**
 * Create an unprotected procedure
 * @link https://trpc.io/docs/v11/procedures
 **/
const baseProcedure = trpc.procedure.use(openTelemetry);

export const publicProcedure = baseProcedure;

// procedure that asserts that the user is logged in
export const authedProcedure = baseProcedure
  .use(oidcAuth)
  .use(userAuth)
  .use(async (opts) => {
    if (opts.type !== 'mutation' || !changesMcpRights(opts.path)) return opts.next();
    if (opts.path === 'session.updateSessionConfig' || opts.path === 'user.updateSettings') {
      const input = (await opts.getRawInput()) as { tool?: unknown; value?: { plugins?: unknown } };
      if (input?.value?.plugins === undefined && input?.tool === undefined) return opts.next();
    }
    return releaseTransition.optional(
      'mcp-rights',
      async () => {
        const result = await opts.next();
        if (
          !result.ok &&
          ['INTERNAL_SERVER_ERROR', 'TIMEOUT', 'CLIENT_CLOSED_REQUEST'].includes(result.error.code)
        )
          releaseTransition.uncertainWrite();
        return result;
      },
      async () => {
        throw new TRPCError({
          code: 'SERVICE_UNAVAILABLE',
          message: new TransitionClosed().message,
        });
      },
    );
  });

/**
 * Create a server-side caller
 * @link https://trpc.io/docs/v11/server/server-side-calls
 */
export const createCallerFactory = trpc.createCallerFactory;
