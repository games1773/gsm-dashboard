import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.ts';
import { httpError } from '../util.ts';

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_JAR_BYTES = 300 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const ALLOWED_HOSTS = /(^|\.)(mojang\.com|minecraft\.net)$/i;

interface ManifestVersion {
  id: string;
  type: string;
  url: string;
  releaseTime?: string;
}

interface Manifest {
  latest?: { release?: string; snapshot?: string };
  versions?: ManifestVersion[];
}

interface VersionDetails {
  downloads?: {
    server?: {
      sha1?: string;
      size?: number;
      url?: string;
    };
  };
}

interface CachedManifest {
  fetchedAt: number;
  manifest: Manifest;
}

export interface MinecraftVersion {
  id: string;
  type: string;
  releaseTime: string | null;
}

const cacheFile = path.join(config.dataDir, 'cache', 'minecraft-version-manifest.json');

function assertMojangUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Mojang returned an invalid URL.');
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.test(url.hostname)) {
    throw new Error('Mojang returned an unexpected download host.');
  }
  return url;
}

async function fetchMojang(rawUrl: string, timeoutMs: number): Promise<Response> {
  let url = assertMojangUrl(rawUrl);
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': `gsm-dashboard/${config.version}` },
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error('Mojang returned a redirect without a location.');
      url = assertMojangUrl(new URL(location, url).toString());
      continue;
    }
    assertMojangUrl(response.url || url.toString());
    return response;
  }
  throw new Error('Mojang returned too many redirects.');
}

async function fetchJson<T>(rawUrl: string, timeoutMs: number): Promise<T> {
  const response = await fetchMojang(rawUrl, timeoutMs);
  if (!response.ok) {
    throw new Error(`Mojang returned HTTP ${response.status}.`);
  }
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > MAX_MANIFEST_BYTES) {
    throw new Error('Mojang returned a response that is too large.');
  }
  return (await response.json()) as T;
}

function isManifest(value: unknown): value is Manifest {
  if (!value || typeof value !== 'object') return false;
  const manifest = value as Manifest;
  return (
    Array.isArray(manifest.versions) &&
    manifest.versions.some(
      (version) =>
        Boolean(version) &&
        typeof version.id === 'string' &&
        version.type === 'release' &&
        typeof version.url === 'string',
    )
  );
}

async function readCachedManifest(): Promise<CachedManifest | null> {
  try {
    const raw = await fsp.readFile(cacheFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CachedManifest>;
    if (typeof parsed.fetchedAt === 'number' && isManifest(parsed.manifest)) {
      return { fetchedAt: parsed.fetchedAt, manifest: parsed.manifest };
    }
  } catch {
    // No usable cache.
  }
  return null;
}

async function loadManifest(): Promise<Manifest> {
  const cached = await readCachedManifest();
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.manifest;

  try {
    const manifest = await fetchJson<unknown>(MANIFEST_URL, 20_000);
    if (!isManifest(manifest)) {
      throw new Error('The version manifest is not in the expected format.');
    }
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    const payload: CachedManifest = { fetchedAt: Date.now(), manifest };
    await fsp.writeFile(cacheFile, JSON.stringify(payload), 'utf8');
    return manifest;
  } catch (error) {
    // Offline installs can still use a stale version list.
    if (cached) return cached.manifest;
    if (error instanceof Error && 'status' in error) throw error;
    throw httpError(
      502,
      `Could not load the Minecraft version list from Mojang: ${(error as Error).message}`,
      'minecraft_versions_unavailable',
    );
  }
}

export async function listMinecraftVersions(): Promise<{
  latest: string | null;
  versions: MinecraftVersion[];
}> {
  const manifest = await loadManifest();
  const versions = (manifest.versions ?? [])
    .filter((version) => version.type === 'release')
    .slice(0, 200)
    .map((version) => ({
      id: version.id,
      type: version.type,
      releaseTime: version.releaseTime ?? null,
    }));
  return {
    latest: manifest.latest?.release ?? versions[0]?.id ?? null,
    versions,
  };
}

/** Download the official server jar and verify its size and SHA-1. */
export async function downloadMinecraftServer(
  versionId: string,
  destDir: string,
): Promise<{ version: string; size: number; sha1: string }> {
  const manifest = await loadManifest();
  const version = (manifest.versions ?? []).find(
    (entry) => entry.id === versionId && entry.type === 'release',
  );
  if (!version) {
    throw httpError(400, `Minecraft ${versionId} is not a known release version.`, 'invalid_version');
  }

  const details = await fetchJson<VersionDetails>(version.url, 20_000);
  const server = details.downloads?.server;
  if (!server?.url) {
    throw httpError(502, `Minecraft ${versionId} has no downloadable server jar.`, 'minecraft_jar_unavailable');
  }
  const expectedSize = Number(server.size ?? 0);
  if (expectedSize > MAX_JAR_BYTES) {
    throw httpError(502, 'The Minecraft server jar is larger than the download limit.', 'minecraft_jar_too_large');
  }

  const response = await fetchMojang(server.url, 180_000);
  if (!response.ok || !response.body) {
    throw httpError(502, `Could not download Minecraft ${versionId}: HTTP ${response.status}.`, 'minecraft_download_failed');
  }

  await fsp.mkdir(destDir, { recursive: true });
  const tempFile = path.join(destDir, `.server-${versionId}-${Date.now()}.jar.tmp`);
  const hash = createHash('sha1');
  let size = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_JAR_BYTES) {
        callback(httpError(502, 'The Minecraft server jar is too large.', 'minecraft_jar_too_large'));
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
    const actualSha1 = hash.digest('hex');
    const expectedSha1 = String(server.sha1 ?? '').toLowerCase();
    if (expectedSha1 && actualSha1 !== expectedSha1) {
      throw httpError(502, 'The downloaded server jar failed its SHA-1 check. Try again.', 'minecraft_jar_corrupt');
    }
    if (expectedSize > 0 && size !== expectedSize) {
      throw httpError(502, 'The downloaded server jar has an unexpected size. Try again.', 'minecraft_jar_corrupt');
    }
    await fsp.rename(tempFile, path.join(destDir, 'server.jar'));
    return { version: versionId, size, sha1: actualSha1 };
  } catch (error) {
    await fsp.rm(tempFile, { force: true }).catch(() => {});
    if (error instanceof Error && 'status' in error) throw error;
    throw httpError(
      502,
      `Could not download Minecraft ${versionId}: ${(error as Error).message}`,
      'minecraft_download_failed',
    );
  }
}

function singleLine(value: string): string {
  return value.replace(/[\r\n\u0000]+/g, ' ').trim();
}

/**
 * Keep server.properties in step with the dashboard port and name. The server
 * reads the port from this file, so a changed dashboard port without this sync
 * would make the listener and the tunnel target disagree.
 */
export async function syncMinecraftServerProperties(
  destDir: string,
  options: { port: number; motd: string },
): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const file = path.join(destDir, 'server.properties');
  let lines: string[] = [];
  try {
    const existing = await fsp.readFile(file, 'utf8');
    lines = existing.split(/\r?\n/);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  } catch {
    // A new server has no properties file yet.
  }
  const setValue = (key: string, value: string): void => {
    const index = lines.findIndex((line) => line.trimStart().startsWith(`${key}=`));
    if (index >= 0) lines[index] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  };
  setValue('server-port', String(options.port));
  setValue('motd', singleLine(options.motd).slice(0, 59));
  await fsp.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
}

/** Write the files Minecraft needs before its first start. */
export async function writeMinecraftSetup(
  destDir: string,
  options: { port: number; motd: string; eula: boolean },
): Promise<void> {
  await fsp.mkdir(destDir, { recursive: true });
  const eula = [
    '# Generated by GSM Dashboard. The server starts only when this value is true.',
    '# The Minecraft EULA is at https://aka.ms/MinecraftEULA',
    `eula=${options.eula ? 'true' : 'false'}`,
    '',
  ].join('\n');
  await fsp.writeFile(path.join(destDir, 'eula.txt'), eula, 'utf8');
  await syncMinecraftServerProperties(destDir, { port: options.port, motd: options.motd });
}
