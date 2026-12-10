import { EventEmitter } from 'node:events';
import type { LogLine, ServerRuntime, TunnelStatus, MetricSample, ActivityRecord, ScheduleRun } from './types.ts';

export type BusEvents = {
  'server:state': { serverId: string; runtime: ServerRuntime };
  'server:log': { serverId: string; lines: LogLine[] };
  'tunnel:update': { serverId: string; tunnel: TunnelStatus };
  'metrics:sample': { serverId: string; sample: MetricSample; history: MetricSample[] };
  'activity': ActivityRecord;
  'backup:changed': { serverId: string };
  'schedule:changed': { serverId: string };
  'schedule:run': ScheduleRun;
};

class TypedBus extends EventEmitter {
  emitEvent<K extends keyof BusEvents>(event: K, payload: BusEvents[K]): void {
    this.emit(event, payload);
  }

  onEvent<K extends keyof BusEvents>(event: K, listener: (payload: BusEvents[K]) => void): () => void {
    this.on(event, listener);
    return () => this.off(event, listener);
  }
}

export const bus = new TypedBus();
bus.setMaxListeners(100);
