import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, fileDownloadUrl, uploadFile } from '../lib/api';
import { bytes, dateTime, sinceText } from '../lib/format';
import type { FileEntry, FileListing, Server } from '../lib/types';
import { Icon } from '../components/icons';
import {
  Banner,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  IconButton,
  Modal,
  TextInput,
  cx,
  useToast,
} from '../components/ui';

interface EditorState {
  path: string;
  content: string;
  original: string;
}

function useDebouncedRefresh(path: string) {
  return path;
}

export function FilesPage({ server }: { server: Server }) {
  const { push } = useToast();
  const [path, setPath] = useState('');
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const [openingFile, setOpeningFile] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [createKind, setCreateKind] = useState<'file' | 'folder' | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const currentPath = useDebouncedRefresh(path);

  const load = useCallback(
    async (target: string, quiet = false) => {
      if (!quiet) setLoading(true);
      setError(null);
      try {
        const data = await api<FileListing>(
          `/api/servers/${server.id}/files?path=${encodeURIComponent(target)}`,
        );
        setListing(data);
      } catch (loadError) {
        setError((loadError as Error).message);
      } finally {
        setLoading(false);
      }
    },
    [server.id],
  );

  useEffect(() => {
    void load(currentPath);
  }, [currentPath, load]);

  const crumbs = useMemo(() => {
    if (!path) return [];
    const segments = path.split('/');
    return segments.map((name, index) => ({
      name,
      path: segments.slice(0, index + 1).join('/'),
    }));
  }, [path]);

  const dirty = editor ? editor.content !== editor.original : false;

  const openEntry = async (entry: FileEntry) => {
    if (entry.type === 'directory') {
      setPath(entry.path);
      return;
    }
    if (entry.type !== 'file') return;
    if (!entry.editable) {
      const anchor = document.createElement('a');
      anchor.href = fileDownloadUrl(server.id, entry.path);
      anchor.download = entry.name;
      anchor.click();
      return;
    }
    setOpeningFile(true);
    try {
      const data = await api<{ path: string; content: string; size: number }>(
        `/api/servers/${server.id}/files/read?path=${encodeURIComponent(entry.path)}`,
      );
      setEditor({ path: data.path, content: data.content, original: data.content });
    } catch (openError) {
      push('error', 'Could not open file', (openError as Error).message);
    } finally {
      setOpeningFile(false);
    }
  };

  const saveEditor = async () => {
    if (!editor || !dirty) return;
    setSaving(true);
    try {
      await api(`/api/servers/${server.id}/files/write`, {
        method: 'PUT',
        body: { path: editor.path, content: editor.content },
      });
      setEditor({ ...editor, original: editor.content });
      push('success', 'File saved', editor.path);
      await load(path, true);
    } catch (saveError) {
      push('error', 'Could not save file', (saveError as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const closeEditor = () => {
    if (dirty) {
      setDiscardOpen(true);
      return;
    }
    setEditor(null);
  };

  const createEntry = async () => {
    const name = newName.trim();
    if (!name) return;
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      push('error', 'Invalid name', 'Names cannot contain slashes or be “.” / “..”.');
      return;
    }
    const target = path ? `${path}/${name}` : name;
    setCreating(true);
    try {
      if (createKind === 'folder') {
        await api(`/api/servers/${server.id}/files/mkdir`, {
          method: 'POST',
          body: { path: target },
        });
        push('success', 'Folder created', target);
      } else {
        await api(`/api/servers/${server.id}/files/write`, {
          method: 'PUT',
          body: { path: target, content: '' },
        });
        push('success', 'File created', target);
        setEditor({ path: target, content: '', original: '' });
      }
      setCreateKind(null);
      setNewName('');
      await load(path, true);
    } catch (createError) {
      push('error', createKind === 'folder' ? 'Could not create folder' : 'Could not create file', (createError as Error).message);
    } finally {
      setCreating(false);
    }
  };

  const deleteEntry = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const recursive = deleteTarget.type === 'directory' ? '&recursive=true' : '';
      await api(
        `/api/servers/${server.id}/files?path=${encodeURIComponent(deleteTarget.path)}${recursive}`,
        { method: 'DELETE' },
      );
      push('success', 'Deleted', deleteTarget.path);
      setDeleteTarget(null);
      await load(path, true);
    } catch (deleteError) {
      push('error', 'Could not delete', (deleteError as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const onUpload = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    let uploaded = 0;
    for (const file of Array.from(files)) {
      const target = path ? `${path}/${file.name}` : file.name;
      try {
        await uploadFile(server.id, file, target, false);
        uploaded += 1;
      } catch (uploadError) {
        push('error', `Upload failed: ${file.name}`, (uploadError as Error).message);
      }
    }
    if (uploaded > 0) push('success', `Uploaded ${uploaded} file${uploaded === 1 ? '' : 's'}`, path ? `/${path}` : 'Server root');
    setUploading(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
    await load(path, true);
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">File manager</h1>
        </div>
        <div className="page-actions">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => void onUpload(event.target.files)}
          />
          <Button
            variant="secondary"
            size="sm"
            icon="folderPlus"
            onClick={() => {
              setCreateKind('folder');
              setNewName('');
            }}
          >
            New folder
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon="file"
            onClick={() => {
              setCreateKind('file');
              setNewName('');
            }}
          >
            New file
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="upload"
            onClick={() => fileInputRef.current?.click()}
            loading={uploading}
          >
            Upload
          </Button>
        </div>
      </div>

      {error ? (
        <Banner
          title="Could not list files"
          action={
            <Button variant="secondary" size="sm" icon="refresh" onClick={() => void load(path)}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}

      <section className="card files-card">
        <div className="file-toolbar">
          <div className="crumbs">
            <button type="button" className={cx('crumb', !path && 'crumb-current')} onClick={() => setPath('')}>
              <Icon name="folder" size={14} />
              <span>{server.name}</span>
            </button>
            {crumbs.map((crumb) => (
              <span key={crumb.path} className="row" style={{ gap: 2 }}>
                <Icon name="chevronRight" size={12} className="crumb-sep" />
                <button
                  type="button"
                  className={cx('crumb', crumb.path === path && 'crumb-current')}
                  onClick={() => setPath(crumb.path)}
                >
                  {crumb.name}
                </button>
              </span>
            ))}
          </div>
          <span className="grow" />
          {openingFile ? (
            <span className="row faint" style={{ fontSize: 11 }}>
              <span className="spinner" /> Opening
            </span>
          ) : null}
          <IconButton icon="refresh" label="Refresh files" onClick={() => void load(path)} disabled={loading} />
        </div>

        <div className="file-head">
          <span>Name</span>
          <span>Size</span>
          <span className="file-modified">Modified</span>
          <span>Actions</span>
        </div>

        {loading && !listing ? (
          <div className="file-loading">
            <span className="spinner" style={{ width: 20, height: 20 }} />
          </div>
        ) : !listing || listing.entries.length === 0 ? (
          <EmptyState
            title={path ? 'This folder is empty' : 'No files yet'}
            message={
              path
                ? 'Upload a file or create one to get started.'
                : 'Upload your server jar, config files or a start script to this folder.'
            }
            action={
              <div className="row">
                <Button variant="secondary" size="sm" icon="upload" onClick={() => fileInputRef.current?.click()}>
                  Upload file
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="file"
                  onClick={() => {
                    setCreateKind('file');
                    setNewName('');
                  }}
                >
                  New file
                </Button>
              </div>
            }
          />
        ) : (
          <div className="file-list">
            {listing.entries.map((entry) => (
              <div className="file-row" key={entry.path}>
                <button
                  type="button"
                  className="file-name-cell"
                  onClick={() => void openEntry(entry)}
                  title={entry.type === 'file' ? `Open ${entry.name}` : entry.name}
                  disabled={entry.type === 'symlink' || entry.type === 'other'}
                >
                  <span
                    className={cx(
                      'file-icon',
                      entry.type === 'directory' && 'is-dir',
                      entry.editable && 'is-text',
                    )}
                  >
                    <Icon
                      name={
                        entry.type === 'directory'
                          ? 'folder'
                          : entry.type === 'symlink'
                            ? 'link'
                            : entry.editable
                              ? 'edit'
                              : 'file'
                      }
                      size={14}
                    />
                  </span>
                  <span>{entry.name}</span>
                  {entry.type === 'symlink' ? <span className="mono-sm">link</span> : null}
                </button>
                <span className="file-meta">{entry.type === 'directory' ? '—' : bytes(entry.size)}</span>
                <span className="file-meta file-modified" title={dateTime(entry.modified)}>
                  {sinceText(entry.modified)}
                </span>
                <span className="file-actions">
                  {entry.type === 'file' ? (
                    <>
                      <IconButton
                        icon="download"
                        label={`Download ${entry.name}`}
                        onClick={() => {
                          const anchor = document.createElement('a');
                          anchor.href = fileDownloadUrl(server.id, entry.path);
                          anchor.download = entry.name;
                          anchor.click();
                        }}
                      />
                      {entry.editable ? (
                        <IconButton icon="edit" label={`Edit ${entry.name}`} onClick={() => void openEntry(entry)} />
                      ) : null}
                    </>
                  ) : null}
                  <IconButton
                    icon="trash"
                    label={`Delete ${entry.name}`}
                    className="icon-btn-danger"
                    onClick={() => setDeleteTarget(entry)}
                  />
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Editor */}
      <Modal
        open={editor !== null}
        title={editor ? editor.path.split('/').pop() : 'Edit file'}
        subtitle={editor ? `/${editor.path}` : undefined}
        onClose={closeEditor}
        size="xl"
        dismissible={!saving}
        footer={
          <>
            <span className="editor-meta">
              <Icon name="file" size={13} />
              {editor ? `${editor.content.length.toLocaleString()} characters` : ''}
              {dirty ? <span className="editor-dirty">Unsaved changes</span> : null}
              <span className="grow" />
              <span className="mono-sm">Ctrl/⌘ + S to save</span>
            </span>
            <Button variant="ghost" onClick={closeEditor} disabled={saving}>
              Close
            </Button>
            <Button
              variant="primary"
              icon="save"
              onClick={() => void saveEditor()}
              loading={saving}
              disabled={!dirty}
            >
              Save
            </Button>
          </>
        }
      >
        {editor ? (
          <div className="editor-shell">
            <textarea
              className="editor-area"
              value={editor.content}
              onChange={(event) => setEditor({ ...editor, content: event.target.value })}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
                  event.preventDefault();
                  void saveEditor();
                }
              }}
              spellCheck={false}
              autoFocus
            />
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={discardOpen}
        title="Discard unsaved changes?"
        message="Your edits to this file will be lost if you close without saving."
        confirmLabel="Discard changes"
        onClose={() => setDiscardOpen(false)}
        onConfirm={() => {
          setDiscardOpen(false);
          setEditor(null);
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget?.type === 'directory' ? 'Delete folder?' : 'Delete file?'}
        message={
          <>
            <strong>{deleteTarget?.path}</strong> will be removed from the server folder.
            {deleteTarget?.type === 'directory' ? ' All files inside it are deleted too.' : ''} This
            cannot be undone unless you have a backup.
          </>
        }
        confirmLabel="Delete"
        busy={deleting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void deleteEntry()}
      />

      <Modal
        open={createKind !== null}
        onClose={() => setCreateKind(null)}
        title={createKind === 'folder' ? 'New folder' : 'New file'}
        size="sm"
        dismissible={!creating}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateKind(null)} disabled={creating}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={createKind === 'folder' ? 'folderPlus' : 'file'}
              onClick={() => void createEntry()}
              loading={creating}
              disabled={!newName.trim()}
            >
              Create
            </Button>
          </>
        }
      >
        <Field label="Name" hint={createKind === 'folder' ? 'A single folder name.' : 'A single file name, e.g. server.properties.'}>
          <TextInput
            value={newName}
            autoFocus
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void createEntry();
            }}
            placeholder={createKind === 'folder' ? 'plugins' : 'server.properties'}
          />
        </Field>
        {path ? <span className="mono-sm">Destination: /{path}/{newName || '…'}</span> : null}
      </Modal>
    </div>
  );
}
