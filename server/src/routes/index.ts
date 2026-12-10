import type { Router } from '../router.ts';
import type { AppDeps } from '../app-deps.ts';
import { registerAuthRoutes } from './auth.ts';
import { registerServerRoutes } from './servers.ts';
import { registerTunnelRoutes } from './tunnels.ts';
import { registerBackupRoutes } from './backups.ts';
import { registerFileRoutes } from './files.ts';
import { registerScheduleRoutes } from './schedules.ts';
import { registerSystemRoutes } from './system.ts';

export function registerRoutes(router: Router, deps: AppDeps): void {
  registerAuthRoutes(router);
  registerSystemRoutes(router, deps);
  registerServerRoutes(router, deps);
  registerTunnelRoutes(router, deps);
  registerBackupRoutes(router, deps);
  registerFileRoutes(router, deps);
  registerScheduleRoutes(router, deps);
}
