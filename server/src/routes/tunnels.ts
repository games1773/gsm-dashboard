import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { updateServer } from '../db.ts';
import { asRecord, httpError, optionalBool, sendJson } from '../util.ts';
import { getProvider } from '../tunnel/providers.ts';
import { getServerOr404 } from './servers.ts';
import { presentServer } from './presenter.ts';

export function registerTunnelRoutes(router: Router, deps: AppDeps): void {
  router.add('GET', '/api/tunnel/providers', (ctx) => {
    sendJson(ctx.res, 200, { providers: deps.tunnelManager.listProviderInfo() });
  });

  router.add('GET', '/api/servers/:id/tunnel', (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    sendJson(ctx.res, 200, { tunnel: deps.tunnelManager.getStatus(server.id, server) });
  });

  router.add('POST', '/api/servers/:id/tunnel/start', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const tunnel = await deps.tunnelManager.start(server);
    sendJson(ctx.res, 200, { tunnel });
  });

  router.add('POST', '/api/servers/:id/tunnel/stop', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const tunnel = await deps.tunnelManager.stop(server.id, 'user request', server);
    sendJson(ctx.res, 200, { tunnel });
  });

  router.add('PUT', '/api/servers/:id/tunnel/config', async (ctx) => {
    const server = getServerOr404(ctx.params.id as string);
    const body = await ctx.body();
    const providerId = typeof body.provider === 'string' ? body.provider.trim() : server.tunnelProvider;
    if (!getProvider(providerId)) throw httpError(400, 'Unknown tunnel provider', 'invalid_provider');
    const status = deps.tunnelManager.getStatus(server.id, server);
    if (status.state === 'active' || status.state === 'connecting') {
      throw httpError(409, 'Stop the tunnel before you change its settings', 'tunnel_active');
    }
    const options = deps.tunnelManager.normalizeOptions(providerId, asRecord(body.options));
    const autoTunnel = optionalBool(body.autoTunnel, 'Auto tunnel');
    const updated = updateServer(server.id, {
      tunnelProvider: providerId,
      tunnelOptions: options,
      ...(autoTunnel === undefined ? {} : { autoTunnel }),
    });
    if (!updated) throw httpError(404, 'Server not found', 'server_not_found');
    sendJson(ctx.res, 200, { server: presentServer(updated, deps) });
  });
}
