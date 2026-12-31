import type { MCPTool } from '../../../src/mcp/types.js';

/** Synthetic catalogs: 8 tools/server, 8 described parameters/tool. No network. */
export function mcpFixture(serverCount: number): MCPTool[] {
  return Array.from({ length: serverCount }, (_, server) =>
    Array.from({ length: 8 }, (_, tool) => ({
      serverName: `fixture-${server}`,
      name: `mcp__fixture_${server}__lookup_${tool}`,
      description: 'Look up records in a deterministic QA catalog. Supports filtering, pagination and field selection. Returns records with stable identifiers; this fixture never accesses a real database.',
      inputSchema: {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: 8 }, (_, parameter) => [`filter_${parameter}`, {
          type: 'string', description: `Filter number ${parameter}: exact case-sensitive field value to match. Leave absent to return records without this constraint.`,
        }])),
        required: ['filter_0'],
      },
    })),
  ).flat();
}
