import http from 'node:http';
import type { Duplex } from 'node:stream';
import { config, ensureDataDirs } from './config.ts';
import { db, getServer, listServers } from './db.ts';
import { bus } from './bus.ts';
import {
  bootstrapAdminFromEnv,
  cleanupExpiredSessions,
} from './auth.ts';
import { ProcessManager } from './process/manager.ts';
import { TunnelManager } from './tunnel/manager.ts';
import { MetricsSampler } from './metrics.ts';
import { BackupService } from './backup/service.ts';
import { FileService } from './files/service.ts';
import { SchedulerService } from './scheduler/service.ts';
import { Router } from './router.ts';
import { registerRoutes } from './routes/index.ts';
import { createRealtime } from './realtime.ts';
import { seedDemoServer } from './seed.ts';
import type { AppDeps } from './app-deps.ts';
import { sleep } from './util.ts';

async function main(): Promise<void> {
  ensureDataDirs();
  await bootstrapAdminFromEnv();
  cleanupExpiredSessions();

  const processManager = new ProcessManager();
  await processManager.recoverOrphans();

  const tunnelManager = new TunnelManager({
    isRunning: (serverId) => processManager.isRunning(serverId),
  });
  const metrics = new MetricsSampler(() => processManager.listRunningProcesses());
  const backupService = new BackupService({
    isActive: (serverId) => processManager.isActive(serverId),
    stopServer: async (server) => {
      await processManager.stop(server, { reason: 'backup restore' });
    },
  });
  const fileService = new FileService();
  const scheduler = new SchedulerService({ processManager, backupService });

  const deps: AppDeps = {
    processManager,
    tunnelManager,
    backupService,
    fileService,
    scheduler,
    metrics,
  };

  await seedDemoServer().catch((error: unknown) => {
    console.warn('[seed] Could not create the example server:', error);
  });

  const router = new Router();
  registerRoutes(router, deps);
  const realtime = createRealtime(deps);

  bus.onEvent('server:state', ({ serverId, runtime }) => {
    try {
      const server = getServer(serverId);
      if (!server) return;
      if (runtime.state === 'running') {
        void tunnelManager.autoStartIfConfigured(server);
      } else if (runtime.state === 'stopped' || runtime.state === 'crashed') {
        void tunnelManager.handleServerStopped(serverId, server);
      }
    } catch (error) {
      // A hook failure must not crash the process and every console with it.
      console.error('[servers] State hook failed:', error);
    }
  });

  const server = http.createServer((req, res) => {
    void router.handle(req, res);
  });
  server.on('upgrade', (req, socket, head) => {
    try {
      realtime.handleUpgrade(req, socket as Duplex, head);
    } catch (error) {
      console.error('[realtime] Upgrade failed:', error);
      socket.destroy();
    }
  });
  server.on('clientError', (_error, socket) => {
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  metrics.start();
  scheduler.start();
  const sessionCleanup = setInterval(() => {
    try {
      cleanupExpiredSessions();
    } catch (error) {
      console.error('[auth] Session cleanup failed:', error);
    }
  }, 60 * 60 * 1000);
  sessionCleanup.unref();

  const servers = listServers();
  console.log('');
  console.log(`  GSM Dashboard v${config.version}`);
  console.log(`  Web UI:  http://${config.host}:${config.port}`);
  console.log(`  Data:    ${config.dataDir}`);
  console.log(`  Servers: ${servers.length} configured`);
  console.log('');

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[gsm] ${signal} received. Stopping servers and tunnels...`);
    const forceExit = setTimeout(() => {
      console.error('[gsm] Shutdown timed out; exiting forcefully.');
      process.exit(1);
    }, 22_000);
    forceExit.unref();
    scheduler.stop();
    metrics.stop();
    clearInterval(sessionCleanup);
    realtime.close();
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      sleep(4000),
    ]);
    await Promise.race([
      Promise.allSettled([tunnelManager.shutdown(), processManager.shutdown()]),
      sleep(16_000),
    ]);
    try {
      db.close();
    } catch {
      // Ignore close errors.
    }
    console.log('[gsm] Shutdown complete.');
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((error: unknown) => {
  console.error('[gsm] Failed to start:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[gsm] Unhandled rejection:', reason);
});
