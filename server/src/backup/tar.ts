import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const HEADER_SIZE = 512;
const MAX_ENTRIES = 50_000;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;

interface ArchiveEntry {
  rel: string;
  abs: string;
  type: 'file' | 'directory';
  size: number;
  mode: number;
  mtimeMs: number;
}

function writeString(buffer: Buffer, value: string, offset: number, length: number): void {
  const encoded = Buffer.from(value, 'utf8');
  encoded.copy(buffer, offset, 0, Math.min(encoded.length, length));
}

function writeOctal(buffer: Buffer, value: number, offset: number, length: number): void {
  const text = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  const trimmed = text.length > length - 1 ? text.slice(-(length - 1)) : text;
  buffer.write(trimmed, offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function splitTarName(name: string): { name: string; prefix: string } {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  const parts = name.split('/');
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const suffix = parts.slice(index).join('/');
    const prefix = parts.slice(0, index).join('/');
    if (Buffer.byteLength(suffix) <= 100 && Buffer.byteLength(prefix) <= 155) {
      return { name: suffix, prefix };
    }
  }
  throw new Error(`Path is too long for a tar archive: ${name}`);
}

function makeHeader(
  entryName: string,
  size: number,
  mode: number,
  mtimeMs: number,
  type: 'file' | 'directory',
): Buffer {
  const { name, prefix } = splitTarName(entryName);
  const header = Buffer.alloc(HEADER_SIZE, 0);
  writeString(header, name, 0, 100);
  writeOctal(header, mode & 0o7777, 100, 8);
  writeOctal(header, 0, 108, 8);
  writeOctal(header, 0, 116, 8);
  writeOctal(header, size, 124, 12);
  writeOctal(header, Math.floor(mtimeMs / 1000), 136, 12);
  header.write('        ', 148, 8, 'ascii');
  header.write(type === 'directory' ? '5' : '0', 156, 1, 'ascii');
  header.write('ustar\u000000', 257, 8, 'ascii');
  if (prefix) writeString(header, prefix, 345, 155);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\u0000 `, 148, 8, 'ascii');
  return header;
}

async function collectEntries(
  root: string,
  exclude: Set<string>,
  onWarning: (message: string) => void,
): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];

  const walk = async (relDir: string): Promise<void> => {
    const absDir = path.join(root, relDir);
    let dirents: fs.Dirent[];
    try {
      dirents = await fsp.readdir(absDir, { withFileTypes: true });
    } catch (error) {
      onWarning(`Could not read ${relDir || '.'}: ${(error as Error).message}`);
      return;
    }
    dirents.sort((left, right) => left.name.localeCompare(right.name));
    for (const dirent of dirents) {
      if (exclude.has(dirent.name)) continue;
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const abs = path.join(root, rel);
      if (dirent.isSymbolicLink()) {
        onWarning(`Skipped symlink ${rel}`);
        continue;
      }
      try {
        if (dirent.isDirectory()) {
          const stat = await fsp.stat(abs);
          entries.push({
            rel,
            abs,
            type: 'directory',
            size: 0,
            mode: stat.mode & 0o777,
            mtimeMs: stat.mtimeMs,
          });
          await walk(rel);
        } else if (dirent.isFile()) {
          const stat = await fsp.stat(abs);
          entries.push({
            rel,
            abs,
            type: 'file',
            size: stat.size,
            mode: stat.mode & 0o777,
            mtimeMs: stat.mtimeMs,
          });
        }
      } catch (error) {
        onWarning(`Skipped ${rel}: ${(error as Error).message}`);
      }
    }
  };

  await walk('');
  return entries;
}

export async function createTarGz(
  sourceDir: string,
  targetFile: string,
  options: { exclude?: string[]; onWarning?: (message: string) => void } = {},
): Promise<{ files: number; directories: number; bytes: number }> {
  const root = path.resolve(sourceDir);
  const stat = await fsp.stat(root);
  if (!stat.isDirectory()) throw new Error('Backup source is not a directory');
  const exclude = new Set(['logs', '.gsm-tmp', ...(options.exclude ?? [])]);
  const warnings: string[] = [];
  const onWarning = (message: string) => {
    warnings.push(message);
    options.onWarning?.(message);
  };
  const entries = await collectEntries(root, exclude, onWarning);

  let files = 0;
  let directories = 0;
  let bytes = 0;

  const generator = async function* generate(): AsyncGenerator<Buffer> {
    for (const entry of entries) {
      const archiveName = entry.type === 'directory' ? `${entry.rel}/` : entry.rel;
      yield makeHeader(archiveName, entry.size, entry.mode, entry.mtimeMs, entry.type);
      if (entry.type === 'directory') {
        directories += 1;
        continue;
      }
      files += 1;
      bytes += entry.size;
      let remaining = entry.size;
      if (remaining > 0) {
        const stream = fs.createReadStream(entry.abs);
        for await (const chunk of stream) {
          const buffer = chunk as Buffer;
          if (remaining <= 0) break;
          const slice = buffer.length > remaining ? buffer.subarray(0, remaining) : buffer;
          remaining -= slice.length;
          yield slice;
        }
      }
      if (remaining > 0) {
        // File shrank while it was read; pad so the archive stays valid.
        yield Buffer.alloc(remaining, 0);
      }
      const padding = (HEADER_SIZE - (entry.size % HEADER_SIZE)) % HEADER_SIZE;
      if (padding > 0) yield Buffer.alloc(padding, 0);
    }
    yield Buffer.alloc(HEADER_SIZE * 2, 0);
  };

  await fsp.mkdir(path.dirname(targetFile), { recursive: true });
  try {
    await pipeline(
      Readable.from(generator()),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(targetFile),
    );
  } catch (error) {
    await fsp.rm(targetFile, { force: true }).catch(() => {});
    throw error;
  }

  if (warnings.length > 0) {
    options.onWarning?.(`Archive completed with ${warnings.length} warning(s).`);
  }
  return { files, directories, bytes };
}

function readString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8');
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

function normalizeEntryName(rawName: string): { name: string; isDirectory: boolean } {
  const raw = rawName.replace(/\\/g, '/');
  if (!raw || raw.includes('\u0000')) throw new Error('Archive contains an invalid file name');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Archive contains an absolute path: ${raw}`);
  }
  const isDirectory = raw.endsWith('/');
  const segments = raw.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) throw new Error('Archive contains an empty path');
  if (segments.some((segment) => segment === '..')) {
    throw new Error(`Archive contains a path traversal entry: ${raw}`);
  }
  if (raw.length > 1024) throw new Error('Archive contains an overlong path');
  return { name: segments.join('/'), isDirectory };
}

function openFileStream(filePath: string): fs.WriteStream {
  return fs.createWriteStream(filePath, { flags: 'w', mode: 0o644 });
}

function writeChunk(stream: fs.WriteStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      reject(error);
    };
    stream.once('error', onError);
    stream.write(chunk, () => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      resolve();
    });
  });
}

function closeStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      reject(error);
    };
    stream.once('error', onError);
    stream.end(() => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      resolve();
    });
  });
}

export interface ExtractResult {
  files: number;
  directories: number;
  bytes: number;
  warnings: string[];
}

/** Stream-extracts a .tar.gz into destDir. Rejects traversal and links. */
export async function extractTarGz(archiveFile: string, destDir: string): Promise<ExtractResult> {
  const root = path.resolve(destDir);
  await fsp.mkdir(root, { recursive: true });
  const source = fs.createReadStream(archiveFile).pipe(zlib.createGunzip());
  let buffer: Buffer = Buffer.alloc(0);
  let fileStream: fs.WriteStream | null = null;
  let remaining = 0;
  let padding = 0;
  let archiveEnded = false;
  let files = 0;
  let directories = 0;
  let bytes = 0;
  let entryCount = 0;
  const warnings: string[] = [];

  const finishFile = async () => {
    if (!fileStream) return;
    await closeStream(fileStream);
    fileStream = null;
  };

  const handleEntry = async (header: Buffer): Promise<void> => {
    const expectedChecksum = Number.parseInt(readString(header, 148, 8).trim(), 8);
    const checksumBuffer = Buffer.from(header);
    checksumBuffer.fill(0x20, 148, 156);
    let actualChecksum = 0;
    for (const byte of checksumBuffer) actualChecksum += byte;
    if (!Number.isFinite(expectedChecksum) || expectedChecksum !== actualChecksum) {
      throw new Error('Archive header checksum mismatch; the backup is corrupt.');
    }

    const size = Number.parseInt(readString(header, 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0 || size > 4 * 1024 * 1024 * 1024) {
      throw new Error('Archive contains a file with an invalid size');
    }
    entryCount += 1;
    if (entryCount > MAX_ENTRIES) throw new Error('Archive has too many entries');
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const prefix = readString(header, 345, 155);
    const nameField = readString(header, 0, 100);
    const combined = prefix ? `${prefix}/${nameField}` : nameField;

    if (typeflag === '5') {
      const { name } = normalizeEntryName(combined.endsWith('/') ? combined : `${combined}/`);
      await fsp.mkdir(path.join(root, name), { recursive: true, mode: 0o755 });
      directories += 1;
      padding = 0;
      return;
    }

    if (typeflag === '0' || typeflag === '\u0000' || typeflag === '7') {
      const { name } = normalizeEntryName(combined);
      const target = path.join(root, name);
      const relative = path.relative(root, target);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Archive entry escapes the restore folder: ${combined}`);
      }
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
      if (size === 0) {
        await fsp.writeFile(target, Buffer.alloc(0), { mode: 0o644 });
      } else {
        fileStream = openFileStream(target);
      }
      files += 1;
      remaining = size;
      padding = (HEADER_SIZE - (size % HEADER_SIZE)) % HEADER_SIZE;
      return;
    }

    warnings.push(`Skipped unsupported entry type "${typeflag}" (${combined})`);
    remaining = size;
    padding = (HEADER_SIZE - (size % HEADER_SIZE)) % HEADER_SIZE;
  };

  try {
    for await (const chunk of source as AsyncIterable<Buffer>) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (true) {
        if (remaining > 0) {
          if (buffer.length === 0) break;
          const take = Math.min(remaining, buffer.length);
          const slice = buffer.subarray(0, take);
          buffer = buffer.subarray(take);
          remaining -= take;
          bytes += take;
          if (bytes > MAX_TOTAL_BYTES) throw new Error('Archive is larger than the restore limit');
          if (fileStream) await writeChunk(fileStream, slice);
          if (remaining === 0) await finishFile();
          continue;
        }
        if (padding > 0) {
          if (buffer.length === 0) break;
          const take = Math.min(padding, buffer.length);
          buffer = buffer.subarray(take);
          padding -= take;
          if (padding > 0) break;
          continue;
        }
        if (buffer.length < HEADER_SIZE) break;
        const header = buffer.subarray(0, HEADER_SIZE);
        buffer = buffer.subarray(HEADER_SIZE);
        if (isZeroBlock(header)) {
          archiveEnded = true;
          break;
        }
        await handleEntry(header);
      }
      if (archiveEnded) break;
    }
    if (remaining > 0 || fileStream) {
      throw new Error('Archive ended unexpectedly; the backup is truncated.');
    }
    await finishFile();
  } finally {
    if (fileStream) {
      try {
        await closeStream(fileStream);
      } catch {
        // Ignore cleanup errors after a failure.
      }
    }
    source.destroy();
  }

  return { files, directories, bytes, warnings };
}
