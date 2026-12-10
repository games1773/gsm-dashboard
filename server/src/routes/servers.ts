import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { config } from '../config.ts';
import {
  deleteServerRecord,
  getServer,
  insertServer,
  listServers,
  logActivity,
  updateServer,
} from '../db.ts';
import { ensureDemoFiles } from '../templates/demo.ts';
import { getProvider } from '../tunnel/providers.ts';
import { serverRoot } from '../paths.ts';
import {
  asRecord,
  formatBytes,
  httpError,
  optionalBool,
  parseCommandLine,
  requireInt,
  requireString,
  sendJson,
} from '../util.ts';
import {
  downloadMinecraftServer,
  listMinecraftVersions,
  syncMinecraftServerProperties,
  writeMinecraftSetup,
} from '../minecraft/versions.ts';
import { downloadPaperServer, listPaperVersions } from '../minecraft/paper.ts';
import {
  assertGeyserPaperVersion,
  configureGeyser,
  geyserNeedsVia,
  installPaperPlugins,
  nextBedrockPort,
  readGeyserBedrockPort,
  resolvePaperPlugins,
  setGeyserBedrockPort,
  type ResolvedPaperPlugin,
} from '../minecraft/plugins.ts';
import type { ServerConfig } from '../types.ts';
import { presentServer } from './presenter.ts';

const GAME_TYPE_PATTERN = /^[a-z0-9_-]{1,32}$/;
const PROVIDER_PATTERN = /^[a-z0-9_-]{1,32}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function getServerOr404(id: string): ServerConfig {
  const server = getServer(id);
  if (!server) throw httpError(404, 'Server not found', 'server_not_found');
  return server;
}

function parseEnv(raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(400, 'Environment variables must be an object', 'invalid_input');
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 100) throw httpError(400, 'Too many environment variables (limit 100)', 'invalid_input');
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw httpError(400, `Invalid environment variable name: ${key}`, 'invalid_input');
    }
    if (typeof value !== 'string') {
      throw httpError(400, `Environment variable ${key} must be a string`, 'invalid_input');
    }
    if (value.length > 4000 || value.includes('\u0000')) {
      throw httpError(400, `Environment variable ${key} has an invalid value`, 'invalid_input');
    }
    result[key] = value;
  }
  return result;
}

function parseStopCommand(raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string') throw httpError(400, 'Stop command must be text', 'invalid_input');
  if (raw.length > 200) throw httpError(400, 'Stop command is too long', 'invalid_input');
  if (/[\r\n\u0000]/.test(raw)) throw httpError(400, 'Stop command must be a single line', 'invalid_input');
  return raw.trim();
}

function validateTunnelProvider(raw: unknown, deps: AppDeps): string {
  const providerId =
    raw === undefined ? 'mock' : requireString(raw, 'Tunnel provider', { pattern: PROVIDER_PATTERN, max: 32 });
  if (!getProvider(providerId)) throw httpError(400, 'Unknown tunnel provider', 'invalid_provider');
  return providerId;
}

function assertStartAllowed(server: ServerConfig, deps: AppDeps): void {
  const conflict = listServers().find(
    (other) =>
      other.id !== server.id &&
      other.port === server.port &&
      deps.processManager.isActive(other.id),
  );
  if (conflict) {
    throw httpError(
      409,
      `Port ${server.port} is already used by running server "${conflict.name}". Change one of the ports first.`,
      'port_conflict',
    );
  }
}

function nextFreePort(base: number, taken: Set<number>): number {
  for (let offset = 1; offset < 1000; offset += 1) {
    const candidate = base + offset;
    if (candidate > 65535) break;
    if (!taken.has(candidate)) return candidate;
  }
  for (let candidate = 1024; candidate < 65535; candidate += 1) {
    if (!taken.has(candidate)) return candidate;
  }
  throw httpError(409, 'No free port available', 'port_conflict');
}

/** Bedrock ports already written into a Geyser config on this dashboard. */
async function usedBedrockPorts(): Promise<Map<number, string>> {
  const used = new Map<number, string>();
  await Promise.all(
    listServers().map(async (server) => {
      const port = await readGeyserBedrockPort(serverRoot(server.id));
      if (port !== null && !used.has(port)) used.set(port, server.name);
    }),
  );
  return used;
}

export function registerServerRoutes(router: Router, deps: AppDeps): void {
  const pm = deps.processManager;

  router.add('GET', '/api/minecraft/versions', async (ctx) => {
    const software = (ctx.query.get('software') ?? 'vanilla').trim().toLowerCase();
    if (software === 'paper') {
      sendJson(ctx.res, 200, await listPaperVersions());
      return;
    }
    if (software !== 'vanilla') {
      throw httpError(400, 'Unknown Minecraft server software', 'invalid_software');
    }
    sendJson(ctx.res, 200, await listMinecraftVersions());
  });

  router.add('GET', '/api/servers', (ctx) => {
    const servers = listServers().map((server) => presentServer(server, deps));
    sendJson(ctx.res, 200, { servers });
  });

  router.add('POST', '/api/servers', async (ctx) => {
    const body = await ctx.body();
    if (body.minecraftVersion !== undefined) {
      // Java-only creation: download the official Mojang jar and write the
      // files the server needs, after the user accepts the EULA.
      if (body.acceptEula !== true) {
        throw httpError(
          400,
          'Accept the Minecraft EULA before the server can be created.',
          'eula_required',
        );
      }
      const name = requireString(body.name, 'Server name', { min: 1, max: 60 });
      const description =
        body.description === undefined
          ? ''
          : requireString(body.description, 'Description', { min: 0, max: 300, trim: true });
      const version = requireString(body.minecraftVersion, 'Minecraft version', {
        pattern: /^[0-9][A-Za-z0-9._-]{0,31}$/,
        max: 32,
      });
      const software =
        body.minecraftSoftware === undefined
          ? 'vanilla'
          : (requireString(body.minecraftSoftware, 'Server software', {
              pattern: /^(vanilla|paper)$/,
            }) as 'vanilla' | 'paper');
      const addGeyser = optionalBool(body.addGeyser, 'Geyser') ?? false;
      const addViaVersion = optionalBool(body.addViaVersion, 'ViaVersion') ?? false;
      const addViaBackwards = optionalBool(body.addViaBackwards, 'ViaBackwards') ?? false;
      if (software !== 'paper' && (addGeyser || addViaVersion || addViaBackwards)) {
        throw httpError(
          400,
          'Geyser and Via plugins need Paper. Choose Paper or turn off the plugin options.',
          'plugins_require_paper',
        );
      }
      if (addGeyser) assertGeyserPaperVersion(version);
      const geyserPort = addGeyser
        ? requireInt(body.geyserPort ?? 19132, 'Bedrock port', { min: 1, max: 65535 })
        : undefined;
      if (geyserPort !== undefined) {
        const used = await usedBedrockPorts();
        const owner = used.get(geyserPort);
        if (owner) {
          throw httpError(
            400,
            `Bedrock port ${geyserPort} is already used by "${owner}". Choose another Bedrock port.`,
            'bedrock_port_conflict',
          );
        }
      }
      const installViaVersion =
        addViaVersion || addViaBackwards || (addGeyser && geyserNeedsVia(version));
      const memoryMb =
        body.memoryMb === undefined
          ? 2048
          : requireInt(body.memoryMb, 'Memory', { min: 1024, max: 32768 });
      const port = body.port === undefined ? 25565 : requireInt(body.port, 'Port', { min: 1, max: 65535 });
      const autoRestart = optionalBool(body.autoRestart, 'Auto restart') ?? false;
      const maxRestarts =
        body.maxRestarts === undefined ? 3 : requireInt(body.maxRestarts, 'Max restarts', { min: 0, max: 20 });
      const tunnelProvider = validateTunnelProvider(body.tunnelProvider, deps);
      const tunnelOptions = deps.tunnelManager.normalizeOptions(
        tunnelProvider,
        asRecord(body.tunnelOptions),
      );
      const autoTunnel = optionalBool(body.autoTunnel, 'Auto tunnel') ?? false;
      const backupLimit =
        body.backupLimit === undefined ? 10 : requireInt(body.backupLimit, 'Backup limit', { min: 1, max: 100 });

      let pluginPlan: ResolvedPaperPlugin[] = [];
      if (software === 'paper') {
        pluginPlan = await resolvePaperPlugins({
          paperVersion: version,
          geyser: addGeyser,
          viaVersion: installViaVersion,
          viaBackwards: addViaBackwards,
        });
      }

      const id = randomUUID();
      insertServer({
        id,
        name,
        description,
        gameType: 'minecraft',
        startCommand: `java -Xms1G -Xmx${memoryMb}M -jar server.jar nogui`,
        stopCommand: 'stop',
        stopTimeoutSec: 30,
        port,
        env: {},
        autoRestart,
        maxRestarts,
        tunnelProvider,
        tunnelOptions,
        autoTunnel,
        backupLimit,
      });
      const dir = serverRoot(id);
      try {
        const jar =
          software === 'paper'
            ? await downloadPaperServer(version, dir)
            : await downloadMinecraftServer(version, dir);
        const plugins =
          software === 'paper' ? await installPaperPlugins(dir, pluginPlan) : [];
        if (software === 'paper' && geyserPort !== undefined) {
          await configureGeyser(dir, geyserPort);
        }
        await writeMinecraftSetup(dir, { port, motd: name, eula: true });
        const softwareLabel = software === 'paper' ? `Paper ${version}` : `Minecraft ${version}`;
        const pluginLabel =
          plugins.length > 0 ? ` with ${plugins.map((plugin) => plugin.label).join(', ')}` : '';
        const bedrockLabel =
          geyserPort !== undefined ? ` (Bedrock UDP ${geyserPort})` : '';
        logActivity(
          id,
          'server',
          'info',
          `Server "${name}" created with ${softwareLabel}${pluginLabel}${bedrockLabel} (${formatBytes(jar.size)})`,
        );
        sendJson(ctx.res, 201, {
          server: presentServer(getServerOr404(id), deps),
          minecraft: {
            version: jar.version,
            size: jar.size,
            software,
            bedrockPort: geyserPort ?? null,
            plugins: plugins.map((plugin) => ({
              id: plugin.id,
              label: plugin.label,
              version: plugin.version,
            })),
          },
        });
      } catch (error) {
        deleteServerRecord(id);
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        if (error instanceof Error && 'status' in error) throw error;
        throw httpError(
          502,
          `Could not set up ${software === 'paper' ? `Paper ${version}` : `Minecraft ${version}`}: ${(error as Error).message}`,
          'minecraft_setup_failed',
        );
      }
      return;
    }
    if (!config.allowLegacyCreate) {
      throw httpError(
        400,
        'New servers use the Minecraft Java setup. Choose a version and accept the EULA.',
        'java_only',
      );
    }
    const name = requireString(body.name, 'Server name', { min: 1, max: 60 });
    const description =
      body.description === undefined
        ? ''
        : requireString(body.description, 'Description', { min: 0, max: 300, trim: true });
    const gameType =
      body.gameType === undefined
        ? 'custom'
        : requireString(body.gameType, 'Game type', { pattern: GAME_TYPE_PATTERN, max: 32 });
    const startCommand = requireString(body.startCommand, 'Start command', { min: 1, max: 2000 });
    parseCommandLine(startCommand);
    const stopCommand = parseStopCommand(body.stopCommand, 'stop');
    const stopTimeoutSec =
      body.stopTimeoutSec === undefined ? 20 : requireInt(body.stopTimeoutSec, 'Stop timeout', { min: 1, max: 300 });
    const port = body.port === undefined ? 25565 : requireInt(body.port, 'Port', { min: 1, max: 65535 });
    const env = parseEnv(body.env);
    const autoRestart = optionalBool(body.autoRestart, 'Auto restart') ?? false;
    const maxRestarts =
      body.maxRestarts === undefined ? 3 : requireInt(body.maxRestarts, 'Max restarts', { min: 0, max: 20 });
    const tunnelProvider = validateTunnelProvider(body.tunnelProvider, deps);
    const tunnelOptions = deps.tunnelManager.normalizeOptions(
      tunnelProvider,
      asRecord(body.tunnelOptions),
    );
    const autoTunnel = optionalBool(body.autoTunnel, 'Auto tunnel') ?? false;
    const backupLimit =
      body.backupLimit === undefined ? 10 : requireInt(body.backupLimit, 'Backup limit', { min: 1, max: 100 });

    const id = randomUUID();
    insertServer({
      id,
      name,
      description,
      gameType,
      startCommand,
      stopCommand,
      stopTimeoutSec,
      port,
      env,
      autoRestart,
      maxRestarts,
      tunnelProvider,
      tunnelOptions,
      autoTunnel,
      backupLimit,
    });
    if (gameType === 'demo') ensureDemoFiles(serverRoot(id));
    logActivity(id, 'server', 'info', `Server "${name}" created (${startCommand.slice(0, 120)})`);
    const server = getServerOr404(id);
    sendJson(ctx.res, 201, { server: presentServer(server, deps) });
  });

  router.add('GET', '/api/servers/:id', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    sendJson(ctx.res, 200, { server: presentServer(server, deps) });
  });

  router.add('PATCH', '/api/servers/:id', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const patch: Record<string, unknown> = {};
    const changed: string[] = [];

    if (body.name !== undefined) {
      patch.name = requireString(body.name, 'Server name', { min: 1, max: 60 });
      changed.push('name');
    }
    if (body.description !== undefined) {
      patch.description = requireString(body.description, 'Description', { min: 0, max: 300, trim: true });
      changed.push('description');
    }
    if (body.gameType !== undefined) {
      patch.gameType = requireString(body.gameType, 'Game type', { pattern: GAME_TYPE_PATTERN, max: 32 });
      changed.push('gameType');
    }
    if (body.startCommand !== undefined) {
      const command = requireString(body.startCommand, 'Start command', { min: 1, max: 2000 });
      parseCommandLine(command);
      patch.startCommand = command;
      changed.push('startCommand');
    }
    if (body.stopCommand !== undefined) {
      patch.stopCommand = parseStopCommand(body.stopCommand, server.stopCommand);
      changed.push('stopCommand');
    }
    if (body.stopTimeoutSec !== undefined) {
      patch.stopTimeoutSec = requireInt(body.stopTimeoutSec, 'Stop timeout', { min: 1, max: 300 });
      changed.push('stopTimeoutSec');
    }
    if (body.port !== undefined) {
      const nextPort = requireInt(body.port, 'Port', { min: 1, max: 65535 });
      if (nextPort !== server.port && deps.processManager.isActive(server.id)) {
        throw httpError(409, 'Stop the server before you change its port.', 'server_active');
      }
      patch.port = nextPort;
      changed.push('port');
    }
    if (body.env !== undefined) {
      patch.env = parseEnv(body.env);
      changed.push('env');
    }
    if (body.autoRestart !== undefined) {
      patch.autoRestart = optionalBool(body.autoRestart, 'Auto restart') ?? false;
      changed.push('autoRestart');
    }
    if (body.maxRestarts !== undefined) {
      patch.maxRestarts = requireInt(body.maxRestarts, 'Max restarts', { min: 0, max: 20 });
      changed.push('maxRestarts');
    }
    if (body.backupLimit !== undefined) {
      patch.backupLimit = requireInt(body.backupLimit, 'Backup limit', { min: 1, max: 100 });
      changed.push('backupLimit');
    }
    if (body.autoTunnel !== undefined) {
      patch.autoTunnel = optionalBool(body.autoTunnel, 'Auto tunnel') ?? false;
      changed.push('autoTunnel');
    }

    const tunnelStatus = deps.tunnelManager.getStatus(server.id, server);
    const tunnelBusy = tunnelStatus.state === 'active' || tunnelStatus.state === 'connecting';
    if (body.tunnelProvider !== undefined) {
      if (tunnelBusy) {
        throw httpError(409, 'Stop the tunnel before you change its provider or options', 'tunnel_active');
      }
      const providerId = validateTunnelProvider(body.tunnelProvider, deps);
      patch.tunnelProvider = providerId;
      patch.tunnelOptions = deps.tunnelManager.normalizeOptions(
        providerId,
        asRecord(body.tunnelOptions ?? server.tunnelOptions),
      );
      changed.push('tunnelProvider');
    } else if (body.tunnelOptions !== undefined) {
      if (tunnelBusy) {
        throw httpError(409, 'Stop the tunnel before you change its provider or options', 'tunnel_active');
      }
      patch.tunnelOptions = deps.tunnelManager.normalizeOptions(
        server.tunnelProvider,
        asRecord(body.tunnelOptions),
      );
      changed.push('tunnelOptions');
    }

    if (changed.length === 0) {
      sendJson(ctx.res, 200, { server: presentServer(server, deps) });
      return;
    }
    const updated = updateServer(server.id, patch);
    if (!updated) throw httpError(404, 'Server not found', 'server_not_found');
    if (updated.gameType === 'demo') ensureDemoFiles(serverRoot(updated.id));
    if (updated.gameType === 'minecraft' && (body.port !== undefined || body.name !== undefined)) {
      await syncMinecraftServerProperties(serverRoot(updated.id), {
        port: updated.port,
        motd: updated.name,
      }).catch((error: unknown) => {
        console.warn(`[minecraft] Could not update server.properties for ${updated.name}:`, error);
      });
    }
    if (body.backupLimit !== undefined) {
      await deps.backupService.enforceRetention(updated).catch((error: unknown) => {
        console.warn(`[backup] Could not apply retention for ${updated.name}:`, error);
      });
    }
    logActivity(server.id, 'server', 'info', `Settings updated: ${changed.join(', ')}`);
    sendJson(ctx.res, 200, { server: presentServer(updated, deps) });
  });

  router.add('DELETE', '/api/servers/:id', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    if (typeof body.confirmName !== 'string' || body.confirmName.trim() !== server.name) {
      throw httpError(400, 'Type the server name exactly to confirm deletion', 'confirmation_required');
    }
    await deps.tunnelManager.stop(server.id, 'server deleted', server).catch(() => {});
    deps.tunnelManager.forget(server.id);
    await pm.stop(server, { reason: 'server deleted' }).catch(() => {});
    await deps.backupService.deleteAllForServer(server.id);
    deps.scheduler.deleteForServer(server.id);
    deleteServerRecord(server.id);
    await fsp.rm(serverRoot(server.id), { recursive: true, force: true }).catch(() => {});
    deps.metrics.clear(server.id);
    logActivity(null, 'server', 'warn', `Deleted server "${server.name}" and its files`);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', '/api/servers/:id/clone', async (ctx) => {
    const source = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const name =
      body.name === undefined
        ? `${source.name} copy`.slice(0, 60)
        : requireString(body.name, 'Server name', { min: 1, max: 60 });
    const copyFiles = optionalBool(body.copyFiles, 'Copy files') ?? true;
    const id = randomUUID();
    const takenPorts = new Set(listServers().map((server) => server.port));
    const port = nextFreePort(source.port, takenPorts);
    insertServer({
      id,
      name,
      description: source.description,
      gameType: source.gameType,
      startCommand: source.startCommand,
      stopCommand: source.stopCommand,
      stopTimeoutSec: source.stopTimeoutSec,
      port,
      env: source.env,
      autoRestart: source.autoRestart,
      maxRestarts: source.maxRestarts,
      tunnelProvider: source.tunnelProvider,
      // The Local relay port belongs to one server. A clone picks its own free
      // port on its first start instead of colliding with the source.
      tunnelOptions:
        source.tunnelProvider === 'mock'
          ? { ...source.tunnelOptions, relayPort: 0 }
          : source.tunnelOptions,
      autoTunnel: false,
      backupLimit: source.backupLimit,
    });
    const target = serverRoot(id);
    const sourceRoot = serverRoot(source.id);
    let cloneBedrockPort: number | undefined;
    try {
      // A server that has never started has no folder yet; skip the copy and
      // still create a fresh directory for the clone.
      if (copyFiles && fs.existsSync(sourceRoot)) {
        await fsp.cp(sourceRoot, target, {
          recursive: true,
          filter: (src) => {
            const relative = path.relative(sourceRoot, src);
            return relative === '' || relative.split(path.sep)[0] !== 'logs';
          },
        });
      }
      await fsp.mkdir(target, { recursive: true });
      if (source.gameType === 'demo') ensureDemoFiles(target);
      if (source.gameType === 'minecraft') {
        await syncMinecraftServerProperties(target, { port, motd: name });
        if (fs.existsSync(path.join(target, 'plugins', 'Geyser-Spigot', 'config.yml'))) {
          cloneBedrockPort = nextBedrockPort(new Set((await usedBedrockPorts()).keys()));
          await setGeyserBedrockPort(target, cloneBedrockPort);
        }
      }
    } catch (error) {
      deleteServerRecord(id);
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
      throw httpError(500, `Clone failed while copying files: ${(error as Error).message}`, 'clone_failed');
    }
    logActivity(
      id,
      'server',
      'info',
      `Server cloned from "${source.name}" (port ${port}${
        cloneBedrockPort !== undefined ? `, Bedrock UDP ${cloneBedrockPort}` : ''
      })`,
    );
    const created = getServerOr404(id);
    sendJson(ctx.res, 201, { server: presentServer(created, deps) });
  });

  router.add('POST', '/api/servers/:id/minecraft/install', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    if (pm.isActive(server.id)) {
      throw httpError(409, 'Stop the server before you install server.jar.', 'server_active');
    }
    const body = await ctx.body();
    if (body.acceptEula !== true) {
      throw httpError(400, 'Accept the Minecraft EULA before installing the server.', 'eula_required');
    }
    const version = requireString(body.minecraftVersion, 'Minecraft version', {
      pattern: /^[0-9][A-Za-z0-9._-]{0,31}$/,
      max: 32,
    });
    const memoryMb =
      body.memoryMb === undefined
        ? undefined
        : requireInt(body.memoryMb, 'Memory', { min: 1024, max: 32768 });
    const dir = serverRoot(server.id);
    const jar = await downloadMinecraftServer(version, dir);
    await writeMinecraftSetup(dir, { port: server.port, motd: server.name, eula: true });
    const patch: Record<string, unknown> = {};
    if (server.gameType !== 'minecraft') patch.gameType = 'minecraft';
    if (memoryMb !== undefined) {
      patch.startCommand = `java -Xms1G -Xmx${memoryMb}M -jar server.jar nogui`;
      patch.stopCommand = 'stop';
      patch.stopTimeoutSec = 30;
    }
    const updated = Object.keys(patch).length > 0 ? updateServer(server.id, patch) : server;
    const latest = updated ?? getServerOr404(server.id);
    logActivity(
      server.id,
      'server',
      'info',
      `Installed Minecraft ${version} server.jar (${formatBytes(jar.size)})`,
    );
    sendJson(ctx.res, 200, {
      server: presentServer(latest, deps),
      minecraft: { version: jar.version, size: jar.size },
    });
  });

  router.add('POST', '/api/servers/:id/actions/:action', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const action = ctx.params.action as string;
    let runtime;
    switch (action) {
      case 'start':
        assertStartAllowed(server, deps);
        runtime = await pm.start(server);
        break;
      case 'stop':
        await pm.stop(server, { reason: 'user request' });
        logActivity(server.id, 'server', 'info', `Stop requested for "${server.name}"`);
        runtime = pm.getRuntime(server.id);
        break;
      case 'restart':
        if (pm.isActive(server.id)) assertStartAllowed(server, deps);
        runtime = await pm.restart(server);
        break;
      case 'kill':
        await pm.kill(server);
        runtime = pm.getRuntime(server.id);
        break;
      default:
        throw httpError(400, `Unknown action "${action}"`, 'invalid_action');
    }
    sendJson(ctx.res, 200, { runtime, server: presentServer(getServerOr404(server.id), deps) });
  });

  router.add('POST', '/api/servers/:id/command', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    if (typeof body.command !== 'string' || !body.command.trim()) {
      throw httpError(400, 'Command is required', 'invalid_input');
    }
    if (body.command.length > 4000) throw httpError(400, 'Command is too long', 'invalid_input');
    pm.sendCommand(server.id, body.command);
    logActivity(
      server.id,
      'server',
      'info',
      `Console command sent: ${body.command.replace(/[\r\n]+/g, ' ').slice(0, 120)}`,
    );
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('GET', '/api/servers/:id/logs', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const limitRaw = Number.parseInt(ctx.query.get('limit') ?? '500', 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(3000, Math.max(1, limitRaw)) : 500;
    sendJson(ctx.res, 200, { lines: pm.getLogs(server.id, limit) });
  });

  router.add('GET', '/api/servers/:id/stats', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const runtime = pm.getRuntime(server.id);
    const active = runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping';
    sendJson(ctx.res, 200, {
      runtime,
      latest: active ? deps.metrics.getLatest(server.id) : null,
      history: active ? deps.metrics.getHistory(server.id) : [],
    });
  });
}
