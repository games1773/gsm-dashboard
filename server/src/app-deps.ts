import type { ProcessManager } from './process/manager.ts';
import type { TunnelManager } from './tunnel/manager.ts';
import type { BackupService } from './backup/service.ts';
import type { FileService } from './files/service.ts';
import type { SchedulerService } from './scheduler/service.ts';
import type { MetricsSampler } from './metrics.ts';

export interface AppDeps {
  processManager: ProcessManager;
  tunnelManager: TunnelManager;
  backupService: BackupService;
  fileService: FileService;
  scheduler: SchedulerService;
  metrics: MetricsSampler;
}
