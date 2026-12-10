import type { AppDeps } from '../app-deps.ts';
import { readGeyserBedrockPortSync } from '../minecraft/plugins.ts';
import { serverRoot } from '../paths.ts';
import type { MetricSample, ServerConfig, ServerRuntime, TunnelStatus } from '../types.ts';
import { lanAddress } from '../util.ts';

export interface ServerView extends ServerConfig {
  runtime: ServerRuntime;
  tunnel: TunnelStatus;
  stats: MetricSample | null;
  /** Bedrock UDP port when this server has a Geyser config; otherwise null. */
  bedrockPort: number | null;
  /** Best LAN IPv4 address for share links; null when none is available. */
  lanAddress: string | null;
}

function presentOptions(server: ServerConfig, deps: AppDeps): Record<string, unknown> {
  try {
    return deps.tunnelManager.normalizeOptions(server.tunnelProvider, server.tunnelOptions);
  } catch {
    // Keep legacy options visible if a saved provider or value is invalid.
    return server.tunnelOptions;
  }
}

export function presentServer(server: ServerConfig, deps: AppDeps): ServerView {
  const runtime = deps.processManager.getRuntime(server.id);
  const tunnel = deps.tunnelManager.getStatus(server.id, server);
  const active = runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping';
  return {
    ...server,
    tunnelOptions: presentOptions(server, deps),
    runtime,
    tunnel,
    stats: active ? deps.metrics.getLatest(server.id) : null,
    bedrockPort:
      server.gameType === 'minecraft'
        ? readGeyserBedrockPortSync(serverRoot(server.id))
        : null,
    lanAddress: lanAddress(),
  };
}
