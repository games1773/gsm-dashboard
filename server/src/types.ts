export type ServerState = 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed';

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

export interface ServerConfig {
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
}

export interface ServerRow {
  id: string;
  name: string;
  description: string;
  game_type: string;
  start_command: string;
  stop_command: string;
  stop_timeout_sec: number;
  port: number;
  env: string;
  auto_restart: number;
  max_restarts: number;
  tunnel_provider: string;
  tunnel_options: string;
  auto_tunnel: number;
  backup_limit: number;
  created_at: string;
  updated_at: string;
}

export type LogStream = 'out' | 'err' | 'sys' | 'in' | 'warn';

export interface LogLine {
  ts: string;
  stream: LogStream;
  text: string;
}

export type TunnelState = 'disconnected' | 'connecting' | 'active' | 'error';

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
