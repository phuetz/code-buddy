/**
 * Every argument that looks like a path, in the tools really offered to the
 * model, must say what it is in PATH_ARGUMENTS. A forgotten one is a tool that
 * reads or writes in the directory of the application instead of the project.
 *
 * To fix a failure: declare the argument as `read`, `write`, `source` (path or
 * URL), `url` or `volume`, or list it in `notPaths` when it is no path at all.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { getAllCodeBuddyTools } from '../../src/codebuddy/tools.js';
import { getToolRegistry } from '../../src/tools/registry.js';
import { createAliasTools, createBuiltinPrimaryTools } from '../../src/tools/registry/index.js';
import { PATH_ARGUMENTS } from '../../src/tools/registry/session-path-arguments.js';
import { TOOL_ALIASES } from '../../src/tools/registry/tool-alias-map.js';

interface Schema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: Schema;
  properties?: Record<string, Schema>;
}

const PATH_WORDS = new Set(('path paths file files filename filenames filepath dir dirs directory directories folder root roots '
  + 'cwd workdir workspace source sources src dest destination target output input image images video videos audio database db '
  + 'clip clips music voiceover dockerfile context volume volumes url urls uri href repo repository archive document notebook '
  + 'dataset datasets lut font script manifest left right').split(' '));
const PATH_DESCRIPTION = /\b(path|file|director|folder|fichier|chemin|dossier|url)/i;

const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/);
const accepts = (schema: Schema | undefined, type: string): boolean => !schema?.type || [schema.type].flat().includes(type);

/** Dotted names of the suspicious arguments of a schema, nested ones included. */
export function suspiciousArguments(schema: Schema | undefined, prefix = ''): string[] {
  return Object.entries(schema?.properties ?? {}).flatMap(([name, property]) => {
    const key = `${prefix}${name}`;
    const isArray = [property.type].flat().includes('array');
    const value = isArray ? property.items : property;
    const text = !property.enum && !value?.enum && accepts(value, 'string');
    // An object without a description of its content may hide a path.
    const opaque = value?.type === 'object' && !value.properties;
    const looksLikePath = text && (words(name).some(word => PATH_WORDS.has(word)) || PATH_DESCRIPTION.test(property.description ?? ''));
    return [...(looksLikePath || opaque ? [key] : []), ...suspiciousArguments(value, `${key}.`)];
  });
}

const declared = (tool: string): string[] => {
  const { resolve = {}, check = {}, notPaths = [] } = PATH_ARGUMENTS[tool] ?? {};
  return [...Object.keys(resolve), ...Object.keys(check), ...notPaths];
};
const primary = (name: string) => (Object.hasOwn(TOOL_ALIASES, name) ? TOOL_ALIASES[name]! : name);

describe('path arguments of the offered tools', () => {
  const offered: Array<{ name: string; parameters: Schema }> = [];
  beforeAll(async () => {
    // Every built-in tool, whatever the system, the keys and the options of this
    // machine: a tool that is off here is on somewhere else.
    const adapters = createBuiltinPrimaryTools({
      includeWindowsTools: true, includeSelfImproveTools: true, includeContextZoomTools: true, includeControlTools: true,
    });
    for (const tool of [...adapters, ...createAliasTools(adapters)]) offered.push(tool.getSchema() as unknown as typeof offered[number]);
    // The model may receive another schema than the one of the adapter.
    await getAllCodeBuddyTools();
    const { tools } = getToolRegistry() as unknown as { tools: Map<string, { definition: { function: typeof offered[number] } }> };
    for (const { definition } of tools.values()) offered.push(definition.function);
    // Tools of the user, not of this repository.
    offered.splice(0, offered.length, ...offered.filter(tool => !/^(?:authored|mcp|plugin)__/.test(tool.name)));
  });

  it('reads the real list (witness)', () => {
    expect(new Set(offered.map(tool => tool.name)).size).toBeGreaterThan(200);
    expect(offered.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'view_file', 'browser', 'docker', 'kubernetes', 'paper_qa',
      // Off by default: a key, a workspace, an option or Windows turns them on.
      'edit_file', 'firecrawl_scrape', 'office_macro_execute', 'register_tool', 'workspace_read', 'context_expand',
    ]));
  });

  it('declares each of them', () => {
    const missing = offered.flatMap(({ name, parameters }) =>
      suspiciousArguments(parameters).filter(key => !declared(primary(name)).includes(key)).map(key => `${primary(name)}: ${key}`));
    expect([...new Set(missing)].sort()).toEqual([]);
  });

  it('declares no tool that is gone', () => {
    const names = new Set(offered.map(tool => primary(tool.name)));
    expect(Object.keys(PATH_ARGUMENTS).filter(name => !names.has(name))).toEqual([]);
  });

  it('declares each argument once', () => {
    for (const tool of Object.keys(PATH_ARGUMENTS)) expect(new Set(declared(tool)).size, tool).toBe(declared(tool).length);
  });
});

it('the detector sees nested, listed, opaque and described arguments', () => {
  const text = { type: 'string' };
  expect(suspiciousArguments({
    type: 'object',
    properties: {
      outputPath: text, clips: { type: 'array', items: text }, sourceUrl: text, note: { type: 'string', description: 'A folder to read' },
      args: { type: 'object' }, steps: { type: 'array', items: { type: 'object', properties: { file: text, label: text } } },
      count: { type: 'number', description: 'Number of files' }, target: { type: 'string', enum: ['a'] }, title: text,
    },
  })).toEqual(['outputPath', 'clips', 'sourceUrl', 'note', 'args', 'steps.file']);
});
