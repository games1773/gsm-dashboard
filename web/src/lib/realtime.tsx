import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  ActivityRecord,
  LogLine,
  MetricSample,
  ServerRuntime,
  TunnelLogLine,
  TunnelStatus,
} from './types';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

interface RealtimeValue {
  connection: ConnectionState;
  selectedId: string | null;
  logs: LogLine[];
  tunnelLogs: TunnelLogLine[];
  states: Record<string, ServerRuntime>;
  tunnels: Record<string, TunnelStatus>;
  stats: Record<string, MetricSample[]>;
  activity: ActivityRecord[];
  scheduleTick: number;
  backupTick: number;
  selectServer: (serverId: string | null) => void;
}

const RealtimeContext = createContext<RealtimeValue | null>(null);

const MAX_LOG_LINES = 2000;
const LOG_FLUSH_MS = 100;
const HEARTBEAT_MS = 15_000;
const STALE_MS = 40_000;

function appendCapped<T>(list: T[], item: T, cap: number): T[] {
  const next = [...list, item];
  return next.length > cap ? next.slice(next.length - cap) : next;
}

export function RealtimeProvider({
  enabled,
  initialActivity,
  children,
}: {
  enabled: boolean;
  initialActivity: ActivityRecord[];
  children: ReactNode;
}) {
  const [connection, setConnection] = useState<ConnectionState>(enabled ? 'connecting' : 'offline');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [tunnelLogs, setTunnelLogs] = useState<TunnelLogLine[]>([]);
  const [states, setStates] = useState<Record<string, ServerRuntime>>({});
  const [tunnels, setTunnels] = useState<Record<string, TunnelStatus>>({});
  const [stats, setStats] = useState<Record<string, MetricSample[]>>({});
  const [activity, setActivity] = useState<ActivityRecord[]>(initialActivity);
  const [scheduleTick, setScheduleTick] = useState(0);
  const [backupTick, setBackupTick] = useState(0);

  const socketRef = useRef<WebSocket | null>(null);
  const selectedRef = useRef<string | null>(null);
  const attemptRef = useRef(0);
  const lastMessageAt = useRef(Date.now());
  const logQueue = useRef<LogLine[]>([]);
  const logFlushTimer = useRef<number | null>(null);

  useEffect(() => {
    setActivity(initialActivity);
  }, [initialActivity]);

  const flushLogs = useCallback(() => {
    logFlushTimer.current = null;
    if (logQueue.current.length === 0) return;
    const lines = logQueue.current.splice(0);
    setLogs((current) => {
      const next = [...current, ...lines];
      return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
    });
  }, []);

  const handleMessage = useCallback((raw: MessageEvent<string>) => {
    lastMessageAt.current = Date.now();
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw.data) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = String(message.type ?? '');
    switch (type) {
      case 'hello': {
        setStates((message.states as Record<string, ServerRuntime>) ?? {});
        setTunnels((message.tunnels as Record<string, TunnelStatus>) ?? {});
        setStats((message.metrics as Record<string, MetricSample[]>) ?? {});
        if (Array.isArray(message.activity)) {
          setActivity(message.activity as ActivityRecord[]);
        }
        if (selectedRef.current) {
          const existing = (message.tunnels as Record<string, TunnelStatus> | undefined)?.[selectedRef.current];
          if (existing) setTunnelLogs(existing.logs ?? []);
        }
        break;
      }
      case 'snapshot': {
        const serverId = message.serverId as string | null;
        if (serverId !== selectedRef.current) break;
        logQueue.current = [];
        if (logFlushTimer.current !== null) {
          window.clearTimeout(logFlushTimer.current);
          logFlushTimer.current = null;
        }
        setLogs(Array.isArray(message.logs) ? (message.logs as LogLine[]) : []);
        const tunnel = message.tunnel as TunnelStatus | null;
        if (tunnel) {
          setTunnelLogs(tunnel.logs ?? []);
          setTunnels((current) => ({ ...current, [tunnel.serverId]: tunnel }));
        } else {
          setTunnelLogs([]);
        }
        if (message.state) {
          setStates((current) => ({
            ...current,
            [serverId as string]: message.state as ServerRuntime,
          }));
        }
        if (serverId) {
          const history = Array.isArray(message.stats) ? (message.stats as MetricSample[]) : [];
          setStats((current) => ({ ...current, [serverId]: history }));
        }
        break;
      }
      case 'console': {
        if (message.serverId !== selectedRef.current) break;
        const lines = Array.isArray(message.lines) ? (message.lines as LogLine[]) : [];
        if (lines.length === 0) break;
        logQueue.current.push(...lines);
        if (logQueue.current.length > 5000) {
          logQueue.current.splice(0, logQueue.current.length - 5000);
        }
        if (logFlushTimer.current === null) {
          logFlushTimer.current = window.setTimeout(() => {
            logFlushTimer.current = null;
            flushLogs();
          }, LOG_FLUSH_MS);
        }
        break;
      }
      case 'state': {
        const serverId = String(message.serverId ?? '');
        if (!serverId) break;
        setStates((current) => ({ ...current, [serverId]: message.runtime as ServerRuntime }));
        break;
      }
      case 'tunnel': {
        const serverId = String(message.serverId ?? '');
        if (!serverId) break;
        const tunnel = message.tunnel as TunnelStatus;
        setTunnels((current) => ({ ...current, [serverId]: tunnel }));
        if (serverId === selectedRef.current) setTunnelLogs(tunnel.logs ?? []);
        break;
      }
      case 'stats': {
        const serverId = String(message.serverId ?? '');
        const sample = message.sample as MetricSample | undefined;
        if (!serverId || !sample) break;
        setStats((current) => ({
          ...current,
          [serverId]: appendCapped(current[serverId] ?? [], sample, 120),
        }));
        break;
      }
      case 'activity': {
        const record = message.activity as ActivityRecord;
        if (!record) break;
        setActivity((current) => [record, ...current].slice(0, 120));
        break;
      }
      case 'backup': {
        setBackupTick((value) => value + 1);
        break;
      }
      case 'schedule':
      case 'scheduleRun': {
        setScheduleTick((value) => value + 1);
        break;
      }
      default:
        break;
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setConnection('offline');
      return;
    }
    let disposed = false;
    let reconnectTimerId: number | null = null;

    const scheduleReconnect = () => {
      if (disposed) return;
      setConnection(attemptRef.current === 0 ? 'connecting' : 'reconnecting');
      if (reconnectTimerId !== null) window.clearTimeout(reconnectTimerId);
      const attempt = Math.min(5, attemptRef.current);
      const delay = Math.min(10_000, 1000 * 2 ** attempt);
      attemptRef.current += 1;
      reconnectTimerId = window.setTimeout(() => {
        reconnectTimerId = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (disposed) return;
      const current = socketRef.current;
      if (
        current &&
        (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      if (reconnectTimerId !== null) {
        window.clearTimeout(reconnectTimerId);
        reconnectTimerId = null;
      }
      setConnection(attemptRef.current === 0 ? 'connecting' : 'reconnecting');
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const socket = new WebSocket(`${protocol}://${window.location.host}/ws`);
      socketRef.current = socket;
      lastMessageAt.current = Date.now();

      socket.onopen = () => {
        if (disposed) return;
        if (socketRef.current !== socket) {
          // A newer socket replaced this one while it connected.
          try {
            socket.close();
          } catch {
            // Already closed.
          }
          return;
        }
        attemptRef.current = 0;
        lastMessageAt.current = Date.now();
        setConnection('live');
        if (selectedRef.current) {
          socket.send(JSON.stringify({ type: 'select', serverId: selectedRef.current }));
        }
      };
      socket.onmessage = handleMessage;
      socket.onclose = (event) => {
        // Ignore the close of a socket that was already replaced. Otherwise
        // its timer can hide the live state of the new socket.
        if (socketRef.current !== socket) return;
        socketRef.current = null;
        if (disposed) return;
        if (event.code === 4001) {
          // The server revoked this session (logout or password change).
          setConnection('offline');
          window.location.reload();
          return;
        }
        scheduleReconnect();
      };
      socket.onerror = () => {
        if (socketRef.current !== socket) return;
        try {
          socket.close();
        } catch {
          // The close event schedules the reconnect.
        }
      };
    };

    // A half-open socket can stop delivering output without a close event,
    // for example after sleep or a network change. Close it ourselves.
    const forceReconnect = () => {
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      }
      attemptRef.current = 0;
      connect();
    };

    const checkConnection = () => {
      if (disposed) return;
      const socket = socketRef.current;
      if (!socket) {
        connect();
        return;
      }
      if (socket.readyState === WebSocket.CONNECTING) return;
      if (socket.readyState !== WebSocket.OPEN) {
        connect();
        return;
      }
      if (Date.now() - lastMessageAt.current > STALE_MS) {
        forceReconnect();
        return;
      }
      try {
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        forceReconnect();
      }
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') checkConnection();
    };
    const onOnline = () => {
      attemptRef.current = 0;
      checkConnection();
      if (!socketRef.current) connect();
    };

    connect();
    const heartbeatTimer = window.setInterval(checkConnection, HEARTBEAT_MS);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      disposed = true;
      window.clearInterval(heartbeatTimer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
      if (reconnectTimerId !== null) window.clearTimeout(reconnectTimerId);
      const socket = socketRef.current;
      socketRef.current = null;
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        try {
          socket.close();
        } catch {
          // Already closed.
        }
      }
      if (logFlushTimer.current !== null) {
        window.clearTimeout(logFlushTimer.current);
        logFlushTimer.current = null;
      }
      logQueue.current = [];
      setConnection('offline');
    };
  }, [enabled, handleMessage]);

  const selectServer = useCallback((serverId: string | null) => {
    selectedRef.current = serverId;
    setSelectedId(serverId);
    logQueue.current = [];
    if (logFlushTimer.current !== null) {
      window.clearTimeout(logFlushTimer.current);
      logFlushTimer.current = null;
    }
    setLogs([]);
    setTunnelLogs([]);
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'select', serverId }));
    }
  }, []);

  const value = useMemo<RealtimeValue>(
    () => ({
      connection,
      selectedId,
      logs,
      tunnelLogs,
      states,
      tunnels,
      stats,
      activity,
      scheduleTick,
      backupTick,
      selectServer,
    }),
    [connection, selectedId, logs, tunnelLogs, states, tunnels, stats, activity, scheduleTick, backupTick, selectServer],
  );

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeValue {
  const value = useContext(RealtimeContext);
  if (!value) throw new Error('useRealtime must be used inside RealtimeProvider');
  return value;
}
