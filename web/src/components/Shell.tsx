import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';
import { Button, ServerStateChip, cx } from './ui';
import type { Server, SafeUser } from '../lib/types';
import type { ConnectionState } from '../lib/realtime';
import { LogoMark } from './brand';

export type Tab = 'overview' | 'console' | 'files' | 'backups' | 'schedules' | 'access';

const TAB_LABELS: Record<Tab, string> = {
  overview: 'Overview',
  console: 'Console',
  files: 'File manager',
  backups: 'Backups',
  schedules: 'Schedules',
  access: 'Tunnel & access',
};

const NAV_ICONS: Record<Tab, IconName> = {
  overview: 'grid',
  console: 'terminal',
  files: 'folder',
  backups: 'archive',
  schedules: 'clock',
  access: 'globe',
};

const CONNECTION_LABELS: Record<ConnectionState, string> = {
  live: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

export function ServerSwitcher({
  servers,
  active,
  onSelect,
  onManage,
}: {
  servers: Server[];
  active: Server | null;
  onSelect: (server: Server) => void;
  onManage: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleClick = (event: MouseEvent) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div className="server-switcher" ref={wrapperRef}>
      <button
        type="button"
        className="switcher-button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        <span className={cx('status-dot', `dot-${active?.runtime.state ?? 'stopped'}`)} />
        <span className="switcher-info">
          <span className="switcher-name">{active?.name ?? 'No server'}</span>
          <span className="switcher-meta">
            {active ? `Port ${active.port}` : 'Create or select a server'}
          </span>
        </span>
        <Icon name="chevronDown" size={15} />
      </button>
      {open ? (
        <div className="switcher-pop" role="listbox" aria-label="Servers">
          {servers.length === 0 ? <div className="switcher-empty">No servers yet.</div> : null}
          {servers.map((server) => (
            <button
              key={server.id}
              type="button"
              role="option"
              aria-selected={server.id === active?.id}
              className={cx('switcher-item', server.id === active?.id && 'switcher-item-active')}
              onClick={() => {
                setOpen(false);
                onSelect(server);
              }}
            >
              <span className={cx('status-dot', `dot-${server.runtime.state}`)} />
              <span className="grow truncate">{server.name}</span>
              <span className="mono-sm">:{server.port}</span>
            </button>
          ))}
          <button
            type="button"
            className="switcher-add"
            onClick={() => {
              setOpen(false);
              onManage();
            }}
          >
            <Icon name="layers" size={14} />
            Manage servers
          </button>
        </div>
      ) : null}
    </div>
  );
}

export interface ShellProps {
  user: SafeUser;
  servers: Server[];
  activeServer: Server | null;
  routeName: 'server' | 'servers' | 'settings';
  tab: Tab;
  connection: ConnectionState;
  busyAction: string | null;
  onAction: (action: 'start' | 'stop' | 'restart' | 'kill') => void;
  onNavigate: (hash: string) => void;
  onLogout: () => void;
  children: ReactNode;
}

export function Shell({
  user,
  servers,
  activeServer,
  routeName,
  tab,
  connection,
  busyAction,
  onAction,
  onNavigate,
  onLogout,
  children,
}: ShellProps) {
  const [navOpen, setNavOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const go = (hash: string) => {
    setNavOpen(false);
    onNavigate(hash);
  };

  const serverTab = (nextTab: Tab) => {
    if (!activeServer) return;
    go(`#/server/${activeServer.id}/${nextTab}`);
  };

  const state = activeServer?.runtime.state;
  const canStop = state === 'running' || state === 'starting' || state === 'stopping';
  const actionBusy = (action: string) => busyAction === action;

  useEffect(() => {
    if (!navOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNavOpen(false);
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [navOpen]);

  const serverNav: Array<{ tab: Tab; label: string }> = [
    { tab: 'overview', label: 'Overview' },
    { tab: 'console', label: 'Console' },
    { tab: 'files', label: 'File manager' },
    { tab: 'backups', label: 'Backups' },
    { tab: 'schedules', label: 'Schedules' },
    { tab: 'access', label: 'Tunnel & access' },
  ];

  return (
    <div className={cx('app-shell', navOpen && 'nav-open')}>
      {navOpen ? <div className="mobile-scrim" onClick={() => setNavOpen(false)} /> : null}
      <aside className="sidebar">
        <div className="brand">
          <LogoMark size={38} />
          <div className="brand-copy">
            <span className="brand-name">GSM</span>
            <span className="brand-sub">Game Server Manager</span>
          </div>
          <button
            type="button"
            className="icon-btn drawer-close"
            aria-label="Close navigation"
            onClick={() => setNavOpen(false)}
          >
            <Icon name="x" size={17} />
          </button>
        </div>

        <ServerSwitcher
          servers={servers}
          active={activeServer}
          onSelect={(server) => go(`#/server/${server.id}/${tab === 'console' ? tab : 'overview'}`)}
          onManage={() => go('#/servers')}
        />

        <nav className="sidebar-nav" aria-label="Main navigation">
          <div className="nav-section">
            <span className="nav-label">Server</span>
            {activeServer ? (
              serverNav.map((item) => (
                <button
                  key={item.tab}
                  type="button"
                  className={cx(
                    'nav-item',
                    routeName === 'server' && tab === item.tab && 'nav-item-active',
                  )}
                  onClick={() => serverTab(item.tab)}
                >
                  <Icon name={NAV_ICONS[item.tab]} size={17} />
                  <span>{item.label}</span>
                  {item.tab === 'access' && activeServer.tunnel.state === 'active' ? (
                    <span className="nav-badge">ON</span>
                  ) : null}
                </button>
              ))
            ) : (
              <div className="switcher-empty">Select a server to open its tools.</div>
            )}
          </div>

          <div className="nav-section">
            <span className="nav-label">Workspace</span>
            <button
              type="button"
              className={cx('nav-item', routeName === 'servers' && 'nav-item-active')}
              onClick={() => go('#/servers')}
            >
              <Icon name="server" size={17} />
              <span>Servers</span>
              <span className="nav-badge">{servers.length}</span>
            </button>
            <button
              type="button"
              className={cx('nav-item', routeName === 'settings' && 'nav-item-active')}
              onClick={() => go('#/settings')}
            >
              <Icon name="settings" size={17} />
              <span>Settings</span>
            </button>
          </div>
        </nav>

        <div className="sidebar-foot">
          <div className={cx('connection-pill', connection === 'live' && 'live', connection === 'reconnecting' && 'reconnecting')}>
            <span className="status-dot dot-live" style={connection !== 'live' ? { background: connection === 'reconnecting' ? 'var(--amber)' : 'var(--faint)', boxShadow: 'none' } : undefined} />
            <span>
              Realtime <strong>{CONNECTION_LABELS[connection]}</strong>
            </span>
          </div>
          <div className="user-card">
            <span className="user-avatar">{user.username.slice(0, 2)}</span>
            <span className="user-copy">
              <span className="user-name">{user.username}</span>
              <span className="user-role">{user.role}</span>
            </span>
            <button
              type="button"
              className="icon-btn"
              title="Sign out"
              aria-label="Sign out"
              disabled={loggingOut}
              onClick={async () => {
                setLoggingOut(true);
                await onLogout();
              }}
            >
              <Icon name={loggingOut ? 'refresh' : 'logout'} size={16} />
            </button>
          </div>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="icon-btn menu-btn"
              aria-label="Open navigation"
              onClick={() => setNavOpen(true)}
            >
              <Icon name="menu" size={19} />
            </button>
            <div className="topbar-title">
              {routeName === 'server' && activeServer ? (
                <div className="breadcrumb">
                  <span>Servers</span>
                  <Icon name="chevronRight" size={11} />
                  <span>{TAB_LABELS[tab]}</span>
                </div>
              ) : null}
              <span className="topbar-server">
                {routeName === 'servers' ? 'Servers' : routeName === 'settings' ? 'Settings' : activeServer?.name ?? 'Dashboard'}
              </span>
            </div>
          </div>

          <div className="topbar-right">
            {routeName === 'server' && activeServer ? (
              <>
                <ServerStateChip state={activeServer.runtime.state} />
                <button
                  type="button"
                  className={cx(
                    'chip',
                    activeServer.tunnel.state === 'active'
                      ? 'chip-info'
                      : activeServer.tunnel.state === 'connecting'
                        ? 'chip-warning'
                        : activeServer.tunnel.state === 'error'
                          ? 'chip-danger'
                          : 'chip-neutral',
                  )}
                  onClick={() => serverTab('access')}
                  style={{ cursor: 'pointer', border: 'none' }}
                  aria-label="Open tunnel settings"
                >
                  <span className={cx('chip-dot', activeServer.tunnel.state === 'active' && 'chip-dot-pulse')} />
                  {activeServer.tunnel.state === 'active'
                    ? 'Tunnel active'
                    : activeServer.tunnel.state === 'connecting'
                      ? 'Tunnel connecting'
                      : activeServer.tunnel.state === 'error'
                        ? 'Tunnel error'
                        : 'Tunnel off'}
                </button>
                <span className="topbar-divider hide-sm" />
                <div className="row hide-sm">
                  <Button
                    variant="ghost"
                    size="sm"
                    icon="restart"
                    onClick={() => onAction('restart')}
                    disabled={busyAction !== null}
                    loading={actionBusy('restart')}
                  >
                    Restart
                  </Button>
                  {canStop ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      icon="stop"
                      onClick={() => onAction('stop')}
                      disabled={busyAction !== null || state === 'stopping'}
                      loading={actionBusy('stop')}
                    >
                      Stop
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      icon="play"
                      onClick={() => onAction('start')}
                      disabled={busyAction !== null}
                      loading={actionBusy('start')}
                    >
                      Start
                    </Button>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </header>
        {children}
      </div>
    </div>
  );
}

export { TAB_LABELS };
