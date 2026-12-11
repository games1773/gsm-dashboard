import { execFile, spawn } from 'node:child_process';
import path from 'node:path';

/** Environment variables that are safe to pass from the dashboard to game servers. */
const ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ProgramData',
  'PROGRAMFILES',
  'ProgramFiles',
  'ProgramW6432',
  'ProgramFiles(x86)',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'JAVA_HOME',
  'JAVA_OPTS',
];

/**
 * Build a child environment from a small allowlist plus per-server values.
 * Dashboard secrets (e.g. GSM_ADMIN_PASSWORD) never reach game processes.
 */
export function buildChildEnv(
  extra: Record<string, string> = {},
  injected: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(injected)) {
    env[key] = value;
  }
  return env;
}

export function isNodeExecutable(exe: string): boolean {
  const base = path.basename(exe).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'nodejs' || base === 'nodejs.exe';
}

export function resolveExecutable(exe: string): string {
  if (isNodeExecutable(exe)) return process.execPath;
  return exe;
}

// CSI sequences plus OSC sequences and lone control characters.
const ANSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '').replace(/\u0000/g, '');
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function execFileAsync(
  file: string,
  args: string[],
  timeout = 5000,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** Kill a process and its children. Best effort; never throws. */
export async function killProcessTree(pid: number | null, force: boolean): Promise<void> {
  if (!pid) return;
  if (process.platform === 'win32') {
    const args = ['/pid', String(pid), '/T'];
    if (force) args.push('/F');
    try {
      await execFileAsync('taskkill', args, 8000);
    } catch {
      // Process may already be gone.
    }
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to the single process (no process group).
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/** Read the OS command line for a PID. Returns null when unavailable. */
export async function commandLineOf(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      const raw = await import('node:fs/promises').then((fs) =>
        fs.readFile(`/proc/${pid}/cmdline`, 'utf8'),
      );
      return raw.split('\u0000').filter(Boolean).join(' ');
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], 4000);
      return stdout.trim() || null;
    }
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { $p.CommandLine }`;
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      6000,
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function spawnDetached(
  executable: string,
  args: string[],
  options: import('node:child_process').SpawnOptionsWithoutStdio,
) {
  const fullOptions = {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  };
  return spawn(executable, args, fullOptions);
}
