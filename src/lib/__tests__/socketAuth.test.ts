/**
 * @jest-environment node
 */

import { encode } from 'next-auth/jwt';
import {
  createSocketAuthMiddleware,
  parseCookieHeader,
  resolveSocketUser,
  SOCKET_UNAUTHORIZED,
} from '../socketAuth';

const SECRET = 'socket-auth-test-secret-at-least-32-characters';
const COOKIE = 'next-auth.session-token';
const SECURE_COOKIE = '__Secure-next-auth.session-token';

// Auth options for a production-like server: no dev bypass.
const prod = { secret: SECRET, devAuthBypassEnabled: false, secureCookie: false };

async function makeToken(
  claims: Record<string, unknown> = { email: 'student@example.edu', name: 'Student' },
  { secret = SECRET, maxAge }: { secret?: string; maxAge?: number } = {},
) {
  return encode({ token: claims, secret, ...(maxAge !== undefined ? { maxAge } : {}) });
}

describe('parseCookieHeader', () => {
  it('returns an empty map for a missing header', () => {
    expect(parseCookieHeader(undefined).size).toBe(0);
    expect(parseCookieHeader('').size).toBe(0);
  });

  it('parses multiple cookies, trims whitespace and decodes values', () => {
    const cookies = parseCookieHeader('a=1; b = two%20words ;c="quoted"');
    expect(cookies.get('a')).toBe('1');
    expect(cookies.get('b')).toBe('two words');
    expect(cookies.get('c')).toBe('quoted');
  });

  it('keeps the first occurrence of a duplicated cookie and skips junk', () => {
    const cookies = parseCookieHeader('x=first; junk; =novalue; x=second; bad=%E0%A4%A');
    expect(cookies.get('x')).toBe('first');
    expect(cookies.has('junk')).toBe(false);
    expect(cookies.get('bad')).toBe('%E0%A4%A');
  });

  it('keeps "=" characters inside values', () => {
    expect(parseCookieHeader('t=abc==').get('t')).toBe('abc==');
  });
});

describe('resolveSocketUser', () => {
  it('rejects a handshake with no cookie', async () => {
    await expect(resolveSocketUser({}, prod)).resolves.toBeNull();
  });

  it('rejects unrelated cookies', async () => {
    await expect(resolveSocketUser({ cookie: 'foo=bar; theme=dark' }, prod)).resolves.toBeNull();
  });

  it('accepts a valid session cookie and returns the signed-in identity', async () => {
    const token = await makeToken();
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, prod)).resolves.toEqual({
      email: 'student@example.edu',
      name: 'Student',
    });
  });

  it('reads the __Secure- cookie when secure cookies are in use (https deployments)', async () => {
    const token = await makeToken();
    const secure = { ...prod, secureCookie: true };
    await expect(resolveSocketUser({ cookie: `${SECURE_COOKIE}=${token}` }, secure)).resolves.toMatchObject({
      email: 'student@example.edu',
    });
    // The non-secure cookie name is not accepted when secure cookies are expected.
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, secure)).resolves.toBeNull();
  });

  it('reassembles a chunked session cookie', async () => {
    const token = await makeToken();
    const mid = Math.floor(token.length / 2);
    const cookie = `${COOKIE}.0=${token.slice(0, mid)}; ${COOKIE}.1=${token.slice(mid)}`;
    await expect(resolveSocketUser({ cookie }, prod)).resolves.toMatchObject({
      email: 'student@example.edu',
    });
  });

  it('rejects a token signed with a different secret', async () => {
    const token = await makeToken(undefined, { secret: 'a-completely-different-secret-of-32-chars!!' });
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, prod)).resolves.toBeNull();
  });

  it('rejects a tampered token', async () => {
    const token = await makeToken();
    const tampered = token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${tampered}` }, prod)).resolves.toBeNull();
  });

  it('rejects an expired token', async () => {
    const token = await makeToken(undefined, { maxAge: -120 });
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, prod)).resolves.toBeNull();
  });

  it('rejects a valid token that has no email', async () => {
    const token = await makeToken({ name: 'No Email' });
    await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, prod)).resolves.toBeNull();
  });

  it('rejects everything when no secret is configured', async () => {
    const token = await makeToken();
    await expect(
      resolveSocketUser({ cookie: `${COOKIE}=${token}` }, { ...prod, secret: '' }),
    ).resolves.toBeNull();
  });

  it('ignores client-supplied identity headers', async () => {
    await expect(
      resolveSocketUser({ 'x-user-email': 'admin@example.edu', origin: 'https://primer.example' } as any, prod),
    ).resolves.toBeNull();
  });

  describe('development auth bypass', () => {
    const dev = { secret: SECRET, devAuthBypassEnabled: true, devAuthEmail: 'dev-admin@primer.local', secureCookie: false };

    it('uses the dev identity when there is no session cookie', async () => {
      await expect(resolveSocketUser({}, dev)).resolves.toEqual({ email: 'dev-admin@primer.local', name: null });
    });

    it('still prefers a real signed-in identity', async () => {
      const token = await makeToken();
      await expect(resolveSocketUser({ cookie: `${COOKIE}=${token}` }, dev)).resolves.toMatchObject({
        email: 'student@example.edu',
      });
    });
  });
});

describe('createSocketAuthMiddleware', () => {
  function fakeSocket(headers: Record<string, string> = {}) {
    return { id: 'sock_1', request: { headers }, data: {} as { userEmail?: string; userName?: string | null } };
  }

  it('rejects an unauthenticated handshake with an "unauthorized" error', async () => {
    const socket = fakeSocket();
    const next = jest.fn();
    await createSocketAuthMiddleware(prod)(socket, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(next.mock.calls[0][0].message).toBe(SOCKET_UNAUTHORIZED);
    expect(socket.data.userEmail).toBeUndefined();
  });

  it('accepts an authenticated handshake and records the identity on socket.data', async () => {
    const token = await makeToken();
    const socket = fakeSocket({ cookie: `${COOKIE}=${token}` });
    const next = jest.fn();
    await createSocketAuthMiddleware(prod)(socket, next);
    expect(next).toHaveBeenCalledWith();
    expect(socket.data).toEqual({ userEmail: 'student@example.edu', userName: 'Student' });
  });
});
