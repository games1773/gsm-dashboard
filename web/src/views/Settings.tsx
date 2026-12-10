import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { bytes, dateTime, durationFromSeconds } from '../lib/format';
import type { SafeUser, SystemInfo } from '../lib/types';
import {
  Banner,
  Button,
  CopyButton,
  Field,
  TextInput,
  useToast,
} from '../components/ui';

export function SettingsPage({
  user,
  loggingOut,
  onLogout,
}: {
  user: SafeUser;
  loggingOut: boolean;
  onLogout: () => void;
}) {
  const { push } = useToast();
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);

  const loadSystem = useCallback(async () => {
    try {
      const data = await api<SystemInfo>('/api/system');
      setSystem(data);
      setError(null);
    } catch (loadError) {
      setError((loadError as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadSystem();
  }, [loadSystem]);

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setPasswordError(null);
    if (newPassword.length < 8) {
      setPasswordError('The new password must have at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('The new passwords do not match.');
      return;
    }
    setChanging(true);
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
      push('success', 'Password changed', 'Other browser sessions were signed out.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (changeError) {
      setPasswordError((changeError as Error).message);
    } finally {
      setChanging(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Settings</h1>
        </div>
        <div className="page-actions">
          <Button variant="ghost" size="sm" icon="refresh" onClick={() => void loadSystem()}>
            Refresh system info
          </Button>
        </div>
      </div>

      {error ? (
        <Banner
          title="Could not read system information"
          action={
            <Button variant="secondary" size="sm" icon="refresh" onClick={() => void loadSystem()}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}

      <div className="settings-grid">
        <div className="stack">
          <section className="card">
            <div className="card-head">
              <div>
                <div className="card-title">Account</div>
              </div>
            </div>
            <div className="card-body">
              <div className="row" style={{ marginBottom: 14 }}>
                <span className="user-avatar" style={{ width: 42, height: 42, borderRadius: 12 }}>
                  {user.username.slice(0, 2)}
                </span>
                <div>
                  <div className="server-card-name">{user.username}</div>
                  <div className="mono-sm">{user.role}</div>
                </div>
                <span className="grow" />
                <span className="last-seen mono-sm">
                  Last sign-in {user.lastLoginAt ? dateTime(user.lastLoginAt) : 'this session'}
                </span>
              </div>

              <div className="divider" />
              <form className="form-grid" onSubmit={changePassword} style={{ marginTop: 12 }}>
                <Field label="Current password" className="span-2">
                  <TextInput
                    type="password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    autoComplete="current-password"
                    required
                  />
                </Field>
                <Field label="New password" hint="At least 8 characters.">
                  <TextInput
                    type="password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    autoComplete="new-password"
                    required
                  />
                </Field>
                <Field label="Confirm new password">
                  <TextInput
                    type="password"
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    autoComplete="new-password"
                    required
                  />
                </Field>
                {passwordError ? (
                  <div className="span-2">
                    <Banner tone="danger">{passwordError}</Banner>
                  </div>
                ) : null}
                <div className="span-2 form-actions" style={{ marginTop: 0 }}>
                  <Button
                    type="submit"
                    variant="primary"
                    icon="save"
                    loading={changing}
                    disabled={!currentPassword || !newPassword || !confirmPassword}
                  >
                    Update password
                  </Button>
                </div>
              </form>
            </div>
          </section>

        </div>

        <div className="stack">
          <section className="card">
            <div className="card-head">
              <div className="card-title">System</div>
              <span className="mono-sm">{system?.listen ?? '—'}</span>
            </div>
            <div className="card-body">
              {!system ? (
                <div className="loading-block">
                  <span className="spinner" /> Loading system information…
                </div>
              ) : (
                <>
                  <div className="info-grid">
                    <div className="info-cell">
                      <div className="info-cell-label">Version</div>
                      <div className="info-cell-value">{system.version}</div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Node.js</div>
                      <div className="info-cell-value">{system.node}</div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Platform</div>
                      <div className="info-cell-value">
                        {system.platform} ({system.arch})
                      </div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">CPU cores</div>
                      <div className="info-cell-value">{system.cpuCores}</div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Host memory</div>
                      <div className="info-cell-value">
                        {bytes(system.totalMemory - system.freeMemory)} / {bytes(system.totalMemory)}
                      </div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Dashboard RSS</div>
                      <div className="info-cell-value">{bytes(system.dashboardMemory)}</div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Uptime</div>
                      <div className="info-cell-value">{durationFromSeconds(system.uptimeSec)}</div>
                    </div>
                    <div className="info-cell">
                      <div className="info-cell-label">Host</div>
                      <div className="info-cell-value">{system.hostname}</div>
                    </div>
                    <div className="info-cell" style={{ gridColumn: 'span 2' }}>
                      <div className="info-cell-label">Data directory</div>
                      <div className="info-cell-value" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span className="truncate" style={{ flex: 1 }}>{system.dataDir}</span>
                        <CopyButton value={system.dataDir} label="Copy path" />
                      </div>
                    </div>
                  </div>

                  <div className="divider" />
                  <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
                    <span className="summary-item">
                      <strong>{system.stats.servers}</strong> servers
                    </span>
                    <span className="summary-item">
                      <strong>{system.stats.running}</strong> running
                    </span>
                    <span className="summary-item">
                      <strong>{system.stats.backups}</strong> backups
                    </span>
                    <span className="summary-item">
                      <strong>{system.stats.activeSchedules}</strong> schedules
                    </span>
                  </div>
                  <div className="divider" />
                  <div className="provider-hint">
                    <strong>Tunnel providers:</strong> {system.tunnelProviders.join(', ')}. Upload limit:{' '}
                    {bytes(system.limits.maxUploadBytes)}. Sessions expire after{' '}
                    {system.limits.sessionTtlHours} h.
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div className="card-title">Session</div>
            </div>
            <div className="card-body">
              <p className="field-hint" style={{ marginTop: 0, marginBottom: 12 }}>
                Game servers keep running after you sign out.
              </p>
              <Button variant="secondary" icon="logout" onClick={onLogout} loading={loggingOut}>
                Sign out of this browser
              </Button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
