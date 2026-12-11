import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { bus } from './bus.ts';
import { logActivity } from './db.ts';
import type { MetricSample } from './types.ts';

interface RawStat {
  cpuSeconds: number;
  rssBytes: number;
}

interface Target {
  serverId: string;
  pid: number;
  startedAt: string | null;
}

const SAMPLE_INTERVAL_MS = 2000;
const HISTORY_LENGTH = 120;

function execFileAsync(file: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout));
      },
    );
  });
}

async function readWindows(pids: number[]): Promise<Map<number, RawStat>> {
  const result = new Map<number, RawStat>();
  if (pids.length === 0) return result;
  const script = `$ErrorActionPreference='SilentlyContinue'; Get-Process -Id ${pids.join(',')} | ForEach-Object { "$($_.Id)|$($_.CPU)|$($_.WorkingSet64)" }`;
  const stdout = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    5000,
  );
  for (const line of stdout.split(/\r?\n/)) {
    const [pidText, cpuText, rssText] = line.trim().split('|');
    const pid = Number(pidText);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    result.set(pid, {
      cpuSeconds: Number(cpuText) || 0,
      rssBytes: Number(rssText) || 0,
    });
  }
  return result;
}

async function readLinux(pids: number[]): Promise<Map<number, RawStat>> {
  const result = new Map<number, RawStat>();
  const clockTicks = 100;
  await Promise.all(
    pids.map(async (pid) => {
      try {
        const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
        const end = stat.lastIndexOf(')');
        if (end < 0) return;
        const fields = stat.slice(end + 2).split(' ');
        const utime = Number(fields[11]) || 0;
        const stime = Number(fields[12]) || 0;
        const rssPages = Number(fields[21]) || 0;
        result.set(pid, {
          cpuSeconds: (utime + stime) / clockTicks,
          rssBytes: rssPages * 4096,
        });
      } catch {
        // Process may have exited.
      }
    }),
  );
  return result;
}

function parsePsTime(value: string): number {
  let text = value.trim();
  let days = 0;
  const dash = text.indexOf('-');
  if (dash >= 0) {
    days = Number(text.slice(0, dash)) || 0;
    text = text.slice(dash + 1);
  }
  const parts = text.split(':').map((part) => Number(part) || 0);
  let seconds = 0;
  if (parts.length === 3) {
    seconds = parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  } else if (parts.length === 2) {
    seconds = parts[0]! * 60 + parts[1]!;
  } else {
    seconds = parts[0] ?? 0;
  }
  return days * 86400 + seconds;
}

async function readDarwin(pids: number[]): Promise<Map<number, RawStat>> {
  const result = new Map<number, RawStat>();
  if (pids.length === 0) return result;
  const stdout = await execFileAsync(
    'ps',
    ['-o', 'pid=,time=,rss=', '-p', pids.join(',')],
    5000,
  );
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\S+)\s+(\d+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    result.set(pid, {
      cpuSeconds: parsePsTime(match[2]!),
      rssBytes: (Number(match[3]) || 0) * 1024,
    });
  }
  return result;
}

async function readRaw(pids: number[]): Promise<Map<number, RawStat>> {
  if (pids.length === 0) return new Map();
  switch (process.platform) {
    case 'win32':
      return readWindows(pids);
    case 'linux':
      return readLinux(pids);
    case 'darwin':
      return readDarwin(pids);
    default:
      return new Map();
  }
}

export class MetricsSampler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private previous = new Map<number, { cpuSeconds: number; at: number }>();
  private latest = new Map<string, MetricSample>();
  private history = new Map<string, MetricSample[]>();
  private targets: () => Target[];
  private warned = false;

  constructor(targets: () => Target[]) {
    this.targets = targets;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delayMs: number): void {
    this.timer = setTimeout(() => {
      this.timer = null;
      // Wait for the previous sample before the next one. On Windows each
      // sample runs PowerShell, which can be slow on a busy or new machine.
      void this.tick().finally(() => {
        if (this.running) this.schedule(SAMPLE_INTERVAL_MS);
      });
    }, delayMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      await this.sample();
    } catch (error) {
      if (!this.warned) {
        this.warned = true;
        console.warn('[metrics] Could not read process stats:', (error as Error).message);
      }
    }
  }

  private async sample(): Promise<void> {
    const targets = this.targets();
    if (targets.length === 0) {
      this.previous.clear();
      return;
    }
    const pids = Array.from(new Set(targets.map((target) => target.pid)));
    const raw = await readRaw(pids);
    const now = Date.now();
    for (const target of targets) {
      const stat = raw.get(target.pid);
      if (!stat) continue;
      const previous = this.previous.get(target.pid);
      this.previous.set(target.pid, { cpuSeconds: stat.cpuSeconds, at: now });
      let cpu = 0;
      if (previous && now > previous.at) {
        const deltaCpu = Math.max(0, stat.cpuSeconds - previous.cpuSeconds);
        const deltaWall = (now - previous.at) / 1000;
        // Percent of one core, so an idle process reads 0% and a busy one
        // shows a meaningful value even on large multi-core machines.
        cpu = Math.min(100, (deltaCpu / deltaWall) * 100);
      }
      const startedMs = target.startedAt ? Date.parse(target.startedAt) : NaN;
      const sample: MetricSample = {
        ts: new Date(now).toISOString(),
        cpu: Math.round(cpu * 10) / 10,
        memory: stat.rssBytes,
        uptimeSec: Number.isFinite(startedMs) ? Math.max(0, Math.round((now - startedMs) / 1000)) : 0,
      };
      this.latest.set(target.serverId, sample);
      const list = this.history.get(target.serverId) ?? [];
      list.push(sample);
      if (list.length > HISTORY_LENGTH) list.splice(0, list.length - HISTORY_LENGTH);
      this.history.set(target.serverId, list);
      bus.emitEvent('metrics:sample', { serverId: target.serverId, sample, history: list });
    }
  }

  getLatest(serverId: string): MetricSample | null {
    return this.latest.get(serverId) ?? null;
  }

  getHistory(serverId: string): MetricSample[] {
    return this.history.get(serverId) ?? [];
  }

  snapshotAll(): Record<string, MetricSample[]> {
    const result: Record<string, MetricSample[]> = {};
    for (const [serverId, samples] of this.history) result[serverId] = samples;
    return result;
  }

  clear(serverId: string): void {
    this.latest.delete(serverId);
    this.history.delete(serverId);
  }
}

export function metricsNote(): void {
  logActivity(null, 'system', 'info', 'Metrics sampler started');
}
