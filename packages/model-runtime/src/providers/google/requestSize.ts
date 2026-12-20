import type { Content, GenerateContentParameters } from '@google/genai';

import { assertJsonRequestSize } from '../../core/contextBuilders/jsonRequestSize';

// https://ai.google.dev/gemini-api/docs/image-understanding#inline-image
// Leave room for the SDK's wire envelope; the billing proxy checks the actual body.
export const GOOGLE_REQUEST_LIMIT_BYTES = 20_000_000 - 64 * 1024;

export class GoogleRequestTooLarge extends Error {
  readonly code = 'request_too_large';
  readonly retrySafe = false;
  readonly status = 413;

  constructor() {
    super(
      `The conversation exceeds the Gemini request size limit of ${GOOGLE_REQUEST_LIMIT_BYTES} bytes.`,
    );
  }
}

export function assertGoogleRequestSize(payload: GenerateContentParameters): void {
  // The AbortSignal is local transport state, never serialized into the body.
  const config = payload.config && { ...payload.config, abortSignal: undefined };
  assertJsonRequestSize(
    { ...payload, config },
    GOOGLE_REQUEST_LIMIT_BYTES,
    () => new GoogleRequestTooLarge(),
  );
}

/** Only Helium's server-collected copies may be omitted. Never change the stored
 * result, the user's own parts, or the byte arrays cached for a retry. */
export function fitHeliumToolFiles(payload: GenerateContentParameters & { contents: Content[] }) {
  const {
    abortSignal: _signal,
    systemInstruction,
    tools,
    toolConfig,
    safetySettings,
    ...generationConfig
  } = payload.config ?? {};
  // The Developer SDK wraps a string instruction and moves these fields out of
  // generationConfig. Count this envelope as well as the normal runtime limit.
  const body = {
    contents: payload.contents,
    generationConfig,
    safetySettings,
    systemInstruction:
      typeof systemInstruction === 'string'
        ? { parts: [{ text: systemInstruction }], role: 'user' }
        : systemInstruction,
    toolConfig,
    tools,
  };
  const fits = () => {
    try {
      assertGoogleRequestSize(payload);
      assertJsonRequestSize(body, GOOGLE_REQUEST_LIMIT_BYTES, () => new GoogleRequestTooLarge());
      return true;
    } catch (error) {
      if (!(error instanceof GoogleRequestTooLarge)) throw error;
      return false;
    }
  };
  if (fits()) return;
  const notices: Record<string, unknown>[] = [];
  for (const turn of payload.contents) {
    for (const part of turn.parts ?? []) {
      const reply = part.functionResponse;
      if (!reply?.parts?.length || !reply.response) continue;
      notices.push(reply.response);
      let skipped = 0;
      while (reply.parts?.length) {
        reply.parts.shift();
        if (!reply.parts.length) delete reply.parts;
        skipped++;
        reply.response.omittedFiles =
          (skipped === 1 ? 'Первый файл не поместился' : `Первые ${skipped} файла не поместились`) +
          ' в запрос. Сообщи пользователю, что не удалось просмотреть, и сохрани ссылки.';
        if (fits()) return;
      }
    }
  }
  // At the exact text-only boundary even the notice may not fit.
  for (const response of notices) delete response.omittedFiles;
  if (!fits()) throw new GoogleRequestTooLarge();
}
