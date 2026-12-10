import { mockProvider } from './mock.ts';
import { createCliProvider } from './cli.ts';
import type { TunnelProvider } from './types.ts';

const cloudflared = createCliProvider({
  id: 'cloudflared',
  label: 'Cloudflare Tunnel',
  description:
    'Runs cloudflared quick tunnels for HTTP(S) game web maps or admin panels. Quick tunnels are ephemeral and print a *.trycloudflare.com address.',
  setupHint:
    'Install cloudflared from the Cloudflare dashboard. For raw TCP games, create a named tunnel with a TCP ingress rule and use the Custom provider.',
  binary: 'cloudflared',
  args: ['tunnel', '--no-autoupdate', '--url', 'http://{host}:{port}'],
  addressPattern: /(https:\/\/[a-z0-9-]+\.trycloudflare\.com)/i,
});

const ngrok = createCliProvider({
  id: 'ngrok',
  label: 'ngrok (TCP)',
  description:
    'Exposes the game port over a public ngrok TCP address. Works for Minecraft and other raw TCP protocols. Needs an ngrok account and auth token.',
  setupHint:
    'Install ngrok, then run "ngrok config add-authtoken <token>" once. Free accounts get ephemeral TCP addresses.',
  binary: 'ngrok',
  args: ['tcp', '{port}', '--log', 'stdout', '--log-format', 'logfmt'],
  addressPattern: /(tcp:\/\/[^\s"'&]+)/i,
});

const custom = createCliProvider({
  id: 'custom',
  label: 'Custom CLI / relay',
  description:
    'Run any tunnel client (frpc, bore, cloudflared named tunnels, playit, a self-hosted relay) and capture its public address from stdout.',
  setupHint:
    'Point the command at 127.0.0.1:{port}. The provider starts your command, waits for the address regex, and stops the process when the tunnel stops.',
  binary: 'tunnel-client',
  args: null,
  addressPattern: /((?:https?|tcp|udp):\/\/[^\s"'<>]+)/i,
  custom: true,
});

const registry = new Map<string, TunnelProvider>();
for (const provider of [mockProvider, cloudflared, ngrok, custom]) {
  registry.set(provider.info.id, provider);
}

export function getProvider(id: string): TunnelProvider | null {
  return registry.get(id) ?? null;
}

export function listProviders() {
  return Array.from(registry.values()).map((provider) => provider.info);
}

export function defaultProviderId(): string {
  return 'mock';
}
