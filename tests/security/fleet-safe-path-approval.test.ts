/**
 * Défaut bloquant n° 2 : `fleetSafe` n'approuve plus une lecture dont un
 * chemin est hors du workspace ou classé secret. Le drapeau reste celui de
 * l'exposition flotte.
 */
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NON_FILESYSTEM_PATH_ARGS,
  PermissionModeManager,
  TOOL_CALL_PATH_KEYS,
  pathsOfToolCall,
} from '../../src/security/permission-modes.js';
import { TOOL_METADATA } from '../../src/tools/metadata.js';

const workspace = path.join(os.tmpdir(), 'cb-bloque-secrets-workspace');
const outside = path.resolve(workspace, '..', 'cb-bloque-secrets-outside');
const tools = ['json_query', 'csv_preview', 'file_search', 'diff_files'] as const;

function decide(
  mode: 'default' | 'plan' | 'acceptEdits',
  tool: string,
  target: string,
) {
  return new PermissionModeManager({ mode }).checkPermission('execute', tool, {
    paths: [target],
    workspaceRoot: workspace,
  });
}

describe('fleetSafe path approval', () => {
  it('keeps fleetSafe as the fleet exposure flag', () => {
    for (const name of tools) {
      expect(TOOL_METADATA.find((tool) => tool.name === name)?.fleetSafe, name).toBe(true);
    }
  });

  it('asks in default mode for a secret path or a path outside the workspace', () => {
    for (const tool of tools) {
      const secret = decide('default', tool, path.join(workspace, '.env'));
      expect(secret.allowed, tool).toBe(true);
      expect(secret.prompted, `${tool} secret`).toBe(true);
      expect(secret.pathBoundary, `${tool} secret`).toBe('secret');

      const out = decide('default', tool, outside);
      expect(out.allowed, tool).toBe(true);
      expect(out.prompted, `${tool} outside`).toBe(true);
      expect(out.pathBoundary, `${tool} outside`).toBe('outside');
    }
  });

  it('refuses those paths in plan mode', () => {
    for (const tool of tools) {
      const secret = decide('plan', tool, path.join(workspace, '.env'));
      expect(secret.allowed, `${tool} secret`).toBe(false);
      expect(secret.pathBoundary, `${tool} secret`).toBe('secret');

      const out = decide('plan', tool, outside);
      expect(out.allowed, `${tool} outside`).toBe(false);
      expect(out.pathBoundary, `${tool} outside`).toBe('outside');
    }
  });

  it('asks in acceptEdits for the same sensitive paths', () => {
    const secret = decide('acceptEdits', 'csv_preview', path.join(workspace, '.env'));
    expect(secret.allowed).toBe(true);
    expect(secret.prompted).toBe(true);
    const out = decide('acceptEdits', 'diff_files', outside);
    expect(out.prompted).toBe(true);
  });

  it('still auto-approves an in-workspace path that is not a secret', () => {
    const notes = decide('default', 'json_query', path.join(workspace, 'notes.json'));
    expect(notes.allowed).toBe(true);
    expect(notes.prompted).toBe(false);
    expect(notes.pathBoundary).toBeUndefined();

    const inside = decide('plan', 'file_search', path.join(workspace, 'src'));
    expect(inside.allowed).toBe(true);
    expect(inside.prompted).toBe(false);
  });

  it('collects file and root, and skips the json_query dotted path', () => {
    expect(TOOL_CALL_PATH_KEYS).toEqual(expect.arrayContaining(['file', 'root']));
    expect(NON_FILESYSTEM_PATH_ARGS.json_query).toEqual(['path']);
    expect(pathsOfToolCall({ file: path.join(workspace, 'notes.json'), path: 'a.b' }, 'json_query'))
      .toEqual([path.join(workspace, 'notes.json')]);
    expect(pathsOfToolCall({ root: outside, left: 'a.txt', right: 'b.txt' }, 'diff_files'))
      .toEqual([outside, path.join(outside, 'a.txt'), path.join(outside, 'b.txt')]);
  });

  it('resolves diff_files operands under root and enforces sensitive and outside paths', () => {
    const root = path.join(os.homedir(), '.config', 'cb-fixture-only');
    const nestedSecret = path.join(root, 'private.pem');
    const safe = path.join(root, 'notes.txt');
    const paths = pathsOfToolCall({ root, left: 'private.pem', right: 'notes.txt' }, 'diff_files');
    expect(paths).toEqual([root, nestedSecret, safe]);
    for (const mode of ['default', 'plan'] as const) {
      const decision = new PermissionModeManager({ mode }).checkPermission('execute', 'diff_files', {
        paths, workspaceRoot: os.homedir(),
      });
      expect(decision.pathBoundary).toBe('secret');
      expect(mode === 'plan' ? decision.allowed : decision.prompted).toBe(mode !== 'plan');
    }
    const escaped = pathsOfToolCall({ root: workspace, left: '../outside.txt', right: path.join(workspace, 'ok.txt') }, 'diff_files');
    expect(escaped).toEqual([workspace, path.resolve(workspace, '../outside.txt'), path.join(workspace, 'ok.txt')]);
    expect(new PermissionModeManager({ mode: 'plan' }).checkPermission('execute', 'diff_files', {
      paths: escaped, workspaceRoot: workspace,
    }).pathBoundary).toBe('outside');
    const absoluteOutside = path.join(outside, 'absolute.txt');
    expect(pathsOfToolCall({ root: workspace, left: absoluteOutside, right: 'ok.txt' }, 'diff_files'))
      .toEqual([workspace, absoluteOutside, path.join(workspace, 'ok.txt')]);
    expect(pathsOfToolCall({ left: 'a.txt', right: 'b.txt' }, 'diff_files')).toEqual(['a.txt', 'b.txt']);
    expect(pathsOfToolCall({ root: workspace, left: 'a.txt', right: 'b.txt' }, 'other')).toEqual([workspace, 'a.txt', 'b.txt']);
  });

  it('still allows a fleetSafe read that carries no filesystem path', () => {
    // `tool_search` is `fleetSafe: true` with `effect: 'read'` and no path argument
    // (`web_search` has `effect: 'emission'`, gated out of `isReadOnlyTool` by lot 1).
    const decision = new PermissionModeManager({ mode: 'plan' }).checkPermission('tool_search', 'tool_search');
    expect(decision.allowed).toBe(true);
    expect(decision.prompted).toBe(false);
  });
});
