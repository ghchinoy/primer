/**
 * Socket.IO handshake authentication.
 *
 * The Socket.IO server is attached directly to the Node HTTP server in
 * `server.ts`, so requests to `/api/socketio` never pass through Next.js
 * middleware (`src/middleware.ts`). Without this check, any client that sends
 * an allowlisted `Origin` header could connect without signing in.
 *
 * This module authenticates the handshake with the same NextAuth JWT session
 * cookie the rest of the app uses, and records the signed-in identity on
 * `socket.data`. Handlers must take user identity from `socket.data`, never
 * from client-supplied fields such as `socket.handshake.auth.userEmail`.
 */

import type { IncomingHttpHeaders } from 'http';
import { getToken } from 'next-auth/jwt';
import { env } from '@/config/env';
import { getDevAuthEmail, isDevAuthBypassEnabled } from '@/lib/devAuth';
import { createModuleLogger } from '@/lib/logger';

const logger = createModuleLogger('socket-auth');

export interface SocketUser {
  email: string;
  name: string | null;
}

/** Error message sent to clients whose handshake fails authentication. */
export const SOCKET_UNAUTHORIZED = 'unauthorized';

/**
 * Parse a raw `Cookie` header into a Map.
 *
 * `getToken` expects `req.cookies` (as Next.js provides), which a raw Node
 * request does not have. A Map is one of the shapes NextAuth's SessionStore
 * accepts, and it lets chunked session cookies (`…session-token.0`, `.1`)
 * be reassembled.
 */
export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;

  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name || cookies.has(name)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // Leave malformed percent-encoding as-is; decoding the JWT will fail.
    }
    cookies.set(name, value);
  }
  return cookies;
}

export interface ResolveSocketUserOptions {
  /** NextAuth secret used to decrypt the session JWT. */
  secret?: string;
  /** Whether the development auth bypass is active. */
  devAuthBypassEnabled?: boolean;
  /** Email used for the development auth bypass identity. */
  devAuthEmail?: string;
  /** Override cookie security detection (defaults to NextAuth's own logic). */
  secureCookie?: boolean;
}

/**
 * Resolve the signed-in user from handshake headers.
 *
 * Returns null when there is no valid NextAuth session token and the
 * development auth bypass is not active. The bypass can only be active
 * outside production (see `isDevAuthBypassEnabled`).
 */
export async function resolveSocketUser(
  headers: IncomingHttpHeaders,
  options: ResolveSocketUserOptions = {},
): Promise<SocketUser | null> {
  const {
    secret = env.NEXTAUTH_SECRET,
    devAuthBypassEnabled = isDevAuthBypassEnabled(),
    devAuthEmail = getDevAuthEmail(),
    secureCookie,
  } = options;

  let token: Awaited<ReturnType<typeof getToken>> = null;
  if (secret) {
    try {
      token = await getToken({
        req: { headers, cookies: parseCookieHeader(headers.cookie) } as any,
        secret,
        ...(secureCookie !== undefined ? { secureCookie } : {}),
      });
    } catch (err) {
      logger.warn({ err }, 'Failed to decode socket session token');
      token = null;
    }
  }

  if (token && typeof token.email === 'string' && token.email) {
    return {
      email: token.email,
      name: typeof token.name === 'string' ? token.name : null,
    };
  }

  if (devAuthBypassEnabled) {
    return { email: devAuthEmail, name: null };
  }

  return null;
}

/** Minimal shape of a Socket.IO socket needed by the middleware. */
interface HandshakeSocket {
  id: string;
  request: { headers: IncomingHttpHeaders };
  data: { userEmail?: string; userName?: string | null };
}

/**
 * Create a Socket.IO `io.use()` middleware that rejects unauthenticated
 * handshakes and stores the signed-in identity on `socket.data`.
 */
export function createSocketAuthMiddleware(options: ResolveSocketUserOptions = {}) {
  return async (socket: HandshakeSocket, next: (err?: Error) => void): Promise<void> => {
    try {
      const user = await resolveSocketUser(socket.request.headers, options);
      if (!user) {
        logger.warn({ socketId: socket.id }, 'Rejected unauthenticated socket connection');
        return next(new Error(SOCKET_UNAUTHORIZED));
      }
      socket.data.userEmail = user.email;
      socket.data.userName = user.name;
      next();
    } catch (err) {
      logger.error({ err, socketId: socket.id }, 'Socket authentication failed');
      next(new Error(SOCKET_UNAUTHORIZED));
    }
  };
}
