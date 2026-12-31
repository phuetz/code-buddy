import { ToolPreview, cleanPreviewValue } from './tool-preview.js';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';
import { diagnoseLmResizer } from '../context/lm-resizer-diagnostics.js';
import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import type { ToolResult } from '../types/index.js';

const execFileAsync = promisify(execFile);
const CONFIG_FILES = ['tsconfig.json', 'vite.config.ts', 'vite.config.js', '.env.example', 'eslint.config.js', 'package.json'];
export interface EnvDoctorData { root: string; nodeVersion: string; nodeModulesPresent: boolean; npmScripts: string[]; invalidManifest: boolean; tools: Record<string, boolean>; configFiles: string[]; lmResizer?: Awaited<ReturnType<typeof diagnoseLmResizer>>; }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function assertRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be an absolute path'); const resolved = path.resolve(root); if ([path.parse(resolved).root, '/etc', '/dev', '/proc', '/sys', '/run'].includes(resolved)) throw new Error(`Refusing unsafe root: ${resolved}`); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error(`root is not a directory: ${resolved}`); return resolved; }
async function exists(filePath: string): Promise<boolean> { try { await fs.lstat(filePath); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; } }
async function hasTool(name: string): Promise<boolean> { try { await execFileAsync(process.platform === 'win32' ? 'where.exe' : 'which', [name], { timeout: 3000 }); return true; } catch { return false; } }
export class EnvDoctorTool { readonly name = 'env_doctor'; readonly description = 'Diagnose local project environment: Node version, node_modules, npm scripts, key tools, and config files.'; async execute(input: unknown): Promise<ToolResult> { try { if (!isRecord(input)) return { success: false, error: 'Input must be an object' }; if (typeof input.root !== 'string' || input.root.trim() === '') return { success: false, error: 'root must be a non-empty absolute path' }; const root = await assertRoot(input.root); let npmScripts: string[] = []; let invalidManifest = false; const packagePath = path.join(root, 'package.json'); if (await exists(packagePath)) { assertWorkspaceFile(packagePath, 'read', root); let pkg: unknown;
    try { pkg = JSON.parse(await fs.readFile(packagePath, 'utf8')); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    invalidManifest = !isRecord(pkg);
    if (isRecord(pkg) && isRecord(pkg.scripts)) npmScripts = Object.keys(pkg.scripts).filter((key) => typeof (pkg.scripts as Record<string, unknown>)[key] === 'string').sort(); } const configFiles: string[] = []; for (const file of CONFIG_FILES) if (await exists(path.join(root, file))) configFiles.push(file); const data: EnvDoctorData = { root: cleanPreviewValue(root), nodeVersion: process.version, nodeModulesPresent: await exists(path.join(root, 'node_modules')), npmScripts: npmScripts.map(cleanPreviewValue), invalidManifest, tools: { git: await hasTool('git'), docker: await hasTool('docker') }, configFiles, lmResizer: await diagnoseLmResizer() }; const preview = new ToolPreview();
    const lm = data.lmResizer;
    if (lm) {
      lm.binary = cleanPreviewValue(lm.binary);
      lm.version = cleanPreviewValue(lm.version);
    }
    if (lm) preview.add(`LM Resizer (host): ${lm.binary}; tool-output=${lm.toolOutputSupported}; enabled=${lm.enabled}. ${lm.warning || ''}`.trim());
    preview.add('Host binaries may not be available in the Bash sandbox; use configured MCP integrations or the host observation optimizer.');
    if (invalidManifest) preview.add('Invalid package.json: npm scripts unknown.');
    for (const [name, available] of Object.entries(data.tools)) preview.add(`${name}: ${available ? 'present' : 'missing'}`);
    for (const file of configFiles) preview.add(`Config: ${file}`);
    for (const name of npmScripts) preview.add(`npm run ${name}`);
    const output = preview.render(`Node ${process.version}; ${invalidManifest ? 'unknown' : npmScripts.length} npm scripts; node_modules ${data.nodeModulesPresent ? 'present' : 'missing'}`, 'Use dep_inspect or view_file on package.json.');
    return { success: !invalidManifest, ...(invalidManifest ? { error: 'Invalid package.json: npm scripts unknown.' } : {}), output, data }; } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; } } }
export const ENV_DOCTOR_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'env_doctor', description: 'Diagnose project environment read-only.', parameters: { type: 'object', properties: { root: { type: 'string' } }, required: ['root'] } } };
