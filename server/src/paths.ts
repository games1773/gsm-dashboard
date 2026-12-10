import path from 'node:path';
import { config } from './config.ts';
import { httpError } from './util.ts';

/** Server IDs are UUIDs. Reject anything that could escape the data directory. */
export function assertServerId(id: string): string {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    throw httpError(400, 'Invalid server id', 'invalid_server_id');
  }
  return id;
}

export function serverRoot(id: string): string {
  return path.join(config.serversDir, assertServerId(id));
}

export function backupsRoot(id: string): string {
  return path.join(config.backupsDir, assertServerId(id));
}

export function logsRoot(id: string): string {
  return path.join(serverRoot(id), 'logs');
}
