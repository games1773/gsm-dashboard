import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../lib/api';
import { useRealtime } from '../lib/realtime';
import { countdown, durationFromSeconds } from '../lib/format';
import type { Server, TunnelProviderInfo } from '../lib/types';
import {
  Banner,
  Button,
  CopyButton,
  Field,
  Select,
  Switch,
  TextInput,
  TunnelStateChip,
  cx,
  useToast,
} from '../components/ui';

export function AccessPage({ server, onChanged }: { server: Server; onChanged: () => void }) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [providers, setProviders] = useState<TunnelProviderInfo[] | null>(null);
  const [providerId, setProviderId] = useState(server.tunnelProvider);
  const [options, setOptions] = useState<Record<string, unknown>>(server.tunnelOptions ?? {});
  const [autoTunnel, setAutoTunnel] = useState(server.autoTunnel);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [, setTick] = useState(0);
  const logRef = useRef<HTMLDivElement | null>(null);

  const runtime = realtime.states[server.id] ?? server.runtime;
  const tunnel = realtime.tunnels[server.id] ?? server.tunnel;
  const providerInfo = useMemo(
    () => providers?.find((provider) => provider.id === providerId) ?? null,
    [providers, providerId],
  );
  const tunnelLive = tunnel.state === 'active' || tunnel.state === 'connecting';
  const running = runtime.state === 'running';

  useEffect(() => {
    api<{ providers: TunnelProviderInfo[] }>('/api/tunnel/providers')
      .then((data) => setProviders(data.providers))
      .catch((error) => push('error', 'Could not load providers', (error as Error).message));
  }, [push]);

  useEffect(() => {
    setProviderId(server.tunnelProvider);
    setOptions(server.tunnelOptions ?? {});
    setAutoTunnel(server.autoTunnel);
  }, [server.id, server.updatedAt, server.tunnelProvider, server.tunnelOptions, server.autoTunnel]);

  useEffect(() => {
    if (!providerInfo) return;
    setOptions((current) => {
      const next = { ...current };
      let changed = false;
      for (const option of providerInfo.options) {
        if (next[option.key] === undefined || next[option.key] === null) {
          next[option.key] = option.defaultValue;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [providerInfo]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (tunnel.state !== 'active' || !tunnel.address) {
      setQr(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(tunnel.address, {
      margin: 1,
      width: 320,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b0e14', light: '#f7fafc' },
    })
      .then((url) => {
        if (!cancelled) setQr(url);
      })
      .catch(() => {
        if (!cancelled) setQr(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tunnel.address, tunnel.state]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [tunnel.logs.length]);

  const toggleTunnel = async (start: boolean) => {
    setBusy(true);
    try {
      await api(`/api/servers/${server.id}/tunnel/${start ? 'start' : 'stop'}`, { method: 'POST' });
      push(start ? 'success' : 'info', start ? 'Tunnel started' : 'Tunnel stopped', server.name);
      onChanged();
    } catch (error) {
      push('error', start ? 'Tunnel could not start' : 'Tunnel could not stop', (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const changeProvider = (nextProvider: string) => {
    setProviderId(nextProvider);
    const info = providers?.find((provider) => provider.id === nextProvider);
    const defaults: Record<string, unknown> = {};
    for (const option of info?.options ?? []) defaults[option.key] = option.defaultValue;
    setOptions(defaults);
  };

  const setOption = (key: string, value: unknown) => {
    setOptions((current) => ({ ...current, [key]: value }));
  };

  const saveConfig = async () => {
    setSaving(true);
    try {
      await api(`/api/servers/${server.id}/tunnel/config`, {
        method: 'PUT',
        body: { provider: providerId, options, autoTunnel },
      });
      push('success', 'Tunnel settings saved', providerInfo?.label ?? providerId);
      onChanged();
    } catch (error) {
      push('error', 'Could not save tunnel settings', (error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const sessionTimer = tunnel.expiresAt
    ? `${countdown(tunnel.expiresAt)} left`
    : tunnel.startedAt
      ? `${durationFromSeconds((Date.now() - Date.parse(tunnel.startedAt)) / 1000)} elapsed`
      : '—';

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Tunnel &amp; access</h1>
        </div>
      </div>

      {tunnel.state === 'error' && tunnel.error ? (
        <Banner tone="danger" title="Tunnel is in an error state">
          {tunnel.error}
        </Banner>
      ) : null}
      {!running ? (
        <Banner tone="info" title="Server is not running">
          Start the server first.
        </Banner>
      ) : null}

      <div className="access-grid">
        <div className="stack">
          <section className="card">
            <div className="status-hero">
              <div className="status-hero-copy">
                <div className="status-hero-title">
                  {tunnel.providerLabel}
                  <TunnelStateChip state={tunnel.state} />
                </div>
              </div>
              <span className="grow" />
              <Button
                variant={tunnelLive ? 'secondary' : 'primary'}
                size="sm"
                icon={tunnelLive ? 'stop' : 'globe'}
                onClick={() => void toggleTunnel(!tunnelLive)}
                loading={busy}
                disabled={!tunnelLive && !running}
                title={!running ? 'Start the server first' : undefined}
              >
                {tunnelLive ? 'Stop tunnel' : 'Start tunnel'}
              </Button>
            </div>

            <div className="address-panel">
              <div className="address-panel-label">
                <span>Share address</span>
                {tunnel.sessionId ? <span className="mono-sm">session {tunnel.sessionId}</span> : null}
              </div>
              <div className={cx('address-value', !tunnel.address && 'is-empty')}>
                {tunnel.address ??
                  (tunnel.state === 'connecting'
                    ? 'Waiting for the provider to report an address…'
                    : 'No address yet.')}
              </div>
              <div className="address-actions">
                <CopyButton value={tunnel.address ?? ''} label="Copy address" />
              </div>
            </div>

            {tunnel.error ? <div className="tunnel-error" style={{ margin: '0 18px 16px' }}>{tunnel.error}</div> : null}

            <div className="tunnel-facts">
              <div className="tunnel-fact">
                <div className="tunnel-fact-label">Local target</div>
                <div className="tunnel-fact-value">{tunnel.localTarget}</div>
              </div>
              <div className="tunnel-fact">
                <div className="tunnel-fact-label">Provider</div>
                <div className="tunnel-fact-value">{providerInfo?.label ?? tunnel.providerLabel}</div>
              </div>
              <div className="tunnel-fact">
                <div className="tunnel-fact-label">Session timer</div>
                <div className={cx('tunnel-fact-value', tunnel.state === 'active' && 'is-live')}>
                  {sessionTimer}
                </div>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <div className="card-title">Provider settings</div>
                <div className="card-sub">Changes apply to the next session.</div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                icon="save"
                onClick={() => void saveConfig()}
                loading={saving}
                disabled={tunnelLive || !providers}
              >
                Save settings
              </Button>
            </div>
            <div className="card-body">
              {!providers ? (
                <div className="loading-block">
                  <span className="spinner" /> Loading providers…
                </div>
              ) : (
                <div className="stack">
                  <Field label="Tunnel provider">
                    <Select
                      value={providerId}
                      onChange={(event) => changeProvider(event.target.value)}
                      disabled={tunnelLive}
                    >
                      {providers.map((provider) => (
                        <option key={provider.id} value={provider.id}>
                          {provider.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  {providerInfo ? (
                    <>
                      <p className="field-hint" style={{ margin: 0 }}>
                        {providerInfo.description}
                      </p>
                      {providerInfo.setupHint ? (
                        <div className="provider-hint">{providerInfo.setupHint}</div>
                      ) : null}
                      <div className="form-grid">
                        {providerInfo.options.map((option) => {
                          const value = options[option.key];
                          if (option.kind === 'select') {
                            return (
                              <Field key={option.key} label={option.label} hint={option.help}>
                                <Select
                                  value={String(value ?? option.defaultValue)}
                                  onChange={(event) => setOption(option.key, event.target.value)}
                                  disabled={tunnelLive}
                                >
                                  {(option.options ?? []).map((entry) => (
                                    <option key={entry.value} value={entry.value}>
                                      {entry.label}
                                    </option>
                                  ))}
                                </Select>
                              </Field>
                            );
                          }
                          if (option.kind === 'number') {
                            return (
                              <Field key={option.key} label={option.label} hint={option.help}>
                                <TextInput
                                  type="number"
                                  min={option.min ?? 0}
                                  max={option.max}
                                  value={String(value ?? option.defaultValue)}
                                  onChange={(event) =>
                                    setOption(option.key, Number.parseInt(event.target.value || '0', 10) || 0)
                                  }
                                  disabled={tunnelLive}
                                />
                              </Field>
                            );
                          }
                          if (option.kind === 'boolean') {
                            return (
                              <Switch
                                key={option.key}
                                checked={Boolean(value ?? option.defaultValue)}
                                onChange={(checked) => setOption(option.key, checked)}
                                label={option.label}
                                description={option.help}
                                disabled={tunnelLive}
                              />
                            );
                          }
                          return (
                            <Field
                              key={option.key}
                              label={option.label}
                              hint={option.help}
                              className={option.key === 'command' ? 'span-2' : undefined}
                            >
                              <TextInput
                                value={String(value ?? option.defaultValue ?? '')}
                                onChange={(event) => setOption(option.key, event.target.value)}
                                placeholder={option.placeholder}
                                disabled={tunnelLive}
                                spellCheck={false}
                              />
                            </Field>
                          );
                        })}
                      </div>
                      {tunnelLive ? (
                        <div className="provider-hint">
                          Stop the tunnel before changing provider settings.
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  <div className="divider" />
                  <Switch
                    checked={autoTunnel}
                    onChange={setAutoTunnel}
                    label="Auto-start tunnel with the server"
                    disabled={tunnelLive}
                  />
                  {providerInfo?.requiresBinary ? (
                    <div className="provider-hint">
                      <strong>Binary required:</strong> {providerInfo.requiresBinary}. If it is not on
                      PATH, set an absolute binary path above.
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div className="card-title">Tunnel log</div>
              <TunnelStateChip state={tunnel.state} />
            </div>
            {tunnel.logs.length === 0 ? (
              <div className="tunnel-log-empty">No tunnel output yet.</div>
            ) : (
              <div className="tunnel-log" ref={logRef}>
                {tunnel.logs.map((line, index) => (
                  <div className="tunnel-log-line" key={`${line.ts}-${index}`}>
                    <time>{new Date(line.ts).toLocaleTimeString(undefined, { hour12: false })}</time>
                    <span>{line.text}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="stack">
          <section className="card">
            <div className="card-head">
              <div className="card-title">Share access</div>
            </div>
            <div className="card-body share-card">
              <div className="qr-frame">
                {qr ? (
                  <img src={qr} alt={`QR code for ${tunnel.address}`} />
                ) : (
                  <div className="qr-placeholder">
                    {tunnel.state === 'active' ? 'QR unavailable' : 'Start a tunnel to get a QR code'}
                  </div>
                )}
              </div>
              <div>
                <div className="share-title">{server.name}</div>
                <div className="share-sub">
                  {tunnel.address ?? (tunnel.state === 'active' ? 'Address pending' : 'No active address')}
                </div>
              </div>
              <CopyButton value={tunnel.address ?? ''} label="Copy address" disabled={!tunnel.address} />
              <p className="tunnel-note" style={{ marginTop: 0 }}>
                {tunnel.provider === 'mock'
                  ? 'The built-in relay works only on this machine or your LAN. Use ngrok to let players outside your network join.'
                  : 'The address works while the tunnel is active.'}
              </p>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
