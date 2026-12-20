import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';

import { BaseController } from '../common/base.controller';
import { ResponsesService } from '../services/responses.service';
import { BackgroundCommitSchema, BackgroundPrepareSchema } from '../types/backgroundTurns.type';
import type { CreateResponseRequest, ResponseStreamEvent } from '../types/responses.type';

/** Период SSE-комментария, пока событий нет (клиент студии ждёт чтение не дольше 120 с). */
const HEARTBEAT_MS = 15_000;

/**
 * Responses Controller
 * Handles OpenResponses API requests
 */
export class ResponsesController extends BaseController {
  async budgetCommit(c: Context): Promise<Response> {
    const userId = this.getUserId(c);
    if (!userId || this.getAuthType(c) !== 'arckep-service' || !c.req.header('X-Arckep-User-Id')) {
      return this.error(c, 'Studio service authentication required', 403);
    }
    const { budgetCommitSchema, BudgetConflict, commitBudget } =
      await import('@/server/modules/AgentRuntime/budgetCompletion');
    const input = budgetCommitSchema.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return this.error(c, 'Invalid budget delivery', 400);
    try {
      await commitBudget(await this.getDatabase(), userId, input.data);
      const { assistantMessageId, lastSeq, runId } = input.data;
      return c.json({ assistantMessageId, lastSeq, runId, status: 'committed' });
    } catch (error) {
      if (error instanceof BudgetConflict) return this.error(c, 'Assistant changed', 409);
      return this.error(c, 'Budget delivery unavailable', 503);
    }
  }

  async backgroundTurn(c: Context, action: 'prepare' | 'commit'): Promise<Response> {
    const userId = this.getUserId(c);
    if (!userId || this.getAuthType(c) !== 'arckep-service') {
      return this.error(c, 'Studio service authentication required', 403);
    }

    const body = await c.req.json().catch(() => null);
    try {
      const { BackgroundTurnsService } = await import('../services/backgroundTurns.service');
      const service = new BackgroundTurnsService(await this.getDatabase(), userId);
      if (action === 'prepare') {
        const input = BackgroundPrepareSchema.safeParse(body);
        if (!input.success) return this.error(c, 'Invalid background turn', 400);
        return c.json(await service.prepare(input.data));
      }
      const input = BackgroundCommitSchema.safeParse(body);
      if (!input.success) return this.error(c, 'Invalid background result', 400);
      return c.json(await service.commit(input.data));
    } catch (error) {
      // Drizzle exceptions may contain query parameters (including the full answer).
      if (error instanceof HTTPException) return this.error(c, error.message, error.status);
      return this.error(c, 'Background turn unavailable', 500);
    }
  }

  /**
   * POST /api/v1/responses
   * Create a model response (streaming or non-streaming)
   */
  async createResponse(c: Context): Promise<Response> {
    try {
      const body = await this.getBody<CreateResponseRequest>(c);
      if (
        body.search === 'url_context' &&
        (!body.stream ||
          body.service_tier != null ||
          body.studioTextFilesEnabled ||
          body.studioCodeFileContinueId ||
          body.data_guard_protected ||
          body.tools?.length ||
          body.instructions ||
          this.getAuthType(c) !== 'arckep-service' ||
          c.req.header('x-arckep-chat-source') !== 'studio')
      )
        return this.error(c, 'URL context requires an unprotected Studio message in Standard', 400);
      if (
        body.studioCodeFileContinueId &&
        (!body.stream ||
          !body.previous_response_id ||
          !body.studioTextFilesEnabled ||
          body.data_guard_protected ||
          this.getAuthType(c) !== 'arckep-service' ||
          c.req.header('x-arckep-chat-source') !== 'studio')
      )
        return this.error(c, 'File continuation is unavailable for this request', 400);
      const userId = this.getUserId(c);
      const db = await this.getDatabase();
      const service = new ResponsesService(db, userId);

      // Тема из previous_response_id — этого человека, иначе 404 до начала ответа
      await service.assertPreviousTopicAccess(body);
      service.assertPreviousTopicIdle(body);

      if (body.stream) {
        await service.preflightAttachments(body);
        return this.handleStreamingResponse(c, service, body);
      }

      const response = await service.createResponse(body);
      return c.json(response);
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** POST /api/v1/responses/:id/cancel — arckep: остановить ответ (chat-next-redesign, E2). */
  async cancelResponse(c: Context): Promise<Response> {
    try {
      const { id } = this.getParams<{ id: string }>(c);
      const userId = this.getUserId(c);
      const db = await this.getDatabase();
      const service = new ResponsesService(db, userId);
      return c.json(await service.cancelResponse(id));
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** GET /api/v1/responses/running — arckep (F8): темы, в которых ответ ещё идёт. */
  async listRunning(c: Context): Promise<Response> {
    try {
      const userId = this.getUserId(c);
      const db = await this.getDatabase();
      const service = new ResponsesService(db, userId);
      return c.json({ topics: service.listRunningTopics() });
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /** GET /api/v1/responses/:id — arckep (F8): состояние ответа темы (идёт, завершён, упал). */
  async getResponse(c: Context): Promise<Response> {
    try {
      const { id } = this.getParams<{ id: string }>(c);
      const userId = this.getUserId(c);
      const db = await this.getDatabase();
      const service = new ResponsesService(db, userId);
      const status = service.getResponseStatus(id);
      if (!status) return this.error(c, `No response for ${id}`, 404);
      return c.json(status);
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  /**
   * GET /api/v1/responses/:id/stream — arckep (F8): переподключиться к ответу темы — события
   * с начала и живой хвост; при `mode=wait` — ждать только завершения без истории (работает даже
   * когда история переполнилась). Нет ответа — 404 до открытия потока.
   */
  async streamResponse(c: Context): Promise<Response> {
    try {
      const { id } = this.getParams<{ id: string }>(c);
      const userId = this.getUserId(c);
      const db = await this.getDatabase();
      const service = new ResponsesService(db, userId);
      const status = service.getResponseStatus(id);
      if (c.req.query('mode') === 'wait') {
        if (!status) return this.error(c, `No response for ${id}`, 404);
        return this.streamEvents(c, (signal) => service.waitStreamingResponse(id, signal));
      }
      if (!status || !status.resumable) return this.error(c, `No response for ${id}`, 404);
      return this.streamEvents(c, (signal) => service.resumeStreamingResponse(id, signal));
    } catch (error) {
      return this.handleError(c, error);
    }
  }

  private handleStreamingResponse(
    c: Context,
    service: ResponsesService,
    params: CreateResponseRequest,
  ): Response {
    const studioWebChat =
      this.getAuthType(c) === 'arckep-service' && c.req.header('x-arckep-chat-source') === 'studio';
    return this.streamEvents(c, (signal) =>
      service.createStreamingResponse(params, signal, studioWebChat),
    );
  }

  /**
   * arckep (F8): общий SSE-поток для отправки и переподключения. Обрыв соединения клиента
   * отменяет только чтение (`signal`), сам ответ движок считает дальше. Пока модель молчит,
   * раз в HEARTBEAT_MS уходит SSE-комментарий, чтобы соединение студии не засыпало по таймауту.
   */
  private streamEvents(
    c: Context,
    run: (signal: AbortSignal) => AsyncGenerator<ResponseStreamEvent>,
  ): Response {
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      const heartbeat = setInterval(() => {
        if (controller.signal.aborted) return;
        stream.write(': keepalive\n\n').catch(() => undefined);
      }, HEARTBEAT_MS);
      try {
        for await (const event of run(controller.signal)) {
          if (controller.signal.aborted) break;
          await stream.writeSSE({
            data: JSON.stringify(event),
            event: event.type,
          });
        }
      } finally {
        clearInterval(heartbeat);
      }
    });
  }
}
