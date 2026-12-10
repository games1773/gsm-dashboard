import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useRealtime } from '../lib/realtime';
import { dateTime, describeCron, sinceText } from '../lib/format';
import type { ScheduleRecord, ScheduleRun, Server } from '../lib/types';
import { Icon } from '../components/icons';
import {
  Banner,
  Button,
  Chip,
  ConfirmDialog,
  EmptyState,
  Field,
  IconButton,
  Modal,
  Select,
  Switch,
  TextArea,
  TextInput,
  cx,
  useToast,
} from '../components/ui';

const TASK_OPTIONS = [
  { value: 'backup', label: 'Create a backup' },
  { value: 'restart', label: 'Restart the server' },
  { value: 'start', label: 'Start the server' },
  { value: 'stop', label: 'Stop the server' },
  { value: 'command', label: 'Send a console command' },
];

const CRON_PRESETS = [
  { value: '*/15 * * * *', label: 'Every 15 minutes' },
  { value: '0 * * * *', label: 'Every hour' },
  { value: '0 */6 * * *', label: 'Every 6 hours' },
  { value: '0 4 * * *', label: 'Daily at 04:00' },
  { value: '0 5 * * 1', label: 'Mondays at 05:00' },
];

const TASK_LABELS: Record<string, string> = {
  backup: 'Backup',
  restart: 'Restart',
  start: 'Start',
  stop: 'Stop',
  command: 'Command',
};

function untilText(iso: string | null): string {
  if (!iso) return '—';
  const diff = Math.floor((Date.parse(iso) - Date.now()) / 1000);
  if (!Number.isFinite(diff)) return '—';
  if (diff <= 0) return 'due now';
  if (diff < 90) return `in ${diff}s`;
  if (diff < 3600) return `in ${Math.round(diff / 60)}m`;
  if (diff < 86400) return `in ${Math.floor(diff / 3600)}h ${Math.round((diff % 3600) / 60)}m`;
  return `in ${Math.floor(diff / 86400)}d`;
}

function RunStatus({ status }: { status: string | null }) {
  const normalized = status && ['success', 'failed', 'running', 'skipped'].includes(status) ? status : 'skipped';
  const label = status ?? 'never';
  return (
    <span className={cx('schedule-status', normalized)}>
      <span className="dot" />
      {label}
    </span>
  );
}

function ScheduleModal({
  open,
  schedule,
  server,
  onClose,
  onSaved,
}: {
  open: boolean;
  schedule: ScheduleRecord | null;
  server: Server;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { push } = useToast();
  const [name, setName] = useState('');
  const [task, setTask] = useState('backup');
  const [cron, setCron] = useState('0 4 * * *');
  const [cronPreset, setCronPreset] = useState('0 4 * * *');
  const [command, setCommand] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(schedule?.name ?? 'Daily backup');
    setTask(schedule?.task ?? 'backup');
    setCron(schedule?.cron ?? '0 4 * * *');
    setCronPreset(schedule && CRON_PRESETS.some((preset) => preset.value === schedule.cron) ? schedule.cron : '');
    setCommand(schedule?.command ?? '');
    setEnabled(schedule?.enabled ?? true);
    setError(null);
  }, [open, schedule]);

  const submit = async () => {
    setError(null);
    if (!name.trim()) {
      setError('Give the schedule a name.');
      return;
    }
    if (!cron.trim()) {
      setError('A cron expression is required.');
      return;
    }
    if (task === 'command' && !command.trim()) {
      setError('Enter the console command to send.');
      return;
    }
    setSaving(true);
    try {
      const body = {
        name: name.trim(),
        task,
        command: task === 'command' ? command.trim() : '',
        cron: cron.trim(),
        enabled,
      };
      if (schedule) {
        await api(`/api/schedules/${schedule.id}`, { method: 'PATCH', body });
        push('success', 'Schedule updated', name.trim());
      } else {
        await api(`/api/servers/${server.id}/schedules`, { method: 'POST', body });
        push('success', 'Schedule created', name.trim());
      }
      onSaved();
      onClose();
    } catch (saveError) {
      setError((saveError as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={schedule ? 'Edit schedule' : 'New schedule'}
      subtitle="Times use this machine's local timezone."
      size="md"
      dismissible={!saving}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" icon="clock" onClick={() => void submit()} loading={saving}>
            {schedule ? 'Save changes' : 'Create schedule'}
          </Button>
        </>
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <Field label="Name" required>
        <TextInput
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Nightly world backup"
          autoFocus
          maxLength={80}
        />
      </Field>
      <div className="form-grid">
        <Field label="Action" required>
          <Select value={task} onChange={(event) => setTask(event.target.value)}>
            {TASK_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Preset">
          <Select
            value={cronPreset}
            onChange={(event) => {
              setCronPreset(event.target.value);
              if (event.target.value) setCron(event.target.value);
            }}
          >
            <option value="">Custom expression</option>
            {CRON_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {preset.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Cron expression"
          required
          className="span-2"
          hint="Five fields: minute hour day-of-month month day-of-week. Example: 0 4 * * *"
        >
          <TextInput
            value={cron}
            onChange={(event) => {
              setCron(event.target.value);
              setCronPreset('');
            }}
            placeholder="0 4 * * *"
            className="mono"
            spellCheck={false}
          />
        </Field>
      </div>

      {task === 'command' ? (
        <Field label="Console command" required hint="Sent as one line to the running server. Example: say Saving soon">
          <TextArea
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            placeholder="say Restarting in 5 minutes"
            style={{ minHeight: 70 }}
          />
        </Field>
      ) : null}

      <Switch checked={enabled} onChange={setEnabled} label="Schedule enabled" />
      <div className="provider-hint">
        <strong>{describeCron(cron)}.</strong> Overlapping runs are skipped.
      </div>
    </Modal>
  );
}

export function SchedulesPage({ server }: { server: Server }) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [schedules, setSchedules] = useState<ScheduleRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ScheduleRecord | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ScheduleRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  const [runningNow, setRunningNow] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<ScheduleRecord | null>(null);
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const data = await api<{ schedules: ScheduleRecord[] }>(
        `/api/servers/${server.id}/schedules`,
      );
      setSchedules(data.schedules);
      setError(null);
    } catch (loadError) {
      setError((loadError as Error).message);
    }
  }, [server.id]);

  useEffect(() => {
    void load();
  }, [load, realtime.scheduleTick]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!historyTarget) return;
    let cancelled = false;
    void api<{ runs: ScheduleRun[] }>(`/api/schedules/${historyTarget.id}/runs`)
      .then((data) => {
        if (!cancelled) setRuns(data.runs);
      })
      .catch(() => {
        if (!cancelled) setRuns([]);
      });
    return () => {
      cancelled = true;
    };
  }, [historyTarget, realtime.scheduleTick]);

  const toggle = async (schedule: ScheduleRecord) => {
    setToggling(schedule.id);
    try {
      await api(`/api/schedules/${schedule.id}`, {
        method: 'PATCH',
        body: { enabled: !schedule.enabled },
      });
      push('info', schedule.enabled ? 'Schedule disabled' : 'Schedule enabled', schedule.name);
      await load();
    } catch (toggleError) {
      push('error', 'Could not update schedule', (toggleError as Error).message);
    } finally {
      setToggling(null);
    }
  };

  const runNow = async (schedule: ScheduleRecord) => {
    setRunningNow(schedule.id);
    try {
      await api(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
      push('info', 'Run started', schedule.name);
      window.setTimeout(() => void load(), 600);
    } catch (runError) {
      push('error', 'Could not run schedule', (runError as Error).message);
    } finally {
      setRunningNow(null);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api(`/api/schedules/${deleteTarget.id}`, { method: 'DELETE' });
      push('success', 'Schedule deleted', deleteTarget.name);
      setDeleteTarget(null);
      await load();
    } catch (deleteError) {
      push('error', 'Could not delete schedule', (deleteError as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Schedules</h1>
          <p className="page-sub">Times use this machine&apos;s local timezone.</p>
        </div>
        <div className="page-actions">
          <Button variant="ghost" size="sm" icon="refresh" onClick={() => void load()}>
            Refresh
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            New schedule
          </Button>
        </div>
      </div>

      {error ? (
        <Banner
          title="Could not load schedules"
          action={
            <Button variant="secondary" size="sm" icon="refresh" onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}

      <section className="card">
        {schedules === null ? (
          <div className="file-loading">
            <span className="spinner" style={{ width: 20, height: 20 }} />
          </div>
        ) : schedules.length === 0 ? (
          <EmptyState
            title="No schedules yet"
            message="Automate routine work: nightly backups, a restart at quiet hours, or a broadcast before maintenance."
            action={
              <Button
                variant="primary"
                icon="plus"
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                Create a schedule
              </Button>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Schedule</th>
                  <th>Action</th>
                  <th>Next run</th>
                  <th>Last result</th>
                  <th>Enabled</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((schedule) => (
                  <tr key={schedule.id}>
                    <td>
                      <span className="cell-main">{schedule.name}</span>
                      <span className="cell-sub">
                        <span className="cron-badge">{schedule.cron}</span>
                      </span>
                    </td>
                    <td>
                      <span className="cell-main">{TASK_LABELS[schedule.task] ?? schedule.task}</span>
                      <span className="cell-sub truncate" style={{ maxWidth: 220 }}>
                        {schedule.command || describeCron(schedule.cron)}
                      </span>
                    </td>
                    <td>
                      <span className="cell-main">{schedule.enabled ? untilText(schedule.nextRunAt) : 'Paused'}</span>
                      <span className="cell-sub mono-sm">
                        {schedule.enabled && schedule.nextRunAt ? dateTime(schedule.nextRunAt) : '—'}
                      </span>
                    </td>
                    <td>
                      <RunStatus status={schedule.lastStatus} />
                      <span className="cell-sub mono-sm">
                        {schedule.lastRunAt ? sinceText(schedule.lastRunAt) : 'never run'}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={schedule.enabled}
                        aria-label={`${schedule.enabled ? 'Disable' : 'Enable'} ${schedule.name}`}
                        className={cx('switch-track', schedule.enabled && 'switch-track-on')}
                        style={{ cursor: 'pointer' }}
                        disabled={toggling === schedule.id}
                        onClick={() => void toggle(schedule)}
                      >
                        <span className="switch-thumb" />
                      </button>
                    </td>
                    <td>
                      <div className="table-actions">
                        <Button
                          variant="ghost"
                          size="xs"
                          icon="play"
                          onClick={() => void runNow(schedule)}
                          loading={runningNow === schedule.id}
                          disabled={runningNow !== null}
                        >
                          Run
                        </Button>
                        <IconButton
                          icon="clock"
                          label="Run history"
                          onClick={() => {
                            setRuns(null);
                            setHistoryTarget(schedule);
                          }}
                        />
                        <IconButton
                          icon="edit"
                          label="Edit schedule"
                          onClick={() => {
                            setEditing(schedule);
                            setFormOpen(true);
                          }}
                        />
                        <IconButton
                          icon="trash"
                          label="Delete schedule"
                          className="icon-btn-danger"
                          onClick={() => setDeleteTarget(schedule)}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ScheduleModal
        open={formOpen}
        schedule={editing}
        server={server}
        onClose={() => setFormOpen(false)}
        onSaved={() => void load()}
      />

      <Modal
        open={historyTarget !== null}
        onClose={() => setHistoryTarget(null)}
        title={`Run history: ${historyTarget?.name ?? ''}`}
        subtitle={`${TASK_LABELS[historyTarget?.task ?? ''] ?? ''}, latest 50 runs`}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setHistoryTarget(null)}>
            Close
          </Button>
        }
      >
        {runs === null ? (
          <div className="loading-block">
            <span className="spinner" /> Loading runs…
          </div>
        ) : runs.length === 0 ? (
          <div className="empty-history">This schedule has not run yet.</div>
        ) : (
          <div className="run-history">
            {runs.map((run) => (
              <div className="run-row" key={run.id}>
                <span className={cx('run-status-dot', run.status)} />
                <div className="run-copy">
                  <strong>{run.message}</strong>
                  <div className="run-meta">
                    {dateTime(run.startedAt)}
                    {run.status === 'running' ? ', running now' : ''}
                    {run.durationMs !== null ? `, ${run.durationMs} ms` : ''}
                  </div>
                </div>
                <Chip
                  tone={
                    run.status === 'success'
                      ? 'success'
                      : run.status === 'failed'
                        ? 'danger'
                        : run.status === 'running'
                          ? 'warning'
                          : 'neutral'
                  }
                >
                  {run.status}
                </Chip>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete this schedule?"
        message={
          <>
            <strong>{deleteTarget?.name}</strong> and its run history will be removed. The server and
            its files are not affected.
          </>
        }
        confirmLabel="Delete schedule"
        busy={deleting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
