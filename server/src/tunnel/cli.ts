import { spawn } from 'node:child_process';
import { config } from '../config.ts';
import { buildChildEnv, killProcessTree, resolveExecutable, stripAnsi } from '../exec.ts';
import { parseCommandLine } from '../util.ts';
import type { TunnelProvider, TunnelProviderInfo, TunnelProviderOption, TunnelSession } from './types.ts';

export interface CliPreset {
  id: string;
  label: string;
  description: string;
  setupHint: string;
  binary: string;
  args: string[] | null;
  addressPattern: RegExp;
  custom?: boolean;
}

const TTL_OPTION: TunnelProviderOption = {
  key: 'ttlMinutes',
  label: 'Session expiry (minutes)',
  kind: 'number',
  defaultValue: 0,
  help: 'Stop the tunnel automatically after this time. 0 disables expiry.',
};

function substitute(value: string, context: { host: string; port: number; serverName: string }): string {
  return value
    .replaceAll('{host}', context.host)
    .replaceAll('{port}', String(context.port))
    .replaceAll('{serverName}', context.serverName);
}

function extraArgsOf(raw: unknown): string[] {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return [];
  try {
    return parseCommandLine(`placeholder ${text}`).args;
  } catch {
    throw new Error('Extra arguments contain unsupported shell syntax.');
  }
}

function parseAddress(line: string, pattern: RegExp): string | null {
  pattern.lastIndex = 0;
  const match = pattern.exec(line);
  if (!match) return null;
  const value = (match[1] ?? match[0] ?? '').trim().replace(/[),.;]+$/, '');
  return value || null;
}

export function createCliProvider(preset: CliPreset): TunnelProvider {
  const custom = Boolean(preset.custom);
  const options: TunnelProviderOption[] = custom
    ? [
        {
          key: 'command',
          label: 'Command template',
          kind: 'text',
          defaultValue: '',
          placeholder: 'cloudflared tunnel run my-tunnel',
          help: 'Placeholders: {host}, {port}, {serverName}. The command must print the public address.',
        },
        {
          key: 'addressPattern',
          label: 'Address pattern (regex)',
          kind: 'text',
          defaultValue: preset.addressPattern.source,
          help: 'The first match in the command output becomes the public address.',
        },
        TTL_OPTION,
      ]
    : [
        {
          key: 'binary',
          label: 'Binary path',
          kind: 'text',
          defaultValue: preset.binary,
          placeholder: preset.binary,
          help: `Default: ${preset.binary}. Use an absolute path if it is not on PATH.`,
        },
        {
          key: 'extraArgs',
          label: 'Extra arguments',
          kind: 'text',
          defaultValue: '',
          placeholder: '--region eu',
          help: 'Optional flags appended to the provider command.',
        },
        TTL_OPTION,
      ];

  const info: TunnelProviderInfo = {
    id: preset.id,
    label: preset.label,
    description: preset.description,
    kind: 'cli',
    requiresBinary: custom ? null : preset.binary,
    setupHint: preset.setupHint,
    options,
  };

  return {
    info,
    async start(context): Promise<TunnelSession> {
      if (context.signal.aborted) throw new Error('Tunnel start was cancelled.');

      let executable: string;
      let args: string[];
      let shownCommand: string;
      let pattern = preset.addressPattern;

      if (custom) {
        const template = String(context.options.command ?? '').trim();
        if (!template) throw new Error('Set a command template before starting this tunnel.');
        const commandText = substitute(template, context);
        const parsed = parseCommandLine(commandText);
        executable = resolveExecutable(parsed.exe);
        args = parsed.args;
        shownCommand = commandText;
        const rawPattern = String(context.options.addressPattern ?? pattern.source).trim();
        if (rawPattern) {
          try {
            pattern = new RegExp(rawPattern, 'i');
          } catch {
            throw new Error(`Address pattern is not a valid regular expression: ${rawPattern}`);
          }
        }
      } else {
        executable = resolveExecutable(
          String(context.options.binary ?? preset.binary).trim() || preset.binary,
        );
        args = (preset.args ?? []).map((arg) => substitute(arg, context));
        args.push(...extraArgsOf(context.options.extraArgs));
        shownCommand = [executable, ...args].join(' ');
      }

      context.log(`Starting tunnel: ${shownCommand}`);
      const child = spawn(executable, args, {
        cwd: config.dataDir,
        env: buildChildEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });

      let address: string | null = null;
      let stopped = false;
      const recentLines: string[] = [];
      const exitListeners = new Set<(info: { code: number | null; signal: NodeJS.Signals | null }) => void>();
      let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;

      child.on('close', (code, signal) => {
        if (stopped) return;
        exitInfo = { code, signal };
        for (const listener of exitListeners) listener({ code, signal });
      });

      const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await killProcessTree(child.pid ?? null, true);
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 2500);
          child.once('close', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      };

      const onAbort = () => {
        void stop();
      };
      context.signal.addEventListener('abort', onAbort, { once: true });

      const handleLine = (rawLine: string) => {
        const line = stripAnsi(rawLine).replace(/\r/g, '').trim();
        if (!line) return;
        context.log(line);
        recentLines.push(line);
        if (recentLines.length > 12) recentLines.shift();
        if (!address) {
          const candidate = parseAddress(line, pattern);
          if (candidate) address = candidate;
        }
      };

      let lineBuffer = '';
      const consume = (chunk: string) => {
        lineBuffer += chunk;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        if (lineBuffer.length > 16_384) {
          handleLine(lineBuffer);
          lineBuffer = '';
        }
        for (const line of lines) handleLine(line);
      };

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', consume);
      child.stderr.on('data', consume);

      const resolvedAddress = await new Promise<string>((resolve, reject) => {
        let finished = false;
        let poll: NodeJS.Timeout | null = null;
        let timeout: NodeJS.Timeout | null = null;
        let abortHandler: (() => void) | null = null;

        const cleanup = () => {
          if (poll) clearInterval(poll);
          if (timeout) clearTimeout(timeout);
          if (abortHandler) context.signal.removeEventListener('abort', abortHandler);
        };

        const finish = (error: Error | null) => {
          if (finished) return;
          finished = true;
          cleanup();
          if (error) {
            void stop();
            reject(error);
            return;
          }
          if (!address) {
            void stop();
            reject(new Error(`${preset.label} exited before it reported an address.`));
            return;
          }
          resolve(address);
        };

        timeout = setTimeout(() => {
          finish(
            new Error(
              `${preset.label} did not report a public address within 45 seconds. Check the tunnel log.`,
            ),
          );
        }, 45_000);
        timeout.unref();
        poll = setInterval(() => {
          if (address) finish(null);
        }, 120);
        poll.unref();
        abortHandler = () => finish(new Error('Tunnel start was cancelled.'));
        context.signal.addEventListener('abort', abortHandler, { once: true });

        child.on('error', (error: NodeJS.ErrnoException) => {
          const message =
            error.code === 'ENOENT'
              ? `Could not find "${executable}". Install it or set the binary path in the tunnel settings.`
              : error.message;
          finish(new Error(message));
        });

        child.on('close', (code) => {
          if (finished) return;
          const tail = recentLines.slice(-4).join(' | ');
          finish(
            new Error(
              `${preset.label} exited with code ${code ?? 'unknown'} before the tunnel was ready.${
                tail ? ` Last output: ${tail}` : ''
              }`,
            ),
          );
        });
      });

      context.signal.removeEventListener('abort', onAbort);
      return {
        address: resolvedAddress,
        stop: async () => {
          context.signal.removeEventListener('abort', onAbort);
          await stop();
        },
        onExit: (listener) => {
          exitListeners.add(listener);
          if (exitInfo) listener(exitInfo);
        },
      };
    },
  };
}
