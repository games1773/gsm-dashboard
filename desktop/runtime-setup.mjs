// Detects, downloads and applies private copies of Java and Node.js for the
// desktop app. The runtimes live beside the app data, not in the system, so no
// administrator rights are needed and a failed setup can be removed safely.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const JAVA_MIN_MAJOR = 21;
export const NODE_MIN_MAJOR = 24;

const WINDOWS = process.platform === 'win32';
const JAVA_NAME = WINDOWS ? 'java.exe' : 'java';
const NODE_NAME = WINDOWS ? 'node.exe' : 'node';
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 5 * 60 * 1000;

function execFileAsync(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

export function formatMb(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Parse the major version from `java -version` output. */
export function parseJavaMajor(text) {
  const match = /version\s+"(\d+)(?:\.(\d+))?/i.exec(String(text));
  if (!match) return null;
  const first = Number(match[1]);
  if (!Number.isFinite(first)) return null;
  if (first === 1) {
    const second = Number(match[2]);
    return Number.isFinite(second) ? second : null;
  }
  return first;
}

/** Parse the major version from `node --version` output. */
export function parseNodeMajor(text) {
  const match = /v?(\d+)\.\d+\.\d+/.exec(String(text));
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

/** Find runtime copies already stored below `root`. */
export function findRuntimes(root) {
  const javaHome = path.join(root, 'java');
  const nodeDir = path.join(root, 'node');
  return {
    root,
    javaHome: existsSync(path.join(javaHome, 'bin', JAVA_NAME)) ? javaHome : null,
    nodeDir: existsSync(path.join(nodeDir, NODE_NAME)) ? nodeDir : null,
  };
}

/**
 * Put the private runtimes first on PATH and point JAVA_HOME at the private
 * Java. Game and script processes inherit this environment when they spawn.
 */
export function applyRuntimes(root, env = process.env) {
  const found = findRuntimes(root);
  const prefix = [];
  if (found.javaHome) {
    env.JAVA_HOME = found.javaHome;
    prefix.push(path.join(found.javaHome, 'bin'));
  }
  if (found.nodeDir) prefix.push(found.nodeDir);
  if (prefix.length === 0) return found;
  const current = env.PATH ?? env.Path ?? '';
  const seen = new Set(prefix);
  const rest = current
    .split(path.delimiter)
    .filter((entry) => entry && !seen.has(entry));
  const next = [...prefix, ...rest].join(path.delimiter);
  env.PATH = next;
  if (WINDOWS && Object.prototype.hasOwnProperty.call(env, 'Path')) env.Path = next;
  return found;
}

async function probeJava(javaHome) {
  const candidates = [];
  if (javaHome) candidates.push(path.join(javaHome, 'bin', JAVA_NAME));
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', JAVA_NAME));
  candidates.push(JAVA_NAME);
  let lastError = null;
  for (const candidate of candidates) {
    if (candidate !== JAVA_NAME && !existsSync(candidate)) continue;
    try {
      const { stdout, stderr } = await execFileAsync(candidate, ['-version'], 12_000);
      const text = `${stdout}\n${stderr}`.trim();
      const versionMatch = /version\s+"([^"]+)"/i.exec(text);
      const major = parseJavaMajor(text);
      const version = versionMatch?.[1] ?? (major !== null ? String(major) : null);
      if (major === null) {
        return { ok: false, major: null, version, path: candidate, message: 'the version could not be read' };
      }
      return {
        ok: major >= JAVA_MIN_MAJOR,
        major,
        version,
        path: candidate,
        message:
          major >= JAVA_MIN_MAJOR
            ? `version ${version}`
            : `version ${version} is too old (need ${JAVA_MIN_MAJOR} or newer)`,
      };
    } catch (error) {
      lastError = error;
    }
  }
  return {
    ok: false,
    major: null,
    version: null,
    path: candidates[candidates.length - 1] ?? JAVA_NAME,
    message: 'not found',
    error: lastError instanceof Error ? lastError.message : String(lastError ?? 'not found'),
  };
}

async function probeNode(nodeDir) {
  const candidates = [];
  if (nodeDir) candidates.push(path.join(nodeDir, NODE_NAME));
  candidates.push(NODE_NAME);
  let lastError = null;
  for (const candidate of candidates) {
    if (candidate !== NODE_NAME && !existsSync(candidate)) continue;
    try {
      const { stdout, stderr } = await execFileAsync(candidate, ['--version'], 12_000);
      const text = `${stdout}\n${stderr}`.trim();
      const version = /v?\d+\.\d+\.\d+/.exec(text)?.[0]?.replace(/^v/, '') ?? null;
      const major = parseNodeMajor(text);
      if (major === null) {
        return { ok: false, major: null, version, path: candidate, message: 'the version could not be read' };
      }
      return {
        ok: major >= NODE_MIN_MAJOR,
        major,
        version,
        path: candidate,
        message:
          major >= NODE_MIN_MAJOR
            ? `version ${version}`
            : `version ${version} is too old (need ${NODE_MIN_MAJOR} or newer)`,
      };
    } catch (error) {
      lastError = error;
    }
  }
  return {
    ok: false,
    major: null,
    version: null,
    path: candidates[candidates.length - 1] ?? NODE_NAME,
    message: 'not found',
    error: lastError instanceof Error ? lastError.message : String(lastError ?? 'not found'),
  };
}

/** Read the versions of Java and Node.js the app would use right now. */
export async function detectTools(root) {
  const found = findRuntimes(root);
  const [java, node] = await Promise.all([probeJava(found.javaHome), probeNode(found.nodeDir)]);
  return { ...found, java, node };
}

async function getJson(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`The download service returned HTTP ${response.status}.`);
  return response.json();
}

async function findJavaPackage(fetchImpl, major) {
  const url =
    `https://api.adoptium.net/v3/assets/latest/${major}/hotspot` +
    '?architecture=x64&image_type=jre&os=windows&vendor=eclipse';
  const data = await getJson(url, fetchImpl);
  const list = Array.isArray(data) ? data : [];
  for (const item of list) {
    const pkg = item?.binary?.package;
    const checksum = typeof pkg?.checksum === 'string' ? pkg.checksum.toLowerCase() : '';
    if (pkg && typeof pkg.link === 'string' && pkg.link.length > 0 && /^[a-f0-9]{64}$/.test(checksum)) {
      return {
        url: pkg.link,
        checksum,
        name: typeof pkg.name === 'string' ? pkg.name : 'Java',
      };
    }
  }
  throw new Error(`No Java ${major} download was found.`);
}

async function fetchJavaPackage(fetchImpl, preferredMajor) {
  const majors = [preferredMajor, 21].filter((value, index, list) => list.indexOf(value) === index);
  let lastError = null;
  for (const major of majors) {
    try {
      return await findJavaPackage(fetchImpl, major);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error('No Java download was found.');
}

async function findNodePackage(fetchImpl) {
  const series = [24, 26];
  for (const major of series) {
    const base = `https://nodejs.org/dist/latest-v${major}.x`;
    try {
      const response = await fetchImpl(`${base}/SHASUMS256.txt`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) continue;
      const text = await response.text();
      const match = /^([a-f0-9]{64})\s+(node-v[0-9.]+-win-x64\.zip)\s*$/im.exec(text);
      if (match?.[1] && match[2]) {
        return { url: `${base}/${match[2]}`, checksum: match[1], name: match[2] };
      }
    } catch {
      // Try the next series.
    }
  }
  throw new Error('No Node.js download was found.');
}

async function downloadFile(url, target, checksum, fetchImpl, onProgress) {
  if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/i.test(checksum)) {
    throw new Error('The download has no checksum, so it was stopped.');
  }
  const response = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new Error(`The download failed (HTTP ${response.status}).`);
  }
  const headerLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  const total = Number.isFinite(headerLength) && headerLength > 0 ? headerLength : 0;
  const hash = createHash('sha256');
  let received = 0;
  let lastReport = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      received += chunk.length;
      const now = Date.now();
      if (now - lastReport > 250) {
        lastReport = now;
        onProgress(received, total);
      }
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(target));
  onProgress(received, total || received);
  const actual = hash.digest('hex');
  if (actual.toLowerCase() !== checksum.toLowerCase()) {
    await fs.rm(target, { force: true });
    throw new Error('The download was damaged. Check the connection and try again.');
  }
  return received;
}

function systemTool(...parts) {
  const base = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const full = path.join(base, 'System32', ...parts);
  return existsSync(full) ? full : null;
}

async function extractZip(archive, destination) {
  await fs.mkdir(destination, { recursive: true });
  if (WINDOWS) {
    const quote = (value) => value.replace(/'/g, "''");
    const script =
      `Expand-Archive -LiteralPath '${quote(archive)}' ` +
      `-DestinationPath '${quote(destination)}' -Force`;
    const powershell = systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
    let lastError = null;
    if (powershell) {
      try {
        await execFileAsync(
          powershell,
          ['-NoProfile', '-NonInteractive', '-Command', script],
          EXTRACT_TIMEOUT_MS,
        );
        return;
      } catch (error) {
        lastError = error;
      }
    }
    // Windows 10 and newer include bsdtar, which also reads zip files.
    const tar = systemTool('tar.exe');
    if (tar) {
      await execFileAsync(tar, ['-xf', archive, '-C', destination], EXTRACT_TIMEOUT_MS);
      return;
    }
    throw lastError ?? new Error('Windows could not unpack the download.');
  }
  await execFileAsync('tar', ['-xf', archive, '-C', destination], EXTRACT_TIMEOUT_MS);
}

async function flattenSingleFolder(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0]?.isDirectory()) return;
  const inner = path.join(dir, entries[0].name);
  for (const name of await fs.readdir(inner)) {
    await fs.rename(path.join(inner, name), path.join(dir, name));
  }
  await fs.rm(inner, { recursive: true, force: true });
}

async function installArchive({ root, label, url, checksum, target, verify, fetchImpl, log, onProgress }) {
  const staging = await fs.mkdtemp(path.join(root, `.setup-${label.toLowerCase()}-`));
  try {
    const archive = path.join(staging, 'download.zip');
    const unpacked = path.join(staging, 'unpacked');
    log(`Downloading ${label}...`);
    onProgress({ stage: 'download', label, received: 0, total: 0 });
    const size = await downloadFile(url, archive, checksum, fetchImpl, (received, total) =>
      onProgress({ stage: 'download', label, received, total }),
    );
    log(`Downloaded ${label} (${formatMb(size)}).`);
    onProgress({ stage: 'extract', label, received: size, total: size });
    await extractZip(archive, unpacked);
    await flattenSingleFolder(unpacked);
    if (!verify(unpacked)) {
      throw new Error(`The ${label} archive did not contain the expected program.`);
    }
    await fs.rm(target, { recursive: true, force: true });
    await fs.rename(unpacked, target);
    onProgress({ stage: 'done', label, received: size, total: size });
    log(`${label} is ready.`);
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Download and install private Java and Node.js copies below `root`.
 * Both are attempted even when one fails; the caller gets a combined error.
 */
export async function installRuntimes({
  root,
  needJava = true,
  needNode = true,
  javaMajor = 25,
  fetchImpl = fetch,
  log = () => {},
  onProgress = () => {},
} = {}) {
  await fs.mkdir(root, { recursive: true });
  const errors = [];
  if (needJava) {
    try {
      const pkg = await fetchJavaPackage(fetchImpl, javaMajor);
      await installArchive({
        root,
        label: 'Java',
        url: pkg.url,
        checksum: pkg.checksum,
        target: path.join(root, 'java'),
        verify: (dir) => existsSync(path.join(dir, 'bin', JAVA_NAME)),
        fetchImpl,
        log,
        onProgress,
      });
    } catch (error) {
      errors.push(`Java: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (needNode) {
    try {
      const pkg = await findNodePackage(fetchImpl);
      await installArchive({
        root,
        label: 'Node.js',
        url: pkg.url,
        checksum: pkg.checksum,
        target: path.join(root, 'node'),
        verify: (dir) => existsSync(path.join(dir, NODE_NAME)),
        fetchImpl,
        log,
        onProgress,
      });
    } catch (error) {
      errors.push(`Node.js: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(errors.join('\n'));
}
