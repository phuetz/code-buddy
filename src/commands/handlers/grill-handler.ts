import type { CommandHandlerResult } from './branch-handlers.js';
import { GrillSession, type GrillClient } from '../../grill/session.js';
import { createGrillClient, grillLanguage } from '../../grill/run.js';
import { redactGrillProse } from '../../grill/redaction.js';

/** Owned by each command handler; client identity separates conversations on other surfaces. */
export class GrillHandler {
  private readonly sessions = new WeakMap<GrillClient, Map<string, GrillSession>>();
  private fallback?: GrillClient;

  hasActive(client: GrillClient): boolean {
    return this.sessions.get(client)?.has(process.cwd()) ?? false;
  }

  async handle(args: string[], client?: GrillClient): Promise<CommandHandlerResult> {
    try {
      const first = args[0];
      if (first === 'help') return this.result('Grill : oui / yes, oui sauf Q3: …, retry après une panne, annuler / cancel.\n'
        + 'Accord : j’approuve le plan / approve plan ; autre fichier : approve plan as PLAN-grill.md.\n'
        + 'Avant accord : Q1: nouvelle réponse pour corriger une décision. /exit quitte.');
      if (!first) return this.result('/grill <idée> [--lang fr|en] ; /grill answer oui ; /grill cancel');
      const activeClient = client ?? (this.fallback ??= await createGrillClient());
      const key = process.cwd();
      let sessions = this.sessions.get(activeClient);
      if (!sessions) { sessions = new Map(); this.sessions.set(activeClient, sessions); }
      const session = sessions.get(key);
      if (first === 'answer' || first === 'cancel') {
        if (!session) throw new Error('Aucun entretien / No active interview');
        const text = await session.respond(first === 'cancel' ? 'cancel' : args.slice(1).join(' '));
        if (session.phase === 'approved' || session.phase === 'cancelled') sessions.delete(key);
        return this.result(text);
      }
      if (session) throw new Error('Entretien actif : /grill answer … ou /grill cancel');
      const tokens = [...args];
      const langIndex = tokens.indexOf('--lang');
      const language = langIndex < 0 ? 'fr' : grillLanguage(tokens.splice(langIndex, 2)[1] ?? '');
      const idea = tokens.join(' ').trim();
      const next = new GrillSession(activeClient, idea, key, language);
      sessions.set(key, next);
      return this.result(await next.start());
    } catch (error) {
      return this.result(error instanceof Error ? error.message : String(error), true);
    }
  }

  private result(content: string, failed = false): CommandHandlerResult {
    return { handled: true, failed, entry: { type: 'assistant', content: redactGrillProse(content), timestamp: new Date() } };
  }
}
