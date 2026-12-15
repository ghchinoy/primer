/**
 * Shared-secret auth for the server's internal HTTP endpoints.
 *
 * `server.ts` handles `/api/toast` and `/api/socket-delegation-status` itself,
 * before Next.js, so `src/middleware.ts` never runs for them. Their only
 * legitimate callers are this server's own route handlers (backend agent
 * toasts, delegation status, diagnostics), which call the server over HTTP —
 * via the public URL in deployed environments, so a loopback-only check would
 * not work.
 *
 * The secret comes from PRIMER_INTERNAL_API_SECRET. If it is unset, the
 * server generates a random one at startup (`ensureInternalApiSecret`). Next
 * route handlers run in the same process, so they read the same value. Set it
 * explicitly when running several app instances behind one URL.
 */

import { randomBytes, timingSafeEqual } from 'crypto';
import type { IncomingHttpHeaders } from 'http';

export const INTERNAL_API_SECRET_ENV = 'PRIMER_INTERNAL_API_SECRET';
export const INTERNAL_API_HEADER = 'x-primer-internal-secret';

const MIN_SECRET_LENGTH = 32;

function currentSecret(): string | undefined {
  const value = process.env[INTERNAL_API_SECRET_ENV];
  return value && value.length >= MIN_SECRET_LENGTH ? value : undefined;
}

/**
 * Make sure a secret is available to this process. Call once at server
 * startup, before handling requests. Returns the secret in use.
 */
export function ensureInternalApiSecret(): string {
  const existing = currentSecret();
  if (existing) return existing;
  const generated = randomBytes(32).toString('hex');
  process.env[INTERNAL_API_SECRET_ENV] = generated;
  return generated;
}

/** Headers internal callers must send to the internal endpoints. */
export function internalApiHeaders(): Record<string, string> {
  const secret = currentSecret();
  return secret ? { [INTERNAL_API_HEADER]: secret } : {};
}

/**
 * Whether a request carries the internal secret. Fails closed when no secret
 * is configured. Uses a constant-time comparison.
 */
export function isInternalApiRequest(
  headers: IncomingHttpHeaders,
  secret: string | undefined = currentSecret(),
): boolean {
  if (!secret) return false;
  const provided = headers[INTERNAL_API_HEADER];
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
