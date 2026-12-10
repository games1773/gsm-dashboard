import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { httpError } from '../util.ts';
import { downloadVerifiedFile, fetchAllowedJson } from './download.ts';
import { comparePaperVersions } from './paper.ts';

const PAPER_HOSTS = /(^|\.)papermc\.io$/i;
const GEYSER_HOSTS = /(^|\.)geysermc\.org$/i;
const MAX_PLUGIN_BYTES = 100 * 1024 * 1024;
/** Geyser supports this Paper version without ViaVersion. Older versions need it. */
const GEYSER_NATIVE_MIN = '26.3';
/** Geyser-Spigot 2.x needs this Paper version or newer. */
export const GEYSER_MIN_PAPER = '1.20.5';

export type PaperPluginId = 'geyser' | 'floodgate' | 'viaVersion' | 'viaBackwards';

export interface InstalledPaperPlugin {
  id: PaperPluginId;
  label: string;
  version: string;
  file: string;
  size: number;
}

interface HangarFileInfo {
  name?: string;
  sizeBytes?: number;
  sha256Hash?: string;
}

interface HangarDownload {
  fileInfo?: HangarFileInfo;
  downloadUrl?: string;
}

interface HangarVersion {
  name?: string;
  channel?: { name?: string };
  downloads?: { PAPER?: HangarDownload };
  platformDependencies?: { PAPER?: string[] };
}

interface HangarList {
  result?: HangarVersion[];
}

interface GeyserBuild {
  version?: string;
  build?: number;
  downloads?: Record<string, { name?: string; sha256?: string }>;
}

export interface ResolvedPaperPlugin {
  id: PaperPluginId;
  label: string;
  version: string;
  fileName: string;
  url: string;
  sha256: string;
  size?: number;
  platformDependencies?: string[];
}

function safeFileName(raw: string | undefined, fallback: string): string {
  const base = path.basename(raw ?? '');
  return /^[A-Za-z0-9._-]+\.jar$/i.test(base) ? base : fallback;
}

async function latestHangar(project: 'ViaVersion' | 'ViaBackwards'): Promise<ResolvedPaperPlugin> {
  const label = project;
  const url =
    `https://hangar.papermc.io/api/v1/projects/ViaVersion/${project}/versions` +
    '?limit=10&offset=0&channel=Release&platform=PAPER';
  let data: HangarList;
  try {
    data = await fetchAllowedJson<HangarList>(url, PAPER_HOSTS, 'Hangar', 20_000);
  } catch (error) {
    throw httpError(
      502,
      `Could not load ${label}: ${(error as Error).message}`,
      'plugin_api_unavailable',
    );
  }

  const release = (data.result ?? []).find(
    (entry) =>
      entry.channel?.name === 'Release' &&
      entry.downloads?.PAPER?.downloadUrl &&
      entry.downloads.PAPER.fileInfo?.sha256Hash,
  );
  if (!release) {
    throw httpError(502, `No ${label} release for Paper is available.`, 'plugin_unavailable');
  }
  const download = release.downloads!.PAPER!;
  const info = download.fileInfo!;
  return {
    id: project === 'ViaVersion' ? 'viaVersion' : 'viaBackwards',
    label,
    version: release.name ?? 'latest',
    fileName: safeFileName(info.name, `${project}.jar`),
    url: download.downloadUrl!,
    sha256: info.sha256Hash!,
    size: Number(info.sizeBytes ?? 0) || undefined,
    platformDependencies: release.platformDependencies?.PAPER,
  };
}

async function latestGeyserProject(
  project: 'geyser' | 'floodgate',
  label: string,
  fallbackFile: string,
): Promise<ResolvedPaperPlugin> {
  let data: GeyserBuild;
  try {
    data = await fetchAllowedJson<GeyserBuild>(
      `https://download.geysermc.org/v2/projects/${project}/versions/latest/builds/latest`,
      GEYSER_HOSTS,
      label,
      20_000,
    );
  } catch (error) {
    throw httpError(
      502,
      `Could not load ${label}: ${(error as Error).message}`,
      'plugin_api_unavailable',
    );
  }
  const file = data.downloads?.spigot;
  if (!file?.sha256 || !data.version || data.build === undefined) {
    throw httpError(502, `${label} returned an incomplete build.`, 'plugin_unavailable');
  }
  return {
    id: project,
    label,
    version: data.version,
    fileName: safeFileName(file.name, fallbackFile),
    url:
      `https://download.geysermc.org/v2/projects/${project}/versions/${encodeURIComponent(data.version)}` +
      `/builds/${data.build}/downloads/spigot`,
    sha256: file.sha256,
  };
}

/** Geyser on Paper needs Floodgate on the same server for Java-free Bedrock logins. */
async function latestGeyserPair(): Promise<ResolvedPaperPlugin[]> {
  return Promise.all([
    latestGeyserProject('geyser', 'Geyser', 'Geyser-Spigot.jar'),
    latestGeyserProject('floodgate', 'Floodgate', 'floodgate-spigot.jar'),
  ]);
}

function assertSupports(plugin: ResolvedPaperPlugin, paperVersion: string): void {
  const supported = plugin.platformDependencies;
  if (supported && supported.length > 0 && !supported.includes(paperVersion)) {
    throw httpError(
      400,
      `${plugin.label} ${plugin.version} does not support Paper ${paperVersion} yet. ` +
        `Choose another Paper version or remove ${plugin.label}.`,
      'plugin_version_unsupported',
    );
  }
}

/** True when Geyser needs ViaVersion on this Paper version. */
export function geyserNeedsVia(paperVersion: string): boolean {
  return comparePaperVersions(paperVersion, GEYSER_NATIVE_MIN) < 0;
}

/** Resolve download names, URLs and compatibility before any large download. */
export async function resolvePaperPlugins(options: {
  paperVersion: string;
  geyser: boolean;
  viaVersion: boolean;
  viaBackwards: boolean;
}): Promise<ResolvedPaperPlugin[]> {
  const selected: ResolvedPaperPlugin[] = [];
  if (options.geyser) selected.push(...(await latestGeyserPair()));
  if (options.viaVersion) {
    const plugin = await latestHangar('ViaVersion');
    assertSupports(plugin, options.paperVersion);
    selected.push(plugin);
  }
  if (options.viaBackwards) {
    const plugin = await latestHangar('ViaBackwards');
    assertSupports(plugin, options.paperVersion);
    selected.push(plugin);
  }
  return selected;
}

/** Download an already resolved plugin plan into <server>/plugins. */
export async function installPaperPlugins(
  destDir: string,
  selected: ResolvedPaperPlugin[],
): Promise<InstalledPaperPlugin[]> {
  if (selected.length === 0) return [];

  const pluginsDir = path.join(destDir, 'plugins');
  await fsp.mkdir(pluginsDir, { recursive: true });
  const installed: InstalledPaperPlugin[] = [];
  for (const plugin of selected) {
    try {
      const downloaded = await downloadVerifiedFile({
        url: plugin.url,
        allowedHosts:
          plugin.id === 'geyser' || plugin.id === 'floodgate' ? GEYSER_HOSTS : PAPER_HOSTS,
        label: plugin.label,
        dest: path.join(pluginsDir, plugin.fileName),
        maxBytes: MAX_PLUGIN_BYTES,
        sha256: plugin.sha256,
        expectedSize: plugin.size,
      });
      installed.push({
        id: plugin.id,
        label: plugin.label,
        version: plugin.version,
        file: plugin.fileName,
        size: downloaded.size,
      });
    } catch (error) {
      if (error instanceof Error && 'status' in error) throw error;
      throw httpError(
        502,
        `Could not download ${plugin.label}: ${(error as Error).message}`,
        'plugin_download_failed',
      );
    }
  }
  return installed;
}

const GEYSER_CONFIG_DIR = path.join('plugins', 'Geyser-Spigot');

function assertBedrockPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw httpError(400, 'Bedrock port must be between 1 and 65535', 'invalid_input');
  }
}

/** Geyser 2.x does not run on Paper older than 1.20.5. */
export function assertGeyserPaperVersion(paperVersion: string): void {
  if (comparePaperVersions(paperVersion, GEYSER_MIN_PAPER) < 0) {
    throw httpError(
      400,
      `Geyser needs Paper ${GEYSER_MIN_PAPER} or newer. Choose a newer Paper version or turn off Geyser.`,
      'geyser_version_unsupported',
    );
  }
}

/**
 * Write a small Geyser config before the first start. Geyser fills the other
 * defaults. Floodgate on the same server generates the key and Geyser picks it up.
 */
export async function configureGeyser(destDir: string, bedrockPort: number): Promise<void> {
  assertBedrockPort(bedrockPort);
  const configDir = path.join(destDir, GEYSER_CONFIG_DIR);
  await fsp.mkdir(configDir, { recursive: true });
  const config = [
    '# Generated by the GSM dashboard for Geyser + Floodgate.',
    '# Change the Bedrock port if another program uses it, then restart the server.',
    'bedrock:',
    '  address: 0.0.0.0',
    `  port: ${bedrockPort}`,
    '  clone-remote-port: false',
    'remote:',
    '  address: auto',
    '  auth-type: floodgate',
    'config-version: 4',
    '',
  ].join('\n');
  await fsp.writeFile(path.join(configDir, 'config.yml'), config, 'utf8');
}

interface BedrockBlock {
  headerIndex: number;
  portIndex: number;
  port: number | null;
}

/** Find the bedrock block. Comments and blank lines inside it are allowed. */
function findBedrockBlock(text: string): BedrockBlock | null {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^bedrock:\s*(?:#.*)?$/.test(lines[index] ?? '')) continue;
    for (let inner = index + 1; inner < lines.length; inner += 1) {
      const line = lines[inner] ?? '';
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (!/^\s/.test(line)) break;
      const match = /^\s+port:\s*("?)(\d+)\1\s*(?:#.*)?$/.exec(line);
      if (match) {
        const port = Number(match[2]);
        return {
          headerIndex: index,
          portIndex: inner,
          port: port >= 1 && port <= 65535 ? port : null,
        };
      }
    }
    return { headerIndex: index, portIndex: -1, port: null };
  }
  return null;
}

/** Geyser uses 19132 when the bedrock block has no port. */
function bedrockPortFromText(text: string): number | null {
  const block = findBedrockBlock(text);
  return block ? (block.port ?? 19132) : null;
}

/** Read the Bedrock port from a server's Geyser config, if it has one. */
export async function readGeyserBedrockPort(destDir: string): Promise<number | null> {
  try {
    const text = await fsp.readFile(path.join(destDir, GEYSER_CONFIG_DIR, 'config.yml'), 'utf8');
    return bedrockPortFromText(text);
  } catch {
    return null;
  }
}

/** Synchronous read for the server presenter. */
export function readGeyserBedrockPortSync(destDir: string): number | null {
  try {
    const text = fs.readFileSync(path.join(destDir, GEYSER_CONFIG_DIR, 'config.yml'), 'utf8');
    return bedrockPortFromText(text);
  } catch {
    return null;
  }
}

/** Update an existing Geyser config, used by clones so they get their own port. */
export async function setGeyserBedrockPort(destDir: string, bedrockPort: number): Promise<boolean> {
  assertBedrockPort(bedrockPort);
  const file = path.join(destDir, GEYSER_CONFIG_DIR, 'config.yml');
  let text: string;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const lines = text.split(/\r?\n/);
  const block = findBedrockBlock(text);
  if (block && block.portIndex >= 0) {
    lines[block.portIndex] = (lines[block.portIndex] ?? '').replace(
      /(port:\s*"?)\d+/,
      `$1${bedrockPort}`,
    );
  } else if (block) {
    lines.splice(block.headerIndex + 1, 0, `  port: ${bedrockPort}`);
  } else {
    lines.unshift('bedrock:', `  port: ${bedrockPort}`);
  }
  await fsp.writeFile(file, lines.join('\n'), 'utf8');
  return true;
}

/** Pick a Bedrock port that no other Geyser server on this dashboard uses. */
export function nextBedrockPort(used: Set<number>): number {
  for (let port = 19132; port <= 65535; port += 1) {
    if (!used.has(port)) return port;
  }
  for (let port = 1024; port < 19132; port += 1) {
    if (!used.has(port)) return port;
  }
  throw httpError(409, 'No free Bedrock port is available.', 'bedrock_port_conflict');
}
