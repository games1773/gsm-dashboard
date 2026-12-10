export type ServerState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed';
export type TunnelState = 'disconnected' | 'connecting' | 'active' | 'error';
export type LogStream = 'out' | 'err' | 'sys' | 'in' | 'warn';

export interface SafeUser {
  id: string;
  username: string;
  role: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface LastExit {
  code: number | null;
  signal: string | null;
  at: string;
  expected: boolean;
}

export interface ServerRuntime {
  state: ServerState;
  pid: number | null;
  startedAt: string | null;
  lastExit: LastExit | null;
  restarts: number;
  autoRestartInMs?: number;
}

export interface TunnelLogLine {
  ts: string;
  text: string;
}

export interface TunnelStatus {
  serverId: string;
  provider: string;
  providerLabel: string;
  state: TunnelState;
  address: string | null;
  localTarget: string;
  startedAt: string | null;
  expiresAt: string | null;
  error: string | null;
  sessionId: string | null;
  logs: TunnelLogLine[];
}

export interface MetricSample {
  ts: string;
  cpu: number;
  memory: number;
  uptimeSec: number;
}

export interface Server {
  id: string;
  name: string;
  description: string;
  gameType: string;
  startCommand: string;
  stopCommand: string;
  stopTimeoutSec: number;
  port: number;
  env: Record<string, string>;
  autoRestart: boolean;
  maxRestarts: number;
  tunnelProvider: string;
  tunnelOptions: Record<string, unknown>;
  autoTunnel: boolean;
  backupLimit: number;
  createdAt: string;
  updatedAt: string;
  runtime: ServerRuntime;
  tunnel: TunnelStatus;
  stats: MetricSample | null;
  bedrockPort: number | null;
  lanAddress: string | null;
}

export interface LogLine {
  ts: string;
  stream: LogStream;
  text: string;
}

export interface ActivityRecord {
  id: number;
  ts: string;
  serverId: string | null;
  category: string;
  level: string;
  message: string;
}

export interface BackupRecord {
  id: string;
  serverId: string;
  filename: string;
  size: number;
  kind: string;
  note: string;
  createdAt: string;
}

export interface ScheduleRecord {
  id: string;
  serverId: string;
  name: string;
  task: string;
  command: string;
  cron: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
  createdAt: string;
}

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  serverId: string;
  task: string;
  status: string;
  message: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modified: string;
  editable: boolean;
}

export interface FileListing {
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

export interface TunnelProviderOption {
  key: string;
  label: string;
  kind: 'text' | 'number' | 'select' | 'boolean';
  defaultValue: string | number | boolean;
  min?: number;
  max?: number;
  placeholder?: string;
  help?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface TunnelProviderInfo {
  id: string;
  label: string;
  description: string;
  kind: 'builtin' | 'cli';
  requiresBinary?: string | null;
  setupHint?: string;
  options: TunnelProviderOption[];
}

export interface MinecraftVersion {
  id: string;
  type: string;
  releaseTime: string | null;
}

export interface SystemInfo {
  product: string;
  version: string;
  startedAt: string;
  uptimeSec: number;
  node: string;
  platform: string;
  arch: string;
  hostname: string;
  cpuCores: number;
  totalMemory: number;
  freeMemory: number;
  dashboardMemory: number;
  dataDir: string;
  listen: string;
  stats: {
    servers: number;
    running: number;
    backups: number;
    activeSchedules: number;
  };
  limits: {
    maxUploadBytes: number;
    consoleBuffer: number;
    sessionTtlHours: number;
  };
  tunnelProviders: string[];
}

export const SERVER_TASK_LABELS: Record<string, string> = {
  backup: 'Backup',
  restart: 'Restart server',
  start: 'Start server',
  stop: 'Stop server',
  command: 'Console command',
};

export const GAME_TYPE_LABELS: Record<string, string> = {
  demo: 'Demo sandbox',
  minecraft: 'Minecraft Java',
  java: 'Java',
  node: 'Node.js script',
  binary: 'Binary / script',
  custom: 'Custom',
};
