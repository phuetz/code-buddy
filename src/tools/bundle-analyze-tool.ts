import { ToolPreview, cleanPreviewValue } from './tool-preview.js';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { checkSecretFileAccess } from '../security/secret-files.js';
import { gzipSync } from 'zlib';
import type { ToolResult } from '../types/index.js';
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function safeRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be absolute'); const resolved = path.resolve(root); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error('root is not a directory'); return resolved; }
async function walk(dir: string, root: string, out: Array<{ file: string; size: number; gzipSize: number }>): Promise<void> { for (const entry of await fs.readdir(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) await walk(full, root, out); else if (entry.isFile() && !checkSecretFileAccess(full, 'read').secret) { const buf = await fs.readFile(full); out.push({ file: path.relative(root, full), size: buf.length, gzipSize: gzipSync(buf).length }); } } }
export class BundleAnalyzeTool { readonly name = 'bundle_analyze'; readonly description = 'Analyze a dist/build directory sizes and estimated gzip totals.'; async execute(input: unknown): Promise<ToolResult> { try { if (!isRecord(input)) return { success: false, error: 'Input must be an object' }; const root = await safeRoot(String(input.root ?? '')); const dist = path.resolve(root, String(input.distDir ?? 'dist')); if (dist !== root && !dist.startsWith(root + path.sep)) return { success: false, error: 'distDir escapes root' }; assertWorkspaceFile(dist, 'read', root); const files: Array<{ file: string; size: number; gzipSize: number }> = []; await walk(dist, dist, files); files.sort((a, b) => b.size - a.size); const totalSize = files.reduce((s, f) => s + f.size, 0); const totalGzipSize = files.reduce((s, f) => s + f.gzipSize, 0); const largest = files.slice(0, Number(input.limit) || 10);
    for (const item of files) item.file = cleanPreviewValue(item.file);
    const preview = new ToolPreview();
    for (const item of largest) preview.add(`${item.file}: ${item.size} bytes, ${item.gzipSize} gzip bytes`);
    const output = preview.render(`Bundle: ${files.length} file(s), ${totalSize} bytes, ${totalGzipSize} gzip bytes`, preview.atCapacity ? 'Narrow distDir.' : 'Raise limit or narrow distDir.', files.length > largest.length);
    return { success: true, output, data: { root: cleanPreviewValue(root), distDir: cleanPreviewValue(dist), totalSize, totalGzipSize, largest, files } }; } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; } } }
export const BUNDLE_ANALYZE_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'bundle_analyze', description: 'Read-only size analysis of a dist directory.', parameters: { type: 'object', properties: { root: { type: 'string' }, distDir: { type: 'string' }, limit: { type: 'number' } }, required: ['root'] } } };
