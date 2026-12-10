export { buildChildEnv, killProcessTree, resolveExecutable, stripAnsi } from '../exec.ts';

/** Return the first URL-like address in a line that matches the provider pattern. */
export function parseAddress(line: string, pattern: RegExp): string | null {
  const match = pattern.exec(line);
  if (!match) return null;
  const value = (match[1] ?? match[0] ?? '').trim().replace(/[),.;]+$/, '');
  return value || null;
}
