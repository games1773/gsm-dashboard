import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, downloadUrl } from '../lib/api';
import { useRealtime } from '../lib/realtime';
import { bytes, dateTime, sinceText } from '../lib/format';
import type { BackupRecord, Server } from '../lib/types';
import {
  Banner,
  Button,
  Chip,
  ConfirmDialog,
  EmptyState,
  Field,
  IconButton,
  Modal,
  TextArea,
  cx,
  useToast,
} from '../components/ui';

function typeTone(kind: string): 'info' | 'violet' {
  return kind === 'scheduled' ? 'violet' : 'info';
}

export function BackupsPage({ server, onChanged }: { server: Server; onChanged: () => void }) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [backups, setBackups] = useState<BackupRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [note, setNote] = useState('');
  const [creating, setCreating] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupRecord | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<BackupRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [limitDraft, setLimitDraft] = useState(String(server.backupLimit));
  const [savingLimit, setSavingLimit] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<{ backups: BackupRecord[]; limit: number }>(
        `/api/servers/${server.id}/backups`,
      );
      setBackups(data.backups);
      setError(null);
    } catch (loadError) {
      setError((loadError as Error).message);
    }
  }, [server.id]);

  useEffect(() => {
    void load();
  }, [load, realtime.backupTick]);

  useEffect(() => {
    setLimitDraft(String(server.backupLimit));
  }, [server.backupLimit]);

  const totalSize = useMemo(
    () => (backups ?? []).reduce((sum, backup) => sum + backup.size, 0),
    [backups],
  );

  const createBackup = async () => {
    setCreating(true);
    try {
      await api(`/api/servers/${server.id}/backups`, {
        method: 'POST',
        body: { note: note.trim() },
      });
      push('success', 'Backup created', note.trim() || 'Manual archive');
      setCreateOpen(false);
      setNote('');
      await load();
      onChanged();
    } catch (createError) {
      push('error', 'Backup failed', (createError as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const restore = async () => {
    if (!restoreTarget) return;
    setRestoring(true);
    try {
      const result = await api<{ message: string; files: number }>(
        `/api/servers/${server.id}/backups/${restoreTarget.id}/restore`,
        { method: 'POST', body: { confirm: true } },
      );
      push('success', 'Backup restored', result.message);
      setRestoreTarget(null);
      await load();
      onChanged();
    } catch (restoreError) {
      push('error', 'Restore failed', (restoreError as Error).message);
    } finally {
      setRestoring(false);
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api(`/api/servers/${server.id}/backups/${deleteTarget.id}`, { method: 'DELETE' });
      push('success', 'Backup deleted', deleteTarget.filename);
      setDeleteTarget(null);
      await load();
      onChanged();
    } catch (deleteError) {
      push('error', 'Could not delete backup', (deleteError as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const saveLimit = async () => {
    const parsed = Number.parseInt(limitDraft, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
      push('error', 'Invalid retention', 'Enter a number between 1 and 100.');
      return;
    }
    setSavingLimit(true);
    try {
      await api(`/api/servers/${server.id}`, { method: 'PATCH', body: { backupLimit: parsed } });
      push('success', 'Retention saved', `Keeping the newest ${parsed} backups.`);
      onChanged();
    } catch (saveError) {
      push('error', 'Could not save retention', (saveError as Error).message);
    } finally {
      setSavingLimit(false);
    }
  };

  const download = (backup: BackupRecord) => {
    const anchor = document.createElement('a');
    anchor.href = downloadUrl(server.id, backup.id);
    anchor.download = backup.filename;
    anchor.click();
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Backups</h1>
          <p className="page-sub">
            Logs are excluded. Stop the server first for a consistent world snapshot.
          </p>
        </div>
        <div className="page-actions">
          <Button variant="ghost" size="sm" icon="refresh" onClick={() => void load()}>
            Refresh
          </Button>
          <Button variant="primary" size="sm" icon="archive" onClick={() => setCreateOpen(true)}>
            Create backup
          </Button>
        </div>
      </div>

      {error ? (
        <Banner
          title="Could not load backups"
          action={
            <Button variant="secondary" size="sm" icon="refresh" onClick={() => void load()}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}

      <div className="summary-strip">
        <span className="summary-item">
          <strong>{backups?.length ?? 0}</strong> archives
        </span>
        <span className="summary-item">
          <strong>{bytes(totalSize)}</strong> stored
        </span>
        <span className="summary-item">
          Newest: <strong>{backups?.[0] ? sinceText(backups[0].createdAt) : 'none'}</strong>
        </span>
        <span className="grow" />
        <div className="retention-form">
          <Field label="Keep newest">
            <input
              className="input"
              type="number"
              min={1}
              max={100}
              value={limitDraft}
              onChange={(event) => setLimitDraft(event.target.value)}
              aria-label="Backups to keep"
            />
          </Field>
          <Button
            variant="secondary"
            size="sm"
            icon="save"
            onClick={() => void saveLimit()}
            loading={savingLimit}
          >
            Save limit
          </Button>
        </div>
      </div>

      <section className="card">
        {backups === null ? (
          <div className="file-loading">
            <span className="spinner" style={{ width: 20, height: 20 }} />
          </div>
        ) : backups.length === 0 ? (
          <EmptyState
            title="No backups yet"
            message="Create a manual snapshot, or add a recurring backup task in Schedules so your world is protected automatically."
            action={
              <div className="row">
                <Button variant="primary" icon="archive" onClick={() => setCreateOpen(true)}>
                  Create your first backup
                </Button>
                <Button
                  variant="ghost"
                  icon="clock"
                  onClick={() => {
                    window.location.hash = `#/server/${server.id}/schedules`;
                  }}
                >
                  Schedule one
                </Button>
              </div>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Created</th>
                  <th>Type</th>
                  <th>Note</th>
                  <th>Size</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((backup) => (
                  <tr key={backup.id}>
                    <td>
                      <span className="cell-main">{dateTime(backup.createdAt)}</span>
                      <span className="cell-sub mono-sm">{backup.filename.slice(0, 24)}…</span>
                    </td>
                    <td>
                      <Chip tone={typeTone(backup.kind)}>
                        {backup.kind === 'scheduled' ? 'Scheduled' : 'Manual'}
                      </Chip>
                    </td>
                    <td>
                      <span className={cx('truncate', !backup.note && 'faint')} style={{ maxWidth: 260, display: 'block' }}>
                        {backup.note || '—'}
                      </span>
                    </td>
                    <td className="mono">{bytes(backup.size)}</td>
                    <td>
                      <div className="table-actions">
                        <Button
                          variant="secondary"
                          size="xs"
                          icon="restart"
                          onClick={() => setRestoreTarget(backup)}
                        >
                          Restore
                        </Button>
                        <IconButton icon="download" label="Download backup" onClick={() => download(backup)} />
                        <IconButton
                          icon="trash"
                          label="Delete backup"
                          className="icon-btn-danger"
                          onClick={() => setDeleteTarget(backup)}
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

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create a backup"
        size="sm"
        dismissible={!creating}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button variant="primary" icon="archive" onClick={() => void createBackup()} loading={creating}>
              Create backup
            </Button>
          </>
        }
      >
        <Field label="Note (optional)">
          <TextArea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Before upgrading the world…"
            maxLength={200}
            style={{ minHeight: 74 }}
            autoFocus
          />
        </Field>
      </Modal>

      <ConfirmDialog
        open={restoreTarget !== null}
        title="Restore this backup?"
        message={
          <>
            <strong>{restoreTarget ? dateTime(restoreTarget.createdAt) : ''}</strong> will replace
            all files in <strong>{server.name}</strong>. The running server will be stopped and left
            stopped. Current files are replaced; create a fresh backup first if you need them.
          </>
        }
        confirmLabel="Restore backup"
        busy={restoring}
        onClose={() => setRestoreTarget(null)}
        onConfirm={() => void restore()}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete this backup?"
        message={
          <>
            The archive <strong>{deleteTarget?.filename}</strong> will be removed from disk. This
            cannot be undone.
          </>
        }
        confirmLabel="Delete backup"
        busy={deleting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
