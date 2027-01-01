/**
 * Code Graph Persistence
 *
 * Save/load the KnowledgeGraph to `.codebuddy/code-graph.json`.
 * Lazy loading: graph is loaded on first access, not at startup.
 */

import fs from 'fs';
import path from 'path';
import { getKnowledgeGraph, KnowledgeGraph, type Triple } from './knowledge-graph.js';
import { logger } from '../utils/logger.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';
import { workspaceFileRefusal } from '../security/workspace-file-policy.js';
import { exactPath } from '../security/path-comparison.js';

const CODE_GRAPH_FILENAME = '.codebuddy/code-graph.json';

interface CodeGraphFile {
  version: 1;
  buildTime: string;
  tripleCount: number;
  triples: Triple[];
}

const graphOrigins = new WeakMap<KnowledgeGraph, { path: string; persisted: boolean; buildTime?: string }>();

function codeGraphPath(cwd: string): string {
  return path.resolve(cwd, CODE_GRAPH_FILENAME);
}

/** Prepare the shared graph for a fresh scan, including scans that skip disk writes. */
export function resetProjectCodeGraph(cwd: string): KnowledgeGraph {
  const graph = getKnowledgeGraph();
  graph.clear();
  graphOrigins.set(graph, { path: codeGraphPath(cwd), persisted: false });
  return graph;
}

/**
 * Save the knowledge graph to disk.
 */
export function saveCodeGraph(graph: KnowledgeGraph, cwd: string): void {
  const filePath = codeGraphPath(cwd);
  const dir = path.dirname(filePath);

  try {
    const refusal = workspaceFileRefusal(filePath, 'write', cwd);
    if (refusal) {
      logger.warn('CodeGraph: graph write refused', { error: refusal });
      return;
    }
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const data: CodeGraphFile = {
      version: 1,
      buildTime: new Date().toISOString(),
      tripleCount: graph.getStats().tripleCount,
      triples: graph.toJSON(),
    };

    writeJsonAtomicSync(filePath, data, { mode: 0o600 });
    graphOrigins.set(graph, { path: filePath, persisted: true, buildTime: data.buildTime });
    logger.debug(`CodeGraph: saved ${data.tripleCount} triples to ${CODE_GRAPH_FILENAME}`);
  } catch (err) {
    logger.debug('CodeGraph: failed to save', { err });
  }
}

/**
 * Where the triples of the shared graph instance came from. `path` is the
 * absolute graph file that was read, written or looked for.
 */
export interface CodeGraphProvenance {
  source: 'memory' | 'disk' | 'none';
  path?: string;
  buildTime?: string;
  tripleCount: number;
}

/**
 * Load the knowledge graph from disk into the given graph instance.
 * Returns true if loaded successfully, false otherwise.
 */
export function loadCodeGraph(graph: KnowledgeGraph, cwd: string): boolean {
  const filePath = codeGraphPath(cwd);

  try {
    const refusal = workspaceFileRefusal(filePath, 'read', cwd);
    if (refusal) {
      logger.warn('CodeGraph: graph read refused', { error: refusal });
      return false;
    }
    const data = readJsonAtomicSync<CodeGraphFile | null>(filePath, null, {
      isValid: (value): value is CodeGraphFile => Boolean(
        value && typeof value === 'object' &&
        (value as CodeGraphFile).version === 1 &&
        Array.isArray((value as CodeGraphFile).triples) &&
        (value as CodeGraphFile).triples.every(triple =>
          triple && typeof triple.subject === 'string' &&
          typeof triple.predicate === 'string' && typeof triple.object === 'string'
        )
      ),
    });
    if (!data) return false;

    graph.loadJSON(data.triples);
    graphOrigins.set(graph, {
      path: filePath,
      persisted: true,
      ...(typeof data.buildTime === 'string' ? { buildTime: data.buildTime } : {}),
    });
    logger.debug(`CodeGraph: loaded ${data.tripleCount} triples from ${CODE_GRAPH_FILENAME}`);
    return true;
  } catch (err) {
    logger.warn('CodeGraph: failed to load (file may be corrupted)', { error: String(err) });
    return false;
  }
}

/**
 * Read the active project's graph lazily. Queries for other roots use their own
 * graph so a missing file cannot expose a different project's cached triples.
 */
export function getProjectCodeGraph(cwd: string): { graph: KnowledgeGraph; provenance: CodeGraphProvenance } {
  const filePath = codeGraphPath(cwd);
  const shared = getKnowledgeGraph();
  const owner = graphOrigins.get(shared);
  const sharedPath = owner?.path ?? codeGraphPath(process.cwd());
  const graph = exactPath(sharedPath).same(filePath) ? shared : new KnowledgeGraph();
  const tripleCount = graph.getStats().tripleCount;
  if (tripleCount > 0) {
    return { graph, provenance: {
      source: 'memory', tripleCount,
      ...(owner?.persisted ? { path: owner.path, buildTime: owner.buildTime } : {}),
    } };
  }
  if (loadCodeGraph(graph, cwd)) {
    return { graph, provenance: {
      source: 'disk', path: filePath, tripleCount: graph.getStats().tripleCount,
      buildTime: graphOrigins.get(graph)?.buildTime,
    } };
  }
  return { graph, provenance: { source: 'none', path: filePath, tripleCount: 0 } };
}

/** One line for tool output: where the graph was read from. */
export function formatCodeGraphProvenance(provenance: CodeGraphProvenance): string {
  if (provenance.source === 'none') return `Graph source: no usable graph at ${provenance.path}`;
  const built = provenance.buildTime ? `, built ${provenance.buildTime}` : '';
  const origin = provenance.source === 'disk'
    ? `loaded from ${provenance.path}`
    : `in memory${provenance.path ? ` (last persisted file: ${provenance.path})` : ''}`;
  return `Graph source: ${provenance.tripleCount} triples ${origin}${built}`;
}

/**
 * Check if the code graph file exists.
 */
export function codeGraphExists(cwd: string): boolean {
  return fs.existsSync(codeGraphPath(cwd));
}
