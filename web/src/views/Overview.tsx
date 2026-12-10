import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useRealtime } from '../lib/realtime';
import {
  countdown,
  durationFromSeconds,
  megabytes,
  shortCommand,
  sinceText,
  uptimeText,
} from '../lib/format';
import type { ActivityRecord, Server } from '../lib/types';
import { Icon, type IconName } from '../components/icons';
import {
  Banner,
  Button,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  ServerStateChip,
  Sparkline,
  TunnelStateChip,
  cx,
  useToast,
} from '../components/ui';

interface OverviewProps {
  server: Server;
  busyAction: string | null;
  onAction: (action: 'start' | 'stop' | 'restart' | 'kill') => void;
  onNavigate: (hash: string) => void;
  onChanged: () => void;
}

const ACTIVITY_ICONS: Record<string, IconName> = {
  server: 'server',
  tunnel: 'globe',
  backup: 'archive',
  schedule: 'clock',
  file: 'file',
  auth: 'user',
  system: 'settings',
};

function ActivityItem({ record }: { record: ActivityRecord }) {
  const icon = ACTIVITY_ICONS[record.category] ?? 'activity';
  return (
    <div className="activity-item">
      <span className={cx('activity-icon', `cat-${record.category}`, record.level === 'error' && 'level-error')}>
        <Icon name={record.level === 'error' ? 'alert' : icon} size={13} />
      </span>
      <div className="activity-copy">
        <div className="activity-text">{record.message}</div>
        <div className="activity-time">{sinceText(record.ts)}</div>
      </div>
    </div>
  );
}

export function OverviewPage({ server, busyAction, onAction, onNavigate, onChanged }: OverviewProps) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [, setTick] = useState(0);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [killOpen, setKillOpen] = useState(false);

  const runtime = realtime.states[server.id] ?? server.runtime;
  const tunnel = realtime.tunnels[server.id] ?? server.tunnel;
  const samples = realtime.stats[server.id] ?? [];
  const logs = realtime.logs;
  const activity = realtime.activity;

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const active = runtime.state === 'running' || runtime.state === 'starting' || runtime.state === 'stopping';
  const latest = samples[samples.length - 1] ?? server.stats;
  const cpuValues = useMemo(() => samples.map((sample) => sample.cpu), [samples]);
  const memValues = useMemo(() => samples.map((sample) => sample.memory / (1024 * 1024)), [samples]);
  const serverActivity = useMemo(
    () => activity.filter((entry) => entry.serverId === server.id).slice(0, 7),
    [activity, server.id],
  );
  const preview = logs.slice(-11);
  const tunnelElapsed = tunnel.startedAt
    ? durationFromSeconds((Date.now() - Date.parse(tunnel.startedAt)) / 1000)
    : null;
  const javaServer = server.gameType === 'minecraft' || server.gameType === 'java';
  const host = server.lanAddress || window.location.hostname || '127.0.0.1';
  const javaAddress = tunnel.address || `${host}:${server.port}`;
  const bedrockAddress =
    typeof server.bedrockPort === 'number' ? `${host}:${server.bedrockPort}` : null;

  const toggleTunnel = async (start: boolean) => {
    setTunnelBusy(true);
    try {
      await api(`/api/servers/${server.id}/tunnel/${start ? 'start' : 'stop'}`, { method: 'POST' });
      push(start ? 'success' : 'info', start ? 'Tunnel started' : 'Tunnel stopped', server.name);
      onChanged();
    } catch (error) {
      push('error', start ? 'Tunnel could not start' : 'Tunnel could not stop', (error as Error).message);
    } finally {
      setTunnelBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{server.name}</h1>
          {server.description ? <p className="page-sub">{server.description}</p> : null}
        </div>
        <div className="page-actions">
          <Button variant="ghost" size="sm" icon="terminal" onClick={() => onNavigate(`#/server/${server.id}/console`)}>
            Open console
          </Button>
          <Button variant="secondary" size="sm" icon="globe" onClick={() => onNavigate(`#/server/${server.id}/access`)}>
            Tunnel settings
          </Button>
        </div>
      </div>

      {runtime.state === 'crashed' ? (
        <Banner tone="danger" title="Server crashed">
          The process exited unexpectedly.
          {runtime.autoRestartInMs
            ? ` An automatic restart is scheduled in ${Math.ceil(runtime.autoRestartInMs / 1000)}s.`
            : ' Check the console for the cause, then start it again or fix the command.'}
        </Banner>
      ) : null}
      {tunnel.state === 'error' && tunnel.error ? (
        <Banner
          tone="warning"
          title="Tunnel error"
          action={
            <Button variant="ghost" size="sm" onClick={() => onNavigate(`#/server/${server.id}/access`)}>
              Open tunnel settings
            </Button>
          }
        >
          {tunnel.error}
        </Banner>
      ) : null}

      <div className="overview-grid">
        {/* Server state */}
        <section className="card state-card col-4">
          <div className="card-head">
            <div className="card-title">Server</div>
            <ServerStateChip state={runtime.state} />
          </div>
          <div className="card-body">
            <div className="state-top">
              <div className="state-heading">
                <div className="state-name">{server.name}</div>
              </div>
            </div>

            <div className="state-stats">
              <div className="state-stat">
                <div className="state-stat-label">Uptime</div>
                <div className="state-stat-value">{runtime.state === 'running' ? uptimeText(runtime.startedAt) : '—'}</div>
              </div>
              <div className="state-stat">
                <div className="state-stat-label">Process</div>
                <div className="state-stat-value">{runtime.pid ? `PID ${runtime.pid}` : 'No process'}</div>
              </div>
              <div className="state-stat">
                <div className="state-stat-label">Port</div>
                <div className="state-stat-value">{server.port}</div>
              </div>
              <div className="state-stat">
                <div className="state-stat-label">Restarts</div>
                <div className="state-stat-value">
                  {runtime.restarts}
                  {server.autoRestart ? ` / ${server.maxRestarts}` : ' (manual)'}
                </div>
              </div>
            </div>

            {runtime.lastExit ? (
              <div className="state-last-exit">
                <Icon name="clock" size={12} />
                Last exit <strong>code {runtime.lastExit.code ?? 'none'}</strong>
                {runtime.lastExit.expected ? ' (expected)' : ' (unexpected)'}, {sinceText(runtime.lastExit.at)}
              </div>
            ) : null}

            <div className="cmd-block" title={server.startCommand}>
              <code>{shortCommand(server.startCommand, 42)}</code>
              <CopyButton value={server.startCommand} label="" />
            </div>

            <div className="state-actions">
              {active ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="stop"
                  onClick={() => onAction('stop')}
                  disabled={busyAction !== null || runtime.state === 'stopping'}
                  loading={busyAction === 'stop'}
                >
                  Stop
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  icon="play"
                  onClick={() => onAction('start')}
                  disabled={busyAction !== null || runtime.state === 'starting'}
                  loading={busyAction === 'start'}
                >
                  Start
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                icon="restart"
                onClick={() => onAction('restart')}
                disabled={busyAction !== null}
                loading={busyAction === 'restart'}
              >
                Restart
              </Button>
              <span className="spacer" />
              <Button
                variant="ghost"
                size="sm"
                icon="power"
                className="text-danger"
                onClick={() => setKillOpen(true)}
                disabled={!active || busyAction !== null}
              >
                Kill
              </Button>
            </div>
          </div>
        </section>

        {/* Tunnel */}
        <section className="card col-4">
          <div className="card-head">
            <div className="card-title">Tunnel</div>
            <TunnelStateChip state={tunnel.state} />
          </div>
          <div className="card-body">
            <div className="tunnel-hero">
              <div className="tunnel-provider">
                <strong>{tunnel.providerLabel}</strong>
                {tunnel.sessionId ? <span>Session {tunnel.sessionId}</span> : null}
              </div>
            </div>

            <div className="tunnel-flow">
              <div className="flow-node">
                <div className="flow-label">Local target</div>
                <div className="flow-value">{tunnel.localTarget}</div>
              </div>
              <Icon
                name="chevronRight"
                size={14}
                className={cx('flow-arrow', tunnel.state === 'active' && 'is-live')}
              />
              <div className="flow-node">
                <div className="flow-label">{javaServer ? 'Java address' : 'Address'}</div>
                <div className="flow-value" title={javaAddress}>{javaAddress}</div>
                {bedrockAddress ? (
                  <>
                    <div className="flow-label flow-label-spaced">Bedrock address</div>
                    <div className="flow-value" title={bedrockAddress}>{bedrockAddress}</div>
                  </>
                ) : null}
              </div>
            </div>

            {tunnel.error ? <div className="tunnel-error">{tunnel.error}</div> : null}

            <div className="tunnel-actions">
              {tunnel.state === 'active' || tunnel.state === 'connecting' ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon="stop"
                  onClick={() => void toggleTunnel(false)}
                  loading={tunnelBusy}
                >
                  Stop tunnel
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  icon="globe"
                  onClick={() => void toggleTunnel(true)}
                  loading={tunnelBusy}
                  disabled={runtime.state !== 'running'}
                  title={runtime.state !== 'running' ? 'Start the server first' : undefined}
                >
                  Start tunnel
                </Button>
              )}
              <CopyButton value={javaAddress} label={javaServer ? 'Copy Java address' : 'Copy address'} />
              {bedrockAddress ? <CopyButton value={bedrockAddress} label="Copy Bedrock" /> : null}
              <span className="tunnel-timer">
                <Icon name="timer" size={12} />
                {tunnel.state === 'active'
                  ? tunnel.expiresAt
                    ? `${countdown(tunnel.expiresAt)} left`
                    : tunnelElapsed ?? 'live'
                  : 'No session'}
              </span>
            </div>
            <p className="tunnel-note">
              {server.autoTunnel ? 'Auto-start is on. ' : ''}
              {tunnel.provider === 'mock'
                ? 'The relay works only on this machine or your LAN. Use ngrok to let players outside your network join.'
                : 'The address works while the tunnel is active.'}
              {bedrockAddress ? ' Bedrock uses UDP; tunnels do not carry it.' : ''}
            </p>
          </div>
        </section>

        {/* Resources */}
        <section className="card col-4">
          <div className="card-head">
            <div className="card-title">Resources</div>
            <span className="mono-sm">2s samples</span>
          </div>
          <div className="card-body">
            {active ? (
              <>
                <div className="metric-block">
                  <div className="metric-head">
                    <span className="metric-value">{latest ? latest.cpu.toFixed(1) : '0.0'}</span>
                    <span className="metric-unit">% CPU</span>
                  </div>
                  <Sparkline values={cpuValues} maxValue={100} color="var(--accent)" />
                  <div className="metric-helper">
                    <span>Percent of one core</span>
                  </div>
                </div>
                <div className="metric-block">
                  <div className="metric-head">
                    <span className="metric-value">{latest ? megabytes(latest.memory) : '—'}</span>
                    <span className="metric-name">Memory</span>
                  </div>
                  <Sparkline values={memValues} color="var(--cyan)" />
                  <div className="metric-helper">
                    <span>Memory in use</span>
                    <span>{runtime.state === 'running' ? uptimeText(runtime.startedAt) : runtime.state}</span>
                  </div>
                </div>
              </>
            ) : (
              <div className="metrics-empty">
                <Icon name="activity" size={26} />
                <span>{runtime.state === 'crashed' ? 'Process is not running' : 'Start the server to see live metrics'}</span>
              </div>
            )}
          </div>
        </section>

        {/* Console preview */}
        <section className="card col-8" style={{ overflow: 'hidden' }}>
          <div className="card-head">
                        <div className="card-title">Console tail</div>
          </div>
          {preview.length === 0 ? (
            <div className="console-mini-empty">
              No console output yet. Start the server to stream its log here.
            </div>
          ) : (
            <div className="console-mini">
              {preview.map((line, index) => (
                <div key={`${line.ts}-${index}`} className={cx('console-line', `stream-line-${line.stream}`)}>
                  <span className="console-ts">
                    {new Date(line.ts).toLocaleTimeString(undefined, { hour12: false })}
                  </span>
                  <span className="console-text">{line.text}</span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Activity */}
        <section className="card col-4">
          <div className="card-head">
            <div className="card-title">Recent activity</div>
          </div>
          <div className="card-body" style={{ paddingTop: 4 }}>
            {serverActivity.length === 0 ? (
              <div className="activity-empty">No activity recorded for this server yet.</div>
            ) : (
              <div className="activity-list">
                {serverActivity.map((record) => (
                  <ActivityItem key={record.id} record={record} />
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={killOpen}
        title="Force kill the server?"
        message={
          <>
            This sends an immediate kill signal to <strong>{server.name}</strong> and any child
            processes. Unsaved world data may be lost. Use <strong>Stop</strong> for a graceful
            shutdown.
          </>
        }
        confirmLabel="Kill process"
        busy={busyAction === 'kill'}
        onClose={() => setKillOpen(false)}
        onConfirm={() => {
          setKillOpen(false);
          onAction('kill');
        }}
      />
    </div>
  );
}
