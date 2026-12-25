/**
 * flag_inconsistent_test — l'agent déclare qu'un test existant lui paraît faux
 * au lieu de le modifier. Le signalement est journalisé et relu par la boucle
 * (rapport de fin + instruction du Verifier).
 */

import type { ToolResult } from '../../types/index.js';
import { recordInconsistentTestFlag } from '../../agent/dev-loop/inconsistent-tests.js';
import type { ITool, ToolSchema, IToolMetadata, IValidationResult, ToolCategoryType, IToolExecutionContext } from './types.js';

export class FlagInconsistentTestTool implements ITool {
  readonly name = 'flag_inconsistent_test';
  readonly description =
    'Signale un test existant qui paraît faux ou contradictoire, SANS le modifier. ' +
    'À utiliser pendant buddy loop / /loop quand les tests existants sont en lecture seule. ' +
    'Le signalement est journalisé et remonté au Verifier ainsi qu\'au rapport de fin de boucle.';

  async execute(input: Record<string, unknown>, context?: IToolExecutionContext): Promise<ToolResult> {
    const file = typeof input.file === 'string' ? input.file.trim() : '';
    const testName = typeof input.test === 'string' ? input.test.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!file || !testName || !reason) {
      return { success: false, error: 'flag_inconsistent_test: `file`, `test` et `reason` sont requis' };
    }
    if (file.length > 500 || testName.length > 300 || reason.length > 2000) {
      return { success: false, error: 'flag_inconsistent_test: champ trop long' };
    }
    const cwd = context?.cwd && context.cwd.trim() ? context.cwd : process.cwd();
    const recorded = recordInconsistentTestFlag({ file, test: testName, reason, cwd });
    const warning = recorded.journaled
      ? ''
      : `\nAvertissement : le journal n'a pas pu être écrit (${recorded.warning ?? 'erreur'}). Le signalement reste en mémoire pour cette boucle.`;
    return {
      success: true,
      output:
        `Signalement enregistré : ${file} :: ${testName}. ` +
        `Ne modifie pas ce test. Il sera remonté au Verifier et dans le rapport de fin de boucle.${warning}`,
    };
  }

  getSchema(): ToolSchema {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Chemin du fichier de test (ne pas le modifier)' },
          test: { type: 'string', description: 'Nom du test ou de la suite qui paraît faux' },
          reason: { type: 'string', description: 'Pourquoi le test paraît contradictoire ou faux' },
        },
        required: ['file', 'test', 'reason'],
      },
    };
  }

  validate(input: unknown): IValidationResult {
    const record = (input ?? {}) as Record<string, unknown>;
    const errors: string[] = [];
    if (typeof record.file !== 'string' || !record.file.trim()) errors.push('`file` is required');
    if (typeof record.test !== 'string' || !record.test.trim()) errors.push('`test` is required');
    if (typeof record.reason !== 'string' || !record.reason.trim()) errors.push('`reason` is required');
    return errors.length > 0 ? { valid: false, errors } : { valid: true };
  }

  getMetadata(): IToolMetadata {
    return {
      name: this.name,
      description: this.description,
      category: 'utility' as ToolCategoryType,
      keywords: [
        'test', 'inconsistent', 'flag', 'signaler', 'faux', 'contradictoire',
        'read-only', 'lecture seule', 'verifier', 'loop',
      ],
      priority: 6,
      modifiesFiles: true,
      makesNetworkRequests: false,
      requiresConfirmation: false,
      effect: 'reversible',
      fleetSafe: false,
    };
  }

  isAvailable(): boolean {
    return true;
  }
}

export function createFlagInconsistentTestTools(): ITool[] {
  return [new FlagInconsistentTestTool()];
}
