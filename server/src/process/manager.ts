import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { bus } from '../bus.ts';
import { getServer, logActivity, listServers } from '../db.ts';
import type { LastExit, LogLine, LogStream, ServerConfig, ServerRuntime, ServerState } from '../types.ts';
import {
  httpError,
  nowIso,
  parseCommandLine,
  sleep,
} from '../util.ts';
import { ensureDemoFiles } from '../templates/demo.ts';
import {
  buildChildEnv,
  commandLineOf,
  isNodeExecutable,
  killProcessTree,
  pidAlive,
  resolveExecutable,
  stripAnsi,
} from '../exec.ts';
import { logsRoot, serverRoot } from '../paths.ts';

interface RuntimeEntry {
  state: ServerState;
  child: ChildProcessWithoutNullStreams | null;
  pid: number | null;
  startedAt: string | null;
  startedAtMs: number | null;
  lastExit: LastExit | null;
  restarts: number;
  stopIntent: boolean;
  spawnFailed: boolean;
  handledClose: boolean;
  startId: number;
  command: string[];
  restartTimer: NodeJS.Timeout | null;
  stableTimer: NodeJS.Timeout | null;
  restartAt: number | null;
  logs: LogLine[];
  pending: LogLine[];
  flushTimer: NodeJS.Timeout | null;
  logStream: fs.WriteStream | null;
  stdoutBuf: string;
  stderrBuf: string;
  waiters: Array<() => void>;
}

interface RegistryEntry {
  serverId: string;
  pid: number;
  startedAt: string;
  command: string[];
}

function friendlySpawnError(executable: string, detail: string | undefined): string {
  const error = detail ?? 'unknown error';
  const base = path.basename(executable).replace(/\.exe$/i, '').toLowerCase();
  if (/\bENOENT\b/i.test(error)) {
    if (base === 'java') {
      return 'Java was not found. Install Java 21 or newer (for example Adoptium Temurin), then start the server again.';
    }
    if (base === 'node' || base === 'nodejs') {
      return 'Node.js was not found. Install Node.js 24 or newer, then start the server again.';
    }
    return `Could not start the process: "${executable}" was not found. Check the start command or install it.`;
  }
  if (/\bEACCES\b/i.test(error)) {
    return `Windows blocked "${executable}". Check the file permissions or antivirus, then try again.`;
  }
  return `Could not start process: ${error}`;
}

function waitForClose(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    child.once('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export class ProcessManager {
  private runtimes = new Map<string, RuntimeEntry>();

  private entry(serverId: string): RuntimeEntry {
    let runtime = this.runtimes.get(serverId);
    if (!runtime) {
      runtime = {
        state: 'stopped',
        child: null,
        pid: null,
        startedAt: null,
        startedAtMs: null,
        lastExit: null,
        restarts: 0,
        stopIntent: false,
        spawnFailed: false,
        handledClose: false,
        startId: 0,
        command: [],
        restartTimer: null,
        stableTimer: null,
        restartAt: null,
        logs: [],
        pending: [],
        flushTimer: null,
        logStream: null,
        stdoutBuf: '',
        stderrBuf: '',
        waiters: [],
      };
      this.runtimes.set(serverId, runtime);
    }
    return runtime;
  }

  getRuntime(serverId: string): ServerRuntime {
    const runtime = this.runtimes.get(serverId);
    const result: ServerRuntime = {
      state: runtime?.state ?? 'stopped',
      pid: runtime?.pid ?? null,
      startedAt: runtime?.startedAt ?? null,
      lastExit: runtime?.lastExit ?? null,
      restarts: runtime?.restarts ?? 0,
    };
    if (runtime?.restartAt) {
      result.autoRestartInMs = Math.max(0, runtime.restartAt - Date.now());
    }
    return result;
  }

  isRunning(serverId: string): boolean {
    return this.runtimes.get(serverId)?.state === 'running';
  }

  isActive(serverId: string): boolean {
    const state = this.runtimes.get(serverId)?.state;
    return state === 'running' || state === 'starting' || state === 'stopping';
  }

  getLogs(serverId: string, limit = 500): LogLine[] {
    const runtime = this.runtimes.get(serverId);
    if (!runtime) return [];
    return runtime.logs.slice(Math.max(0, runtime.logs.length - limit));
  }

  listRunningProcesses(): Array<{ serverId: string; pid: number; startedAt: string | null }> {
    const result: Array<{ serverId: string; pid: number; startedAt: string | null }> = [];
    for (const [serverId, runtime] of this.runtimes) {
      if (runtime.pid && (runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping')) {
        result.push({ serverId, pid: runtime.pid, startedAt: runtime.startedAt });
      }
    }
    return result;
  }

  private setState(serverId: string, state: ServerState): void {
    const runtime = this.entry(serverId);
    runtime.state = state;
    bus.emitEvent('server:state', { serverId, runtime: this.getRuntime(serverId) });
  }

  private pushLine(serverId: string, stream: LogStream, rawText: string): void {
    const runtime = this.entry(serverId);
    const text = stripAnsi(rawText).replace(/\r/g, '').slice(0, config.maxConsoleLine);
    if (!text.trim()) return;
    const line: LogLine = { ts: nowIso(), stream, text };
    runtime.logs.push(line);
    if (runtime.logs.length > config.consoleBuffer) {
      runtime.logs.splice(0, runtime.logs.length - config.consoleBuffer);
    }
    if (runtime.logStream) {
      try {
        runtime.logStream.write(`${line.ts} [${line.stream}] ${line.text}\n`);
      } catch {
        // Log file write failures must not break the process manager.
      }
    }
    runtime.pending.push(line);
    if (!runtime.flushTimer) {
      runtime.flushTimer = setTimeout(() => {
        runtime.flushTimer = null;
        try {
          this.flushPending(serverId);
        } catch (error) {
          // A listener error must not stop the timer or the dashboard.
          console.error('[process] Could not publish console lines:', error);
        }
      }, 60);
      runtime.flushTimer.unref();
    }
  }

  private flushPending(serverId: string): void {
    const runtime = this.runtimes.get(serverId);
    if (!runtime || runtime.pending.length === 0) return;
    const lines = runtime.pending.splice(0, runtime.pending.length);
    bus.emitEvent('server:log', { serverId, lines });
  }

  private onStreamData(
    serverId: string,
    runtime: RuntimeEntry,
    stream: 'out' | 'err',
    chunk: string,
  ): void {
    const key = stream === 'out' ? 'stdoutBuf' : 'stderrBuf';
    let buffer = runtime[key] + chunk;
    const parts = buffer.split(/\r\n|\n|\r/);
    buffer = parts.pop() ?? '';
    if (buffer.length > 65_536) {
      this.pushLine(serverId, stream, buffer.slice(0, config.maxConsoleLine));
      buffer = '';
    }
    runtime[key] = buffer;
    for (const part of parts) {
      if (part.length === 0) continue;
      this.pushLine(serverId, stream, part);
    }
  }

  private flushBuffers(serverId: string, runtime: RuntimeEntry): void {
    if (runtime.stdoutBuf) {
      this.pushLine(serverId, 'out', runtime.stdoutBuf);
      runtime.stdoutBuf = '';
    }
    if (runtime.stderrBuf) {
      this.pushLine(serverId, 'err', runtime.stderrBuf);
      runtime.stderrBuf = '';
    }
  }

  private closeLogStream(runtime: RuntimeEntry): void {
    if (runtime.logStream) {
      try {
        runtime.logStream.end();
      } catch {
        // Ignore.
      }
      runtime.logStream = null;
    }
  }

  private async rotateLogIfNeeded(dir: string): Promise<void> {
    const logFile = path.join(logsRoot(path.basename(dir)), 'console.log');
    try {
      const stat = await fs.promises.stat(logFile);
      if (stat.size > 5 * 1024 * 1024) {
        const rotated = `${logFile}.1`;
        await fs.promises.rm(rotated, { force: true });
        await fs.promises.rename(logFile, rotated);
      }
    } catch {
      // No previous log.
    }
  }

  async start(server: ServerConfig, options: { auto?: boolean } = {}): Promise<ServerRuntime> {
    const runtime = this.entry(server.id);
    if (runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping') {
      throw httpError(409, `Server is already ${runtime.state}`, 'bad_state');
    }
    this.cancelAutoRestart(server.id);
    runtime.startId += 1;
    const startId = runtime.startId;
    if (runtime.stableTimer) {
      clearTimeout(runtime.stableTimer);
      runtime.stableTimer = null;
    }
    if (!options.auto) runtime.restarts = 0;
    runtime.stopIntent = false;
    runtime.spawnFailed = false;
    runtime.handledClose = false;
    runtime.lastExit = runtime.lastExit;
    this.setState(server.id, 'starting');

    const dir = serverRoot(server.id);
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      if (server.gameType === 'demo') ensureDemoFiles(dir);
      await fs.promises.mkdir(path.join(dir, 'logs'), { recursive: true });
      await this.rotateLogIfNeeded(dir);
      if (runtime.startId !== startId) {
        this.pushLine(server.id, 'sys', 'Start cancelled before the process launched.');
        throw httpError(409, 'Start was cancelled before the process launched.', 'start_cancelled');
      }
      runtime.logStream = fs.createWriteStream(path.join(dir, 'logs', 'console.log'), { flags: 'a' });
      runtime.logStream.on('error', () => {
        runtime.logStream = null;
      });

      const { exe, args } = parseCommandLine(server.startCommand);
      const executable = resolveExecutable(exe);
      runtime.command = [executable, ...args];
      const env = buildChildEnv(server.env, {
        PORT: String(server.port),
        GSM_SERVER_ID: server.id,
        GSM_SERVER_NAME: server.name,
      });
      // In the desktop app, process.execPath is GSM.exe. This flag makes it
      // behave as Node.js when a server uses a node start command.
      if (process.versions.electron && isNodeExecutable(exe)) {
        env.ELECTRON_RUN_AS_NODE = '1';
      }
      const child = spawn(executable, args, {
        cwd: dir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      }) as ChildProcessWithoutNullStreams;

      runtime.child = child;
      runtime.pid = child.pid ?? null;
      runtime.startedAt = nowIso();
      runtime.startedAtMs = Date.now();
      runtime.stdoutBuf = '';
      runtime.stderrBuf = '';

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdin.on('error', () => {
        // The process may close stdin early.
      });
      child.stdout.on('data', (chunk: string) => this.onStreamData(server.id, runtime, 'out', chunk));
      child.stderr.on('data', (chunk: string) => this.onStreamData(server.id, runtime, 'err', chunk));

      child.on('spawn', () => {
        if (runtime.child !== child) return;
        if (runtime.state === 'starting') this.setState(server.id, 'running');
        this.pushLine(server.id, 'sys', `Process started (PID ${runtime.pid ?? '?'})`);
        this.writeRuntimeRegistry();
        runtime.stableTimer = setTimeout(() => {
          runtime.stableTimer = null;
          if (runtime.state === 'running') runtime.restarts = 0;
        }, 60_000);
        runtime.stableTimer.unref();
      });

      child.on('error', (error) => {
        runtime.spawnFailed = true;
        this.pushLine(server.id, 'err', `Process error: ${error.message}`);
      });

      child.on('close', (code, signal) => {
        void this.handleClose(server, runtime, code, signal);
      });

      this.pushLine(server.id, 'sys', `Launching: ${server.startCommand}`);
      this.writeRuntimeRegistry();

      const spawnResult = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve({ ok: true });
        }, 1200);
        child.once('spawn', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: true });
        });
        child.once('error', (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: error.message });
        });
      });

      if (!spawnResult.ok) {
        runtime.spawnFailed = true;
        this.closeLogStream(runtime);
        this.setState(server.id, 'stopped');
        const message = friendlySpawnError(executable, spawnResult.error);
        this.pushLine(server.id, 'err', message);
        throw httpError(400, message, 'spawn_failed');
      }

      if (runtime.startId !== startId) {
        // A stop request arrived while the process was spawning. Stop owns the
        // final state, so terminate this child instead of leaving it running.
        runtime.stopIntent = true;
        this.pushLine(server.id, 'sys', 'Start cancelled; stopping the new process.');
        if (runtime.pid) await killProcessTree(runtime.pid, true);
        await this.waitForStopped(server.id, 5000);
        throw httpError(409, 'Start was cancelled before the process was ready.', 'start_cancelled');
      }

      logActivity(server.id, 'server', 'info', `Started server "${server.name}"`);
      return this.getRuntime(server.id);
    } catch (error) {
      const cancelled = runtime.startId !== startId;
      if (!cancelled) {
        runtime.spawnFailed = true;
        this.closeLogStream(runtime);
        runtime.pid = null;
        runtime.child = null;
        runtime.startedAt = null;
        runtime.startedAtMs = null;
        this.setState(server.id, 'stopped');
        this.writeRuntimeRegistry();
        const message = error instanceof Error ? error.message : String(error);
        this.pushLine(server.id, 'err', `Failed to start: ${message}`);
      }
      if (error instanceof Error && (error as { status?: number }).status) throw error;
      throw httpError(400, error instanceof Error ? error.message : String(error), 'spawn_failed');
    }
  }

  private async handleClose(
    server: ServerConfig,
    runtime: RuntimeEntry,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (runtime.handledClose) return;
    runtime.handledClose = true;
    this.flushBuffers(server.id, runtime);
    this.closeLogStream(runtime);
    if (runtime.flushTimer) {
      clearTimeout(runtime.flushTimer);
      runtime.flushTimer = null;
    }
    this.flushPending(server.id);
    if (runtime.stableTimer) {
      clearTimeout(runtime.stableTimer);
      runtime.stableTimer = null;
    }

    const expected = runtime.stopIntent || runtime.spawnFailed;
    runtime.lastExit = {
      code,
      signal: signal ?? null,
      at: nowIso(),
      expected,
    };
    runtime.child = null;
    runtime.pid = null;
    runtime.startedAt = null;
    runtime.startedAtMs = null;

    if (expected) {
      this.setState(server.id, 'stopped');
      this.pushLine(server.id, 'sys', `Process exited (code ${code ?? 'none'})`);
    } else {
      this.setState(server.id, 'crashed');
      this.pushLine(
        server.id,
        'err',
        `Process exited unexpectedly (code ${code ?? 'none'}, signal ${signal ?? 'none'})`,
      );
      logActivity(server.id, 'server', 'warn', `Server "${server.name}" crashed (exit code ${code ?? 'unknown'})`);
      const latest = getServer(server.id);
      if (latest?.autoRestart) {
        this.scheduleAutoRestart(latest, runtime);
      }
    }

    const waiters = runtime.waiters.splice(0);
    for (const resolve of waiters) resolve();
    this.writeRuntimeRegistry();
  }

  private scheduleAutoRestart(server: ServerConfig, runtime: RuntimeEntry): void {
    if (runtime.restarts >= server.maxRestarts) {
      this.pushLine(
        server.id,
        'sys',
        `Auto-restart limit reached (${server.maxRestarts}). Start the server manually to try again.`,
      );
      logActivity(server.id, 'server', 'error', `Auto-restart limit reached for "${server.name}"`);
      return;
    }
    runtime.restarts += 1;
    const delayMs = Math.min(30_000, 4000 * runtime.restarts);
    runtime.restartAt = Date.now() + delayMs;
    this.pushLine(
      server.id,
      'sys',
      `Auto-restarting in ${Math.round(delayMs / 1000)}s (attempt ${runtime.restarts}/${server.maxRestarts})`,
    );
    logActivity(server.id, 'server', 'warn', `Auto-restart scheduled (attempt ${runtime.restarts}/${server.maxRestarts})`);
    bus.emitEvent('server:state', { serverId: server.id, runtime: this.getRuntime(server.id) });

    runtime.restartTimer = setTimeout(() => {
      runtime.restartTimer = null;
      runtime.restartAt = null;
      const latest = getServer(server.id);
      if (!latest) return;
      this.start(latest, { auto: true }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.pushLine(server.id, 'err', `Auto-restart failed: ${message}`);
        this.setState(server.id, 'crashed');
      });
    }, delayMs);
    runtime.restartTimer.unref();
  }

  cancelAutoRestart(serverId: string): void {
    const runtime = this.runtimes.get(serverId);
    if (!runtime) return;
    if (runtime.restartTimer) {
      clearTimeout(runtime.restartTimer);
      runtime.restartTimer = null;
    }
    runtime.restartAt = null;
  }

  async stop(
    server: ServerConfig,
    options: { reason?: string; timeoutSec?: number } = {},
  ): Promise<void> {
    const runtime = this.runtimes.get(server.id);
    this.cancelAutoRestart(server.id);
    if (!runtime || !runtime.child) {
      if (runtime && runtime.state !== 'stopped') {
        runtime.startId += 1;
        runtime.stopIntent = true;
        this.setState(server.id, 'stopped');
        this.writeRuntimeRegistry();
      }
      return;
    }
    runtime.stopIntent = true;
    this.setState(server.id, 'stopping');
    const reason = options.reason ?? 'user request';
    this.pushLine(server.id, 'sys', `Stopping server (${reason})`);
    const graceMs = Math.max(1, options.timeoutSec ?? server.stopTimeoutSec) * 1000;
    if (server.stopCommand.trim()) {
      this.writeInput(server.id, server.stopCommand);
    }

    let stopped = await this.waitForStopped(server.id, graceMs);
    if (!stopped && runtime.pid) {
      this.pushLine(
        server.id,
        'sys',
        `Graceful stop timed out after ${Math.round(graceMs / 1000)}s; sending terminate signal.`,
      );
      await killProcessTree(runtime.pid, false);
      stopped = await this.waitForStopped(server.id, 5000);
    }
    if (!stopped && runtime.pid) {
      this.pushLine(server.id, 'sys', 'Process is still running; forcing kill.');
      await killProcessTree(runtime.pid, true);
      stopped = await this.waitForStopped(server.id, 4000);
    }
    if (!stopped) {
      this.pushLine(server.id, 'err', 'Process did not report exit; state forced to stopped.');
      runtime.child = null;
      runtime.pid = null;
      runtime.startedAt = null;
      runtime.startedAtMs = null;
      this.setState(server.id, 'stopped');
      this.resolveWaiters(server.id);
      this.writeRuntimeRegistry();
    }
  }

  async kill(server: ServerConfig): Promise<void> {
    const runtime = this.runtimes.get(server.id);
    this.cancelAutoRestart(server.id);
    if (!runtime || (!runtime.child && !runtime.pid)) {
      if (runtime && runtime.state !== 'stopped') {
        runtime.startId += 1;
        runtime.stopIntent = true;
        this.setState(server.id, 'stopped');
      }
      return;
    }
    runtime.stopIntent = true;
    this.pushLine(server.id, 'warn', 'Force kill requested.');
    logActivity(server.id, 'server', 'warn', `Force killed server "${server.name}"`);
    await killProcessTree(runtime.pid, true);
    const stopped = await this.waitForStopped(server.id, 5000);
    if (!stopped) {
      runtime.child = null;
      runtime.pid = null;
      runtime.startedAt = null;
      runtime.startedAtMs = null;
      this.setState(server.id, 'stopped');
      this.resolveWaiters(server.id);
      this.writeRuntimeRegistry();
    }
  }

  async restart(server: ServerConfig): Promise<ServerRuntime> {
    const runtime = this.runtimes.get(server.id);
    if (runtime && runtime.child) {
      await this.stop(server, { reason: 'restart' });
    }
    const result = await this.start(server);
    logActivity(server.id, 'server', 'info', `Restarted server "${server.name}"`);
    return result;
  }

  sendCommand(serverId: string, command: string): void {
    const runtime = this.runtimes.get(serverId);
    if (!runtime || !runtime.child || (runtime.state !== 'running' && runtime.state !== 'starting')) {
      throw httpError(409, 'Server is not running', 'not_running');
    }
    const clean = command.replace(/[\r\n]+/g, ' ').trim();
    if (!clean) throw httpError(400, 'Command is empty', 'invalid_command');
    if (clean.length > 4000) throw httpError(400, 'Command is too long', 'invalid_command');
    this.writeInput(serverId, clean);
  }

  private writeInput(serverId: string, command: string): void {
    const runtime = this.runtimes.get(serverId);
    if (!runtime?.child) return;
    try {
      runtime.child.stdin.write(`${command}\n`);
      this.pushLine(serverId, 'in', `> ${command}`);
    } catch {
      this.pushLine(serverId, 'err', 'Could not write to process stdin.');
    }
  }

  private resolveWaiters(serverId: string): void {
    const runtime = this.runtimes.get(serverId);
    if (!runtime) return;
    const waiters = runtime.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private waitForStopped(serverId: string, timeoutMs: number): Promise<boolean> {
    const runtime = this.runtimes.get(serverId);
    if (!runtime || runtime.state === 'stopped' || runtime.state === 'crashed' || !runtime.child) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      runtime.waiters.push(() => finish(true));
    });
  }

  private writeRuntimeRegistry(): void {
    const entries: RegistryEntry[] = [];
    for (const [serverId, runtime] of this.runtimes) {
      if (!runtime.pid || !runtime.startedAt || runtime.command.length === 0) continue;
      entries.push({
        serverId,
        pid: runtime.pid,
        startedAt: runtime.startedAt,
        command: runtime.command,
      });
    }
    const tempFile = `${config.runtimeFile}.tmp`;
    try {
      fs.writeFileSync(tempFile, JSON.stringify(entries, null, 2), 'utf8');
      fs.renameSync(tempFile, config.runtimeFile);
    } catch {
      // Best effort only.
    }
  }

  /** Kill processes left behind by a previous dashboard process. */
  async recoverOrphans(): Promise<void> {
    let entries: RegistryEntry[] = [];
    try {
      if (!fs.existsSync(config.runtimeFile)) return;
      const parsed = JSON.parse(fs.readFileSync(config.runtimeFile, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        entries = parsed.filter(
          (item): item is RegistryEntry =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as RegistryEntry).pid === 'number' &&
            typeof (item as RegistryEntry).serverId === 'string',
        );
      }
    } catch {
      entries = [];
    }

    for (const entry of entries) {
      if (!pidAlive(entry.pid)) continue;
      const commandLine = await commandLineOf(entry.pid);
      const expected = Array.isArray(entry.command) ? entry.command : [];
      const exeName = expected[0] ? path.basename(String(expected[0])).toLowerCase() : '';
      const matches =
        commandLine !== null &&
        (!exeName || commandLine.toLowerCase().includes(exeName)) &&
        (!expected[1] || commandLine.includes(String(expected[1])));
      if (!matches) {
        console.warn(`[process] Orphan candidate ${entry.pid} did not match its recorded command; leaving it alone.`);
        continue;
      }
      await killProcessTree(entry.pid, true);
      console.log(`[process] Killed orphaned process ${entry.pid} for server ${entry.serverId}.`);
      logActivity(
        entry.serverId,
        'server',
        'warn',
        `Stopped orphaned process ${entry.pid} left by a previous dashboard run`,
      );
    }
    try {
      fs.rmSync(config.runtimeFile, { force: true });
    } catch {
      // Ignore.
    }
  }

  async shutdown(): Promise<void> {
    const servers = listServers();
    const active = servers.filter((server) => {
      const runtime = this.runtimes.get(server.id);
      return Boolean(runtime?.child);
    });
    await Promise.race([
      Promise.allSettled(
        active.map((server) =>
          this.stop(server, {
            reason: 'dashboard shutdown',
            timeoutSec: Math.min(6, server.stopTimeoutSec),
          }),
        ),
      ),
      sleep(14_000),
    ]);
    for (const runtime of this.runtimes.values()) {
      if (runtime.pid) await killProcessTree(runtime.pid, true);
    }
    this.writeRuntimeRegistry();
  }

  async waitForChildren(serverId: string, timeoutMs: number): Promise<boolean> {
    return this.waitForStopped(serverId, timeoutMs);
  }
}
