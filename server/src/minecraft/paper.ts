import fsp from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.ts';
import { httpError } from '../util.ts';
import { downloadVerifiedFile, fetchAllowedJson } from './download.ts';
import type { MinecraftVersion } from './versions.ts';

const PAPER_API = 'https://fill.papermc.io/v3/projects/paper';
const PAPER_HOSTS = /(^|\.)papermc\.io$/i;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_VERSIONS = 100;
const MAX_JAR_BYTES = 300 * 1024 * 1024;
const cacheFile = path.join(config.dataDir, 'cache', 'paper-versions.json');

interface PaperVersionEntry {
  version?: { id?: string; support?: { status?: string } };
  builds?: number[];
}

interface PaperVersionList {
  versions?: PaperVersionEntry[];
}

interface PaperFile {
  name?: string;
  url?: string;
  size?: number;
  checksums?: { sha256?: string };
}

interface PaperBuild {
  id?: number;
  channel?: string;
  downloads?: Record<string, PaperFile>;
}

interface CachedPaperVersions {
  fetchedAt: number;
  latest: string;
  versions: MinecraftVersion[];
}

function isReleaseId(id: string): boolean {
  return /^\d+(\.\d+)*$/.test(id);
}

async function readCache(): Promise<CachedPaperVersions | null> {
  try {
    const raw = await fsp.readFile(cacheFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CachedPaperVersions>;
    if (
      typeof parsed.fetchedAt === 'number' &&
      typeof parsed.latest === 'string' &&
      Array.isArray(parsed.versions) &&
      parsed.versions.every(
        (version) =>
          version &&
          typeof version.id === 'string' &&
          typeof version.type === 'string',
      )
    ) {
      return parsed as CachedPaperVersions;
    }
  } catch {
    // No usable cache.
  }
  return null;
}

async function fetchPaperJson<T>(url: string, label: string): Promise<T> {
  try {
    return await fetchAllowedJson<T>(url, PAPER_HOSTS, label, 20_000);
  } catch (error) {
    throw httpError(
      502,
      `Could not load ${label} from PaperMC: ${(error as Error).message}`,
      'paper_api_unavailable',
    );
  }
}

async function hasStableBuild(versionId: string): Promise<boolean> {
  try {
    const builds = await fetchAllowedJson<PaperBuild[]>(
      `${PAPER_API}/versions/${encodeURIComponent(versionId)}/builds?channel=STABLE`,
      PAPER_HOSTS,
      'PaperMC',
      20_000,
    );
    return Array.isArray(builds) && builds.some((build) => build.channel === 'STABLE');
  } catch {
    return false;
  }
}

/** Compare dotted Minecraft versions such as 26.3 and 1.21.11. */
export function comparePaperVersions(a: string, b: string): number {
  const left = a.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Paper releases, newest first. Newer versions without a stable build are
 * hidden so the default choice can always be installed.
 */
export async function listPaperVersions(): Promise<{
  latest: string | null;
  versions: MinecraftVersion[];
}> {
  const cached = await readCache();
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return { latest: cached.latest, versions: cached.versions };
  }

  try {
    const data = await fetchPaperJson<PaperVersionList>(
      `${PAPER_API}/versions`,
      'the Paper version list',
    );
    const releases = (data.versions ?? [])
      .map((entry) => entry.version?.id)
      .filter((id): id is string => typeof id === 'string' && isReleaseId(id));
    if (releases.length === 0) {
      throw new Error('Paper returned an empty version list.');
    }

    let stableIndex = -1;
    for (let index = 0; index < Math.min(releases.length, 6); index += 1) {
      const candidate = releases[index];
      if (candidate && (await hasStableBuild(candidate))) {
        stableIndex = index;
        break;
      }
    }
    if (stableIndex < 0) {
      throw new Error('Paper returned no stable build for its latest release versions.');
    }

    const versions = releases
      .slice(stableIndex, stableIndex + MAX_VERSIONS)
      .map((id) => ({ id, type: 'release', releaseTime: null }));
    const latest = versions[0]?.id ?? null;
    if (!latest) throw new Error('Paper returned no usable versions.');

    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    const payload: CachedPaperVersions = { fetchedAt: Date.now(), latest, versions };
    await fsp.writeFile(cacheFile, JSON.stringify(payload), 'utf8');
    return { latest, versions };
  } catch (error) {
    if (cached) return { latest: cached.latest, versions: cached.versions };
    if (error instanceof Error && 'status' in error) throw error;
    throw httpError(
      502,
      `Could not load Paper versions: ${(error as Error).message}`,
      'paper_versions_unavailable',
    );
  }
}

/** Download the latest stable Paper build and verify its SHA-256. */
export async function downloadPaperServer(
  versionId: string,
  destDir: string,
): Promise<{ version: string; size: number; sha256: string; build: number }> {
  if (!isReleaseId(versionId)) {
    throw httpError(400, 'Invalid Paper version.', 'invalid_version');
  }
  const builds = await fetchPaperJson<PaperBuild[]>(
    `${PAPER_API}/versions/${encodeURIComponent(versionId)}/builds?channel=STABLE`,
    `Paper ${versionId}`,
  );
  const build = Array.isArray(builds)
    ? builds.find((entry) => entry.channel === 'STABLE')
    : undefined;
  const file = build?.downloads?.['server:default'];
  if (!build || !file?.url || !file.checksums?.sha256) {
    throw httpError(
      400,
      `Paper ${versionId} has no stable build yet. Choose another Paper version.`,
      'paper_build_unavailable',
    );
  }
  const expectedSize = Number(file.size ?? 0);
  if (expectedSize > MAX_JAR_BYTES) {
    throw httpError(502, 'The Paper server jar is larger than the download limit.', 'paper_jar_too_large');
  }

  let downloaded: { size: number; sha256: string };
  try {
    downloaded = await downloadVerifiedFile({
      url: file.url,
      allowedHosts: PAPER_HOSTS,
      label: `Paper ${versionId}`,
      dest: path.join(destDir, 'server.jar'),
      maxBytes: MAX_JAR_BYTES,
      sha256: file.checksums.sha256,
      expectedSize: expectedSize > 0 ? expectedSize : undefined,
    });
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error;
    throw httpError(
      502,
      `Could not download Paper ${versionId}: ${(error as Error).message}`,
      'paper_download_failed',
    );
  }

  return {
    version: versionId,
    size: downloaded.size,
    sha256: downloaded.sha256,
    build: Number(build.id ?? 0),
  };
}
