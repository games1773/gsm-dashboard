import net from 'node:net';
import os from 'node:os';
import type { TunnelProvider, TunnelSession } from './types.ts';

function firstLanAddress(): string | null {
  const interfaces = os.networkInterfaces();
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return null;
}

function probeTarget(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.setTimeout(900);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

/**
 * Zero-configuration loopback/LAN relay. This is a real TCP forwarder: it
 * listens on a fresh port and pipes every connection to the game server, which
 * makes tunnel flows testable completely offline. It is not a public tunnel.
 */
export const mockProvider: TunnelProvider = {
  info: {
    id: 'mock',
    label: 'Local relay (built-in)',
    description:
      'Real TCP relay on a second local port. Works offline for testing the tunnel UI and sharing on your LAN. Not reachable from the internet.',
    kind: 'builtin',
    requiresBinary: null,
    setupHint: 'No install needed. Choose "LAN" binding to share the relay with devices on your network.',
    options: [
      {
        key: 'bind',
        label: 'Listen on',
        kind: 'select',
        defaultValue: 'loopback',
        options: [
          { value: 'loopback', label: 'Loopback only (127.0.0.1)' },
          { value: 'lan', label: 'LAN (0.0.0.0, shows LAN address)' },
        ],
        help: 'LAN binding exposes the relay to your local network, not the internet.',
      },
      {
        key: 'relayPort',
        label: 'Relay port',
        kind: 'number',
        defaultValue: 0,
        min: 0,
        max: 65535,
        help: '0 picks a free port once and keeps it for this server. Set a port to choose one yourself.',
      },
    ],
  },
  async start(context): Promise<TunnelSession> {
    const bindLan = context.options.bind === 'lan';
    const requestedPort = Number(context.options.relayPort ?? 0);
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new Error('Relay port must be between 1 and 65535, or 0 for automatic.');
    }
    const sockets = new Set<net.Socket>();
    const relay = net.createServer((socket) => {
      sockets.add(socket);
      socket.setNoDelay(true);
      context.log(`Relay accepted connection from ${socket.remoteAddress ?? 'unknown'}`);
      let upstream: net.Socket | null = null;
      let closed = false;
      const closeBoth = () => {
        if (closed) return;
        closed = true;
        socket.destroy();
        upstream?.destroy();
      };
      socket.on('error', closeBoth);
      socket.on('close', closeBoth);
      upstream = net.connect({ host: context.host, port: context.port });
      sockets.add(upstream);
      upstream.on('error', (error) => {
        context.log(`Relay could not reach ${context.host}:${context.port}: ${error.message}`);
        closeBoth();
      });
      upstream.on('close', closeBoth);
      upstream.once('connect', () => {
        context.log(`Relay connected to ${context.host}:${context.port}`);
        socket.pipe(upstream!);
        upstream!.pipe(socket);
      });
    });

    const onAbort = () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      relay.close();
    };
    context.signal.addEventListener('abort', onAbort, { once: true });

    try {
      await new Promise<void>((resolve, reject) => {
        relay.once('error', reject);
        relay.listen(requestedPort, bindLan ? '0.0.0.0' : '127.0.0.1', () => resolve());
      });
    } catch (error) {
      if (requestedPort > 0 && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new Error(
          `Relay port ${requestedPort} is already in use. Stop the other program or choose a different relay port.`,
        );
      }
      throw error;
    }
    const addressInfo = relay.address();
    const relayPort = addressInfo && typeof addressInfo === 'object' ? addressInfo.port : 0;
    const reachable = await probeTarget(context.host, context.port);
    context.log(`Local relay listening on ${bindLan ? '0.0.0.0' : '127.0.0.1'}:${relayPort}`);
    context.log(
      reachable
        ? `Target ${context.host}:${context.port} accepted a test connection.`
        : `Target ${context.host}:${context.port} is not accepting connections yet. The relay will keep trying per client.`,
    );

    let displayHost = '127.0.0.1';
    if (bindLan) {
      const lan = firstLanAddress();
      if (lan) {
        displayHost = lan;
      } else {
        context.log('No LAN IPv4 address found; using loopback in the share address.');
      }
    }
    const address = `${displayHost}:${relayPort}`;

    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      context.signal.removeEventListener('abort', onAbort);
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        relay.close(() => resolve());
        setTimeout(resolve, 1500);
      });
    };

    return { address, stop, resolvedOptions: { relayPort } };
  },
};
