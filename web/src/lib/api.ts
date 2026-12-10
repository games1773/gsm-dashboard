export class ApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface ApiOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') throw error;
    throw new ApiError('Cannot reach the dashboard server. Is it still running?', 0, 'network_error');
  }

  const contentType = response.headers.get('content-type') ?? '';
  const payload = contentType.includes('application/json') ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    const message =
      (payload as { error?: { message?: string } } | null)?.error?.message ??
      `Request failed with status ${response.status}`;
    const code = (payload as { error?: { code?: string } } | null)?.error?.code ?? 'error';
    const isAuthCall =
      path.startsWith('/api/auth/login') ||
      path.startsWith('/api/auth/logout') ||
      path.startsWith('/api/setup') ||
      path === '/api/auth/me';
    if (response.status === 401 && !isAuthCall) {
      window.dispatchEvent(new Event('gsm:unauthorized'));
    }
    throw new ApiError(message, response.status, code);
  }

  return payload as T;
}

export async function uploadFile(
  serverId: string,
  file: File,
  targetPath: string,
  overwrite: boolean,
): Promise<{ path: string; size: number }> {
  const query = new URLSearchParams({ path: targetPath, overwrite: overwrite ? '1' : '0' });
  const response = await fetch(`/api/servers/${serverId}/files/upload?${query.toString()}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event('gsm:unauthorized'));
    throw new ApiError(
      (payload as { error?: { message?: string } } | null)?.error?.message ?? 'Upload failed',
      response.status,
      'upload_failed',
    );
  }
  return payload as { path: string; size: number };
}

export function downloadUrl(serverId: string, backupId: string): string {
  return `/api/servers/${serverId}/backups/${backupId}/download`;
}

export function fileDownloadUrl(serverId: string, path: string): string {
  return `/api/servers/${serverId}/files/download?path=${encodeURIComponent(path)}`;
}
