import { Command } from 'commander';
import { HarnessRegistry } from '../fleet/harness/registry.js';
import { requireHarness } from '../fleet/harness/family.js';
export function createHarnessCommand(): Command {
  const command = new Command('harness').description('Harnais de flotte opt-in, consultation sans écriture');
  command.option('--root <directory>', 'Racine des lots (défaut : partage vidéo du dossier personnel)');
  const registry = (): HarnessRegistry => { requireHarness(); return new HarnessRegistry(command.opts<{ root?: string }>().root); };
  const read = async (context: string, action: () => Promise<void>): Promise<void> => {
    try {
      await registry().validateRoot();
      await action();
    } catch (error) {
      const detail = (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? 'lot ou fichier introuvable' : (error as Error).message;
      console.error(`harness : ${context} : ${detail}`);
      process.exitCode = 1;
    }
  };
  command.command('show <lot>').description('Afficher un lot et ses verdicts')
    .action((lot: string) => read('lot non consultable', async () => { console.log(JSON.stringify(await registry().show(lot), null, 2)); }));
  command.command('list').description('Lister les lots directs de la racine')
    .action(() => read('registre non consultable', async () => { console.log(JSON.stringify(await registry().list(), null, 2)); }));
  command.command('status').description('Compter les statuts et les fichiers illisibles')
    .action(() => read('registre non consultable', async () => {
      const lots = await registry().list();
      const counts: Record<string, number> = {};
      for (const lot of lots) { const key = 'error' in lot ? 'unreadable' : lot.status; counts[key] = (counts[key] ?? 0) + 1; }
      console.log(JSON.stringify({ total: lots.length, counts }, null, 2));
    }));
  return command;
}
