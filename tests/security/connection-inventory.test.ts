/**
 * Two rules hold only if every file follows them: the connection is decided in one
 * place, and the settings of a project count only once it is approved. A new file
 * that decides by itself fails here. Go through the shared function; an exception
 * needs a reason, and an exception that no longer exists must be removed.
 */
import fs from 'node:fs';
import ts from 'typescript';
import { PROJECT_CONFIG } from '../../src/security/project-trust.js';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function sources(directory = 'src'): Array<{ file: string; code: string }> {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return sources(file);
    if (!/\.tsx?$/.test(entry.name) || /\.test\./.test(entry.name)) return [];
    return [{ file, code: fs.readFileSync(file, 'utf8').replace(/^\s*(?:\*|\/\/|\/\*).*$/gm, '') }];
  });
}

const BUILDS_CLIENT = /new CodeBuddy(?:Client|Agent)\(/;
const DECIDES_CONNECTION = /\b(?:detectProviderFromEnv|resolveProviderFromCatalog|resolveActiveProviderApiKey)\(|process\.env(?:\.|\[['"])\w*API_KEY/;

/** Files that find a provider by themselves and send it a request. */
const OWN_CONNECTION: Record<string, string> = {
  'src/index.ts': 'collects what the machine has for resolveModelAccess (launchAccess)',
  'src/commands/llm-provider-resolution.ts': 'collects what the machine has for resolveModelAccess (resolveCommandProvider)',
  'src/commands/try.ts': 'the demo has its own order; --base-url goes through resolveModelAccess',
  // Several providers on purpose, each with its own address.
  'src/fleet/peer-chat-client-factory.ts': 'one entry per peer',
  'src/agent/parallel/parallel-executor.ts': 'xAI only',
  'src/agent/autonomous/fleet-tick-handler.ts': 'the model chosen by the fleet for a task',
  // A task beside the session, with its own settings.
  'src/providers/auxiliary-llm.ts': 'CODEBUDDY_AUXILIARY_*, else the session',
  'src/providers/auxiliary-provider.ts': 'AUXILIARY_*, else the session',
  'src/sensory/error-watch-reaction.ts': 'local Ollama of the companion',
  'src/sensory/vision-reaction.ts': 'local Ollama of the companion',
  'src/tools/video/describe-frame.ts': 'local Ollama vision model',
  // Servers and embedded uses: the environment decides, not the command line.
  'src/server/agent-adapter.ts': 'buddy server',
  'src/ui/components/ApiKeyInput.tsx': 'the key typed on screen',
};

/** The other files of a project's `.codebuddy/`, with the reason why they are read without approval. */
const NEEDS_NONE: Record<string, string> = {
  // Text for the agent, like AGENTS.md: its tools keep their own confirmations.
  instructions: `BOOT.md CODEBUDDY.md CODEBUDDY_MEMORY.md CONTEXT.md GROK.md HANDOFF.md HEARTBEAT.md PLAN.md PROJECT_KNOWLEDGE.md README.md
    SOUL.md agents commands commands/deploy.md commands/example.md context.md instructions.md intro_hook.txt knowledge knowledge/README.md
    memory.md roles rules skills skills/bundled skills/managed skills/workspace specs`,
  // Run or used only when the user asks for it by name, with its own confirmation.
  'asked for by name': 'deploy.json docs-config.json lora lora/lisa lora/output openclaw/bridge pipelines',
  'a task queue; its commands need --verify': 'ai-colab-tasks.json ai-colab-worklog.json colab-tasks.json colab-worklog.json fleet-output presence.json',
  'webhooks: only an admin can trigger one, and it only returns its text': 'webhooks.json',
  'tokens encrypted with a key kept in the home folder': 'mcp-tokens.json',
  'choice among the servers, the models or the functions of the user': 'model-router.json',
  'path kept, never read': 'lsp-config.json',
  'legacy file, only diagnosed': 'config.json',
  'diagnostic names and personal server configuration': '.env user-settings.json server.env',
  'generated documents and task tracking': 'TOOLS.md specs/active.json tracks tracks.md',
  'local history and learning records': 'learning/skill-usage.json .extraction.lock learning/skill-writes.json learning/background-writes.json .extraction-state.json knowledge-graph.json cost-history.json',
  'state written by Code Buddy': `.tts-bank-work agent-memory approval-patterns.json backups bmp branches browser-vision cache cache/advanced
    cache/embedding-cache.json cache/llm-response-cache.json cache/semantic-cache.json cache/tool-cache.json camera checkpoints ckg-mirror
    code-graph-snapshot.json code-graph.json companion companion/* config conversation curator curator/latest.md daemon debug-exports debug.log
    diff-reviews.jsonl docs execute-code film-work inbound-pollers inconsistent-tests.jsonl index/workspace.bin intents kanban-board.json
    learning/pattern-library.json lesson-candidates.json lessons-vault lessons-vault/* media-generation/films media-generation/films/long-form
    media/tmp memento memory memory-flush.json memory/* messages/outbox.jsonl object-detections openclaw/bridge/* paper-qa/index plans
    plugins/git-pinned provider-health.json replays repoProfile.json science/experiment-variants.json screenshots self-improvement/*
    self-model/evolution.json sessions settings skill-candidates skill-candidates/learning skill-proposals skills-cache skills-lock.json sync tls
    tool-results tts tts-bank.txt user-model.json versions video video-analysis vision-analysis vision-train voice/.venv/bin/python workspaces worktrees`,
};

const PROJECT_ROOT = String.raw`(?:process\.cwd\(\)|\bcwd|[a-zA-Z.]*(?:projectRoot|projectDir|workDir|workdir|rootDir|repoRoot|workspaceRoot|baseDir|configDir|[wW]orkingDirectory|root|repoPath)\b[^,\n]*)`;
const PROJECT_FILE = new RegExp(String.raw`${PROJECT_ROOT},\s*['"]\.codebuddy['"]((?:,\s*['"][^'"]+['"])+)|['"]\.codebuddy/([\w./-]+)['"]|\|\| '\.codebuddy', '([\w.-]+)'`, 'g');
const READ = /^(?:readFile(?:Sync)?|readdir(?:Sync)?|readJson\w*|readToml\w*|readConfigFile|readCatalogueFile|loadConfigFile|loadJsonFile|readOnlyServersFromFile)$/;

/** Follow local path construction to the read itself. A check elsewhere in the module proves nothing. */
function directReads(file: string, code: string): string[] {
  if (!code.includes('.codebuddy') || !/read|loadJsonFile/.test(code)) return [];
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const values = new Map<string, string>();
  const found: string[] = [];
  function value(node: ts.Expression): string {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) return value(node.expression);
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => value(s.expression) + s.literal.text).join('');
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return value(node.left) + value(node.right);
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) return [value(node.left), value(node.right)].find(p => p.includes('.codebuddy')) ?? value(node.right);
    }
    if (ts.isCallExpression(node) && /^(join|resolve)$/.test(callee(node))) return node.arguments.map(value).join('/');
    if (/^(os\.)?homedir\(\)$/.test(node.getText(source))) return '~';
    return values.get(node.getText(source)) ?? '?';
  }
  function callee(node: ts.CallExpression): string {
    return (ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression).getText(source);
  }
  const functions = new Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression>();
  const tuples = new Map<string, ts.ArrayLiteralExpression>();
  const active = new Set<ts.Node>();
  function index(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = ts.isAsExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isArrayLiteralExpression(init)) tuples.set(node.name.getText(source), init);
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) functions.set(node.name.getText(source), init);
    }
    ts.forEachChild(node, index);
  }
  index(source);
  const lists = new Map<string, string[]>();
  function paths(node: ts.Expression): string[] {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      return [node.left, node.right].flatMap(side => paths(side).length ? paths(side) : [value(side)]).filter(p => p.includes('.codebuddy'));
    }
    if (ts.isConditionalExpression(node)) return [...paths(node.whenTrue), ...paths(node.whenFalse)];
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(value).filter(p => p.includes('.codebuddy'));
    return lists.get(ts.isCallExpression(node) ? callee(node) : node.getText(source)) ?? [];
  }
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const key = node.name.getText(source);
      values.set(key, value(node.initializer));
      lists.set(key, paths(node.initializer));
    }
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const result = node.body.statements.find(ts.isReturnStatement)?.expression;
      if (result) lists.set(node.name.text, paths(result));
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const binding = node.initializer.declarations[0].name;
      const key = binding.getText(source);
      const rows = ts.isArrayLiteralExpression(node.expression) ? node.expression : tuples.get(node.expression.getText(source));
      if (rows && ts.isArrayBindingPattern(binding)) {
        for (const row of rows.elements) {
          if (!ts.isArrayLiteralExpression(row)) continue;
          binding.elements.forEach((element, i) => {
            if (ts.isBindingElement(element) && row.elements[i]) values.set(element.name.getText(source), value(row.elements[i]));
          });
          visit(node.statement);
          for (const element of binding.elements) if (ts.isBindingElement(element)) values.delete(element.name.getText(source));
        }
        return;
      }
      const candidates = paths(node.expression);
      if (candidates.length) {
        for (const candidate of candidates) {
          values.set(key, candidate);
          visit(node.statement);
        }
        values.delete(key);
        return;
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      values.set(node.left.getText(source), value(node.right));
    }
    if (ts.isCallExpression(node)) {
      const fn = functions.get(callee(node));
      if (fn?.body && !active.has(fn) && node.arguments.some(arg => value(arg).includes('.codebuddy'))) {
        const saved = new Map(values);
        active.add(fn);
        fn.parameters.forEach((parameter, i) => {
          const arg = node.arguments[i] ?? parameter.initializer;
          values.set(parameter.name.getText(source), arg ? value(arg) : '?');
        });
        visit(fn.body);
        active.delete(fn);
        values.clear();
        saved.forEach((v, k) => values.set(k, v));
      }
      if (!fn && READ.test(callee(node)) && node.arguments[0]) {
        const arg = node.arguments[0];
        const alternatives = paths(arg);
        for (const path of alternatives.length ? alternatives : [value(arg)]) {
          const target = path.replaceAll('\\', '/');
          const name = target.split('.codebuddy/')[1];
          if (!target.startsWith('~/') && name) found.push(name);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

function projectFiles(code: string): string[] {
  return [...code.matchAll(PROJECT_FILE)].map(([, parts, file, name]) =>
    (parts ? [...parts.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]).join('/') : file ?? name ?? '').replace(/\/$/, ''));
}

describe('shared rules', () => {
  const all = sources().map(({ file, code }) => ({
    file, code, direct: file === 'src/security/project-file.ts' ? [] : directReads(file, code),
  }));

  it('no file outside the list finds a provider by itself', () => {
    const own = all.filter(({ file, code }) => DECIDES_CONNECTION.test(code)
      && (BUILDS_CLIENT.test(code) || (file.startsWith('src/commands/') && /\b(?:detectProviderFromEnv|resolveProviderFromCatalog)\(/.test(code))));
    expect(own.map(({ file }) => file).sort()).toEqual(Object.keys(OWN_CONNECTION).sort());
  });

  it('tracks paths through constants, nested joins and templates', () => {
    const code = [
      "const dir = '.codebuddy', file = 'channels.json';",
      "const base = path.join(folder, dir);",
      "fs.readFileSync(path.join(\n base, file));",
      'fs.promises.readFile(`${folder}/.codebuddy/settings.json`);',
      "readJsonAtomicSync(base + '/feature-flags.json');",
    ].join('\n');
    expect(directReads('sample.ts', code)).toEqual(['channels.json', 'settings.json', 'feature-flags.json']);
  });

  it('tracks both alternatives, local parameters, and tuple elements', () => {
    const code = [
      "function readIt(p: string) { return fs.readFileSync(p); }",
      "readIt(path.join(root, '.codebuddy', 'channels.json'));",
      "fs.readFileSync(path.join(root, '.codebuddy', 'settings.json') || fallback);",
      "fs.readFileSync(fallback ?? path.join(root, '.codebuddy', 'permissions.json'));",
      "for (const [label, p] of [['a', path.join(root, '.codebuddy', 'hooks.json')]]) fs.readFileSync(p);",
    ].join('\n');
    expect(directReads('sample.ts', code)).toEqual(['channels.json', 'settings.json', 'permissions.json', 'hooks.json']);
  });

  it('tracks a list of configuration paths returned to a loop', () => {
    const code = [
      "function files(file) { return file ? [file] : [path.join(root, '.codebuddy', 'channels.json'), path.join(root, '.codebuddy', 'settings.json')]; }",
      "for (const candidate of files(file)) fs.readFileSync(candidate);",
    ].join('\n');
    expect(directReads('sample.ts', code)).toEqual(['channels.json', 'settings.json']);
  });

  it('reads project configuration through the shared reader', () => {
    const protectedNames = [...PROJECT_CONFIG, 'PROJECT_KNOWLEDGE.md'];
    const reads = all.flatMap(({ file, direct }) => {
      const names = direct.filter(name =>
        protectedNames.some(item => name === item || name.startsWith(item + '/')));
      return names.length ? [[file, ...names.sort()].join(' ')] : [];
    });
    expect(reads).toEqual([]);
  });

  it('every file of a project is known, with or without approval', () => {
    const known = [...PROJECT_CONFIG, ...Object.values(NEEDS_NONE).flatMap((names) => names.split(/\s+/))];
    const isKnown = (name: string) => known.some((entry) => (entry.endsWith('/*') ? name.startsWith(entry.slice(0, -1)) : entry === name));
    const unknown = all.flatMap(({ file, code, direct }) =>
      [...projectFiles(code), ...direct.filter(name => !name.includes('?'))]
        .filter((name) => !isKnown(name)).map((name) => `${name} (${file})`));
    expect([...new Set(unknown)]).toEqual([]);
  });

  it('only one file writes a key and its address', () => {
    const writers = all.filter(({ code }) => /updateUserSetting\(\s*['"]baseURL|\bsetApiKey\(/.test(code)).map(({ file }) => file).sort();
    expect(writers).toEqual(['src/config/saved-key.ts', 'src/security/credential-manager.ts', 'src/tools/morph-editor.ts', 'src/voice/speech-recognition.ts']);
  });
});
