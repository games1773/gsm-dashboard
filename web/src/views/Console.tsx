import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../lib/api';
import { useRealtime } from '../lib/realtime';
import { clockTime, logTime } from '../lib/format';
import type { LogLine, Server } from '../lib/types';
import { Icon } from '../components/icons';
import {
  Button,
  Chip,
  EmptyState,
  Segmented,
  ServerStateChip,
  TunnelStateChip,
  cx,
  useToast,
} from '../components/ui';

type StreamFilter = 'all' | 'out' | 'problems' | 'sys' | 'in';
type LevelFilter = 'all' | 'error' | 'warn' | 'info' | 'debug';
type ConsoleTab = 'server' | 'tunnel';

const HISTORY_LIMIT = 50;

function loadHistory(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function lineLevel(line: LogLine): Exclude<LevelFilter, 'all'> | 'other' {
  if (line.stream === 'err' || /\b(error|fatal|severe|exception)\b/i.test(line.text)) return 'error';
  if (line.stream === 'warn' || /\bwarn(ing)?\b/i.test(line.text)) return 'warn';
  if (/\bdebug\b|\btrace\b/i.test(line.text)) return 'debug';
  if (/\binfo\b/i.test(line.text)) return 'info';
  return 'other';
}

function matchesLevel(line: LogLine, filter: LevelFilter): boolean {
  return filter === 'all' || lineLevel(line) === filter;
}

function matchesStream(stream: LogLine['stream'], filter: StreamFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'out':
      return stream === 'out';
    case 'problems':
      return stream === 'err' || stream === 'warn';
    case 'sys':
      return stream === 'sys';
    case 'in':
      return stream === 'in';
    default:
      return true;
  }
}

export function ConsolePage({ server }: { server: Server }) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [tab, setTab] = useState<ConsoleTab>('server');
  const [streamFilter, setStreamFilter] = useState<StreamFilter>('all');
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all');
  const [search, setSearch] = useState('');
  const [autoscroll, setAutoscroll] = useState(true);
  const [clearedAt, setClearedAt] = useState(0);
  const [command, setCommand] = useState('');
  const [sending, setSending] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyKey = `gsm.console.history.${server.id}`;
  const [history, setHistory] = useState<string[]>(() => loadHistory(historyKey));
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const tunnelBodyRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const runtime = realtime.states[server.id] ?? server.runtime;
  const tunnel = realtime.tunnels[server.id] ?? server.tunnel;
  const canSend = runtime.state === 'running' || runtime.state === 'starting';

  useEffect(() => {
    setHistory(loadHistory(historyKey));
    setHistoryIndex(-1);
  }, [historyKey]);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return realtime.logs.filter((line) => {
      if (Date.parse(line.ts) < clearedAt) return false;
      if (!matchesStream(line.stream, streamFilter)) return false;
      if (!matchesLevel(line, levelFilter)) return false;
      if (needle && !line.text.toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [realtime.logs, clearedAt, streamFilter, levelFilter, search]);

  useEffect(() => {
    if (!autoscroll || tab !== 'server') return;
    const body = bodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [filtered, autoscroll, tab]);

  useEffect(() => {
    if (!autoscroll || tab !== 'tunnel') return;
    const body = tunnelBodyRef.current;
    if (body) body.scrollTop = body.scrollHeight;
  }, [realtime.tunnelLogs, autoscroll, tab]);

  const send = async () => {
    const value = command.trim();
    if (!value || sending) return;
    setSending(true);
    try {
      await api(`/api/servers/${server.id}/command`, {
        method: 'POST',
        body: { command: value },
      });
      const next = [value, ...history.filter((item) => item !== value)].slice(0, HISTORY_LIMIT);
      setHistory(next);
      try {
        localStorage.setItem(historyKey, JSON.stringify(next));
      } catch {
        // History is a convenience; ignore storage failures.
      }
      setCommand('');
      setHistoryIndex(-1);
      inputRef.current?.focus();
    } catch (error) {
      push('error', 'Command was not sent', (error as Error).message);
    } finally {
      setSending(false);
    }
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void send();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (history.length === 0) return;
      const nextIndex = Math.min(history.length - 1, historyIndex + 1);
      setHistoryIndex(nextIndex);
      setCommand(history[nextIndex] ?? '');
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (historyIndex <= 0) {
        setHistoryIndex(-1);
        setCommand('');
        return;
      }
      const nextIndex = historyIndex - 1;
      setHistoryIndex(nextIndex);
      setCommand(history[nextIndex] ?? '');
    }
  };

  const downloadLogs = () => {
    const content =
      tab === 'server'
        ? filtered
            .map((line) => `${line.ts} [${line.stream}] ${line.text}`)
            .join('\n')
        : realtime.tunnelLogs.map((line) => `${line.ts} ${line.text}`).join('\n');
    const blob = new Blob([content || 'No log lines.'], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${server.name.replace(/[^\w.-]+/g, '-')}-${tab}-${new Date()
      .toISOString()
      .slice(0, 19)
      .replace(/[:]/g, '-')}.log`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const clearLogs = () => {
    if (tab === 'server') setClearedAt(Date.now());
    else setClearedAt(0);
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">
            Console
            <ServerStateChip state={runtime.state} />
          </h1>
        </div>
        <div className="page-actions">
          <Segmented<ConsoleTab>
            value={tab}
            ariaLabel="Console source"
            options={[
              { value: 'server', label: 'Server console' },
              { value: 'tunnel', label: 'Tunnel log' },
            ]}
            onChange={setTab}
          />
        </div>
      </div>

      <section className="card console-card">
        <div className="card-head">
          <div>
            <div className="card-title">
              {tab === 'server' ? 'Process console' : 'Tunnel log'}
            </div>
          </div>
          <div className="row">
            {tab === 'server' ? (
              <Chip tone={autoscroll ? 'success' : 'outline'} dot={autoscroll} pulse={autoscroll}>
                {autoscroll ? 'Following' : 'Paused'}
              </Chip>
            ) : (
              <TunnelStateChip state={tunnel.state} />
            )}
          </div>
        </div>

        {realtime.connection === 'reconnecting' || realtime.connection === 'offline' ? (
          <div className="console-stream-warning" role="status">
            <Icon name="refresh" size={13} />
            <span>
              {realtime.connection === 'offline'
                ? 'The console stream is offline. Start GSM again if it does not come back.'
                : 'The console stream paused. Reconnecting...'}
            </span>
          </div>
        ) : null}

        {tab === 'server' ? (
          <div className="console-toolbar">
            <div className="console-search">
              <Icon name="search" size={14} />
              <input
                className="input"
                placeholder="Filter output…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                aria-label="Filter console output"
              />
            </div>
            <select
              className="input"
              style={{ width: 150, height: 30, fontSize: 12 }}
              value={streamFilter}
              onChange={(event) => setStreamFilter(event.target.value as StreamFilter)}
              aria-label="Filter by stream"
            >
              <option value="all">All streams</option>
              <option value="out">Server output</option>
              <option value="problems">Errors & warnings</option>
              <option value="sys">Dashboard system</option>
              <option value="in">Commands</option>
            </select>
            <select
              className="input"
              style={{ width: 130, height: 30, fontSize: 12 }}
              value={levelFilter}
              onChange={(event) => setLevelFilter(event.target.value as LevelFilter)}
              aria-label="Filter by log level"
            >
              <option value="all">All levels</option>
              <option value="error">Errors</option>
              <option value="warn">Warnings</option>
              <option value="info">Info</option>
              <option value="debug">Debug</option>
            </select>
            <button
              type="button"
              className={cx('autoscroll', autoscroll && 'autoscroll-on')}
              onClick={() => setAutoscroll((value) => !value)}
              aria-pressed={autoscroll}
            >
              <Icon name="chevronDown" size={13} />
              Auto-scroll
            </button>
            <span className="toolbar-spacer" />
            <Button variant="ghost" size="sm" icon="trash" onClick={clearLogs}>
              Clear
            </Button>
            <Button variant="ghost" size="sm" icon="download" onClick={downloadLogs} disabled={filtered.length === 0}>
              Export
            </Button>
          </div>
        ) : (
          <div className="console-toolbar">
            <span className="connection-pill" style={{ padding: '5px 9px' }}>
              <span className="status-dot dot-active" style={tunnel.state !== 'active' ? { background: 'var(--faint)', boxShadow: 'none' } : undefined} />
              {tunnel.localTarget}
            </span>
            <span className="toolbar-label">Provider: {tunnel.providerLabel}</span>
            <span className="toolbar-spacer" />
            <Button
              variant="ghost"
              size="sm"
              icon="download"
              onClick={downloadLogs}
              disabled={realtime.tunnelLogs.length === 0}
            >
              Export
            </Button>
          </div>
        )}

        {tab === 'server' ? (
          <div className="console-body" ref={bodyRef}>
            {filtered.length === 0 ? (
              <div className="console-empty">
                <span>
                  {realtime.logs.length === 0
                    ? runtime.state === 'running'
                      ? 'Waiting for the process to write output…'
                      : 'No output yet. Start the server to begin streaming.'
                    : 'No lines match the current filter.'}
                </span>
              </div>
            ) : (
              filtered.map((line, index) => (
                <div key={`${line.ts}-${index}`} className={cx('console-line', `stream-line-${line.stream}`)}>
                  <span className="console-ts">{clockTime(line.ts)}</span>
                  <span className={cx('stream-tag', `stream-${line.stream}`)}>
                    {line.stream === 'in' ? 'CMD' : line.stream === 'sys' ? 'SYS' : line.stream === 'err' ? 'ERR' : line.stream === 'warn' ? 'WARN' : 'OUT'}
                  </span>
                  <span className="console-text">{line.text}</span>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="console-body" ref={tunnelBodyRef}>
            {realtime.tunnelLogs.length === 0 ? (
              <EmptyState
                compact
                title="No tunnel output"
                message={
                  runtime.state !== 'running'
                    ? 'Start the server, then open a tunnel from the Tunnel & access page.'
                    : 'Start a tunnel to stream provider output here.'
                }
              />
            ) : (
              realtime.tunnelLogs.map((line, index) => (
                <div key={`${line.ts}-${index}`} className="console-line">
                  <span className="console-ts">{logTime(line.ts)}</span>
                  <span className="console-text">{line.text}</span>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'server' ? (
          <div className="console-input-row">
            <span className="console-prompt">❯</span>
            <input
              ref={inputRef}
              className="input"
              value={command}
              onChange={(event) => setCommand(event.target.value)}
              onKeyDown={onInputKeyDown}
              placeholder={canSend ? 'Command' : 'Server is not running'}
              disabled={!canSend || sending}
              aria-label="Server command"
              spellCheck={false}
              autoComplete="off"
            />
            {command.length === 0 ? (
              <span className="console-input-hint">↑ ↓ history</span>
            ) : null}
            <Button
              variant="primary"
              size="sm"
              icon="terminal"
              onClick={() => void send()}
              loading={sending}
              disabled={!canSend || command.trim().length === 0}
              className="console-send"
            >
              Send
            </Button>
          </div>
        ) : (
          <div className="console-input-row">
            <Icon name="globe" size={14} style={{ color: 'var(--faint)' }} />
            <span className="toolbar-label" style={{ flex: 1 }}>
              {tunnel.state === 'active'
                ? `Tunnel active: ${tunnel.address}`
                : `Tunnel ${tunnel.state}${tunnel.error ? `: ${tunnel.error}` : ''}`}
            </span>
            <Button
              variant="secondary"
              size="sm"
              icon="globe"
              onClick={() => {
                window.location.hash = `#/server/${server.id}/access`;
              }}
            >
              Manage tunnel
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
