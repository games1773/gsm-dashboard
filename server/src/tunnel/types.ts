export type TunnelProviderOptionKind = 'text' | 'number' | 'select' | 'boolean';

export interface TunnelProviderOption {
  key: string;
  label: string;
  kind: TunnelProviderOptionKind;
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

export interface TunnelStartContext {
  serverId: string;
  serverName: string;
  host: string;
  port: number;
  options: Record<string, unknown>;
  log: (line: string) => void;
  signal: AbortSignal;
}

export interface TunnelExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface TunnelSession {
  address: string;
  stop: () => Promise<void>;
  /** Optional hook so the manager learns when a started tunnel process dies. */
  onExit?: (listener: (info: TunnelExitInfo) => void) => void;
  /** Values chosen at start that should be saved as the server's tunnel options. */
  resolvedOptions?: Record<string, unknown>;
}

export interface TunnelProvider {
  info: TunnelProviderInfo;
  start: (context: TunnelStartContext) => Promise<TunnelSession>;
}
