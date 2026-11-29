/** Compact discovery over the already-authorized MCP catalog. */
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema, safeParseAsync, getParseErrorMessage } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BM25Index } from '../tools/tool-search.js';
import { getActiveToolMetadata } from '../tools/metadata.js';

const USUAL_TOOLS = ['view_file', 'list_directory', 'search', 'read_file', 'find_symbols'];
const RESERVED_NAMES = new Set(['tool_search', 'tool_call']);

export class CompactMCPTools {
  private readonly tools = new Map<string, RegisteredTool>();
  private names: string[] = [];

  /**
   * Capture public registration handles, including the historical `.tool()`
   * registrations. The SDK still owns direct calls, resources and prompts.
   * No private SDK registry or request handler is accessed.
   */
  registrar(server: McpServer): McpServer {
    return new Proxy(server, {
      get: (target, property, receiver) => {
        if (property !== 'tool' && property !== 'registerTool') {
          return Reflect.get(target, property, receiver);
        }
        return (...args: unknown[]) => {
          const registered = Reflect.apply(target[property], target, args) as RegisteredTool;
          this.tools.set(String(args[0]), registered);
          return registered;
        };
      },
    });
  }

  isReserved(name: string): boolean {
    return RESERVED_NAMES.has(name);
  }

  private definition(name: string, tool: RegisteredTool): Tool {
    const input = normalizeObjectSchema(tool.inputSchema);
    const output = normalizeObjectSchema(tool.outputSchema);
    return {
      name,
      ...(tool.title ? { title: tool.title } : {}),
      description: tool.description,
      inputSchema: (input
        ? toJsonSchemaCompat(input, { strictUnions: true, pipeStrategy: 'input' })
        : { type: 'object', properties: {} }) as Tool['inputSchema'],
      annotations: tool.annotations,
      execution: tool.execution,
      _meta: tool._meta,
      ...(output ? { outputSchema: toJsonSchemaCompat(output, { strictUnions: true, pipeStrategy: 'output' }) as Tool['outputSchema'] } : {}),
    };
  }

  getDefinitions(): Tool[] {
    return this.names.flatMap(name => {
      const tool = this.tools.get(name);
      return tool?.enabled ? [this.definition(name, tool)] : [];
    });
  }

  getNames(): string[] {
    return this.getDefinitions().map(tool => tool.name);
  }

  install(server: McpServer, allowWrite: boolean): void {
    this.names = USUAL_TOOLS.filter(name => this.tools.has(name));
    const index = new BM25Index();
    const metadata = new Map(getActiveToolMetadata().map(tool => [tool.name, tool]));
    index.index([...this.tools].map(([name, tool]) => ({
      name, description: tool.description ?? '', keywords: metadata.get(name)?.keywords,
    })));

    this.tools.set('tool_search', server.registerTool('tool_search', {
      description: 'Search authorized Code Buddy tools by keyword (BM25). Returns names and input schemas for tool_call.',
      inputSchema: {
        query: z.string().min(1).max(4096),
        max_results: z.number().int().min(1).max(50).default(5),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ query, max_results }) => ({
      content: [{ type: 'text', text: JSON.stringify({
        tools: index.search(query, max_results).flatMap(result => {
          const tool = this.tools.get(result.name);
          return tool?.enabled ? [{ ...this.definition(result.name, tool), score: result.score }] : [];
        }),
      }) }],
    })));

    this.tools.set('tool_call', server.registerTool('tool_call', {
      description: 'Call an authorized Code Buddy tool by name with its original arguments, security checks and confirmation. Discover schemas with tool_search.',
      inputSchema: { name: z.string().min(1).max(256), arguments: z.record(z.unknown()).default({}) },
      annotations: { readOnlyHint: !allowWrite, destructiveHint: allowWrite, idempotentHint: false, openWorldHint: true },
    }, async ({ name, arguments: args }, extra): Promise<CallToolResult> => {
      const fail = (message: string): CallToolResult => ({ content: [{ type: 'text', text: message }], isError: true });
      if (RESERVED_NAMES.has(name)) return fail(`Recursive generic tool target refused: ${name}`);
      const tool = this.tools.get(name);
      if (!tool?.enabled) return fail(`Tool ${name} not found in authorized MCP catalog`);
      // All Code Buddy registrations are ordinary callbacks. Fail closed for a
      // future task handler rather than silently bypassing its task protocol.
      if (typeof tool.handler !== 'function') return fail(`Task tool ${name} requires a direct call`);
      try {
        let parsedArgs: unknown = undefined;
        if (tool.inputSchema) {
          const parsed = await safeParseAsync(normalizeObjectSchema(tool.inputSchema) ?? tool.inputSchema, args);
          if (!parsed.success) return fail(`Input validation error: Invalid arguments for tool ${name}: ${getParseErrorMessage(parsed.error)}`);
          parsedArgs = parsed.data;
        }
        // The very same registered callback enforces adapter validation,
        // workspace confinement, protected paths, shell sandbox and approval.
        const result = await Reflect.apply(tool.handler, undefined, tool.inputSchema ? [parsedArgs, extra] : [extra]) as CallToolResult;
        if (tool.outputSchema && !result.isError) {
          if (!result.structuredContent) return fail(`Output validation error: Tool ${name} provided no structured content`);
          const parsed = await safeParseAsync(normalizeObjectSchema(tool.outputSchema) ?? tool.outputSchema, result.structuredContent);
          if (!parsed.success) return fail(`Output validation error: ${getParseErrorMessage(parsed.error)}`);
        }
        return result;
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }));
    this.names.push('tool_search', 'tool_call');
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.getDefinitions() }));
  }
}
