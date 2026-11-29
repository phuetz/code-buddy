import type { Command } from 'commander';

export function registerGrillCommand(program: Command): void {
  program.command('grill <idea>')
    .description('Interview an idea in decision rounds; approve before saving PLAN.md')
    .option('--answers <file>', 'JSON array of replies, including explicit final approval')
    .option('--lang <language>', 'fr | en', 'fr')
    .action(async (idea: string, options: { answers?: string; lang?: string }, command: Command) => {
      try {
        const { runGrill } = await import('../../grill/run.js');
        const global = command.optsWithGlobals<{ model?: string; directory?: string; apiKey?: string; baseUrl?: string }>();
        const complete = await runGrill(idea, { ...options, model: global.model, cwd: global.directory,
          apiKey: global.apiKey, baseURL: global.baseUrl });
        if (!complete) process.exitCode = 1;
      } catch (error) {
        const { logger } = await import('../../utils/logger.js');
        const { redactGrillText } = await import('../../grill/redaction.js');
        logger.error(redactGrillText(error instanceof Error ? error.message : String(error)));
        process.exitCode = 1;
      }
    });
}
