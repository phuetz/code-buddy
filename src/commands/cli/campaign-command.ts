import type { Command } from 'commander';

/** Registered only with the opt-in. No executor/provider is imported by this CLI. */
export function registerCampaignCommands(fleet: Command): void {
  const campaign = fleet.command('campaign').description('Campagnes durables — socle sans exécution');
  campaign.command('import <source>')
    .description('Observer un lot historique en lecture seule')
    .requiredOption('--dir <path>', 'nouveau stockage de campagne')
    .requiredOption('--source-revision <sha>', 'révision cible Code Buddy figée')
    .action(async (source: string, opts: { dir: string; sourceRevision: string }) => {
      const { importHistorical } = await import('../../daemon/campaign/historical.js');
      const { CampaignStore } = await import('../../daemon/campaign/store.js');
      const c = importHistorical(source, { repository: 'code-buddy', revision: opts.sourceRevision, origin: 'declared' });
      new CampaignStore(opts.dir).admit(c, `import:${c.manifestHash}`);
      console.log(JSON.stringify({ campaignId: c.manifest.campaignId, manifestHash: c.manifestHash, states: c.lots.map(l => ({ lotId: l.manifest.lotId, state: l.state, verdict: l.verdict })) }, null, 2));
    });
  campaign.command('create <manifest>')
    .description('Admettre un manifeste natif validé, sans lancer de lot')
    .requiredOption('--dir <path>', 'nouveau stockage de campagne')
    .action(async (manifest: string, opts: { dir: string }) => {
      const { readFileSync } = await import('node:fs');
      const { parseCampaign } = await import('../../daemon/campaign/schema.js');
      const { CampaignStore } = await import('../../daemon/campaign/store.js');
      const c = parseCampaign(JSON.parse(readFileSync(manifest, 'utf8')));
      new CampaignStore(opts.dir).admit(c, `create:${c.manifestHash}`);
      console.log(JSON.stringify({ campaignId: c.manifest.campaignId, manifestHash: c.manifestHash }));
    });
  campaign.command('status')
    .description('Relire le journal et afficher la campagne')
    .requiredOption('--dir <path>', 'stockage de campagne')
    .action(async (opts: { dir: string }) => {
      const { CampaignStore } = await import('../../daemon/campaign/store.js');
      console.log(JSON.stringify(new CampaignStore(opts.dir).get(), null, 2));
    });
  campaign.command('export <destination>')
    .description('Restituer le format historique dans un nouveau dossier')
    .requiredOption('--dir <path>', 'stockage de campagne')
    .action(async (destination: string, opts: { dir: string }) => {
      const { CampaignStore } = await import('../../daemon/campaign/store.js');
      const { exportHistorical } = await import('../../daemon/campaign/historical.js');
      exportHistorical(new CampaignStore(opts.dir).get(), destination);
      console.log(JSON.stringify({ exported: true }));
    });
}
