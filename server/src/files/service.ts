import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logActivity } from '../db.ts';
import { serverRoot } from '../paths.ts';
import { httpError } from '../util.ts';

const TEXT_EXTENSIONS = new Set([
  '.properties',
  '.json',
  '.json5',
  '.yml',
  '.yaml',
  '.toml',
  '.txt',
  '.cfg',
  '.conf',
  '.ini',
  '.xml',
  '.md',
  '.log',
  '.sh',
  '.bash',
  '.bat',
  '.cmd',
  '.ps1',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.java',
  '.env',
  '.html',
  '.css',
  '.csv',
  '.snbt',
  '.mcmeta',
  '.service',
  '.tpl',
  '.template',
  '.example',
]);

const MAX_TEXT_READ = 1024 * 1024;

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  modified: string;
  editable: boolean;
}

export interface FileListing {
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  if (!relative) return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function normalizeRelative(input: string): string {
  if (typeof input !== 'string') throw httpError(400, 'Path is required', 'invalid_path');
  if (input.length > 1024) throw httpError(400, 'Path is too long', 'invalid_path');
  if (input.includes('\u0000')) throw httpError(400, 'Path contains invalid characters', 'invalid_path');
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw httpError(400, 'Path must be relative to the server folder', 'invalid_path');
  }
  const segments = normalized.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.some((segment) => segment === '..')) {
    throw httpError(400, 'Path traversal is not allowed', 'invalid_path');
  }
  return segments.join('/');
}

function isEditableName(name: string): boolean {
  return TEXT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export class FileService {
  private async resolve(
    serverId: string,
    rawPath: string,
    options: { allowRoot?: boolean; allowMissing?: boolean } = {},
  ): Promise<{ root: string; rel: string; abs: string }> {
    const rel = normalizeRelative(rawPath);
    if (!rel && !options.allowRoot) {
      throw httpError(400, 'A file path is required', 'invalid_path');
    }
    const root = serverRoot(serverId);
    await fsp.mkdir(root, { recursive: true });
    const rootReal = await fsp.realpath(root);
    const abs = path.resolve(rootReal, rel);
    if (!isInside(rootReal, abs)) {
      throw httpError(400, 'Path escapes the server folder', 'invalid_path');
    }

    const assertReal = async (target: string): Promise<void> => {
      try {
        const real = await fsp.realpath(target);
        if (!isInside(rootReal, real)) {
          throw httpError(400, 'Path escapes the server folder', 'invalid_path');
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          if (!options.allowMissing) {
            throw httpError(404, 'File or folder not found', 'not_found');
          }
          return;
        }
        throw error;
      }
    };

    if (options.allowMissing) {
      // Check the nearest existing ancestor so a missing target cannot be used to
      // write through a symlinked directory.
      let probe = path.dirname(abs);
      for (let depth = 0; depth < 32; depth += 1) {
        try {
          await fsp.lstat(probe);
          break;
        } catch {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
      }
      await assertReal(probe);
    } else {
      await assertReal(abs);
    }
    return { root: rootReal, rel, abs };
  }

  async list(serverId: string, rawPath: string): Promise<FileListing> {
    const { abs, rel } = await this.resolve(serverId, rawPath, { allowRoot: true });
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) throw httpError(400, 'Path is not a folder', 'not_a_directory');
    const dirents = await fsp.readdir(abs, { withFileTypes: true });
    const entries: FileEntry[] = [];
    for (const dirent of dirents.slice(0, 5000)) {
      const entryPath = rel ? `${rel}/${dirent.name}` : dirent.name;
      const entryAbs = path.join(abs, dirent.name);
      let size = 0;
      let modified = new Date(0).toISOString();
      try {
        const entryStat = await fsp.lstat(entryAbs);
        size = entryStat.size;
        modified = entryStat.mtime.toISOString();
      } catch {
        // Ignore entries that disappear during the listing.
      }
      let type: FileEntry['type'] = 'other';
      if (dirent.isDirectory()) type = 'directory';
      else if (dirent.isFile()) type = 'file';
      else if (dirent.isSymbolicLink()) type = 'symlink';
      entries.push({
        name: dirent.name,
        path: entryPath,
        type,
        size,
        modified,
        editable: type === 'file' && (isEditableName(dirent.name) || size === 0),
      });
    }
    entries.sort((left, right) => {
      const leftDir = left.type === 'directory' ? 0 : 1;
      const rightDir = right.type === 'directory' ? 0 : 1;
      if (leftDir !== rightDir) return leftDir - rightDir;
      return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
    });
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : rel ? '' : null;
    return { path: rel, parent, entries };
  }

  async readText(serverId: string, rawPath: string): Promise<{ path: string; content: string; size: number }> {
    const { abs, rel } = await this.resolve(serverId, rawPath);
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) throw httpError(400, 'Path is not a file', 'not_a_file');
    if (stat.size > MAX_TEXT_READ) {
      throw httpError(413, 'File is too large to edit in the browser (limit 1 MB)', 'file_too_large');
    }
    const buffer = await fsp.readFile(abs);
    if (buffer.subarray(0, 8192).includes(0)) {
      throw httpError(415, 'This file looks binary and cannot be edited as text', 'binary_file');
    }
    return { path: rel, content: buffer.toString('utf8'), size: stat.size };
  }

  async writeText(serverId: string, rawPath: string, content: string): Promise<{ path: string; size: number }> {
    if (typeof content !== 'string') throw httpError(400, 'Content is required', 'invalid_input');
    if (Buffer.byteLength(content, 'utf8') > 2 * 1024 * 1024) {
      throw httpError(413, 'Content is larger than the 2 MB editor limit', 'file_too_large');
    }
    const { abs, rel } = await this.resolve(serverId, rawPath, { allowMissing: true });
    const parentStat = await fsp.stat(path.dirname(abs)).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
      throw httpError(404, 'Parent folder does not exist', 'not_found');
    }
    const existing = await fsp.lstat(abs).catch(() => null);
    if (existing?.isDirectory()) throw httpError(409, 'Path is a folder', 'is_directory');
    if (existing?.isSymbolicLink()) throw httpError(400, 'Cannot write through a symlink', 'invalid_path');

    const temp = path.join(path.dirname(abs), `.gsm-write-${randomUUID()}.tmp`);
    try {
      await fsp.writeFile(temp, content, { encoding: 'utf8', mode: 0o644 });
      await fsp.rename(temp, abs);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      throw httpError(500, `Could not save the file: ${(error as Error).message}`, 'write_failed');
    }
    logActivity(serverId, 'file', 'info', `Edited ${rel}`);
    return { path: rel, size: Buffer.byteLength(content, 'utf8') };
  }

  async mkdir(serverId: string, rawPath: string): Promise<{ path: string }> {
    const { abs, rel } = await this.resolve(serverId, rawPath, { allowMissing: true });
    if (!rel) throw httpError(400, 'A folder name is required', 'invalid_path');
    const existing = await fsp.lstat(abs).catch(() => null);
    if (existing) throw httpError(409, 'A file or folder with that name already exists', 'exists');
    const parentStat = await fsp.stat(path.dirname(abs)).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
      throw httpError(404, 'Parent folder does not exist', 'not_found');
    }
    await fsp.mkdir(abs, { mode: 0o755 });
    logActivity(serverId, 'file', 'info', `Created folder ${rel}`);
    return { path: rel };
  }

  async remove(serverId: string, rawPath: string, recursive: boolean): Promise<{ path: string }> {
    const { abs, rel } = await this.resolve(serverId, rawPath);
    if (!rel) throw httpError(400, 'Cannot delete the server root', 'invalid_path');
    const stat = await fsp.lstat(abs);
    if (stat.isSymbolicLink()) {
      await fsp.unlink(abs);
    } else if (stat.isDirectory()) {
      if (!recursive) throw httpError(409, 'Folder deletion needs recursive confirmation', 'not_empty');
      await fsp.rm(abs, { recursive: true, force: false });
    } else {
      await fsp.unlink(abs);
    }
    logActivity(serverId, 'file', 'warn', `Deleted ${rel}`);
    return { path: rel };
  }

  async statForDownload(
    serverId: string,
    rawPath: string,
  ): Promise<{ abs: string; rel: string; size: number; name: string }> {
    const { abs, rel } = await this.resolve(serverId, rawPath);
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) throw httpError(400, 'Path is not a file', 'not_a_file');
    return { abs, rel, size: stat.size, name: path.basename(abs) };
  }

  async upload(
    serverId: string,
    rawPath: string,
    source: import('node:stream').Readable,
    options: { maxBytes: number; overwrite: boolean },
  ): Promise<{ path: string; size: number }> {
    const { abs, rel } = await this.resolve(serverId, rawPath, { allowMissing: true });
    if (!rel) throw httpError(400, 'A file path is required', 'invalid_path');
    const existing = await fsp.lstat(abs).catch(() => null);
    if (existing) {
      if (existing.isDirectory()) throw httpError(409, 'Path is a folder', 'is_directory');
      if (existing.isSymbolicLink()) throw httpError(400, 'Cannot overwrite a symlink', 'invalid_path');
      if (!options.overwrite) throw httpError(409, 'File already exists', 'exists');
    }
    const parentStat = await fsp.stat(path.dirname(abs)).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
      throw httpError(404, 'Parent folder does not exist', 'not_found');
    }

    const temp = path.join(path.dirname(abs), `.gsm-upload-${randomUUID()}.tmp`);
    let size = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > options.maxBytes) {
          callback(httpError(413, 'Upload is too large', 'file_too_large'));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(source, limiter, fs.createWriteStream(temp, { flags: 'wx', mode: 0o644 }));
      await fsp.rename(temp, abs);
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => {});
      if (error instanceof Error && 'status' in error) throw error;
      throw httpError(500, `Upload failed: ${(error as Error).message}`, 'upload_failed');
    }
    logActivity(serverId, 'file', 'info', `Uploaded ${rel} (${size} bytes)`);
    return { path: rel, size };
  }
}
