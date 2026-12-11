import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { authenticateToken, isSessionActive, sessionTokenFromRequest, type SafeUser } from './auth.ts';
import { config } from './config.ts';
import { bus } from './bus.ts';
import { getServer, listServers, recentActivity } from './db.ts';
import type { AppDeps } from './app-deps.ts';
import { normalizeLoopbackHost } from './util.ts';

interface ClientState {
  socket: WebSocket;
  selected: string | null;
  alive: boolean;
  user: SafeUser;
  tokenHash: string;
}

export interface Realtime {
  handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  close: () => void;
}

function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (config.allowedOrigins.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    const hostHeader = req.headers.host ?? '';
    if (!hostHeader) return false;
    const host = new URL(`http://${hostHeader}`);
    return (
      normalizeLoopbackHost(parsed.hostname) === normalizeLoopbackHost(host.hostname) &&
      parsed.port === host.port
    );
  } catch {
    return false;
  }
}

export function createRealtime(deps: AppDeps): Realtime {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const clients = new Set<ClientState>();

  const send = (client: ClientState, payload: unknown): void => {
    if (client.socket.readyState !== WebSocket.OPEN) return;
    // A client that cannot keep up must not grow the dashboard's memory
    // without limit. It reconnects and receives a fresh snapshot.
    if (client.socket.bufferedAmount > 4 * 1024 * 1024) {
      try {
        client.socket.terminate();
      } catch {
        // Already gone.
      }
      clients.delete(client);
      return;
    }
    try {
      client.socket.send(JSON.stringify(payload));
    } catch {
      // Broken clients are cleaned up by the close handler.
    }
  };

  const broadcast = (payload: unknown): void => {
    for (const client of clients) send(client, payload);
  };

  const unsubscribeLog = bus.onEvent('server:log', ({ serverId, lines }) => {
    for (const client of clients) {
      if (client.selected === serverId) send(client, { type: 'console', serverId, lines });
    }
  });
  const unsubscribeState = bus.onEvent('server:state', ({ serverId, runtime }) => {
    broadcast({ type: 'state', serverId, runtime });
  });
  const unsubscribeTunnel = bus.onEvent('tunnel:update', ({ serverId, tunnel }) => {
    broadcast({ type: 'tunnel', serverId, tunnel });
  });
  const unsubscribeMetrics = bus.onEvent('metrics:sample', ({ serverId, sample }) => {
    broadcast({ type: 'stats', serverId, sample });
  });
  const unsubscribeActivity = bus.onEvent('activity', (activity) => {
    broadcast({ type: 'activity', activity });
  });
  const unsubscribeBackup = bus.onEvent('backup:changed', ({ serverId }) => {
    broadcast({ type: 'backup', serverId });
  });
  const unsubscribeSchedule = bus.onEvent('schedule:changed', ({ serverId }) => {
    broadcast({ type: 'schedule', serverId });
  });
  const unsubscribeRun = bus.onEvent('schedule:run', (run) => {
    broadcast({ type: 'scheduleRun', run });
  });

  const attach = (socket: WebSocket, user: SafeUser, tokenHash: string): void => {
    const client: ClientState = { socket, selected: null, alive: true, user, tokenHash };
    clients.add(client);

    socket.on('pong', () => {
      client.alive = true;
    });

    const servers = listServers();
    const states: Record<string, unknown> = {};
    const tunnels: Record<string, unknown> = {};
    for (const server of servers) {
      states[server.id] = deps.processManager.getRuntime(server.id);
      tunnels[server.id] = deps.tunnelManager.getStatus(server.id, server);
    }
    send(client, {
      type: 'hello',
      version: config.version,
      user: { id: user.id, username: user.username, role: user.role },
      servers: servers.map((server) => ({
        id: server.id,
        name: server.name,
        port: server.port,
        gameType: server.gameType,
      })),
      states,
      tunnels,
      metrics: deps.metrics.snapshotAll(),
      activity: recentActivity(30),
    });

    socket.on('message', (raw) => {
      try {
        let message: unknown;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!message || typeof message !== 'object') return;
        const record = message as Record<string, unknown>;
        if (record.type === 'select') {
          const requested = typeof record.serverId === 'string' ? record.serverId : null;
          if (!requested) {
            client.selected = null;
            send(client, { type: 'snapshot', serverId: null, logs: [], tunnel: null, state: null, stats: [] });
            return;
          }
          const server = getServer(requested);
          if (!server) {
            client.selected = null;
            send(client, { type: 'snapshot', serverId: null, logs: [], tunnel: null, state: null, stats: [] });
            return;
          }
          client.selected = server.id;
          send(client, {
            type: 'snapshot',
            serverId: server.id,
            logs: deps.processManager.getLogs(server.id, 400),
            tunnel: deps.tunnelManager.getStatus(server.id, server),
            state: deps.processManager.getRuntime(server.id),
            stats: deps.metrics.getHistory(server.id),
          });
          return;
        }
        if (record.type === 'ping') {
          send(client, { type: 'pong', ts: new Date().toISOString() });
        }
      } catch (error) {
        // A failed select or a database error must not stop the dashboard.
        console.error('[realtime] Client message failed:', error);
      }
    });

    socket.on('close', () => {
      clients.delete(client);
    });
    socket.on('error', () => {
      clients.delete(client);
    });
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (!originAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const token = sessionTokenFromRequest(req);
    const session = token ? authenticateToken(token) : null;
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        attach(ws, session.user, session.tokenHash);
      } catch (error) {
        // The hello snapshot reads the database. Never let that stop the app.
        console.error('[realtime] Could not attach a client:', error);
        try {
          ws.close(1011, 'Could not open the console stream');
        } catch {
          ws.terminate();
        }
      }
    });
  };

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      try {
        // Revalidate the session so a logout or password change from another
        // browser also closes open realtime streams.
        if (!isSessionActive(client.tokenHash)) {
          send(client, { type: 'auth_expired' });
          try {
            client.socket.close(4001, 'Session ended');
          } catch {
            client.socket.terminate();
          }
          clients.delete(client);
          continue;
        }
        if (!client.alive) {
          client.socket.terminate();
          clients.delete(client);
          continue;
        }
        client.alive = false;
        client.socket.ping();
      } catch (error) {
        // A database or socket error must not stop the dashboard and every
        // console stream with it.
        console.error('[realtime] Heartbeat failed for one client:', error);
      }
    }
  }, 30_000);
  heartbeat.unref();

  const close = (): void => {
    clearInterval(heartbeat);
    unsubscribeLog();
    unsubscribeState();
    unsubscribeTunnel();
    unsubscribeMetrics();
    unsubscribeActivity();
    unsubscribeBackup();
    unsubscribeSchedule();
    unsubscribeRun();
    for (const client of clients) client.socket.terminate();
    clients.clear();
    wss.close();
  };

  return { handleUpgrade, close };
}
