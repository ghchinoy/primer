/**
 * @jest-environment node
 *
 * End-to-end check of the handshake auth middleware against a real Socket.IO
 * server and client, over both transports. This mirrors the reported attack:
 * a non-browser client that sends the allowlisted Origin but no session cookie.
 */

import { createServer, type Server as HttpServer } from 'http';
import type { AddressInfo } from 'net';
import { Server as SocketIOServer } from 'socket.io';
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client';
import { encode } from 'next-auth/jwt';
import { createSocketAuthMiddleware } from '../socketAuth';

const SECRET = 'socket-auth-test-secret-at-least-32-characters';
const COOKIE = 'next-auth.session-token';

let httpServer: HttpServer;
let ioServer: SocketIOServer;
let url: string;
let handlerCalls: string[];
const clients: ClientSocket[] = [];

beforeAll(async () => {
  httpServer = createServer();
  ioServer = new SocketIOServer(httpServer, { path: '/api/socketio', addTrailingSlash: false });
  ioServer.use(createSocketAuthMiddleware({ secret: SECRET, devAuthBypassEnabled: false, secureCookie: false }));
  ioServer.on('connection', (socket) => {
    socket.emit('whoami', socket.data.userEmail);
    socket.on('agent.run', () => handlerCalls.push(`agent.run:${socket.data.userEmail}`));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

beforeEach(() => {
  handlerCalls = [];
});

afterEach(() => {
  while (clients.length) clients.pop()!.close();
});

afterAll(async () => {
  ioServer.close();
  await new Promise((resolve) => httpServer.close(resolve));
});

function connect(transport: 'websocket' | 'polling', headers: Record<string, string>) {
  const socket = connectClient(url, {
    path: '/api/socketio',
    transports: [transport],
    extraHeaders: { origin: url, ...headers },
    auth: { sessionId: 'any-made-up-id', userEmail: 'admin@example.edu' },
    reconnection: false,
    timeout: 5000,
  });
  clients.push(socket);
  return socket;
}

function outcome(socket: ClientSocket): Promise<{ connected: true; email: string } | { connected: false; error: string }> {
  return new Promise((resolve) => {
    socket.on('whoami', (email: string) => resolve({ connected: true, email }));
    socket.on('connect_error', (err) => resolve({ connected: false, error: err.message }));
  });
}

describe.each(['websocket', 'polling'] as const)('Socket.IO handshake auth over %s', (transport) => {
  it('rejects a client with no session cookie, even with the allowlisted Origin', async () => {
    const socket = connect(transport, {});
    await expect(outcome(socket)).resolves.toEqual({ connected: false, error: 'unauthorized' });
    // Events emitted by a rejected client never reach handlers.
    socket.emit('agent.run', {});
    await new Promise((r) => setTimeout(r, 100));
    expect(handlerCalls).toEqual([]);
  });

  it('rejects a forged session cookie', async () => {
    const socket = connect(transport, { cookie: `${COOKIE}=not-a-real-token` });
    await expect(outcome(socket)).resolves.toEqual({ connected: false, error: 'unauthorized' });
  });

  it('accepts a signed-in client and uses the cookie identity, not client-supplied fields', async () => {
    const token = await encode({ token: { email: 'student@example.edu', name: 'Student' }, secret: SECRET });
    const socket = connect(transport, { cookie: `${COOKIE}=${token}` });
    await expect(outcome(socket)).resolves.toEqual({ connected: true, email: 'student@example.edu' });

    socket.emit('agent.run', {});
    await new Promise((r) => setTimeout(r, 100));
    expect(handlerCalls).toEqual(['agent.run:student@example.edu']);
  });
});
