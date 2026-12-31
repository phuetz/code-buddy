/**
 * Utility CLI commands: doctor, onboard, webhook
 *
 * Extracted from index.ts for modularity.
 */

import type { Command } from 'commander';
import { resolve } from 'path';
import { buildOllamaUpdatePlan, fetchOllamaStatus, runOllamaUpdatePlan } from '../ollama.js';
import { getOllamaBaseUrl } from '../../utils/ollama-url.js';

function resolveCommandDirectory(program: Command): string {
  const directory = (program.opts() as { directory?: string }).directory;
  return resolve(process.cwd(), directory || process.cwd());
}

/**
 * Register doctor, onboard, and webhook commands on the given program
 */
export function registerUtilityCommands(program: Command): void {
  // Doctor command
  program
    .command('doctor')
    .description('Diagnose Code Buddy environment, dependencies, and configuration')
    .option('-v, --verbose', 'Show all checks including passing ones')
    .option('--fix', 'Auto-fix issues that can be resolved automatically')
    .option('--json', 'Print a stable JSON report (includes the Integrations section)')
    .option('--offline', 'Skip every network call (live key checks, OAuth refresh, local runtime probes)')
    .option('--integrations', 'Also check LM Resizer, Code Explorer, MCP config, resource catalog and skills (no network)')
    .action(async (options: { verbose?: boolean; fix?: boolean; json?: boolean; offline?: boolean; integrations?: boolean }) => {
      const print = (message = '') => process.stdout.write(message + '\n');
      const { runDoctorChecks, runFixes, summarizeDoctorChecks } = await import('../../doctor/index.js');
      const cwd = resolveCommandDirectory(program);
      const offline = options.offline === true;
      const coreChecks = await runDoctorChecks(cwd, { offline });
      const withIntegrations = options.json === true || options.integrations === true;
      const integrationChecks = withIntegrations
        ? await (await import('../../doctor/integrations.js')).runIntegrationChecks(cwd)
        : [];
      const checks = [...coreChecks, ...integrationChecks];

      if (options.json) {
        const { buildDoctorJsonReport } = await import('../../doctor/integrations.js');
        const fixes = options.fix ? await runFixes(checks.filter((c) => c.fixable)) : undefined;
        const summary = summarizeDoctorChecks(checks);
        const report = buildDoctorJsonReport(checks, summary, { offline, ...(fixes ? { fixes } : {}) });
        print(JSON.stringify(report, null, 2));
        const readinessJson = checks.find((c) => c.name === 'AI provider ready');
        if (summary.errors > 0 || (readinessJson && readinessJson.status !== 'ok') || fixes?.some((f) => !f.success)) {
          process.exitCode = 1;
        }
        return;
      }

      print('\n🔍 Code Buddy Doctor\n');

      const icons = { ok: '✅', warn: '⚠️', error: '❌' };

      // Headline verdict: the first question a newcomer has is "can I chat yet?"
      const readiness = checks.find((c) => c.name === 'AI provider ready');
      if (readiness) {
        if (readiness.status === 'ok') {
          print(`  ✅ Ready to chat — a provider is configured (${readiness.message})`);
          print('     Start now:  buddy         (or try the demo:  buddy try)');
        } else {
          print(`  ⚠️  Not ready to chat yet — ${readiness.message}`);
        }
        print('');
      }

      for (const check of checks) {
        if (check.name === 'AI provider ready') continue; // already shown as the headline
        if (integrationChecks.length > 0 && check === integrationChecks[0]) print('\n  Integrations (no network):');
        if (options.verbose || integrationChecks.some(integration => integration === check) || check.status !== 'ok') {
          const fixTag = check.fixable ? ' [fixable]' : '';
          // An absent optional tool is not a warning (the summary does not
          // count it): do not give it the warning icon either.
          const icon = check.status === 'warn' && check.optional ? '○' : icons[check.status];
          print(`  ${icon} ${check.name}: ${check.message}${fixTag}`);
        }
      }

      const { passed: oks, warnings: warns, errors, optionalNotInstalled } =
        summarizeDoctorChecks(checks);
      const fixable = checks.filter(c => c.fixable).length;
      const readinessNeedsAttention = readiness !== undefined && readiness.status !== 'ok';

      const verdict = errors > 0 || readinessNeedsAttention ? 'Not ready to work (exit 1)' : 'Ready to work';
      print(`\n  ${options.fix && fixable > 0 ? 'Summary before fixes' : 'Summary'}: ${verdict} — ${oks} passed, ${warns} warnings, ${errors} errors`);
      if (optionalNotInstalled > 0) {
        print(`  ${optionalNotInstalled} optional item(s) unavailable (not required for basic chat)`);
      }
      if (fixable > 0 && !options.fix) {
        print(`  ${fixable} issue(s) can be auto-fixed with --fix`);
      }
      print('');

      if (options.fix && fixable > 0) {
        print('🔧 Running auto-fixes...\n');
        const fixResults = await runFixes(checks);

        for (const result of fixResults) {
          const icon = result.success ? '✅' : '❌';
          print(`  ${icon} [${result.action}] ${result.message}`);
        }

        const fixed = fixResults.filter(r => r.success).length;
        const failed = fixResults.filter(r => !r.success).length;
        print(`\n  Fix summary: ${fixed} fixed, ${failed} failed\n`);

        // A successful fix can resolve a fixable readiness warning (for
        // example, selecting an already-running Ollama). A missing provider
        // remains a real failure even if unrelated housekeeping was fixed.
        const unresolvedReadiness = readinessNeedsAttention && !readiness?.fixable;
        const notReady = failed > 0 || errors > 0 || unresolvedReadiness;
        print(`  Result after fixes: ${notReady ? 'Not ready to work (exit 1)' : 'Ready to work (exit 0)'}`);
        if (notReady) process.exitCode = 1;
      } else if (errors > 0 || readinessNeedsAttention) {
        // `doctor` is also useful in CI and scripts: a clear "not ready"
        // verdict must not look successful merely because the warnings are
        // non-fatal for an already-configured user.
        process.exitCode = 1;
      }
    });

  // Security Audit command
  program
    .command('security-audit')
    .description('Run a security audit of your Code Buddy environment')
    .option('--deep', 'Deep scan (git history, npm audit)')
    .option('--fix', 'Auto-fix file permission issues')
    .option('--json', 'Output as JSON')
    .action(async (options: { deep?: boolean; fix?: boolean; json?: boolean }) => {
      const { SecurityAuditor } = await import('../../security/security-audit.js');
      const auditor = new SecurityAuditor();
      let result = await auditor.audit(options.deep);
      let fixResult: Awaited<ReturnType<typeof auditor.fix>> | undefined;

      if (options.fix) {
        fixResult = await auditor.fix(result);
        result = await auditor.audit(options.deep);
        if (!options.json) {
          console.log(`\nFixed ${fixResult.fixed} permission issue(s).`);
          for (const err of fixResult.errors) {
            console.log(`  Error: ${err}`);
          }
          console.log('');
        }
      }

      if (options.json) {
        console.log(JSON.stringify({ ...result, ...(fixResult ? { fix: fixResult } : {}) }, null, 2));
      } else {
        console.log(SecurityAuditor.formatResult(result));
      }

      if (!result.passed || (fixResult?.errors.length ?? 0) > 0) process.exit(1);
    });

  // Onboard command
  program
    .command('onboard')
    .description('Interactive setup wizard for Code Buddy')
    .action(async () => {
      const { runOnboarding } = await import('../../wizard/onboarding.js');
      const result = await runOnboarding();
      if (!result) process.exitCode = 2;
    });

  const ollamaCommand = program
    .command('ollama')
    .description('Inspect or update the local Ollama runtime');

  ollamaCommand
    .command('status')
    .description('Show local Ollama version and models')
    .option('--url <url>', 'Ollama base URL', getOllamaBaseUrl())
    .option('--json', 'Output JSON')
    .action(async (options: { url: string; json?: boolean }) => {
      const status = await fetchOllamaStatus(options.url);
      if (options.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      console.log('\nOllama status\n');
      console.log(`  Base URL: ${status.baseUrl}`);
      console.log(`  Reachable: ${status.reachable ? 'YES' : 'NO'}`);
      console.log(`  Version: ${status.version ?? '(unknown)'}`);
      console.log(`  Models: ${status.models.length > 0 ? status.models.join(', ') : '(none)'}`);
      if (status.error) {
        console.log(`  Error: ${status.error}`);
      }
      console.log('');
    });

  ollamaCommand
    .command('update')
    .description('Run the official Ollama Windows update script')
    .option('--script-url <url>', 'Official installer/update script URL', 'https://ollama.com/install.ps1')
    .option('--repo-root <dir>', 'Repository root', resolveCommandDirectory(program))
    .action(async (options: { scriptUrl: string; repoRoot: string }) => {
      const plan = buildOllamaUpdatePlan({
        repoRoot: options.repoRoot,
        scriptUrl: options.scriptUrl,
      });

      if (!plan.supported) {
        console.error(plan.message);
        console.error(`Use the update script directly on Windows: ${plan.scriptPath}`);
        process.exit(1);
        return;
      }

      console.log(`Running Ollama updater: ${plan.scriptPath}`);
      await runOllamaUpdatePlan(plan);
      console.log('Ollama update completed.');
    });

  // Webhook command
  const webhookCommand = program
    .command('webhook')
    .description('Manage webhook triggers');

  webhookCommand
    .command('list')
    .description('List registered webhooks')
    .action(async () => {
      const { WebhookManager } = await import('../../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      const hooks = mgr.list();
      if (hooks.length === 0) {
        console.log('No webhooks registered.');
        return;
      }
      console.log('\nRegistered webhooks:\n');
      for (const h of hooks) {
        const status = h.enabled ? 'ON' : 'OFF';
        console.log(`  [${status}] ${h.name} (${h.id})`);
        console.log(`     Message: ${h.agentMessage}`);
        console.log(`     Secret: ${h.secret ? 'yes' : 'no'}\n`);
      }
    });

  webhookCommand
    .command('add <name> <message>')
    .description('Register a new webhook')
    .option('-s, --secret <secret>', 'HMAC secret for signature verification')
    .action(async (name: string, message: string, opts: { secret?: string }) => {
      const { WebhookManager } = await import('../../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      const hook = mgr.register(name, message, opts.secret);
      console.log(`\nWebhook registered: ${hook.id}`);
      console.log(`Trigger URL: POST /api/webhooks/${hook.id}/trigger\n`);
    });

  webhookCommand
    .command('remove <id>')
    .description('Remove a webhook')
    .action(async (id: string) => {
      const { WebhookManager } = await import('../../webhooks/webhook-manager.js');
      const mgr = new WebhookManager();
      if (mgr.remove(id)) {
        console.log('Webhook removed.');
      } else {
        console.log('Webhook not found.');
      }
    });
}
