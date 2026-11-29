import type { GenerateContentParameters } from '@google/genai';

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
