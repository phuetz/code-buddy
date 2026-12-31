/** Offline replay: no provider transport, no configured MCP connection. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { get_encoding } from 'tiktoken';
import { addMCPToolsToCodeBuddyTools, convertMCPToolToCodeBuddyTool, getMCPManager, getRelevantTools } from '../src/codebuddy/tools.js';
import { measureMCPPromptFootprint } from '../src/mcp/prompt-footprint.js';
import { mcpFixture } from '../tests/fixtures/cache-context/mcp-tools.js';
import { ContextManagerV2 } from '../src/context/context-manager-v2.js';
import { SegmentArchive } from '../src/context/segment-archive.js';
import { ContextExpandTool } from '../src/tools/context-expand-tool.js';
import { ToolLoopGuard } from '../src/agent/execution/tool-loop-guard.js';
import { ToolSearchTool } from '../src/tools/tool-search.js';
import type { CodeBuddyMessage } from '../src/codebuddy/client.js';

const encoder = get_encoding('cl100k_base');
const tokens = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const artifacts = process.env.CACHE_QA_ARTIFACTS;
const phase = process.env.QA_PHASE ?? 'green';
const manager = getMCPManager();
const originalTools = manager.getTools;
const previousThreshold = process.env.CODEBUDDY_MCP_DEFER_THRESHOLD;
const previousMcpDisabled = process.env.CODEBUDDY_DISABLE_MCP;
process.env.CODEBUDDY_DISABLE_MCP = 'true';
const mcp = [];
try {
  for (const servers of [0, 3, 10]) {
    const tools = mcpFixture(servers);
    // A fake server here is an in-memory catalog, not an external executable.
    manager.getTools = () => tools;
    if (previousThreshold === undefined) delete process.env.CODEBUDDY_MCP_DEFER_THRESHOLD;
    else process.env.CODEBUDDY_MCP_DEFER_THRESHOLD = previousThreshold;
    const exposed = addMCPToolsToCodeBuddyTools([]);
    const postRag = [];
    for (const threshold of [30, 10]) {
      process.env.CODEBUDDY_MCP_DEFER_THRESHOLD = String(threshold);
      const selection = await getRelevantTools('Look up records with filters', {
        maxTools: 15, alwaysInclude: tools.slice(0, 3).map(tool => tool.name),
      });
      const selectedMcp = selection.selectedTools.filter(tool => tool.function.name.startsWith('mcp__'));
      postRag.push({ threshold, selectedMcpTools: selectedMcp.length, tokens: tokens(selectedMcp),
        names: selectedMcp.map(tool => tool.function.name) });
    }
    let discoveryRecovered = null;
    if (tools.length) {
      const found = await new ToolSearchTool().execute({ query: tools[0]!.name, max_results: 1 });
      assert.equal(found.success, true);
      const discovered = (found.data as { tools: Array<{ parameters?: unknown }> }).tools[0];
      assert.deepEqual(discovered?.parameters, tools[0]!.inputSchema);
      discoveryRecovered = true;
    }
    mcp.push({ servers, tools: tools.length, fullSchemaTokens: tokens(tools.map(convertMCPToolToCodeBuddyTool)),
      exposedSchemaTokens: tokens(exposed), deferred: exposed.some(t => t.function.description?.startsWith('[Deferred]')),
      estimatedFullTokens: measureMCPPromptFootprint(tools).estimatedTokens,
      fullSchemaBytes: Buffer.byteLength(JSON.stringify(tools.map(convertMCPToolToCodeBuddyTool))),
      exposedSchemaBytes: Buffer.byteLength(JSON.stringify(exposed)),
      postRag, discoveryRecovered,
    });
  }
} finally {
  manager.getTools = originalTools;
  if (previousThreshold === undefined) delete process.env.CODEBUDDY_MCP_DEFER_THRESHOLD;
  else process.env.CODEBUDDY_MCP_DEFER_THRESHOLD = previousThreshold;
  if (previousMcpDisabled === undefined) delete process.env.CODEBUDDY_DISABLE_MCP;
  else process.env.CODEBUDDY_DISABLE_MCP = previousMcpDisabled;
}

const guard = new ToolLoopGuard();
const loop = [1, 2, 3].map(i => guard.observe({ name: 'view_file', argumentsJson: '{"path":"missing.ts"}', result: { success: false, error: `ENOENT attempt ${i}` } }));

const messages: CodeBuddyMessage[] = [{ role: 'system', content: 'You are a coding assistant. Preserve exact test evidence.' }];
for (let turn = 0; turn < 16; turn++) {
  const id = `read-${turn}`;
  messages.push({ role: 'user', content: `Inspect sample ${turn} and retain its build marker.` },
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'view_file', arguments: JSON.stringify({ path: `sample-${turn}.ts` }) } }] },
    { role: 'tool', tool_call_id: id, content: Array.from({ length: 230 }, (_, line) => `sample=${turn} line=${line} const field_${line} = "value_${turn}_${line}";${line === 0 ? ` BUILD_MARKER_${turn}=qa-${turn}-exact` : ''}`).join('\n') },
    { role: 'assistant', content: `Reviewed sample ${turn}. Continue the inspection.` });
}
messages.push({ role: 'user', content: 'Recall the exact build marker from the first inspection.' });
const input = JSON.stringify(messages);
// Demonstrate why compatible append-only snapshots remain opt-in: both
// compactors currently pin all system messages, including old snapshots.
const retentionContext = new ContextManagerV2({ maxContextTokens: 6000, responseReserveTokens: 1000 });
let snapshotRetention: { snapshots: number; outcome: string };
try {
  const snapshots: CodeBuddyMessage[] = [{ role: 'system', content: 'Stable application instructions' }];
  for (let i = 0; i < 10; i++) snapshots.push({ role: 'user', content: `turn ${i}` },
    { role: 'system', content: `<context type="runtime">${'runtime snapshot '.repeat(200)}</context>` },
    { role: 'assistant', content: 'Done' });
  snapshots.push({ role: 'user', content: 'Continue' });
  try {
    retentionContext.prepareMessages(snapshots);
    snapshotRetention = { snapshots: 10, outcome: 'prepared' };
  } catch (error) {
    snapshotRetention = { snapshots: 10, outcome: error instanceof Error ? error.message : String(error) };
  }
} finally { retentionContext.dispose(); }
const replay = [];
const previousZoom = process.env.CODEBUDDY_CONTEXT_ZOOM;
try {
  for (const zoom of [false, true]) {
    process.env.CODEBUDDY_CONTEXT_ZOOM = String(zoom);
    const root = mkdtempSync(join(tmpdir(), 'cache-context-replay-'));
    const archive = new SegmentArchive(root);
    const context = new ContextManagerV2({ maxContextTokens: 6000, responseReserveTokens: 1000,
      recentMessagesCount: 5, model: 'gpt-4', enableEnhancedCompression: true }, archive);
    try {
      const prepared = context.prepareMessages(structuredClone(messages));
      const ids = [...JSON.stringify(prepared).matchAll(/\[segment:([a-f0-9]{16})\]/g)].map(m => m[1]!);
      const tool = new ContextExpandTool({ archive });
      const expanded = await Promise.all(ids.map(segment_id => tool.execute({ segment_id, max_tokens: 8000 }, { cwd: root, sessionId: context.getSessionId() })));
      const recovered = expanded.some(r => r.success && r.output?.includes('BUILD_MARKER_0=qa-0-exact'));
      assert.equal(JSON.stringify(messages), input, 'replay must not mutate canonical history');
      if (zoom) assert.equal(recovered, true, 'context_expand must recover an exact old tool value');
      else assert.equal(ids.length, 0);
      replay.push({ zoom, inputTokens: tokens(messages), sentTokens: tokens(prepared), segmentIds: ids,
        archivedSegments: archive.list(context.getSessionId()).length, recovered,
        expandTokens: expanded.map(r => tokens(r.output)),
        currentRequestPreserved: prepared.some(m => m.content === messages.at(-1)!.content),
        canonicalHistoryUnchanged: JSON.stringify(messages) === input,
      });
    } finally { context.dispose(); rmSync(root, { recursive: true, force: true }); }
  }
} finally {
  if (previousZoom === undefined) delete process.env.CODEBUDDY_CONTEXT_ZOOM;
  else process.env.CODEBUDDY_CONTEXT_ZOOM = previousZoom;
  encoder.free();
}
const proof = { tokenizer: 'tiktoken cl100k_base; exact JSON tokenization, not provider billing',
  mcpFixture: '8 tools/server; 8 string parameters/tool; in-memory fake servers; before RAG', mcp,
  loop, snapshotRetention, replayFixtureSha256: createHash('sha256').update(input).digest('hex'), replay };
if (artifacts) {
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(join(artifacts, `03-04-benchmark-${phase}.json`), JSON.stringify(proof, null, 2));
}
console.log(JSON.stringify(proof, null, 2));
