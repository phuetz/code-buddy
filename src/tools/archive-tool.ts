import { ToolPreview, cleanPreviewValue } from './tool-preview.js';
import { UnifiedVfsRouter } from '../services/vfs/unified-vfs-router.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'path';
import { spawn } from 'child_process';
import { ToolResult, getErrorMessage } from '../types/index.js';
import * as fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { buildExcludeMatcher } from './archive-exclude.js';
import { writeGuardRefusal } from '../security/write-guard.js';
import { isAllowedArchiveEntry } from '../security/archive-entry-policy.js';
import { assertWorkspaceReadTree, workspaceFileRefusal } from '../security/workspace-file-policy.js';
import { checkSecretFileAccess, formatSecretRefusal, getHomeCredentialRoots, isSecretFileReadAllowedByOperator } from '../security/secret-files.js';
import { canonicalViaExistingAncestor } from '../security/protected-project-paths.js';
import { resolveSessionPath, sessionDirectory, sessionOutputPath, sessionWorkspaceRoot, validateWorkspacePath } from '../workspace/workspace-isolation.js';

// Use the same implementation for inspection, extraction and creation.
// The platform-specific switches below are not interchangeable.
const systemRoot = process.env.SystemRoot || process.env.WINDIR;
const tarExecutable = process.platform === 'win32' && systemRoot
  ? path.join(systemRoot, 'System32', 'tar.exe')
  : '/usr/bin/tar';
const usesBsdTar = process.platform === 'win32' || process.platform === 'darwin';

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function canonicalPath(candidate: string): string {
  // Follows dangling symlinks too (audit 2026-10-21, finding 14).
  return canonicalViaExistingAncestor(candidate) ?? path.resolve(candidate);
}

function archiveWriteRefusal(destination: string): string | null {
  const root = path.resolve(sessionWorkspaceRoot());
  const resolved = path.resolve(destination);
  if (!isWithin(resolved, root) || !isWithin(canonicalPath(resolved), canonicalPath(root))) {
    return 'Archive destination must be within the working directory';
  }
  const refusal = writeGuardRefusal({ resolvedPath: resolved, workspaceRoots: [root], access: 'write' });
  if (refusal) return refusal.error;
  for (const access of ['read', 'write'] as const) {
    const verdict = checkSecretFileAccess(resolved, access);
    if (verdict.secret) return formatSecretRefusal(resolved, verdict);
  }
  let current = resolved;
  while (current !== root) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) {
        return 'Archive destination contains a symbolic or hard link';
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    current = path.dirname(current);
  }
  return null;
}

function archiveSourceRefusal(source: string): string | null {
  const scopeRefusal = workspaceFileRefusal(source, 'read', sessionWorkspaceRoot());
  if (scopeRefusal) return scopeRefusal;
  const verdict = checkSecretFileAccess(source, 'read');
  if (verdict.secret) return formatSecretRefusal(source, verdict);
  if (isSecretFileReadAllowedByOperator()) return null;
  const canonical = canonicalPath(source);
  if (getHomeCredentialRoots().some(root => isWithin(canonical, root) || isWithin(canonical, canonicalPath(root)))) {
    return formatSecretRefusal(source, { secret: true, reason: 'archive under a home credential directory' });
  }
  return null;
}

function findSecretSource(source: string): string | null {
  try {
    assertWorkspaceReadTree(source, sessionWorkspaceRoot());
    return null;
  } catch (error) {
    return getErrorMessage(error);
  }
}

export interface ArchiveInfo {
  path: string;
  type: 'zip' | 'tar' | 'tar.gz' | 'tar.bz2' | 'tar.xz' | '7z' | 'rar';
  size: string;
  fileCount?: number;
  files?: ArchiveEntry[];
}

export interface ArchiveEntry {
  path: string;
  size: number;
  compressed?: number;
  isDirectory: boolean;
  modified?: string;
  /** Only regular files and directories may be extracted. */
  unsafeType?: boolean;
}

export interface ExtractOptions {
  outputDir?: string;
  files?: string[]; // Specific files to extract
  overwrite?: boolean;
  preservePaths?: boolean;
  /**
   * Archive password. SECURITY NOTE: For maximum security, set the
   * ARCHIVE_PASSWORD environment variable instead of passing this option.
   * When passed as option, the password may briefly be visible in process listings.
   */
  password?: string;
}

export interface CreateOptions {
  format?: 'zip' | 'tar' | 'tar.gz' | 'tar.bz2' | 'tar.xz';
  compressionLevel?: number; // 0-9
  excludePatterns?: string[];
  /**
   * Archive password. SECURITY NOTE: For maximum security, set the
   * ARCHIVE_PASSWORD environment variable instead of passing this option.
   */
  password?: string;
  outputPath?: string;
}

/**
 * Get archive password from environment variable (preferred) or options.
 * Using environment variable is more secure as it's not visible in process listings.
 */
function getArchivePassword(optionPassword?: string): string | undefined {
  // Prefer environment variable for security
  const envPassword = process.env.ARCHIVE_PASSWORD;
  if (envPassword) {
    return envPassword;
  }
  return optionPassword;
}

/**
 * Archive Tool for working with compressed archives (ZIP, TAR, etc.)
 * Supports listing, extracting, and creating archives
 */
export class ArchiveTool {
  private readonly supportedFormats = ['.zip', '.tar', '.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.7z', '.rar', '.gz', '.bz2', '.xz'];
  private get outputDir(): string { return path.join(sessionDirectory(), '.codebuddy', 'extracted'); }
  private vfs = UnifiedVfsRouter.Instance;

  /**
   * List contents of an archive
   */
  async list(archivePath: string): Promise<ToolResult> {
    // Validate input
    if (!archivePath || typeof archivePath !== 'string') {
      return {
        success: false,
        error: 'Archive path is required and must be a non-empty string'
      };
    }
    if (archivePath.trim().length === 0) {
      return {
        success: false,
        error: 'Archive path cannot be empty or whitespace only'
      };
    }
    // Check for path traversal attempts
    if (archivePath.includes('..') && !path.isAbsolute(archivePath)) {
      const resolved = resolveSessionPath(archivePath, 'archive');
      if (!resolved.startsWith(sessionWorkspaceRoot())) {
        return {
          success: false,
          error: 'Path traversal detected: archive path must be within working directory'
        };
      }
    }

    try {
      const resolvedPath = resolveSessionPath(archivePath, 'archive');
      const refusal = archiveSourceRefusal(resolvedPath);
      if (refusal) return { success: false, error: refusal };

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Archive not found: ${archivePath}`
        };
      }

      const type = this.getArchiveType(resolvedPath);
      if (!type) {
        return {
          success: false,
          error: `Unsupported archive format: ${path.extname(resolvedPath)}`
        };
      }

      const stats = await this.vfs.stat(resolvedPath);
      let files: ArchiveEntry[] = [];

      switch (type) {
        case 'zip':
          files = await this.listZip(resolvedPath);
          break;
        case 'tar':
        case 'tar.gz':
        case 'tar.bz2':
        case 'tar.xz':
          files = await this.listTar(await fs.promises.readFile(resolvedPath), type);
          break;
        case '7z':
          files = await this.list7z(resolvedPath);
          break;
        case 'rar':
          files = await this.listRar(resolvedPath);
          break;
        default:
          return {
            success: false,
            error: `Listing not supported for ${type} format`
          };
      }

      const secretMember = files.find(entry =>
        !isAllowedArchiveEntry(entry.path, entry.isDirectory) || checkSecretFileAccess(entry.path, 'read').secret,
      );
      if (secretMember) {
        return { success: false, error: 'Archive contains an unsafe or classified secret member' };
      }

      const info: ArchiveInfo = {
        path: resolvedPath,
        type,
        size: this.formatSize(stats.size),
        fileCount: files.filter(f => !f.isDirectory).length,
        files
      };

      return {
        success: true,
        output: this.formatArchiveInfo(info),
        data: info
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list archive: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Extract archive contents
   */
  async extract(archivePath: string, options: ExtractOptions = {}): Promise<ToolResult> {
    // Validate archive path
    if (!archivePath || typeof archivePath !== 'string') {
      return {
        success: false,
        error: 'Archive path is required and must be a non-empty string'
      };
    }
    if (archivePath.trim().length === 0) {
      return {
        success: false,
        error: 'Archive path cannot be empty or whitespace only'
      };
    }

    // Validate options
    if (options !== null && typeof options !== 'object') {
      return {
        success: false,
        error: 'Options must be an object if provided'
      };
    }

    // Validate output directory if provided
    if (options.outputDir !== undefined) {
      if (typeof options.outputDir !== 'string') {
        return {
          success: false,
          error: 'Output directory must be a string'
        };
      }
      // The resolved output is checked against the workspace below.
    }

    // Validate files array if provided
    if (options.files !== undefined) {
      if (!Array.isArray(options.files)) {
        return {
          success: false,
          error: 'Files must be an array if provided'
        };
      }
      for (const file of options.files) {
        if (typeof file !== 'string') {
          return {
            success: false,
            error: 'Each file entry must be a string'
          };
        }
      }
    }

    try {
      const resolvedPath = resolveSessionPath(archivePath, 'archive');
      const refusal = archiveSourceRefusal(resolvedPath);
      if (refusal) return { success: false, error: refusal };

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Archive not found: ${archivePath}`
        };
      }

      const type = this.getArchiveType(resolvedPath);
      if (!type) {
        return {
          success: false,
          error: `Unsupported archive format`
        };
      }

      const outputDir = path.resolve(options.outputDir ? sessionOutputPath(options.outputDir) : path.join(
        this.outputDir,
        path.basename(resolvedPath, path.extname(resolvedPath))
      ));
      const canonicalOutput = canonicalPath(outputDir);
      if (!isWithin(canonicalOutput, canonicalPath(sessionWorkspaceRoot()))) {
        return { success: false, error: 'Extraction destination must be within the working directory' };
      }
      const outputRefusal = archiveWriteRefusal(outputDir);
      if (outputRefusal) return { success: false, error: outputRefusal };
      // External listing output does not reliably expose link/special-file types.
      if (type === '7z' || type === 'rar') {
        return { success: false, error: 'Safe extraction requires ZIP or TAR entry metadata; convert this archive first' };
      }

      // Link members (symbolic or hard) can point outside the workspace; a later
      // member, or any later write, would follow them (2026-10-22 review of n° 15).
      // Keep the inspected bytes private to this operation. Never hand a
      // mutable input pathname back to the extractor.
      const snapshot = type.startsWith('tar') ? await fs.promises.readFile(resolvedPath) : undefined;
      const entries = snapshot ? await this.listTar(snapshot, type) : undefined;
      const links = entries ? entries.filter(entry => entry.unsafeType).map(entry => entry.path)
        : await this.zipLinks(resolvedPath);
      if (links === null) {
        return { success: false, error: 'Archive link members could not be checked; nothing extracted' };
      }
      if (links.length > 0) {
        return {
          success: false,
          error: `Archive contains link members, nothing extracted: ${links.slice(0, 5).join(', ')}`,
        };
      }

      let members = entries;
      if (!members) {
        const preflight = await this.list(resolvedPath);
        if (!preflight.success) return { success: false, error: preflight.error ?? 'Archive preflight failed' };
        members = (preflight.data as ArchiveInfo).files ?? [];
      }
      for (const entry of members) {
        const memberName = type === 'zip' && options.preservePaths === false ? path.basename(entry.path) : entry.path;
        const destination = path.resolve(outputDir, memberName);
        if (!isAllowedArchiveEntry(entry.path, entry.isDirectory) || entry.unsafeType || !isWithin(destination, outputDir) ||
            archiveWriteRefusal(destination) ||
            checkSecretFileAccess(entry.path, 'read').secret ||
            checkSecretFileAccess(destination, 'write').secret ||
            checkSecretFileAccess(destination, 'read').secret) {
          return { success: false, error: 'Archive contains an unsafe or classified secret member' };
        }
        // Same write gate as create_file (audit 2026-10-21, finding 15):
        // workspace and symlinks (realpath), protected project paths.
        const gate = validateWorkspacePath(destination, 'archive extract', 'write');
        if (!gate.valid) {
          return {
            success: false,
            error: `Archive member refused, nothing extracted: ${entry.path} (${gate.error ?? gate.reason ?? 'write refused'})`,
          };
        }
      }

      await this.vfs.ensureDir(outputDir);

      let result: { success: boolean; files: string[] };

      switch (type) {
        case 'zip':
          result = await this.extractZip(resolvedPath, outputDir, options);
          break;
        case 'tar':
        case 'tar.gz':
        case 'tar.bz2':
        case 'tar.xz':
          if (!snapshot || archiveSourceRefusal(resolvedPath) ||
              !snapshot.equals(await fs.promises.readFile(resolvedPath))) {
            return { success: false, error: 'Archive changed after inspection' };
          }
          result = await this.extractTar(snapshot, outputDir, type, options);
          break;
        default:
          return {
            success: false,
            error: `Extraction not supported for ${type} format`
          };
      }

      if (!result.success) {
        return {
          success: false,
          error: 'Extraction failed'
        };
      }

      const preview = new ToolPreview();
      for (const file of result.files) preview.add(file);
      return {
        success: true,
        output: preview.render(`📦 Extracted ${result.files.length} items to: ${outputDir}`, 'Use list_directory on the destination.'),
        data: { outputDir: cleanPreviewValue(outputDir), files: result.files.map(cleanPreviewValue) }
      };
    } catch (error) {
      return {
        success: false,
        error: `Extraction failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Create an archive
   */
  async create(
    sourcePaths: string[],
    options: CreateOptions = {}
  ): Promise<ToolResult> {
    // Validate source paths
    if (!sourcePaths || !Array.isArray(sourcePaths)) {
      return {
        success: false,
        error: 'Source paths must be a non-empty array'
      };
    }
    if (sourcePaths.length === 0) {
      return {
        success: false,
        error: 'At least one source path is required'
      };
    }
    for (let i = 0; i < sourcePaths.length; i++) {
      const p = sourcePaths[i];
      if (!p || typeof p !== 'string') {
        return {
          success: false,
          error: `Source path at index ${i} must be a non-empty string`
        };
      }
      if (p.trim().length === 0) {
        return {
          success: false,
          error: `Source path at index ${i} cannot be empty or whitespace only`
        };
      }
    }

    // Validate options
    if (options !== null && typeof options !== 'object') {
      return {
        success: false,
        error: 'Options must be an object if provided'
      };
    }

    // Validate format if provided
    const validFormats = ['zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz'];
    if (options.format !== undefined && !validFormats.includes(options.format)) {
      return {
        success: false,
        error: `Invalid format '${options.format}'. Must be one of: ${validFormats.join(', ')}`
      };
    }

    // Validate compression level if provided
    if (options.compressionLevel !== undefined) {
      const level = Number(options.compressionLevel);
      if (!Number.isInteger(level) || level < 0 || level > 9) {
        return {
          success: false,
          error: 'Compression level must be an integer between 0 and 9'
        };
      }
    }

    // Validate exclude patterns if provided
    if (options.excludePatterns !== undefined) {
      if (!Array.isArray(options.excludePatterns)) {
        return {
          success: false,
          error: 'Exclude patterns must be an array if provided'
        };
      }
      for (const pattern of options.excludePatterns) {
        if (typeof pattern !== 'string') {
          return {
            success: false,
            error: 'Each exclude pattern must be a string'
          };
        }
      }
    }

    // Neither writer can encrypt without exposing the password in the process
    // list, so no unprotected archive is written in its place.
    if (getArchivePassword(options.password)) {
      return {
        success: false,
        error: 'Password-protected archive creation is not supported: no archive was written. ' +
          'Remove the password option and unset ARCHIVE_PASSWORD to create an unencrypted archive.'
      };
    }
    if (options.compressionLevel !== undefined) {
      const level = Number(options.compressionLevel);
      if (options.format === 'tar' && level !== 0) {
        return { success: false, error: 'The tar format does not compress: use tar.gz, tar.bz2, tar.xz or zip to set a compression level' };
      }
      if (options.format === 'tar.bz2' && level === 0) {
        return { success: false, error: 'bzip2 has no compression level 0: use a level from 1 to 9' };
      }
    }

    try {
      const resolvedPaths = sourcePaths.map(p => resolveSessionPath(p, 'archive'));

      // Verify all source paths exist
      for (const p of resolvedPaths) {
        if (!await this.vfs.exists(p)) {
          return {
            success: false,
            error: `Source not found: ${p}`
          };
        }
        const refused = findSecretSource(p);
        if (refused) return { success: false, error: refused };
      }

      const format = options.format || 'zip';
      const ext = format === 'tar.gz' ? '.tar.gz' : format === 'tar.bz2' ? '.tar.bz2' : format === 'tar.xz' ? '.tar.xz' : `.${format}`;
      const timestamp = Date.now();
      const archiveName = `archive_${timestamp}${ext}`;
      // Same write gate as the file tools for the archive itself (2026-10-22 review of n° 15).
      const outputGate = validateWorkspacePath(
        options.outputPath ? sessionOutputPath(options.outputPath) : path.join(sessionDirectory(), archiveName),
        'archive create',
        'write',
      );
      if (!outputGate.valid) {
        return { success: false, error: `Archive output refused: ${outputGate.error ?? outputGate.reason ?? 'write refused'}` };
      }
      const outputPath = outputGate.resolved;
      const outputRefusal = archiveWriteRefusal(outputPath);
      if (outputRefusal) return { success: false, error: outputRefusal };
      await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
      const resolvedRefusal = archiveWriteRefusal(outputPath);
      if (resolvedRefusal) return { success: false, error: resolvedRefusal };

      if (!['zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz'].includes(format)) {
        return { success: false, error: `Creation not supported for ${format} format` };
      }

      // Write next to the target and replace it only once complete.
      const partial = `${outputPath}.${randomUUID()}.partial`;
      let success = false;
      try {
        success = format === 'zip'
          ? await this.createZip(resolvedPaths, partial, options, outputPath)
          : await this.createTar(resolvedPaths, partial, format, options, outputPath);
        if (success) {
          const previous = await fs.promises.stat(outputPath).catch(() => undefined);
          if (previous) await fs.promises.chmod(partial, previous.mode & 0o777);
          await fs.promises.rename(partial, outputPath);
        }
      } finally {
        await fs.promises.rm(partial, { force: true });
      }

      if (!success) {
        return {
          success: false,
          error: 'Archive creation failed'
        };
      }

      const stats = await this.vfs.stat(outputPath);

      return {
        success: true,
        output: `📦 Created archive: ${outputPath} (${this.formatSize(stats.size)})`,
        data: { path: outputPath, size: stats.size }
      };
    } catch (error) {
      return {
        success: false,
        error: `Archive creation failed: ${getErrorMessage(error)}`
      };
    }
  }

  /**
   * Get archive type from file extension
   */
  private getArchiveType(filePath: string): ArchiveInfo['type'] | null {
    const lower = filePath.toLowerCase();

    if (lower.endsWith('.zip')) return 'zip';
    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
    if (lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2')) return 'tar.bz2';
    if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
    if (lower.endsWith('.tar')) return 'tar';
    if (lower.endsWith('.7z')) return '7z';
    if (lower.endsWith('.rar')) return 'rar';

    return null;
  }

  /**
   * List ZIP contents
   */
  private async listZip(archivePath: string): Promise<ArchiveEntry[]> {
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip(archivePath);
    const entries = zip.getEntries();

    return entries.map(entry => ({
      path: entry.entryName,
      size: entry.header.size,
      compressed: entry.header.compressedSize,
      isDirectory: entry.isDirectory,
      unsafeType: ((entry.header.attr >>> 16) & 0o170000) === 0o120000,
      modified: entry.header.time ? new Date(entry.header.time).toISOString() : undefined
    }));
  }

  private async zipLinks(archivePath: string): Promise<string[] | null> {
    try {
      const AdmZip = (await import('adm-zip')).default;
      return new AdmZip(archivePath).getEntries()
        .filter((entry) => {
          // Unix mode lives in the high 16 bits of the external attributes.
          const attr = (entry as unknown as { attr?: number }).attr ?? 0;
          return ((attr >>> 16) & 0o170000) === 0o120000;
        })
        .map((entry) => entry.entryName);
    } catch {
      return null;
    }
  }

  private tar(snapshot: Buffer, type: string, args: string[]): Promise<string> {
    const compression = { 'tar.gz': '-z', 'tar.bz2': '-j', 'tar.xz': '-J' }[type];
    if (compression) args.unshift(compression);
    // Keep GNU tar's decoders and options independent of the workspace.
    const env = {
      PATH: usesBsdTar ? path.dirname(tarExecutable) : '/usr/bin:/bin',
      SystemRoot: systemRoot, LC_ALL: 'C',
    };
    return new Promise((resolve, reject) => {
      const child = execFile(tarExecutable, args, {
        env, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (error || stderr.trim()) reject(new Error('TAR inspection or extraction failed'));
        else resolve(stdout);
      });
      // TAR may finish before consuming trailing padding.
      child.stdin?.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error);
      });
      child.stdin?.end(snapshot);
    });
  }

  private async listTar(snapshot: Buffer, type: string): Promise<ArchiveEntry[]> {
    // Cross-check names against type/size rows. Never infer a name from
    // whitespace columns, unescape a path, or accept an ambiguous listing.
    const options = usesBsdTar ? [] : ['--quoting-style=escape', '--ignore-zeros'];
    // Like GNU --ignore-zeros, make libarchive read beyond the TAR end
    // marker so the decoder checks the trailer before any files are written.
    if (usesBsdTar && (type === 'tar.gz' || type === 'tar.xz' || type === 'tar.bz2')) {
      options.push('--options', 'tar:read_concatenated_archives');
    }
    const rows = async (mode: string) => {
      const output = await this.tar(snapshot, type, [mode, '-', '--numeric-owner', ...options]);
      return output ? output.replace(/\r?\n$/, '').split(/\r?\n/) : [];
    };
    const names = await rows('-tf');
    const details = await rows('-tvf');
    if (names.length !== details.length) throw new Error('Ambiguous TAR listing');
    return names.map((name, i) => {
      const row = details[i]!;
      if (/^[lh]/.test(row)) return { path: name, size: 0, isDirectory: false, unsafeType: true };
      const metadata = usesBsdTar
        ? /^([-d])\S+\s+\d+\s+\d+\s+\d+\s+(\d+)\s+/.exec(row)
        : /^([-d])\S+\s+\d+\/\d+\s+(\d+)\s+/.exec(row);
      if (!metadata || !row.endsWith(' ' + name) || name.includes('\uFFFD')) {
        throw new Error('Unsafe or ambiguous TAR member');
      }
      return { path: name, size: Number(metadata[2]), isDirectory: metadata[1] === 'd' };
    });
  }

  private async list7z(archivePath: string): Promise<ArchiveEntry[]> {
    return new Promise((resolve, reject) => {
      const sevenZ = spawn('7z', ['l', archivePath]);
      let output = '';

      sevenZ.stdout.on('data', (data) => {
        output += data.toString();
      });

      sevenZ.on('close', (code) => {
        if (code !== 0) {
          reject(new Error('7z not available. Install p7zip-full.'));
          return;
        }

        // Parse 7z output
        const entries: ArchiveEntry[] = [];
        const lines = output.split('\n');
        let inList = false;

        for (const line of lines) {
          if (line.includes('----')) {
            inList = !inList;
            continue;
          }
          if (inList && line.trim()) {
            const match = line.match(/(\d+)\s+\d+\s+(\S+)\s+(.+)/);
            if (match) {
              const sizeStr = match[1];
              const pathStr = match[3];
              if (sizeStr === undefined || pathStr === undefined) {
                continue;
              }
              entries.push({
                path: pathStr.trim(),
                size: parseInt(sizeStr),
                isDirectory: match[2] === 'D....'
              });
            }
          }
        }

        resolve(entries);
      });

      sevenZ.on('error', () => {
        reject(new Error('7z not installed'));
      });
    });
  }

  /**
   * List RAR contents
   */
  private async listRar(archivePath: string): Promise<ArchiveEntry[]> {
    return new Promise((resolve, reject) => {
      const unrar = spawn('unrar', ['l', archivePath]);
      let output = '';

      unrar.stdout.on('data', (data) => {
        output += data.toString();
      });

      unrar.on('close', (code) => {
        if (code !== 0) {
          reject(new Error('unrar not available'));
          return;
        }

        // Parse unrar output
        const entries: ArchiveEntry[] = [];
        const lines = output.split('\n');

        for (const line of lines) {
          const match = line.match(/(\d+)\s+\d+%\s+[\d-]+\s+[\d:]+\s+[.A-Z]+\s+(.+)/);
          if (match) {
            const sizeStr = match[1];
            const pathStr = match[2];
            if (sizeStr === undefined || pathStr === undefined) {
              continue;
            }
            entries.push({
              path: pathStr.trim(),
              size: parseInt(sizeStr),
              isDirectory: false
            });
          }
        }

        resolve(entries);
      });

      unrar.on('error', () => {
        reject(new Error('unrar not installed'));
      });
    });
  }

  /**
   * Extract ZIP archive
   */
  private async extractZip(
    archivePath: string,
    outputDir: string,
    options: ExtractOptions
  ): Promise<{ success: boolean; files: string[] }> {
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip(archivePath);

    if ((options.files && options.files.length > 0) || options.preservePaths === false) {
      const entries = options.files && options.files.length > 0
        ? options.files.map(file => zip.getEntry(file)).filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        : zip.getEntries();
      const files: string[] = [];
      for (const entry of entries) {
        // Flattened extraction has no member directories to create. Both the
        // selected and complete paths must write the basename checked above.
        if (options.preservePaths === false && entry.isDirectory) continue;
        if (!zip.extractEntryTo(entry.entryName, outputDir, options.preservePaths !== false, options.overwrite !== false)) {
          return { success: false, files };
        }
        files.push(options.preservePaths === false ? path.basename(entry.entryName) : entry.entryName);
      }
      return { success: true, files };
    }

    zip.extractAllTo(outputDir, options.overwrite !== false);
    const entries = zip.getEntries().map(e => e.entryName);
    return { success: true, files: entries };
  }

  /**
   * Extract TAR archive
   */
  private async extractTar(
    snapshot: Buffer,
    outputDir: string,
    type: string,
    options: ExtractOptions
  ): Promise<{ success: boolean; files: string[] }> {
    const args = ['-xf', '-', '-C', outputDir, '--no-same-permissions'];
    if (usesBsdTar) {
      args.push('--no-same-owner', '--no-acls', '--no-xattrs', '--no-fflags', '-m');
      if (options.overwrite === false) args.push('-k');
    } else {
      args.push(options.overwrite === false ? '--skip-old-files' : '--no-overwrite-dir');
    }
    if (options.files?.length) args.push('--', ...options.files);
    await this.tar(snapshot, type, args);
    return { success: true, files: await this.getFilesRecursive(outputDir) };
  }

  /**
   * Extract 7z archive
   */
  private async extract7z(
    archivePath: string,
    outputDir: string,
    options: ExtractOptions
  ): Promise<{ success: boolean; files: string[] }> {
    return new Promise((resolve) => {
      const args = ['x', archivePath, `-o${outputDir}`];

      if (options.overwrite !== false) {
        args.push('-y');
      }

      const password = getArchivePassword(options.password);
      if (password) {
        // Pass password via stdin pipe for better security (7z reads from -si@ when available)
        // Fallback to -p flag which may be visible in process listings briefly
        args.push(`-p${password}`);
      }

      const sevenZ = spawn('7z', args);

      sevenZ.on('close', async (code) => {
        if (code === 0) {
          const files = await this.getFilesRecursive(outputDir);
          resolve({ success: true, files });
        } else {
          resolve({ success: false, files: [] });
        }
      });

      sevenZ.on('error', () => {
        resolve({ success: false, files: [] });
      });
    });
  }

  /**
   * Extract RAR archive
   */
  private async extractRar(
    archivePath: string,
    outputDir: string,
    options: ExtractOptions
  ): Promise<{ success: boolean; files: string[] }> {
    return new Promise((resolve) => {
      const args = ['x'];

      if (options.overwrite !== false) {
        args.push('-o+');
      }

      const password = getArchivePassword(options.password);
      if (password) {
        // unrar requires -p flag; password may be briefly visible in process listings
        // Use ARCHIVE_PASSWORD environment variable for better security
        args.push(`-p${password}`);
      }

      args.push(archivePath, outputDir);

      const unrar = spawn('unrar', args);

      unrar.on('close', async (code) => {
        if (code === 0) {
          const files = await this.getFilesRecursive(outputDir);
          resolve({ success: true, files });
        } else {
          resolve({ success: false, files: [] });
        }
      });

      unrar.on('error', () => {
        resolve({ success: false, files: [] });
      });
    });
  }

  /**
   * Create ZIP archive
   */
  private async createZip(
    sourcePaths: string[],
    outputPath: string,
    options: CreateOptions,
    replaced: string
  ): Promise<boolean> {
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip();
    const isExcluded = buildExcludeMatcher(options.excludePatterns ?? []);

    for (const sourcePath of sourcePaths) {
      const stats = await this.vfs.stat(sourcePath);
      const baseName = path.basename(sourcePath);

      if (stats.isDirectory()) {
        // The archive being replaced is never one of its own members.
        const parent = path.dirname(sourcePath);
        zip.addLocalFolder(sourcePath, baseName, (entry: string) =>
          path.resolve(parent, entry) !== replaced && !isExcluded(entry.split(path.sep).join('/')));
      } else if (sourcePath !== replaced && !isExcluded(baseName)) {
        zip.addLocalFile(sourcePath);
      }
    }

    if (options.compressionLevel === undefined) {
      zip.writeZip(outputPath);
      return true;
    }

    // adm-zip has no compression level: write the same entries with JSZip.
    const level = Number(options.compressionLevel);
    const JSZip = (await import('jszip')).default;
    const output = new JSZip();
    for (const entry of zip.getEntries()) {
      const time = entry.header.time;
      output.file(entry.entryName, entry.isDirectory ? '' : entry.getData(), {
        dir: entry.isDirectory,
        createFolders: false,
        // JSZip stores the UTC fields; ZIP dates are local time.
        date: new Date(time.getTime() - time.getTimezoneOffset() * 60_000),
        unixPermissions: entry.header.attr >>> 16,
        compression: level === 0 ? 'STORE' : 'DEFLATE',
        compressionOptions: { level },
      });
    }
    await fs.promises.writeFile(outputPath, await output.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
    return true;
  }

  /**
   * Create TAR archive
   */
  private async createTar(
    sourcePaths: string[],
    outputPath: string,
    format: string,
    options: CreateOptions,
    replaced: string
  ): Promise<boolean> {
    // Change to parent directory and use relative paths
    const firstSource = sourcePaths[0];
    if (firstSource === undefined) {
      // No sources to archive; createTar's failure contract is resolve(false)
      // (matches tar 'error' / non-zero-exit handling below). Unreachable in
      // practice: create() validates a non-empty sourcePaths before calling.
      return false;
    }
    const parentDir = path.dirname(firstSource);
    const relPaths = sourcePaths.map(p => path.relative(parentDir, p));

    // Windows bsdtar can set bzip2/xz levels itself, even without the
    // standalone encoders. Other explicit levels use the stdout pipeline.
    const level = options.compressionLevel === undefined || format === 'tar'
      ? undefined
      : Number(options.compressionLevel);
    const nativeLevel = usesBsdTar && level !== undefined &&
      (format === 'tar.bz2' || format === 'tar.xz');
    const streamOutput = level !== undefined && !nativeLevel;
    const args = ['-c', '-f', streamOutput ? '-' : outputPath];

    if (!streamOutput) {
      if (format === 'tar.gz') args.push('-z');
      if (format === 'tar.bz2') args.push('-j');
      if (format === 'tar.xz') args.push('-J');
      if (nativeLevel) {
        const filter = format === 'tar.bz2' ? 'bzip2' : 'xz';
        args.push('--options', `${filter}:compression-level=${level}`);
      }
    }

    // Exclusions are resolved here, not by tar, so both writers read patterns
    // alike. tar then receives the exact member list, NUL separated.
    let members: string[] | undefined;
    // Neither the archive being written nor the one it replaces is a member.
    const insideSources = sourcePaths.some((source) => isWithin(replaced, source));
    if (insideSources) {
      // Created before tar starts: a file appearing while tar reads its folder
      // makes it fail with "file changed as we read it".
      fs.writeFileSync(outputPath, '', { flag: 'wx' });
    }
    if (options.excludePatterns?.length || insideSources) {
      const isExcluded = buildExcludeMatcher(options.excludePatterns ?? []);
      const kept: string[] = [];
      const walk = (member: string): void => {
        const full = path.join(parentDir, member);
        if (full === replaced || full === outputPath || isExcluded(member.split(path.sep).join('/'))) return;
        kept.push(member);
        if (fs.lstatSync(full).isDirectory()) {
          for (const name of fs.readdirSync(full).sort()) walk(path.join(member, name));
        }
      };
      relPaths.forEach(walk);
      members = kept;
      args.push('-C', parentDir, '--no-recursion', '--null', '-T', '-');
    } else {
      args.push('-C', parentDir, '--', ...relPaths);
    }

    const tar = spawn(tarExecutable, args);
    const exited = (child: ReturnType<typeof spawn>): Promise<boolean> =>
      new Promise((resolve) => {
        child.on('close', (code) => resolve(code === 0));
        child.on('error', () => resolve(false));
      });
    const results = [exited(tar)];

    if (members) {
      tar.stdin.on('error', () => { /* the exit code reports the failure */ });
      tar.stdin.end(members.map(member => `${member}\0`).join(''));
    }

    if (streamOutput) {
      const written = (stream: Promise<void>): Promise<boolean> => stream.then(() => true, () => false);
      if (format === 'tar.gz') {
        results.push(written(pipeline(tar.stdout, createGzip({ level }), fs.createWriteStream(outputPath))));
      } else {
        const compressor = spawn(format === 'tar.bz2' ? 'bzip2' : 'xz', [`-${level}`, '-c']);
        results.push(exited(compressor));
        results.push(written(pipeline(tar.stdout, compressor.stdin)));
        results.push(written(pipeline(compressor.stdout, fs.createWriteStream(outputPath))));
      }
    }

    return (await Promise.all(results)).every(Boolean);
  }

  /**
   * Get files recursively from directory
   */
  private async getFilesRecursive(dir: string): Promise<string[]> {
    const files: string[] = [];

    try {
      const entries = await this.vfs.readDirectory(dir);

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory) {
          files.push(...await this.getFilesRecursive(fullPath));
        } else {
          files.push(fullPath);
        }
      }
    } catch {
      // Ignore errors
    }

    return files;
  }

  /**
   * Format archive info for display
   */
  private formatArchiveInfo(info: ArchiveInfo): string {
    const lines = [
      `📦 Archive: ${path.basename(info.path)}`,
      `   Type: ${info.type.toUpperCase()}`,
      `   Size: ${info.size}`,
      `   Files: ${info.fileCount || 0}`,
      ''
    ];

    if (info.files && info.files.length > 0) {
      lines.push('Contents:');

      // Show first 20 files
      const displayFiles = info.files.slice(0, 20);
      for (const file of displayFiles) {
        const icon = file.isDirectory ? '📁' : '📄';
        const size = file.isDirectory ? '' : ` (${this.formatSize(file.size)})`;
        lines.push(`  ${icon} ${file.path}${size}`);
      }

      if (info.files.length > 20) {
        lines.push(`  ... and ${info.files.length - 20} more items`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Format file size
   */
  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  /**
   * List archives in directory
   */
  async listArchives(dirPath: string = '.'): Promise<ToolResult> {
    try {
      const resolvedPath = resolveSessionPath(dirPath, 'archive');

      if (!await this.vfs.exists(resolvedPath)) {
        return {
          success: false,
          error: `Directory not found: ${dirPath}`
        };
      }

      const entries = await this.vfs.readDirectory(resolvedPath);
      const archives = entries.filter(e => {
        if (!e.isFile) return false;
        const lower = e.name.toLowerCase();
        return this.supportedFormats.some(ext => lower.endsWith(ext));
      });

      if (archives.length === 0) {
        return {
          success: true,
          output: `No archives found in ${dirPath}`
        };
      }

      const listPromises = archives.map(async entry => {
        const fullPath = path.join(resolvedPath, entry.name);
        const stats = await this.vfs.stat(fullPath);
        return `  📦 ${entry.name} (${this.formatSize(stats.size)})`;
      });

      const list = (await Promise.all(listPromises)).join('\n');

      return {
        success: true,
        output: `Archives in ${dirPath}:\n${list}`
      };
    } catch (error) {
      return {
        success: false,
        error: `Failed to list archives: ${getErrorMessage(error)}`
      };
    }
  }
}
