import { randomUUID } from 'node:crypto';
import { bus } from '../bus.ts';
import { logActivity, updateServer } from '../db.ts';
import type { ServerConfig, TunnelLogLine, TunnelState, TunnelStatus } from '../types.ts';
import { httpError, nowIso } from '../util.ts';
import { getProvider, listProviders } from './providers.ts';
import type { TunnelProvider, TunnelSession } from './types.ts';

const MAX_TUNNEL_LOG_LINES = 150;

interface Entry {
  status: TunnelStatus;
  session: TunnelSession | null;
  abort: AbortController;
  expiryTimer: NodeJS.Timeout | null;
  provider: TunnelProvider;
}

interface TunnelManagerDeps {
  isRunning: (serverId: string) => boolean;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class TunnelManager {
  private entries = new Map<string, Entry>();
  private deps: TunnelManagerDeps;

  constructor(deps: TunnelManagerDeps) {
    this.deps = deps;
  }

  listProviderInfo() {
    return listProviders();
  }

  normalizeOptions(providerId: string, raw: Record<string, unknown>): Record<string, unknown> {
    const provider = getProvider(providerId);
    if (!provider) throw httpError(400, `Unknown tunnel provider "${providerId}"`, 'invalid_provider');
    const normalized: Record<string, unknown> = {};
    for (const option of provider.info.options) {
      const rawValue = raw[option.key];
      if (rawValue === undefined || rawValue === null) {
        normalized[option.key] = option.defaultValue;
        continue;
      }
      const value = rawValue;
      if (option.kind === 'number') {
        const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw httpError(400, `${option.label} must be a non-negative number`, 'invalid_options');
        }
        if (option.max !== undefined && parsed > option.max) {
          throw httpError(400, `${option.label} must be ${option.max} or less`, 'invalid_options');
        }
        normalized[option.key] = Math.floor(parsed);
      } else if (option.kind === 'boolean') {
        if (typeof value !== 'boolean') {
          throw httpError(400, `${option.label} must be true or false`, 'invalid_options');
        }
        normalized[option.key] = value;
      } else if (option.kind === 'select') {
        const text = String(value);
        const allowed = option.options?.some((item) => item.value === text);
        if (!allowed) throw httpError(400, `${option.label} has an invalid value`, 'invalid_options');
        normalized[option.key] = text;
      } else {
        normalized[option.key] = String(value).slice(0, 1000);
      }
    }
    return normalized;
  }

  private defaultStatus(server: ServerConfig | null, serverId: string): TunnelStatus {
    const providerId = server?.tunnelProvider ?? 'mock';
    const provider = getProvider(providerId);
    return {
      serverId,
      provider: providerId,
      providerLabel: provider?.info.label ?? providerId,
      state: 'disconnected',
      address: null,
      localTarget: `127.0.0.1:${server?.port ?? 0}`,
      startedAt: null,
      expiresAt: null,
      error: null,
      sessionId: null,
      logs: [],
    };
  }

  getStatus(serverId: string, server: ServerConfig | null): TunnelStatus {
    const entry = this.entries.get(serverId);
    if (!entry) return this.defaultStatus(server, serverId);
    return {
      ...entry.status,
      logs: entry.status.logs.slice(-MAX_TUNNEL_LOG_LINES),
      localTarget: `127.0.0.1:${server?.port ?? entry.status.localTarget.split(':')[1] ?? 0}`,
    };
  }

  private emit(entry: Entry): void {
    bus.emitEvent('tunnel:update', {
      serverId: entry.status.serverId,
      tunnel: this.getStatus(entry.status.serverId, null),
    });
  }

  private log(entry: Entry, text: string): void {
    const clean = text.replace(/\r/g, '').slice(0, 4000);
    const line: TunnelLogLine = { ts: nowIso(), text: clean };
    entry.status.logs.push(line);
    if (entry.status.logs.length > MAX_TUNNEL_LOG_LINES) {
      entry.status.logs.splice(0, entry.status.logs.length - MAX_TUNNEL_LOG_LINES);
    }
    this.emit(entry);
  }

  async start(server: ServerConfig, options: { auto?: boolean } = {}): Promise<TunnelStatus> {
    const existing = this.entries.get(server.id);
    if (existing && (existing.status.state === 'connecting' || existing.status.state === 'active')) {
      return this.getStatus(server.id, server);
    }
    if (!this.deps.isRunning(server.id)) {
      throw httpError(409, 'Start the server before you open a tunnel.', 'not_running');
    }
    const provider = getProvider(server.tunnelProvider);
    if (!provider) {
      throw httpError(400, `Unknown tunnel provider "${server.tunnelProvider}"`, 'invalid_provider');
    }
    const normalized = this.normalizeOptions(server.tunnelProvider, server.tunnelOptions);

    const entry: Entry = {
      status: {
        serverId: server.id,
        provider: provider.info.id,
        providerLabel: provider.info.label,
        state: 'connecting',
        address: null,
        localTarget: `127.0.0.1:${server.port}`,
        startedAt: null,
        expiresAt: null,
        error: null,
        sessionId: null,
        logs: [],
      },
      session: null,
      abort: new AbortController(),
      expiryTimer: null,
      provider,
    };
    this.entries.set(server.id, entry);
    this.log(
      entry,
      `${options.auto ? 'Auto-starting' : 'Starting'} ${provider.info.label} for ${server.name} (${entry.status.localTarget})`,
    );

    try {
      const session = await withTimeout(
        provider.start({
          serverId: server.id,
          serverName: server.name,
          host: '127.0.0.1',
          port: server.port,
          options: normalized,
          log: (line) => this.log(entry, line),
          signal: entry.abort.signal,
        }),
        60_000,
        'The tunnel provider did not report an address within 60 seconds.',
      );
      if (entry.abort.signal.aborted) {
        await session.stop().catch(() => {});
        throw new Error('Tunnel start was cancelled.');
      }
      entry.session = session;
      entry.status.state = 'active';
      entry.status.address = session.address;
      entry.status.startedAt = nowIso();
      entry.status.sessionId = randomUUID().slice(0, 8);
      if (session.resolvedOptions) {
        const resolved = session.resolvedOptions;
        const changed = Object.entries(resolved).some(
          ([key, value]) => server.tunnelOptions[key] !== value,
        );
        if (changed) {
          try {
            updateServer(server.id, { tunnelOptions: { ...normalized, ...resolved } });
          } catch (error) {
            console.warn(`[tunnel] Could not save tunnel settings for ${server.name}:`, error);
          }
        }
      }
      session.onExit?.((info) => {
        if (entry.abort.signal.aborted || entry.session !== session) return;
        entry.session = null;
        if (entry.expiryTimer) {
          clearTimeout(entry.expiryTimer);
          entry.expiryTimer = null;
        }
        entry.status.state = 'error';
        entry.status.error = `${provider.info.label} process exited unexpectedly (code ${info.code ?? 'unknown'}).`;
        entry.status.address = null;
        entry.status.startedAt = null;
        entry.status.expiresAt = null;
        entry.status.sessionId = null;
        this.log(entry, entry.status.error);
        logActivity(server.id, 'tunnel', 'error', entry.status.error);
      });
      // Only providers that declare a session expiry can time out. Unknown
      // saved options are dropped above, so the Local relay never expires.
      const ttlMinutes = Number(normalized.ttlMinutes ?? 0);
      if (Number.isFinite(ttlMinutes) && ttlMinutes > 0) {
        const expires = new Date(Date.now() + ttlMinutes * 60_000);
        entry.status.expiresAt = expires.toISOString();
        entry.expiryTimer = setTimeout(() => {
          entry.expiryTimer = null;
          void this.stop(server.id, 'session expired', server).catch(() => {});
        }, ttlMinutes * 60_000);
        entry.expiryTimer.unref();
      }
      this.log(entry, `Tunnel active at ${session.address}`);
      this.emit(entry);
      logActivity(
        server.id,
        'tunnel',
        'info',
        `${provider.info.label} tunnel opened at ${session.address}`,
      );
      return this.getStatus(server.id, server);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (entry.abort.signal.aborted) {
        // stop() cancelled this start and already published the disconnected
        // state; do not overwrite it with an error.
        return this.getStatus(server.id, server);
      }
      entry.status.state = 'error';
      entry.status.error = message;
      this.log(entry, `Tunnel failed: ${message}`);
      this.emit(entry);
      logActivity(server.id, 'tunnel', 'error', `Tunnel failed: ${message}`);
      throw httpError(502, message, 'tunnel_failed');
    }
  }

  async stop(
    serverId: string,
    reason: string,
    server?: ServerConfig | null,
  ): Promise<TunnelStatus> {
    const entry = this.entries.get(serverId);
    if (!entry) return this.defaultStatus(server ?? null, serverId);
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    entry.abort.abort();
    const previousState = entry.status.state;
    if (entry.session) {
      try {
        await entry.session.stop();
      } catch {
        this.log(entry, 'Tunnel process did not stop cleanly.');
      }
      entry.session = null;
    }
    entry.status.state = 'disconnected' as TunnelState;
    entry.status.address = null;
    entry.status.startedAt = null;
    entry.status.expiresAt = null;
    entry.status.error = null;
    entry.status.sessionId = null;
    this.log(entry, `Tunnel closed (${reason}).`);
    this.emit(entry);
    if (previousState === 'active') {
      logActivity(serverId, 'tunnel', 'info', `Tunnel closed (${reason})`);
    }
    return this.getStatus(serverId, server ?? null);
  }

  async autoStartIfConfigured(server: ServerConfig): Promise<void> {
    if (!server.autoTunnel) return;
    try {
      await this.start(server, { auto: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tunnel] Auto-start failed for ${server.name}: ${message}`);
    }
  }

  async handleServerStopped(serverId: string, server: ServerConfig | null): Promise<void> {
    const entry = this.entries.get(serverId);
    if (!entry) return;
    if (entry.status.state === 'disconnected') return;
    await this.stop(serverId, 'server stopped', server);
  }

  forget(serverId: string): void {
    const entry = this.entries.get(serverId);
    if (!entry) return;
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    entry.abort.abort();
    void entry.session?.stop().catch(() => {});
    this.entries.delete(serverId);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(
      Array.from(this.entries.keys()).map((serverId) => this.stop(serverId, 'dashboard shutdown')),
    );
  }
}
