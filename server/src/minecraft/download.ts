import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.ts';

const MAX_JSON_BYTES = 5 * 1024 * 1024;

function assertAllowedUrl(raw: string, allowedHosts: RegExp, label: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} returned an invalid URL.`);
  }
  if (url.protocol !== 'https:' || !allowedHosts.test(url.hostname)) {
    throw new Error(`${label} returned an unexpected host.`);
  }
  return url;
}

/** Fetch a URL with a strict HTTPS host allowlist and manual redirect checks. */
export async function fetchAllowed(
  rawUrl: string,
  allowedHosts: RegExp,
  label: string,
  timeoutMs = 20_000,
): Promise<Response> {
  let url = assertAllowedUrl(rawUrl, allowedHosts, label);
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': `gsm-dashboard/${config.version} (self-hosted)` },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error(`${label} returned a redirect without a location.`);
      url = assertAllowedUrl(new URL(location, url).toString(), allowedHosts, label);
      continue;
    }
    assertAllowedUrl(response.url || url.toString(), allowedHosts, label);
    return response;
  }
  throw new Error(`${label} returned too many redirects.`);
}

export async function fetchAllowedJson<T>(
  rawUrl: string,
  allowedHosts: RegExp,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const response = await fetchAllowed(rawUrl, allowedHosts, label, timeoutMs);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${label} returned HTTP ${response.status}.`);
  }
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    throw new Error(`${label} returned a response that is too large.`);
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) {
    throw new Error(`${label} returned a response that is too large.`);
  }
  return JSON.parse(text) as T;
}

/** Download a file to a temporary name, verify it, then move it into place. */
export async function downloadVerifiedFile(options: {
  url: string;
  allowedHosts: RegExp;
  label: string;
  dest: string;
  maxBytes: number;
  sha256: string;
  expectedSize?: number;
}): Promise<{ size: number; sha256: string }> {
  const response = await fetchAllowed(options.url, options.allowedHosts, options.label, 180_000);
  if (!response.ok || !response.body) {
    throw new Error(`${options.label} returned HTTP ${response.status}.`);
  }
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > options.maxBytes) {
    throw new Error(`${options.label} is larger than the download limit.`);
  }

  await fsp.mkdir(path.dirname(options.dest), { recursive: true });
  const tempFile = path.join(path.dirname(options.dest), `.download-${randomUUID()}.tmp`);
  const hash = createHash('sha256');
  let size = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > options.maxBytes) {
        callback(new Error(`${options.label} is larger than the download limit.`));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
      limiter,
      fs.createWriteStream(tempFile, { flags: 'wx', mode: 0o644 }),
    );
    const actualSha256 = hash.digest('hex');
    const expectedSha256 = options.sha256.toLowerCase();
    if (!expectedSha256 || actualSha256 !== expectedSha256) {
      throw new Error(`${options.label} failed its SHA-256 check.`);
    }
    if (options.expectedSize && options.expectedSize > 0 && size !== options.expectedSize) {
      throw new Error(`${options.label} has an unexpected size.`);
    }
    await fsp.rm(options.dest, { force: true });
    await fsp.rename(tempFile, options.dest);
    return { size, sha256: actualSha256 };
  } catch (error) {
    await fsp.rm(tempFile, { force: true }).catch(() => {});
    throw error;
  }
}
