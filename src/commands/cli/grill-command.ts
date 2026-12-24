import path from 'node:path';
import type { Command } from 'commander';
import type { ModelAccess } from '../../providers/model-access.js';

type LaunchAccess = (options: { model?: string; apiKey?: string; baseUrl?: string }) => Promise<ModelAccess>;

export function registerGrillCommand(program: Command, launchAccess: LaunchAccess): void {
  program.command('grill <idea>')
    .description('Interview an idea in decision rounds; approve before saving PLAN.md')
    .option('--answers <file>', 'JSON array of replies, including the displayed SHA-256 in final approval')
    .option('--lang <language>', 'fr | en', 'fr')
    .action(async (idea: string, options: { answers?: string; lang?: string }, command: Command) => {
      try {
        const { runGrill } = await import('../../grill/run.js');
        const global = command.optsWithGlobals<{ model?: string; directory?: string; apiKey?: string; baseUrl?: string }>();
        const answers = options.answers && path.resolve(options.answers);
        if (global.directory) process.chdir(global.directory);
        const complete = await runGrill(idea, { ...options, answers, access: await launchAccess(global) });
        if (!complete) process.exitCode = 1;
      } catch (error) {
        const { logger } = await import('../../utils/logger.js');
        const { redactGrillText } = await import('../../grill/redaction.js');
        logger.error(redactGrillText(error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    });
}
