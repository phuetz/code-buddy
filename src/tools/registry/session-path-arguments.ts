import { fileURLToPath } from 'node:url';
import {
  resolveSessionPath,
  scopedSessionDirectory,
  sessionReplacesHost,
  sessionWritePath,
} from '../../workspace/workspace-isolation.js';
import { TOOL_ALIASES } from './tool-alias-map.js';

/**
 * - `read`, `write`: a path of this machine.
 * - `source`: the same as `read`, or an http(s) or data URL.
 * - `url`: an address the tool guards itself. A `file:` URL is still a path.
 * - `volume`: `host:container[:mode]`, or a named Docker volume.
 */
export type PathKind = 'read' | 'write' | 'source' | 'url' | 'volume';

interface PathDeclaration {
  /** Made absolute here: the tool does not know the session. */
  resolve?: Readonly<Record<string, PathKind>>;
  /** Checked here, resolved by the tool with the functions of `workspace-isolation`. */
  check?: Readonly<Record<string, PathKind>>;
  /** Looks like a path in the schema, and is not one the session must contain. */
  notPaths?: readonly string[];
}

const PATH = { path: 'read' } as const;
const ROOT = { root: 'read' } as const;
const EDITOR = { path: 'write', file_path: 'write', target_file: 'write', file: 'write' } as const;
const LSP_FILE = { file: 'read' } as const;

/**
 * Every argument of the built-in tools that looks like a path, by primary tool
 * name; `a.b` goes through objects and arrays. An inventory test compares this
 * table with the tools offered to the model: a new path must be declared here.
 */
export const PATH_ARGUMENTS: Readonly<Record<string, PathDeclaration>> = {
  a2a_call: { notPaths: ['contextId', 'peer'] },
  a2ui: { notPaths: ['component', 'component.props', 'components.props', 'data', 'dataPath', 'root', 'styles.fontFamily'] },
  app_server: { resolve: { cwd: 'read' }, check: { url: 'url' } },
  // The paths inside the patch are checked by apply_patch.
  apply_patch: { notPaths: ['patch'] },
  // `files` names members of the archive.
  archive: { check: { path: 'read', sources: 'read', output_dir: 'write', output_path: 'write' }, notPaths: ['files'] },
  audio: { check: PATH },
  browser: {
    resolve: { outputPath: 'write', files: 'read' },
    check: { url: 'url', ruleRedirectUrl: 'url' },
    notPaths: ['cdpUrl', 'fields', 'headers', 'rulePattern', 'ruleResponse', 'storageData'],
  },
  browser_navigate: { check: { url: 'url' } },
  browser_operator: { check: { sourceUrl: 'url' } },
  browser_vision: { check: { url: 'url' } },
  build_project: { resolve: ROOT },
  // Relative to `root`, which contains it.
  bundle_analyze: { resolve: ROOT, notPaths: ['distDir'] },
  camera_analyze: { resolve: { image_path: 'read' }, check: { output_path: 'write' } },
  camera_snapshot: { check: { output_path: 'write' } },
  canvas: { notPaths: ['config', 'element', 'element.content', 'element.style', 'position', 'size'] },
  clipboard: { check: PATH },
  code_explorer_ask: { notPaths: ['repo'] },
  code_graph: { notPaths: ['target'] },
  code_stats: { check: ROOT },
  codebase_map: { check: ROOT, notPaths: ['target'] },
  codebase_replace: { notPaths: ['glob'] },
  comfy_recipe: { check: { 'reference_images.path': 'read' } },
  community_search: { notPaths: ['sources'] },
  computer_control: {
    check: { exportAuditPath: 'write' },
    // The access depends on the action: the tool checks both paths for each one,
    // the steps of a macro included (ACTION_FILE_ACCESS).
    notPaths: ['filePath', 'policyOverrides', 'saveAsPath', 'steps'],
  },
  create_file: { check: EDITOR, notPaths: ['content'] },
  create_skill: { notPaths: ['env', 'name'] },
  create_todo_list: { notPaths: ['todos'] },
  cronjob: {
    resolve: {
      'command.cwd': 'read', 'preCheck.command.cwd': 'read', 'preCheck.paths': 'read',
      'watchdog.checks.command.cwd': 'read', 'watchdog.checks.repoDir': 'read',
    },
    // `watchdog.checks.path` only selects the disk whose free space is measured.
    notPaths: ['continuity.notes', 'preCheck', 'watchdog'],
  },
  csv_analyze: { check: PATH },
  csv_preview: { check: { file: 'read' } },
  delegate_agent: { resolve: { filePath: 'read', 'params.outputDir': 'write', 'params.outputFile': 'write' }, notPaths: ['params'] },
  dep_inspect: { check: ROOT },
  deploy: { check: { outputDir: 'write' }, notPaths: ['env'] },
  // An SSH key lives outside the project by nature; its content is never returned.
  device_manage: { notPaths: ['keyPath'] },
  diff_files: { resolve: ROOT, notPaths: ['left', 'right'] },
  docker: {
    resolve: { 'args.context': 'source', 'args.dockerfile': 'read', 'args.file': 'read', 'args.volumes': 'volume' },
    notPaths: ['args', 'args.env', 'args.image'],
  },
  document: { check: { path: 'read', output_dir: 'write' } },
  edit_file: { check: EDITOR, notPaths: ['code_edit', 'instructions'] },
  env_doctor: { check: ROOT },
  execute_code: { notPaths: ['env'] },
  exit_plan_mode: { notPaths: ['planSummary'] },
  export: { check: { output_path: 'write' }, notPaths: ['data'] },
  extension_forge: {
    notPaths: ['parameters', 'robustness_cases.expect_output', 'robustness_cases.input', 'sample',
      'validation_cases.expect_output', 'validation_cases.input'],
  },
  feishu_doc_read: { notPaths: ['doc_token'] },
  feishu_drive_add_comment: { notPaths: ['file_token', 'file_type'] },
  feishu_drive_list_comment_replies: { notPaths: ['file_token', 'file_type'] },
  feishu_drive_list_comments: { notPaths: ['file_token', 'file_type'] },
  feishu_drive_reply_comment: { notPaths: ['file_token', 'file_type'] },
  figma_import: { check: { jsonPath: 'read', json: 'read', outDir: 'write', out: 'write' }, notPaths: ['fileKey'] },
  file_search: { resolve: ROOT },
  find_bugs: { resolve: PATH },
  firecrawl_scrape: { check: { url: 'url' } },
  flag_inconsistent_test: { check: { file: 'read' } },
  format_project: { resolve: ROOT },
  generate_document: { check: { outputPath: 'write', output_path: 'write' } },
  git: { check: { 'args.file': 'read', 'args.files': 'read' }, notPaths: ['args'] },
  git_summary: { check: ROOT },
  gpu_media_job: { notPaths: ['payload'] },
  ha_call_service: { notPaths: ['data'] },
  http_probe: { check: { url: 'url' } },
  image_analyze: { resolve: { image_path: 'read' } },
  image_edit: { check: { image_path: 'read', mask_path: 'read' } },
  internet_scout_plan: { check: { sourceUrl: 'url' } },
  internet_scout_run: { check: { sourceUrl: 'url' } },
  // `path` is a path inside the JSON document.
  json_query: { check: { file: 'read' }, notPaths: ['path'] },
  kanban_link: { notPaths: ['target'] },
  knowledge_add: { notPaths: ['title'] },
  knowledge_graph: { notPaths: ['from', 'metadata', 'to'] },
  kubernetes: { resolve: { 'args.path': 'source' }, notPaths: ['args', 'args.context', 'args.data'] },
  lead_scout_enrichment_plan: { notPaths: ['sourceUrlField', 'websiteField'] },
  lead_scout_lesson_candidates: { notPaths: ['contactPathsThatWorked', 'context', 'scriptChanges'] },
  lead_scout_plan: { check: { localDatasetPaths: 'read' }, notPaths: ['customTarget', 'sources'] },
  lead_scout_run: { resolve: { localDatasetPaths: 'read', path: 'write' }, notPaths: ['customTarget'] },
  lessons_add: { notPaths: ['context'] },
  lessons_propose: { notPaths: ['context'] },
  license_check: { resolve: ROOT },
  lint_project: { resolve: ROOT },
  lisa_selfie: { notPaths: ['scene'] },
  list_directory: { check: PATH },
  lsp_code_action: { resolve: { file_path: 'read' } },
  lsp_definition: { check: LSP_FILE, notPaths: ['symbol'] },
  lsp_diagnostics: { check: LSP_FILE },
  lsp_hover: { check: LSP_FILE, notPaths: ['symbol'] },
  lsp_references: { check: LSP_FILE, notPaths: ['symbol'] },
  lsp_rename: { check: { file_path: 'write' } },
  lsp_symbols: { check: LSP_FILE },
  markdown_convert: { check: { source: 'source', output_path: 'write' } },
  meeting_notes: { check: { input_path: 'read', output_prefix: 'write' } },
  multi_edit: { check: EDITOR },
  // The detector and its Python are installed outside the project.
  object_detect: { resolve: { image_path: 'read', annotated_output_path: 'write' }, notPaths: ['model_path', 'python_path'] },
  ocr: { check: { path: 'read', paths: 'read' }, notPaths: ['region'] },
  ocr_extract: { resolve: { image_path: 'read' } },
  paper_qa: { resolve: { paths: 'read', path: 'read' } },
  pdf: { check: PATH },
  // Paths of the other machine, bounded there.
  peer_tool_invoke: { notPaths: ['args', 'args.file_path', 'args.path'] },
  process: { notPaths: ['args.input'] },
  project_map: { check: ROOT },
  qr: { check: PATH, notPaths: ['contact', 'url'] },
  reason: { notPaths: ['context'] },
  register_tool: { notPaths: ['params'] },
  relationship_context: { notPaths: ['evidence.url'] },
  resolve_conflicts: { check: { file_path: 'write' } },
  run_script: { notPaths: ['env', 'script'] },
  sbom_generate: { check: ROOT },
  scaffold_app: { resolve: { targetDir: 'write' }, notPaths: ['vars'] },
  scan_secrets: { resolve: PATH, notPaths: ['exclude'] },
  scan_vulnerabilities: { resolve: PATH },
  screenshot: { check: { outputPath: 'write' }, notPaths: ['region'] },
  search: { notPaths: ['exclude_pattern', 'file_types', 'include_pattern', 'query'] },
  // Relative to the sources of Code Buddy itself.
  self_describe: { notPaths: ['path'] },
  sessions_spawn: { notPaths: ['context'] },
  skill_manage: {
    check: { candidate_path: 'read', skill_root: 'read', workspace_skill_root: 'write' },
    // `file_path` is relative to the skill.
    notPaths: ['env', 'file_content', 'file_path', 'old_text'],
  },
  spawn_parallel_agents: { notPaths: ['tasks.context'] },
  spawn_subagent: { notPaths: ['context', 'tasks.context'] },
  spotify_playback: { notPaths: ['context_uri', 'offset'] },
  spotify_queue: { notPaths: ['uri'] },
  str_replace_editor: { check: EDITOR },
  submit_plan: { notPaths: ['plan_content'] },
  task_verify: { resolve: { workDir: 'read' } },
  test_runner: { resolve: ROOT },
  text_to_speech: { check: { output_path: 'write' } },
  todo_scan: { check: ROOT },
  // A link, a sentence that holds one, or a file: the tool tells them apart, then
  // takes the file in the session.
  understand_video: { notPaths: ['source'] },
  update_todo_list: { notPaths: ['updates'] },
  verify: { check: { url: 'url' } },
  video: { check: { path: 'read', output_dir: 'write' } },
  video_analyze: { resolve: { video_url: 'source' } },
  video_flow_handoff: {
    resolve: {
      approved_asset_root: 'read', approvedAssetRoot: 'read', 'shots.source_path': 'read', 'shots.sourcePath': 'read',
    },
    notPaths: ['handoff', 'plan', 'receipt', 'shots', 'source_plan_sha256'],
  },
  video_generate: { resolve: { image_url: 'source', reference_image_urls: 'source' } },
  video_long_form_plan: { notPaths: ['plan'] },
  video_quality_gate: { notPaths: ['clip_sha256', 'expected_video_sha256', 'report'] },
  // `output` is confined to the media folder of the session by the tool.
  video_stitch: { resolve: { clips: 'read', music: 'read', voiceover: 'read' }, notPaths: ['name', 'output', 'transitions'] },
  video_trailer_plan: { notPaths: ['plan'] },
  view_file: { check: { path: 'read', file_path: 'read', target_file: 'read', file: 'read' } },
  vision_analyze: { resolve: { image_path: 'read' } },
  web_fetch: { check: { url: 'url' } },
  web_scrape: { check: { url: 'url' }, notPaths: ['css'] },
  web_test: { check: { url: 'url' } },
  // Relative to the named repository, which contains it.
  workspace_read: { notPaths: ['path', 'repo'] },
  yb_send_dm: { resolve: { 'media_files.path': 'read' }, notPaths: ['message'] },
};

const REMOTE = /^(?:https?:\/\/|data:)/i;
const FILE_URL = /^file:/i;
/** Last word of a name that can only be a path. */
const PATH_NAME = /(?:^|[_\W]|(?<=[a-z0-9])(?=[A-Z]))(?:path|file|filename|filepath|dir|directory|folder|root|cwd|workdir)s?$/i;

function resolveOne(kind: PathKind, raw: string, tool: string): string {
  const value = raw.trim();
  if (kind === 'write') return sessionWritePath(value, tool);
  if (kind === 'source' && REMOTE.test(value)) return raw;
  if (kind === 'url') {
    if (FILE_URL.test(value)) resolveSessionPath(fileURLToPath(value), tool);
    return raw;
  }
  if (kind === 'volume') {
    // `C:\data:/data` keeps its drive letter.
    const split = /^([a-z]:[\\/][^:]*|[^:]+):(.+)$/i.exec(value);
    if (!split || !/[\\/]|^\.{1,2}$/.test(split[1]!)) return raw;
    return `${sessionWritePath(split[1]!, tool)}:${split[2]}`;
  }
  return resolveSessionPath(FILE_URL.test(value) ? fileURLToPath(value) : value, tool);
}

/** Copy of `value` with the strings at `keys` replaced; arrays are walked. */
function mapAt(value: unknown, keys: readonly string[], change: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item) => mapAt(item, keys, change));
  const [key, ...rest] = keys;
  if (key === undefined) return typeof value === 'string' && value.trim() ? change(value) : value;
  let record = value;
  if (typeof record === 'string' && /^\s*[[{]/.test(record)) {
    // Some tools also accept the object as JSON text.
    try { record = JSON.parse(record) as unknown; } catch { return value; }
    return mapAt(record, keys, change);
  }
  if (typeof record !== 'object' || record === null || !Object.hasOwn(record, key)) return record;
  return { ...record, [key]: mapAt((record as Record<string, unknown>)[key], rest, change) };
}

/**
 * Apply the declarations above to one call. Without a session the input is left
 * alone. A path outside the workspace throws when the session replaces the host.
 *
 * An argument that is named like a path and appears neither in the table nor in
 * the schema is an alias nobody declared: refused rather than guessed. When only
 * the schema knows it (extensions, authored tools), it is checked as a read.
 */
export function resolveSessionPathArguments(
  name: string,
  input: Record<string, unknown>,
  schemaKeys: readonly string[] = [],
): Record<string, unknown> {
  if (!scopedSessionDirectory()) return input;
  const tool = Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name]! : name;
  const { resolve = {}, check = {}, notPaths = [] } = Object.hasOwn(PATH_ARGUMENTS, tool) ? PATH_ARGUMENTS[tool]! : {};
  let resolved = input;
  for (const [key, kind] of Object.entries(resolve)) {
    resolved = mapAt(resolved, key.split('.'), (text) => resolveOne(kind, text, tool)) as Record<string, unknown>;
  }
  if (!sessionReplacesHost()) return resolved;
  for (const [key, kind] of Object.entries(check)) mapAt(input, key.split('.'), (text) => resolveOne(kind, text, tool));

  const declared = new Set([...Object.keys(resolve), ...Object.keys(check), ...notPaths]);
  for (const [key, value] of Object.entries(input)) {
    if (declared.has(key) || !PATH_NAME.test(key)) continue;
    mapAt(value, [], (text) => {
      if (schemaKeys.includes(key)) return resolveOne('source', text, tool);
      throw new Error(`${tool}: "${key}" is not a declared path argument, so it cannot be checked against the workspace. Use an argument of the tool schema.`);
    });
  }
  return resolved;
}
