// Real Electron IPC acceptance for M03. The caller owns an isolated profile and HOME.
import fs from 'node:fs';
import path from 'node:path';

export async function verifyStudioFiles(page, userData, outputDirectory) {
  const root = path.join(userData, 'default_working_dir', 'm03-files');
  const outside = path.join(path.dirname(userData), 'm03-outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'private.txt'), 'QA original');
  fs.symlinkSync(outside, path.join(root, 'outside-link'), 'dir');
  try {
    const result = await page.evaluate(async ({ root, outside }) => {
      const files = window.electronAPI.studio.files;
      const rejected = {};
      for (const [method, args] of [
        ['read', ['private.txt']], ['write', ['private.txt', 'forbidden']],
        ['list', []], ['create', ['..new']],
        ['rename', ['private.txt', '..renamed']], ['delete', ['private.txt']],
      ]) {
        rejected[method] = await files[method](outside, ...args);
      }
      const written = await files.write(root, '..env.example', 'QA safe');
      const read = await files.read(root, '..env.example');
      const tree = await files.list(root);
      const created = await files.create(root, '..new');
      const renamed = await files.rename(root, '..new', '..renamed');
      const deleted = await files.delete(root, '..renamed');
      const escaped = await files.write(root, 'outside-link/escape.txt', 'forbidden');
      return { rejected, written, read, tree, created, renamed, deleted, escaped };
    }, { root, outside });
    result.externalUnchanged = fs.readFileSync(path.join(outside, 'private.txt'), 'utf8') === 'QA original';
    result.noExternalWrite = !fs.existsSync(path.join(outside, 'escape.txt'));
    result.deletedOnDisk = !fs.existsSync(path.join(root, '..renamed'));
    fs.mkdirSync(outputDirectory, { recursive: true });
    fs.writeFileSync(path.join(outputDirectory, 'ipc-files.json'), JSON.stringify(result, null, 2));
    const allowed = [result.written, result.created, result.renamed, result.deleted];
    if (Object.values(result.rejected).some(r => r.ok !== false)
      || allowed.some(r => !r.ok) || result.read.data !== 'QA safe'
      || !result.tree.data?.some(node => node.path === '..env.example')
      || result.escaped.ok || !result.externalUnchanged || !result.noExternalWrite || !result.deletedOnDisk) {
      throw new Error('M03 Studio file IPC acceptance failed; inspect ipc-files.json');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}
