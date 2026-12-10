import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { GAME_TYPE_LABELS } from '../lib/types';
import type { MinecraftVersion, Server, TunnelProviderInfo } from '../lib/types';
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
  ServerStateChip,
  Switch,
  TextArea,
  TextInput,
  cx,
  tunnelStateLabel,
  useToast,
} from '../components/ui';
import type { Tab } from '../components/Shell';

const FALLBACK_PROVIDERS: TunnelProviderInfo[] = [
  {
    id: 'mock',
    label: 'Local relay (built-in)',
    description: 'Local TCP relay for testing.',
    kind: 'builtin',
    options: [],
  },
  {
    id: 'ngrok',
    label: 'ngrok (TCP)',
    description: 'Public TCP tunnel.',
    kind: 'cli',
    options: [],
  },
  {
    id: 'cloudflared',
    label: 'Cloudflare Tunnel',
    description: 'HTTP quick tunnel.',
    kind: 'cli',
    options: [],
  },
  {
    id: 'custom',
    label: 'Custom CLI / relay',
    description: 'Any tunnel client.',
    kind: 'cli',
    options: [],
  },
];

function envToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function parseEnvText(text: string): { env: Record<string, string>; error: string | null } {
  const env: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) return { env, error: `Line ${index + 1}: use KEY=value` };
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
      return { env, error: `Line ${index + 1}: invalid variable name “${key}”` };
    }
    env[key] = value;
  }
  return { env, error: null };
}

function initialFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'SRV';
  return trimmed.slice(0, 2).toUpperCase();
}

function useMinecraftVersions(active: boolean, software: 'vanilla' | 'paper') {
  const [versions, setVersions] = useState<MinecraftVersion[] | null>(null);
  const [latest, setLatest] = useState<string | null>(null);
  const [loadedFor, setLoadedFor] = useState<'vanilla' | 'paper' | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setVersions(null);
    setLatest(null);
    setLoadedFor(null);
    setError(null);
    setLoading(true);
    api<{ latest: string | null; versions: MinecraftVersion[] }>(
      `/api/minecraft/versions?software=${software}`,
    )
      .then((data) => {
        if (cancelled) return;
        setVersions(data.versions);
        setLatest(data.latest ?? data.versions[0]?.id ?? null);
        setLoadedFor(software);
      })
      .catch((loadError) => {
        if (!cancelled) setError((loadError as Error).message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, software, attempt]);

  const current = loadedFor === software;
  return {
    versions: current ? versions : null,
    latest: current ? latest : null,
    loading,
    error,
    retry: () => setAttempt((value) => value + 1),
  };
}

function versionAtLeast(version: string, minimum: string): boolean {
  const left = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = minimum.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

function memoryFromCommand(command: string): string {
  const match = /-Xmx(\d+)([MG])/i.exec(command);
  if (!match) return '2048';
  const value = Number(match[1]);
  const mb = (match[2] ?? 'M').toUpperCase() === 'G' ? value * 1024 : value;
  return ['1024', '2048', '4096', '6144', '8192', '12288', '16384'].includes(String(mb))
    ? String(mb)
    : '2048';
}

function ServerFormModal({
  open,
  server,
  servers,
  providers,
  suggestedPort,
  onClose,
  onSaved,
}: {
  open: boolean;
  server: Server | null;
  servers: Server[];
  providers: TunnelProviderInfo[];
  suggestedPort: number;
  onClose: () => void;
  onSaved: (server: Server, created: boolean) => void;
}) {
  const { push } = useToast();
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [gameType, setGameType] = useState('minecraft');
  const [startCommand, setStartCommand] = useState('java -Xms1G -Xmx2G -jar server.jar nogui');
  const [stopCommand, setStopCommand] = useState('stop');
  const [stopTimeout, setStopTimeout] = useState('30');
  const [port, setPort] = useState('25565');
  const [envText, setEnvText] = useState('');
  const [autoRestart, setAutoRestart] = useState(false);
  const [maxRestarts, setMaxRestarts] = useState('3');
  const [backupLimit, setBackupLimit] = useState('10');
  const [tunnelProvider, setTunnelProvider] = useState('mock');
  const [autoTunnel, setAutoTunnel] = useState(false);
  const [software, setSoftware] = useState<'vanilla' | 'paper'>('vanilla');
  const [addGeyser, setAddGeyser] = useState(false);
  const [geyserPort, setGeyserPort] = useState('19132');
  const [addViaVersion, setAddViaVersion] = useState(false);
  const [addViaBackwards, setAddViaBackwards] = useState(false);
  const [minecraftVersion, setMinecraftVersion] = useState('');
  const [memoryMb, setMemoryMb] = useState('2048');
  const [acceptEula, setAcceptEula] = useState(false);
  const {
    versions,
    latest: latestVersion,
    loading: versionsLoading,
    error: versionsError,
    retry: retryVersions,
  } = useMinecraftVersions(open && !server, software);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const providerChoices = providers.length > 0 ? providers : FALLBACK_PROVIDERS;

  useEffect(() => {
    if (!open) return;
    setName(server?.name ?? '');
    setDescription(server?.description ?? '');
    setGameType(server?.gameType ?? 'minecraft');
    setStartCommand(
      server?.startCommand ?? 'java -Xms1G -Xmx2G -jar server.jar nogui',
    );
    setStopCommand(server?.stopCommand ?? 'stop');
    setStopTimeout(String(server?.stopTimeoutSec ?? 30));
    setPort(String(server?.port ?? suggestedPort));
    setEnvText(envToText(server?.env ?? {}));
    setAutoRestart(server?.autoRestart ?? false);
    setMaxRestarts(String(server?.maxRestarts ?? 3));
    setBackupLimit(String(server?.backupLimit ?? 10));
    setTunnelProvider(server?.tunnelProvider ?? 'mock');
    setAutoTunnel(server?.autoTunnel ?? false);
    setSoftware('vanilla');
    setAddGeyser(false);
    const usedBedrock = new Set(
      serversRef.current
        .map((entry) => entry.bedrockPort)
        .filter((value): value is number => typeof value === 'number'),
    );
    let nextBedrockPort = 19132;
    while (usedBedrock.has(nextBedrockPort) && nextBedrockPort < 65535) nextBedrockPort += 1;
    setGeyserPort(String(nextBedrockPort));
    setAddViaVersion(false);
    setAddViaBackwards(false);
    setMinecraftVersion('');
    setMemoryMb('2048');
    setAcceptEula(false);
    setError(null);
  }, [open, server, suggestedPort]);

  useEffect(() => {
    if (latestVersion) setMinecraftVersion(latestVersion);
  }, [latestVersion]);

  const submit = async () => {
    setError(null);
    if (!name.trim()) {
      setError('Enter a server name.');
      return;
    }
    const portNumber = Number.parseInt(port, 10);
    if (!Number.isFinite(portNumber) || portNumber < 1 || portNumber > 65535) {
      setError('Port must be between 1 and 65535.');
      return;
    }
    const restartsNumber = Number.parseInt(maxRestarts, 10);
    if (!Number.isFinite(restartsNumber) || restartsNumber < 0 || restartsNumber > 20) {
      setError('Max restarts must be between 0 and 20.');
      return;
    }
    const backupNumber = Number.parseInt(backupLimit, 10);
    if (!Number.isFinite(backupNumber) || backupNumber < 1 || backupNumber > 100) {
      setError('Backup retention must be between 1 and 100.');
      return;
    }

    let payload: Record<string, unknown>;
    if (!server) {
      if (!minecraftVersion) {
        setError('Choose a Minecraft version.');
        return;
      }
      if (!acceptEula) {
        setError('Accept the Minecraft EULA to create the server.');
        return;
      }
      const memoryNumber = Number.parseInt(memoryMb, 10);
      if (!Number.isFinite(memoryNumber) || memoryNumber < 1024 || memoryNumber > 32768) {
        setError('Memory must be between 1024 and 32768 MB.');
        return;
      }
      let bedrockPortNumber: number | undefined;
      if (software === 'paper' && addGeyser) {
        if (!versionAtLeast(minecraftVersion, '1.20.5')) {
          setError('Geyser needs Paper 1.20.5 or newer.');
          return;
        }
        const parsed = Number.parseInt(geyserPort, 10);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
          setError('Bedrock port must be between 1 and 65535.');
          return;
        }
        bedrockPortNumber = parsed;
      }
      payload = {
        name: name.trim(),
        description: description.trim(),
        port: portNumber,
        minecraftVersion,
        minecraftSoftware: software,
        ...(software === 'paper'
          ? {
              addGeyser,
              ...(bedrockPortNumber !== undefined ? { geyserPort: bedrockPortNumber } : {}),
              addViaVersion,
              addViaBackwards,
            }
          : {}),
        memoryMb: memoryNumber,
        acceptEula: true,
        autoRestart,
        maxRestarts: restartsNumber,
        backupLimit: backupNumber,
        tunnelProvider,
        tunnelOptions: {},
        autoTunnel,
      };
    } else {
      const stopTimeoutNumber = Number.parseInt(stopTimeout, 10);
      if (!Number.isFinite(stopTimeoutNumber) || stopTimeoutNumber < 1 || stopTimeoutNumber > 300) {
        setError('Stop timeout must be between 1 and 300 seconds.');
        return;
      }
      if (!startCommand.trim()) {
        setError('Enter the command that starts the server.');
        return;
      }
      const { env, error: envError } = parseEnvText(envText);
      if (envError) {
        setError(envError);
        return;
      }
      if (/[\r\n]/.test(stopCommand)) {
        setError('The stop command must be a single line.');
        return;
      }
      payload = {
        name: name.trim(),
        description: description.trim(),
        gameType,
        startCommand: startCommand.trim(),
        stopCommand,
        stopTimeoutSec: stopTimeoutNumber,
        port: portNumber,
        env,
        autoRestart,
        maxRestarts: restartsNumber,
        backupLimit: backupNumber,
        autoTunnel,
      };
      if (tunnelProvider !== server.tunnelProvider) {
        payload.tunnelProvider = tunnelProvider;
        payload.tunnelOptions = {};
      }
    }

    setSaving(true);
    try {
      const data = server
        ? await api<{ server: Server }>(`/api/servers/${server.id}`, { method: 'PATCH', body: payload })
        : await api<{ server: Server }>('/api/servers', { method: 'POST', body: payload });
      push('success', server ? 'Server updated' : 'Minecraft server ready', data.server.name);
      onSaved(data.server, !server);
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
      title={server ? `Edit ${server.name}` : 'New server'}
      subtitle={
        server ? 'Changes to the start command apply the next time the server starts.' : undefined
      }
      size="lg"
      dismissible={!saving}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon={server ? 'save' : 'download'}
            onClick={() => void submit()}
            loading={saving}
            disabled={!server && !versions}
          >
            {server ? 'Save changes' : saving ? 'Downloading server files…' : 'Create & download'}
          </Button>
        </>
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}

      <div className="form-section">
        <div className="form-section-head">Details</div>
        <div className="form-grid">
          <Field label="Name" required>
            <TextInput
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Survival world"
              maxLength={60}
              autoFocus
            />
          </Field>
          <Field
            label="Port"
            required
            hint={
              server && server.runtime.state !== 'stopped' && server.runtime.state !== 'crashed'
                ? 'Stop the server before you change the port.'
                : 'The port players and tunnels connect to.'
            }
          >
            <TextInput
              type="number"
              value={port}
              min={1}
              max={65535}
              disabled={
                Boolean(server) &&
                server?.runtime.state !== 'stopped' &&
                server?.runtime.state !== 'crashed'
              }
              onChange={(event) => setPort(event.target.value)}
            />
          </Field>
          <Field label="Description" className="span-2">
            <TextInput
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="What runs here, who plays, maintenance notes…"
              maxLength={300}
            />
          </Field>

          <Field label="Backup retention">
            <TextInput
              type="number"
              value={backupLimit}
              min={1}
              max={100}
              onChange={(event) => setBackupLimit(event.target.value)}
            />
          </Field>
        </div>
      </div>

      {!server ? (
        <div className="form-section">
          <div className="form-section-head">Minecraft server</div>
          {versionsError ? (
            <Banner
              tone="danger"
              title="Could not load Minecraft versions"
              action={
                <Button variant="ghost" size="sm" onClick={retryVersions}>
                  Retry
                </Button>
              }
            >
              {versionsError}
            </Banner>
          ) : null}
          <div className="form-grid">
            <Field
              label="Server software"
              required
              hint={
                software === 'paper'
                  ? 'Paper adds plugins and performance fixes.'
                  : 'The official Mojang server, with no plugins.'
              }
            >
              <Select
                value={software}
                onChange={(event) => {
                  setSoftware(event.target.value === 'paper' ? 'paper' : 'vanilla');
                  setMinecraftVersion('');
                }}
              >
                <option value="vanilla">Vanilla (Mojang)</option>
                <option value="paper">Paper</option>
              </Select>
            </Field>
            <Field
              label="Minecraft version"
              required
              hint={
                software === 'paper'
                  ? 'Paper release. Latest stable build; recent versions need Java 25 or newer.'
                  : 'Official Mojang release, about 60 MB. Java 21 or newer is required.'
              }
            >
              <Select
                value={minecraftVersion}
                onChange={(event) => setMinecraftVersion(event.target.value)}
                disabled={versionsLoading || !versions}
              >
                {versionsLoading ? <option value="">Loading versions…</option> : null}
                {!versionsLoading && !versions ? <option value="">Versions unavailable</option> : null}
                {(versions ?? []).map((version) => (
                  <option key={version.id} value={version.id}>
                    {version.id}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Memory limit" required hint="Upper Java heap size (-Xmx).">
              <Select value={memoryMb} onChange={(event) => setMemoryMb(event.target.value)}>
                <option value="1024">1 GB</option>
                <option value="2048">2 GB</option>
                <option value="4096">4 GB</option>
                <option value="6144">6 GB</option>
                <option value="8192">8 GB</option>
                <option value="12288">12 GB</option>
                <option value="16384">16 GB</option>
              </Select>
            </Field>
          </div>
          {software === 'paper' ? (
            <div className="stack" style={{ marginTop: 16 }}>
              <Switch
                checked={addGeyser}
                onChange={setAddGeyser}
                label="Add Geyser + Floodgate for Bedrock"
                description="Installs both. Bedrock players can join without a Java account. Needs Paper 1.20.5 or newer. Versions before 26.3 also get ViaVersion."
              />
              {addGeyser ? (
                <Field
                  label="Bedrock port"
                  required
                  hint="UDP port for Bedrock players. Use a different port for each Geyser server."
                >
                  <TextInput
                    type="number"
                    min={1}
                    max={65535}
                    value={geyserPort}
                    onChange={(event) => setGeyserPort(event.target.value)}
                  />
                </Field>
              ) : null}
              <Switch
                checked={addViaVersion}
                onChange={(checked) => {
                  setAddViaVersion(checked);
                  if (!checked) setAddViaBackwards(false);
                }}
                label="Add ViaVersion"
                description="Lets newer Java clients join an older server."
              />
              <Switch
                checked={addViaBackwards}
                onChange={(checked) => {
                  setAddViaBackwards(checked);
                  if (checked) setAddViaVersion(true);
                }}
                label="Add ViaBackwards"
                description="Lets older Java clients join a newer server. It needs ViaVersion, so that is added too."
              />
            </div>
          ) : null}
          <Switch
            checked={acceptEula}
            onChange={setAcceptEula}
            label={
              <>
                I accept the{' '}
                <a
                  href="https://aka.ms/MinecraftEULA"
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => event.stopPropagation()}
                >
                  Minecraft EULA
                </a>
              </>
            }
            description="Required."
          />
        </div>
      ) : null}

      {server ? (
      <div className="form-section">
        <div className="form-section-head">Process</div>
        <div className="form-grid">
          <Field
            label="Start command"
            required
            className="span-2"
            hint="Executed without a shell. Quote paths with spaces. On Windows, use cmd.exe /c start.bat for batch files."
          >
            <TextInput
              value={startCommand}
              onChange={(event) => setStartCommand(event.target.value)}
              placeholder="java -jar server.jar nogui"
              className="mono"
              spellCheck={false}
            />
          </Field>
          <Field label="Stop command" hint="Sent to stdin for a graceful shutdown. Leave empty to use signals only.">
            <TextInput
              value={stopCommand}
              onChange={(event) => setStopCommand(event.target.value)}
              placeholder="stop"
              className="mono"
              spellCheck={false}
              maxLength={200}
            />
          </Field>
          <Field label="Stop timeout (seconds)" hint="After this, the dashboard sends terminate, then kill.">
            <TextInput
              type="number"
              value={stopTimeout}
              min={1}
              max={300}
              onChange={(event) => setStopTimeout(event.target.value)}
            />
          </Field>
          <Field
            label="Environment variables"
            className="span-2"
            hint="One KEY=value per line. The dashboard adds PORT, GSM_SERVER_ID and GSM_SERVER_NAME."
          >
            <TextArea
              value={envText}
              onChange={(event) => setEnvText(event.target.value)}
              placeholder={'JAVA_OPTS=-Xmx2G\nCUSTOM_SETTING=value'}
              spellCheck={false}
              style={{ minHeight: 76 }}
            />
          </Field>
        </div>
      </div>
      ) : null}

      <div className="form-section">
        <div className="form-section-head">Reliability</div>
        <Switch
          checked={autoRestart}
          onChange={setAutoRestart}
          label="Auto-restart after a crash"
          description="Uses a short backoff and stops after the attempt limit."
        />
        <div className="form-grid">
          <Field label="Max auto-restarts" hint="Restart attempts before giving up. Counter resets after a minute of stable uptime.">
            <TextInput
              type="number"
              value={maxRestarts}
              min={0}
              max={20}
              disabled={!autoRestart}
              onChange={(event) => setMaxRestarts(event.target.value)}
            />
          </Field>
        </div>
      </div>

      <div className="form-section">
        <div className="form-section-head">Tunnel</div>
        <div className="form-grid">
          <Field label="Provider" hint="More options on the Tunnel & access page.">
            <Select value={tunnelProvider} onChange={(event) => setTunnelProvider(event.target.value)}>
              {providerChoices.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Switch
          checked={autoTunnel}
          onChange={setAutoTunnel}
          label="Auto-start tunnel with the server"
          description="Opens when the server starts and closes when it stops."
        />
      </div>
    </Modal>
  );
}

function SetupJarModal({
  server,
  onClose,
  onInstalled,
}: {
  server: Server | null;
  onClose: () => void;
  onInstalled: () => void;
}) {
  const { push } = useToast();
  const { versions, latest, loading, error, retry } = useMinecraftVersions(server !== null, 'vanilla');
  const [version, setVersion] = useState('');
  const [memoryMb, setMemoryMb] = useState('2048');
  const [acceptEula, setAcceptEula] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!server) return;
    setVersion('');
    setMemoryMb(memoryFromCommand(server.startCommand));
    setAcceptEula(false);
    setFormError(null);
  }, [server]);

  useEffect(() => {
    if (latest) setVersion((current) => current || latest);
  }, [latest]);

  const submit = async () => {
    if (!server) return;
    if (!version) {
      setFormError('Choose a Minecraft version.');
      return;
    }
    if (!acceptEula) {
      setFormError('Accept the Minecraft EULA to install the server.');
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await api(`/api/servers/${server.id}/minecraft/install`, {
        method: 'POST',
        body: {
          minecraftVersion: version,
          memoryMb: Number.parseInt(memoryMb, 10),
          acceptEula: true,
        },
      });
      push('success', 'Minecraft server.jar installed', version);
      onInstalled();
      onClose();
    } catch (installError) {
      setFormError((installError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={server !== null}
      onClose={onClose}
      title={server ? `Install server.jar for ${server.name}` : 'Install server.jar'}
      subtitle="Your world and other files stay."
      size="md"
      dismissible={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            icon="download"
            onClick={() => void submit()}
            loading={busy}
            disabled={!versions}
          >
            {busy ? 'Downloading server.jar…' : 'Download & install'}
          </Button>
        </>
      }
    >
      {formError ? <Banner tone="danger">{formError}</Banner> : null}
      {error ? (
        <Banner
          tone="danger"
          title="Could not load Minecraft versions"
          action={
            <Button variant="ghost" size="sm" onClick={retry}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}
      <div className="form-grid">
        <Field label="Minecraft version" required hint="Official Mojang release.">
          <Select
            value={version}
            onChange={(event) => setVersion(event.target.value)}
            disabled={loading || !versions}
          >
            {loading ? <option value="">Loading versions…</option> : null}
            {!loading && !versions ? <option value="">Versions unavailable</option> : null}
            {(versions ?? []).map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.id}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Memory limit" required hint="Updates the start command (-Xmx).">
          <Select value={memoryMb} onChange={(event) => setMemoryMb(event.target.value)}>
            <option value="1024">1 GB</option>
            <option value="2048">2 GB</option>
            <option value="4096">4 GB</option>
            <option value="6144">6 GB</option>
            <option value="8192">8 GB</option>
            <option value="12288">12 GB</option>
            <option value="16384">16 GB</option>
          </Select>
        </Field>
      </div>
      <Switch
        checked={acceptEula}
        onChange={setAcceptEula}
        label={
          <>
            I accept the{' '}
            <a
              href="https://aka.ms/MinecraftEULA"
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
            >
              Minecraft EULA
            </a>
          </>
        }
        description="Required."
      />
      {server && server.runtime.state !== 'stopped' && server.runtime.state !== 'crashed' ? (
        <Banner tone="warning" title="Stop the server first">
          The jar can only be installed while the server is stopped.
        </Banner>
      ) : null}
    </Modal>
  );
}

function CloneModal({
  server,
  onClose,
  onCloned,
}: {
  server: Server | null;
  onClose: () => void;
  onCloned: (server: Server) => void;
}) {
  const { push } = useToast();
  const [name, setName] = useState('');
  const [copyFiles, setCopyFiles] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (server) {
      setName(`${server.name} copy`);
      setCopyFiles(true);
      setError(null);
    }
  }, [server]);

  const submit = async () => {
    if (!server) return;
    if (!name.trim()) {
      setError('A clone needs a name.');
      return;
    }
    setBusy(true);
    try {
      const data = await api<{ server: Server }>(`/api/servers/${server.id}/clone`, {
        method: 'POST',
        body: { name: name.trim(), copyFiles },
      });
      push('success', 'Server cloned', data.server.name);
      onCloned(data.server);
      onClose();
    } catch (cloneError) {
      setError((cloneError as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={server !== null}
      onClose={onClose}
      title="Clone server"
      size="sm"
      dismissible={!busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" icon="copy" onClick={() => void submit()} loading={busy}>
            Clone server
          </Button>
        </>
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <Field label="New name" required>
        <TextInput value={name} onChange={(event) => setName(event.target.value)} maxLength={60} autoFocus />
      </Field>
      <Switch
        checked={copyFiles}
        onChange={setCopyFiles}
        label="Copy server files"
        description="Copies the whole folder except logs. A new free port is assigned automatically."
      />
    </Modal>
  );
}

export function ServersPage({
  servers,
  onChanged,
  onServerAdded,
  onOpenServer,
}: {
  servers: Server[];
  onChanged: () => void;
  onServerAdded: (server: Server) => void;
  onOpenServer: (server: Server, tab?: Tab) => void;
}) {
  const { push } = useToast();
  const [providers, setProviders] = useState<TunnelProviderInfo[]>([]);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Server | null>(null);
  const [cloneTarget, setCloneTarget] = useState<Server | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Server | null>(null);
  const [setupTarget, setSetupTarget] = useState<Server | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [quickBusy, setQuickBusy] = useState<string | null>(null);

  useEffect(() => {
    api<{ providers: TunnelProviderInfo[] }>('/api/tunnel/providers')
      .then((data) => setProviders(data.providers))
      .catch(() => setProviders(FALLBACK_PROVIDERS));
  }, []);

  const running = useMemo(
    () => servers.filter((server) => server.runtime.state === 'running').length,
    [servers],
  );
  const tunnelsActive = useMemo(
    () => servers.filter((server) => server.tunnel.state === 'active').length,
    [servers],
  );
  const suggestedPort = useMemo(() => {
    const used = new Set(servers.map((server) => server.port));
    for (let candidate = 25565; candidate <= 25615; candidate += 1) {
      if (!used.has(candidate)) return candidate;
    }
    return 25565;
  }, [servers]);

  const quickToggle = async (server: Server) => {
    const action = server.runtime.state === 'running' || server.runtime.state === 'starting' ? 'stop' : 'start';
    setQuickBusy(server.id);
    try {
      await api(`/api/servers/${server.id}/actions/${action}`, { method: 'POST' });
      push('success', action === 'start' ? 'Start requested' : 'Stop requested', server.name);
      onChanged();
    } catch (error) {
      push('error', `Could not ${action} server`, (error as Error).message);
    } finally {
      setQuickBusy(null);
    }
  };

  const removeServer = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await api(`/api/servers/${deleteTarget.id}`, {
        method: 'DELETE',
        body: { confirmName: deleteTarget.name },
      });
      push('success', 'Server deleted', `${deleteTarget.name} and its files were removed.`);
      setDeleteTarget(null);
      onChanged();
    } catch (error) {
      push('error', 'Could not delete server', (error as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Servers</h1>
          <p className="page-sub">Each server has its own folder, port and console.</p>
        </div>
        <div className="page-actions">
          <Chip tone="success">
            {running} running
          </Chip>
          <Chip tone="info">
            {tunnelsActive} tunnel{tunnelsActive === 1 ? '' : 's'} active
          </Chip>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            New server
          </Button>
        </div>
      </div>

      {servers.length === 0 ? (
        <section className="card">
          <EmptyState
            title="No servers configured"
            message="Create your first Minecraft server. The dashboard downloads the official server.jar and sets it up for you."
            action={
              <Button
                variant="primary"
                icon="plus"
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                Create a server
              </Button>
            }
          />
        </section>
      ) : (
        <div className="server-grid">
          {servers.map((server) => {
            const stopped = server.runtime.state === 'stopped' || server.runtime.state === 'crashed';
            return (
              <article className="card server-card" key={server.id}>
                <div className="server-card-head">
                  <span className="server-avatar">{initialFor(server.name)}</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="server-card-name">{server.name}</div>
                    {server.description ? <div className="server-card-desc">{server.description}</div> : null}
                  </div>
                  <ServerStateChip state={server.runtime.state} />
                </div>

                <div className="server-card-meta">
                  <div className="meta-cell">
                    <div className="meta-label">Game</div>
                    <div className="meta-value">{GAME_TYPE_LABELS[server.gameType] ?? server.gameType}</div>
                  </div>
                  <div className="meta-cell">
                    <div className="meta-label">Port</div>
                    <div className="meta-value">{server.port}</div>
                  </div>
                  <div className="meta-cell">
                    <div className="meta-label">Tunnel</div>
                    <div
                      className="meta-value"
                      style={{
                        color:
                          server.tunnel.state === 'active'
                            ? 'var(--cyan)'
                            : server.tunnel.state === 'error'
                              ? 'var(--red)'
                              : undefined,
                      }}
                    >
                      {tunnelStateLabel(server.tunnel.state)}
                    </div>
                  </div>
                </div>

                <div className="command-preview" title={server.startCommand}>
                  {server.startCommand}
                </div>

                <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
                  {server.autoRestart ? (
                    <Chip tone="outline">Auto-restart</Chip>
                  ) : null}
                  {server.autoTunnel ? (
                    <Chip tone="outline">Auto-tunnel</Chip>
                  ) : null}
                  {typeof server.bedrockPort === 'number' ? (
                    <Chip tone="outline">Bedrock UDP {server.bedrockPort}</Chip>
                  ) : null}
                  {server.runtime.pid ? <span className="mono-sm">PID {server.runtime.pid}</span> : null}
                </div>

                <div className="server-card-actions">
                  <Button variant="secondary" size="xs" onClick={() => onOpenServer(server)}>
                    Manage
                  </Button>
                  <IconButton
                    icon={stopped ? 'play' : 'stop'}
                    label={stopped ? 'Start server' : 'Stop server'}
                    onClick={() => void quickToggle(server)}
                    disabled={quickBusy === server.id}
                  />
                  {server.gameType === 'minecraft' || server.gameType === 'java' ? (
                    <IconButton
                      icon="download"
                      label="Install server.jar"
                      onClick={() => setSetupTarget(server)}
                    />
                  ) : null}
                  <span className="spacer" />
                  <IconButton
                    icon="edit"
                    label="Edit server"
                    onClick={() => {
                      setEditing(server);
                      setFormOpen(true);
                    }}
                  />
                  <IconButton icon="layers" label="Clone server" onClick={() => setCloneTarget(server)} />
                  <IconButton
                    icon="trash"
                    label="Delete server"
                    className="icon-btn-danger"
                    onClick={() => setDeleteTarget(server)}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      <ServerFormModal
        open={formOpen}
        server={editing}
        servers={servers}
        providers={providers}
        suggestedPort={suggestedPort}
        onClose={() => setFormOpen(false)}
        onSaved={(saved, created) => {
          onChanged();
          if (created) {
            onServerAdded(saved);
            onOpenServer(saved);
          }
        }}
      />

      <SetupJarModal
        server={setupTarget}
        onClose={() => setSetupTarget(null)}
        onInstalled={onChanged}
      />

      <CloneModal
        server={cloneTarget}
        onClose={() => setCloneTarget(null)}
        onCloned={(cloned) => {
          onChanged();
          onServerAdded(cloned);
          onOpenServer(cloned);
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete server permanently?"
        message={
          <>
            This stops <strong>{deleteTarget?.name}</strong>, deletes its files, backups, schedules
            and console history. It cannot be undone.
          </>
        }
        confirmLabel="Delete server"
        busy={deleting}
        requireText={deleteTarget?.name}
        requireLabel="Type the server name to confirm"
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void removeServer()}
      />
    </div>
  );
}
