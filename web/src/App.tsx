import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './lib/api';
import type { Server, SafeUser } from './lib/types';
import { RealtimeProvider, useRealtime } from './lib/realtime';
import { Shell, TAB_LABELS, type Tab } from './components/Shell';
import { Banner, Button, ToastProvider, useToast } from './components/ui';
import { BootScreen, LoginScreen, SetupScreen } from './views/Auth';
import { OverviewPage } from './views/Overview';
import { ConsolePage } from './views/Console';
import { FilesPage } from './views/Files';
import { BackupsPage } from './views/Backups';
import { SchedulesPage } from './views/Schedules';
import { AccessPage } from './views/Access';
import { ServersPage } from './views/Servers';
import { SettingsPage } from './views/Settings';

type RouteName = 'server' | 'servers' | 'settings';

interface ParsedRoute {
  name: RouteName;
  serverId?: string;
  tab: Tab;
}

const TABS: Tab[] = ['overview', 'console', 'files', 'backups', 'schedules', 'access'];

function parseRoute(hash: string): ParsedRoute {
  const clean = hash.replace(/^#\/?/, '').replace(/\/+$/, '');
  if (!clean || clean === 'servers') return { name: 'servers', tab: 'overview' };
  if (clean === 'settings') return { name: 'settings', tab: 'overview' };
  const match = /^server\/([A-Za-z0-9_-]+)(?:\/([a-z]+))?$/.exec(clean);
  if (match?.[1]) {
    const tab = TABS.includes(match[2] as Tab) ? (match[2] as Tab) : 'overview';
    return { name: 'server', serverId: match[1], tab };
  }
  return { name: 'servers', tab: 'overview' };
}

interface BootState {
  needsSetup: boolean;
  allowSignup: boolean;
  user: SafeUser | null;
}

function Boot() {
  const [state, setState] = useState<BootState | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const status = await api<{ needsSetup: boolean; allowSignup?: boolean }>('/api/setup/status');
      let user: SafeUser | null = null;
      if (!status.needsSetup) {
        try {
          const me = await api<{ user: SafeUser }>('/api/auth/me');
          user = me.user;
        } catch {
          user = null;
        }
      }
      setState({
        needsSetup: status.needsSetup,
        allowSignup: status.allowSignup === true,
        user,
      });
    } catch (loadError) {
      setError((loadError as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const handler = () =>
      setState((current) => ({
        needsSetup: false,
        allowSignup: current?.allowSignup ?? true,
        user: null,
      }));
    window.addEventListener('gsm:unauthorized', handler);
    return () => window.removeEventListener('gsm:unauthorized', handler);
  }, []);

  if (error) return <BootScreen error={error} onRetry={() => void load()} />;
  if (!state) return <BootScreen />;
  if (state.needsSetup) {
    return (
      <SetupScreen
        onComplete={(user) =>
          setState({ needsSetup: false, allowSignup: state.allowSignup, user })
        }
      />
    );
  }
  if (!state.user) {
    return (
      <LoginScreen
        allowSignup={state.allowSignup}
        onLogin={(user) =>
          setState({ needsSetup: false, allowSignup: state.allowSignup, user })
        }
      />
    );
  }

  return (
    <ToastProvider>
      <RealtimeProvider enabled initialActivity={[]}>
        <Dashboard
          user={state.user}
          onLogout={() =>
            setState({ needsSetup: false, allowSignup: state.allowSignup, user: null })
          }
        />
      </RealtimeProvider>
    </ToastProvider>
  );
}

function Dashboard({ user, onLogout }: { user: SafeUser; onLogout: () => void }) {
  const realtime = useRealtime();
  const { push } = useToast();
  const [servers, setServers] = useState<Server[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hash, setHash] = useState(() => window.location.hash);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const refreshServers = useCallback(async (quiet = false) => {
    try {
      const data = await api<{ servers: Server[] }>('/api/servers');
      setServers(data.servers);
      setLoadError(null);
    } catch (error) {
      if (!quiet) setLoadError((error as Error).message);
    }
  }, []);

  useEffect(() => {
    void refreshServers();
  }, [refreshServers]);

  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = useCallback((target: string) => {
    if (window.location.hash === target) {
      setHash(target);
      return;
    }
    window.location.hash = target;
  }, []);

  const route = useMemo(() => parseRoute(hash), [hash]);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [route.name, route.serverId, route.tab]);

  useEffect(() => {
    if (!servers) return;
    if (hash === '' || hash === '#') {
      navigate(servers.length > 0 ? `#/server/${servers[0]?.id}/overview` : '#/servers');
      return;
    }
    if (route.name === 'server' && route.serverId && !servers.some((server) => server.id === route.serverId)) {
      navigate('#/servers');
    }
  }, [servers, hash, route, navigate]);

  const liveServers = useMemo(() => {
    if (!servers) return [];
    return servers.map((server) => ({
      ...server,
      runtime: realtime.states[server.id] ?? server.runtime,
      tunnel: realtime.tunnels[server.id] ?? server.tunnel,
    }));
  }, [servers, realtime.states, realtime.tunnels]);

  const activeServer = useMemo(() => {
    if (route.name === 'server' && route.serverId) {
      return liveServers.find((server) => server.id === route.serverId) ?? null;
    }
    return liveServers[0] ?? null;
  }, [liveServers, route]);

  const activeServerId = activeServer?.id ?? null;
  useEffect(() => {
    realtime.selectServer(activeServerId);
  }, [activeServerId, realtime.selectServer]);

  const handleAction = useCallback(
    async (action: 'start' | 'stop' | 'restart' | 'kill') => {
      if (!activeServer) return;
      setBusyAction(action);
      try {
        await api(`/api/servers/${activeServer.id}/actions/${action}`, { method: 'POST' });
        const verbs: Record<typeof action, string> = {
          start: 'Start requested',
          stop: 'Stop requested',
          restart: 'Restart requested',
          kill: 'Server killed',
        };
        push('success', verbs[action], activeServer.name);
        await refreshServers(true);
      } catch (error) {
        push('error', `Could not ${action} server`, (error as Error).message);
      } finally {
        setBusyAction(null);
      }
    },
    [activeServer, push, refreshServers],
  );

  const handleLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // The cookie may already be invalid; sign out locally anyway.
    }
    onLogout();
  }, [onLogout]);

  if (!servers) {
    return (
      <div className="boot-screen">
        <div className="boot-brand">
          <span className="spinner" style={{ width: 18, height: 18 }} />
          <div className="brand-copy">
            <span className="brand-name">Loading workspace</span>
            <span className="brand-sub">Reading servers from SQLite</span>
          </div>
        </div>
      </div>
    );
  }

  const refresh = () => void refreshServers();

  const content = (() => {
    if (loadError) {
      return (
        <div className="page">
          <Banner
            title="Cannot load servers"
            action={
              <Button variant="secondary" size="sm" icon="refresh" onClick={refresh}>
                Retry
              </Button>
            }
          >
            {loadError}
          </Banner>
        </div>
      );
    }
    if (route.name === 'servers') {
      return (
        <ServersPage
          servers={liveServers}
          onChanged={refresh}
          onServerAdded={(server) =>
            setServers((current) => (current ? [...current, server] : [server]))
          }
          onOpenServer={(server, tab = 'overview') => navigate(`#/server/${server.id}/${tab}`)}
        />
      );
    }
    if (route.name === 'settings') {
      return (
        <SettingsPage
          user={user}
          loggingOut={loggingOut || busyAction === 'logout'}
          onLogout={handleLogout}
        />
      );
    }
    if (!activeServer) {
      return (
        <div className="page">
          <div className="card">
            <div className="empty-state">
              <h3>No server selected</h3>
              <p>Create a server to open its console, backups and tunnel controls.</p>
              <Button variant="primary" icon="plus" onClick={() => navigate('#/servers')}>
                Go to servers
              </Button>
            </div>
          </div>
        </div>
      );
    }

    switch (route.tab) {
      case 'console':
        return <ConsolePage key={activeServer.id} server={activeServer} />;
      case 'files':
        return <FilesPage key={activeServer.id} server={activeServer} />;
      case 'backups':
        return <BackupsPage key={activeServer.id} server={activeServer} onChanged={refresh} />;
      case 'schedules':
        return <SchedulesPage key={activeServer.id} server={activeServer} />;
      case 'access':
        return <AccessPage key={activeServer.id} server={activeServer} onChanged={refresh} />;
      default:
        return (
          <OverviewPage
            key={activeServer.id}
            server={activeServer}
            busyAction={busyAction}
            onAction={handleAction}
            onNavigate={navigate}
            onChanged={refresh}
          />
        );
    }
  })();

  return (
    <Shell
      user={user}
      servers={liveServers}
      activeServer={activeServer}
      routeName={route.name}
      tab={route.tab}
      connection={realtime.connection}
      busyAction={busyAction}
      onAction={(action) => void handleAction(action)}
      onNavigate={navigate}
      onLogout={handleLogout}
    >
      <div aria-live="polite" className="sr-only">
        {route.name === 'server' ? TAB_LABELS[route.tab] : route.name}
      </div>
      {content}
    </Shell>
  );
}

export default Boot;
