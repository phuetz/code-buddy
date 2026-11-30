/**
 * Every alias in TOOL_ALIASES must point to a tool that actually exists in the
 * built-in registry. An alias whose primary is missing was skipped in silence:
 * the name appeared in documentation and completions, and the call went nowhere.
 */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CANONICAL_NAME, TOOL_ALIASES, createAliasTools } from '../../src/tools/registry/tool-aliases.js';
import { TOOL_ALIASES as MAP_ALIASES } from '../../src/tools/registry/tool-alias-map.js';
import { createInteractiveToolAdapters } from '../../src/tools/registry/interactive-adapters.js';
import { getBuiltinToolNames, initializeToolRegistry } from '../../src/codebuddy/tools.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { filterToolNamesForSurface } from '../../src/config/feature-surface.js';
import type { ITool } from '../../src/tools/registry/types.js';
import { logger } from '../../src/utils/logger.js';
import { TOOL_METADATA } from '../../src/tools/metadata.js';
import { resetToolEffectWarningLatch, resolveToolEffect } from '../../src/tools/tool-effect.js';
import { ToolSearchTool, initToolSearchIndex } from '../../src/tools/tool-search.js';

describe('tool alias table invariant', () => {
  it('every alias target is an enabled built-in tool', () => {
    initializeToolRegistry();
    const enabled = new Set(
      getToolRegistry()
        .getEnabledTools()
        .map((t) => t.function.name),
    );
    const orphans = Object.entries(TOOL_ALIASES)
      .filter(([, primary]) => !enabled.has(primary))
      .map(([alias, primary]) => `${alias} → ${primary}`);
    expect(orphans, `aliases pointing to disabled/unregistered tools:\n${orphans.join('\n')}`).toEqual([]);
  });

  it('getBuiltinToolNames matches the active enabled built-in tool set (including tool_search and figma_import)', () => {
    const previousFirecrawl = process.env.FIRECRAWL_API_KEY;
    const previousMorph = process.env.MORPH_API_KEY;
    delete process.env.FIRECRAWL_API_KEY;
    delete process.env.MORPH_API_KEY;
    try {
      initializeToolRegistry();
      const builtin = getBuiltinToolNames();
      const expectedEnabledBuiltins = filterToolNamesForSurface(
        Array.from(
          new Set(
            getToolRegistry()
              .getEnabledTools()
              .map((t) => t.function.name)
              .filter(
                (name) =>
                  !name.startsWith('mcp__') &&
                  !name.startsWith('plugin__') &&
                  !name.startsWith('authored__'),
              ),
          ),
        ),
      );

      expect(builtin).toContain('tool_search');
      expect(builtin).toContain('figma_import');
      expect(builtin).not.toContain('firecrawl_search');
      expect(builtin).not.toContain('firecrawl_scrape');
      expect(builtin).not.toContain('edit_file');
      expect([...builtin].sort()).toEqual([...expectedEnabledBuiltins].sort());
    } finally {
      if (previousFirecrawl === undefined) delete process.env.FIRECRAWL_API_KEY;
      else process.env.FIRECRAWL_API_KEY = previousFirecrawl;
      if (previousMorph === undefined) delete process.env.MORPH_API_KEY;
      else process.env.MORPH_API_KEY = previousMorph;
    }
  });

  it('the alias map is Node-free so the Cowork renderer can import tool groups', () => {
    const mapSrc = readFileSync('src/tools/registry/tool-alias-map.ts', 'utf8');
    const groupsSrc = readFileSync('src/security/tool-policy/tool-groups.ts', 'utf8');
    expect(mapSrc).not.toMatch(/from ['"][^'"]*logger/);
    expect(mapSrc).not.toMatch(/from ['"]node:|from ['"]fs['"]|from ['"]os['"]/);
    expect(groupsSrc).not.toMatch(/registry\/tool-aliases\.js/);
    expect(groupsSrc).toMatch(/registry\/tool-alias-map\.js/);
    expect(MAP_ALIASES.file_read).toBe('view_file');
  });

  it('a missing primary is reported, not dropped in silence', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const fake = { name: 'view_file', description: '', schema: { type: 'object', properties: {} }, execute: async () => ({ success: true }) } as unknown as ITool;
    createAliasTools([fake]);
    expect(warn.mock.calls.some(([msg]) => String(msg).includes('skipped'))).toBe(true);
    warn.mockRestore();
  });

  it('CANONICAL_NAME preserves every alias per primary without Hermes/Codex collisions', () => {
    expect(CANONICAL_NAME.bash).toEqual(['terminal', 'shell_exec']);
    expect(CANONICAL_NAME.view_file).toEqual(['read_file', 'file_read']);
    expect(CANONICAL_NAME.create_file).toEqual(['write_file', 'file_write']);
    expect(CANONICAL_NAME.str_replace_editor).toEqual(['patch', 'file_edit']);
    expect(CANONICAL_NAME.search).toEqual(['search_files', 'search_code']);
    expect(CANONICAL_NAME.web_fetch).toEqual(['web_extract', 'browser_fetch']);

    const reverseTotal = Object.values(CANONICAL_NAME).reduce(
      (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
      0,
    );
    expect(reverseTotal).toBe(Object.keys(TOOL_ALIASES).length);
  });

  it('TOOL_ALIASES contains no self-aliases (such as search_multi → search_multi)', () => {
    const selfAliases = Object.entries(TOOL_ALIASES)
      .filter(([alias, primary]) => alias === primary)
      .map(([alias]) => alias);
    expect(selfAliases).toEqual([]);
    expect('search_multi' in TOOL_ALIASES).toBe(false);
  });

  it('removes the unused duplicate alias table in src/security/tool-policy/groups.ts', () => {
    expect(existsSync('src/security/tool-policy/groups.ts')).toBe(false);
  });

  it('every alias resolves to the same effect class as its target', () => {
    resetToolEffectWarningLatch();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const mismatches: string[] = [];
    for (const [alias, target] of Object.entries(TOOL_ALIASES)) {
      const aliasEffect = resolveToolEffect(alias);
      const targetEffect = resolveToolEffect(target);
      if (aliasEffect === 'unknown' || aliasEffect !== targetEffect) {
        mismatches.push(`${alias} → ${target}: ${aliasEffect} !== ${targetEffect}`);
      }
    }
    const missingEffectWarnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('missing effect class'),
    );
    warn.mockRestore();
    resetToolEffectWarningLatch();
    expect(missingEffectWarnings, 'alias effect warnings').toEqual([]);
    expect(mismatches, `alias effect drift:\n${mismatches.join('\n')}`).toEqual([]);
  });

  it('alias adapters inherit the target effect, fleetSafe and keywords, and are never more permissive', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const permissiveGit = {
      name: 'git',
      description: 'git',
      getSchema: () => ({ name: 'git', description: 'git', parameters: { type: 'object', properties: {} } }),
      execute: async () => ({ success: true }),
      getMetadata: () => ({
        name: 'git',
        description: 'git',
        category: 'git' as const,
        keywords: ['from-adapter'],
        priority: 7,
        effect: 'read' as const,
        fleetSafe: true,
      }),
    } as ITool;
    const view = {
      name: 'view_file',
      description: 'view',
      getSchema: () => ({ name: 'view_file', description: 'view', parameters: { type: 'object', properties: {} } }),
      execute: async () => ({ success: true }),
      getMetadata: () => ({
        name: 'view_file',
        description: 'view',
        category: 'file_read' as const,
        keywords: ['from-adapter'],
        priority: 10,
      }),
    } as ITool;
    const aliases = createAliasTools([permissiveGit, view]);
    const shellGit = aliases.find((tool) => tool.name === 'shell_git');
    const fileRead = aliases.find((tool) => tool.name === 'file_read');
    warn.mockRestore();
    expect(shellGit).toBeDefined();
    expect(fileRead).toBeDefined();
    const gitMeta = shellGit!.getMetadata();
    const readMeta = fileRead!.getMetadata();
    const gitCatalog = TOOL_METADATA.find((entry) => entry.name === 'git');
    const viewCatalog = TOOL_METADATA.find((entry) => entry.name === 'view_file');
    expect(gitMeta.effect).toBe(gitCatalog?.effect);
    expect(gitMeta.fleetSafe === true).toBe(gitCatalog?.fleetSafe === true);
    expect(readMeta.effect).toBe(viewCatalog?.effect);
    expect(readMeta.fleetSafe === true).toBe(viewCatalog?.fleetSafe === true);
    for (const keyword of viewCatalog?.keywords ?? []) {
      expect(readMeta.keywords).toContain(keyword);
    }
    expect(readMeta.keywords).toContain('alias');
    expect(readMeta.keywords).toContain('from-adapter');
    for (const keyword of gitCatalog?.keywords ?? []) {
      expect(gitMeta.keywords).toContain(keyword);
    }
  });

  it('registry fleetSafe of an alias equals its target and is never more permissive', () => {
    initializeToolRegistry();
    const registry = getToolRegistry();
    const morePermissive: string[] = [];
    for (const [alias, target] of Object.entries(TOOL_ALIASES)) {
      const aliasSafe = registry.isFleetSafe(alias);
      const targetSafe = registry.isFleetSafe(target);
      if (aliasSafe !== targetSafe) {
        morePermissive.push(`${alias} fleetSafe=${aliasSafe} → ${target} fleetSafe=${targetSafe}`);
      }
    }
    expect(morePermissive, morePermissive.join('\n')).toEqual([]);
  });

  it('tool_search reports an alias with the effect class of its target', async () => {
    resetToolEffectWarningLatch();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    initToolSearchIndex([
      { name: 'git', description: 'Execute Git version control operations', keywords: ['git'] },
      { name: 'shell_git', description: '[alias → git] Execute Git version control operations', keywords: ['git'] },
    ]);
    const result = await new ToolSearchTool().execute({ query: 'shell_git', max_results: 5 });
    const effects = (result.data as { effects?: Record<string, string> } | undefined)?.effects;
    const missingEffectWarnings = warn.mock.calls.filter((call) =>
      String(call[0]).includes('missing effect class'),
    );
    warn.mockRestore();
    resetToolEffectWarningLatch();
    expect(result.success).toBe(true);
    expect(effects?.shell_git).toBe(effects?.git);
    expect(effects?.shell_git).toBe('emission');
    expect(missingEffectWarnings).toEqual([]);
  });

  it('exposes and dispatches terminate consistently across catalog and interactive adapters', () => {
    initializeToolRegistry();
    const enabled = getToolRegistry()
      .getEnabledTools()
      .map((t) => t.function.name);
    const interactive = createInteractiveToolAdapters().map((t) => t.name);
    expect(enabled).toContain('terminate');
    expect(interactive).toContain('terminate');
  });
});
