import { Command } from 'commander';
import { collectRuntimeStatus, type RuntimeStatus } from '../runtime/runtime-status.js';

export function hasRuntimeIdentityFailure(status: RuntimeStatus): boolean {
  if (!status.execution.verified) return true;
  if (status.manifest.present && !status.manifest.valid) return true;
  if (status.package.binMatchesInstallation === false) return true;
  if (status.installGuide.divergences.some((d) => d.severity === 'error')) return true;
  return status.alerts.includes('expected-version-mismatch')
    || status.alerts.includes('expected-revision-mismatch');
}

export function formatRuntimeStatus(status: RuntimeStatus): string {
  const { package: pkg, manifest, execution, installGuide, repository } = status;
  const binSummary = pkg.resolvedBinPath
    ? `${pkg.resolvedBinPath} (${pkg.binMatchesInstallation === false ? 'hors installation' : 'dans installation'})`
    : 'non observé';
  const manifestSummary = !manifest.present
    ? 'absent'
    : `${manifest.valid ? 'vérifié' : 'divergent'} (${manifest.version ?? 'version inconnue'} / ${manifest.revision ?? 'révision inconnue'}, dist ${manifest.distDigest.matched ? 'OK' : 'écart'} ${manifest.distDigest.attested?.slice(0, 12) ?? 'inconnu'}, binaires ${manifest.bins.matched === true ? 'OK' : manifest.bins.matched === false ? 'écart' : 'non attestés'}${manifest.mismatches.length > 0 ? `, écarts : ${manifest.mismatches.join(', ')}` : ''})`;
  const guideDetail = installGuide.status === 'not-present'
    ? 'aucun guide présent dans la racine inspectée'
    : `${installGuide.status} (${installGuide.observedFiles.join(', ')})`
      + (installGuide.divergences.length > 0
        ? ` — ${installGuide.divergences.map((d) => d.message).join(' ; ')}`
        : '');
  const lines = [
    `Paquet : ${pkg.name ?? 'inconnu'}@${pkg.version ?? 'inconnue'} (${pkg.layout}, Node ${pkg.enginesNode ?? 'non déclaré'}, binaire ${binSummary})`,
    `Manifeste : ${manifestSummary}`,
    `Code exécuté : ${execution.version ?? 'inconnue'} / ${execution.revision ?? 'révision inconnue'} (${execution.kind}, empreinte ${execution.verified ? 'vérifiée' : 'non vérifiée'}, provenance ${execution.revisionOrigin ?? 'inconnue'})`,
    `Guide d’installation : ${guideDetail}`,
    `Installation : ${execution.installationPath}`,
    `Dépôt : ${repository.path ?? 'inconnu'} / ${repository.revision ?? 'révision inconnue'} / modifications : ${repository.dirty === null ? 'inconnues' : repository.dirty ? 'oui' : 'non'}`,
    `Référence main : ${repository.mainRef ?? 'inconnue'} / avance : ${repository.mainAheadBy ?? 'inconnue'} commit(s)`,
    `Dernier appel effectif : ${status.lastEffectiveCall ? `${status.lastEffectiveCall.provider} / ${status.lastEffectiveCall.model ?? 'modèle inconnu'} (${status.lastEffectiveCall.observedAt})` : 'inconnu'}`,
    `Services (${status.servicesObservation}) :`,
    ...(status.services.length > 0
      ? status.services.map((service) => `  ${service.name} : ${service.state}, version ${service.version ?? 'inconnue'}, révision ${service.revision ?? 'inconnue'}`)
      : ['  aucun service connu observable']),
    `Options activées par environnement : ${status.environmentEnabled.join(', ') || 'aucune observée'}`,
  ];
  if (status.alerts.length > 0) lines.unshift(`ÉCARTS : ${status.alerts.join(', ')}`);
  return lines.join('\n');
}

export function createRuntimeCommand(): Command {
  const command = new Command('runtime').description('Observe the running installation and known services');
  command.command('status')
    .description('Show attested package, manifest, code identity, install-guide alignment and known services')
    .option('--json', 'Machine-readable output')
    .option('--expected-version <version>', 'Verify that executed and manifest versions match the expected value')
    .option('--expected-revision <revision>', 'Verify that executed and manifest revisions match the expected commit')
    .option('--check', 'Exit with status 1 if identity, manifest or expected checks fail')
    .action((options: {
      json?: boolean;
      expectedVersion?: string;
      expectedRevision?: string;
      check?: boolean;
    }) => {
      const status = collectRuntimeStatus({
        expectedVersion: options.expectedVersion,
        expectedRevision: options.expectedRevision,
      });
      process.stdout.write(`${options.json ? JSON.stringify(status, null, 2) : formatRuntimeStatus(status)}\n`);
      if (options.check && hasRuntimeIdentityFailure(status)) {
        process.exitCode = 1;
      }
    });
  return command;
}
