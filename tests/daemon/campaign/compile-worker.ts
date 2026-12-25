import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/** Transpile the real source graph once: each crash still starts a fresh Node
 * process, without reloading the TypeScript loader a hundred times. All output
 * stays in the test directory and is removed by the store test's afterEach.
 */
export function compileCrashWorker(destination: string): string {
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  const entry = 'tests/daemon/campaign/crash-worker.ts';
  const visited = new Set<string>();
  function compile(relative: string): void {
    if (visited.has(relative)) return;
    visited.add(relative);
    const sourcePath = path.join(repository, relative);
    const source = fs.readFileSync(sourcePath, 'utf8');
    for (const imported of ts.preProcessFile(source).importedFiles) {
      if (!imported.fileName.startsWith('.')) continue;
      const dependency = path.join(path.dirname(relative), imported.fileName.replace(/\.js$/, '.ts'));
      compile(dependency);
    }
    const output = path.join(destination, relative.replace(/\.ts$/, '.js'));
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: sourcePath,
    }).outputText);
  }
  compile(entry);
  return path.join(destination, entry.replace(/\.ts$/, '.js'));
}
