import { ConfirmationService, type ConfirmationOptions, type ConfirmationResult } from '../../utils/confirmation-service.js';
import { hasApprovalAuthority } from '../auth/approval-scope.js';
import { setSharedQuestionUIProvider } from '../../tools/ask-user-question-tool.js';
import { getSharedQuestionHub, questionText } from '../questions/runtime.js';
import type { QuestionClass, QuestionChoice, SharedQuestion } from '../questions/question-hub.js';
import type { wireMobileConfirmationBridge } from './confirmation-bridge.js';
import type { WebSocketExtensionRegistration } from './handler.js';

// This is an additional veto, not a semantic authorization system. Unclassified
// arbitrary tools are phone-only; their caller must supply the trusted class.
export function isMoneyQuestion(text: string): boolean {
  return /\b(achat\w*|achet\w*|argent|pai\w*|payer|virement\w*|bancaire\w*|purchase\w*|payment\w*|buy|checkout|transfer\w*|stripe|paypal)\b/i.test(text);
}
export function confirmationClass(options: ConfirmationOptions): QuestionClass {
  if (isMoneyQuestion(JSON.stringify(options))) return 'argent';
  if (options.questionClass) return options.questionClass;
  if (['write_file', 'edit_file', 'str_replace', 'create_file', 'delete_file'].includes(options.toolName ?? '')) {
    return options.riskLevel === 'high' || options.riskLevel === 'critical' ? 'irreversible' : 'confirmation';
  }
  return 'argent'; // Phone only for unclassified shell/network actions.
}

export function wireSharedQuestionBridge(deps: Parameters<typeof wireMobileConfirmationBridge>[0]): () => void {
  const hub = getSharedQuestionHub();
  const waiting = new Map<string, { resolve: (q: SharedQuestion) => void;
    timer: ReturnType<typeof setTimeout>; recipients: Set<string>; tool: string; risk: string }>();
  const settled = new Map<string, { recipients: Set<string>; status: string }>();
  let closed = false;
  const emitPrompt = (q: SharedQuestion, recipients: Set<string>, tool: string, risk: string) => {
    deps.broadcast({ type: 'confirmation_required', payload: { id: q.id, tool, summary: q.texte, risk,
      classe: q.classe, choix: q.choix, expiresAt: q.expiresAt }, timestamp: new Date().toISOString() },
    'tools', target => recipients.has(target.id));
  };
  const settle = (q: SharedQuestion): void => {
    if (q.status === 'pending') return;
    const entry = waiting.get(q.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    waiting.delete(q.id);
    settled.set(q.id, { recipients: entry.recipients, status: q.status });
    if (settled.size > 128) settled.delete(settled.keys().next().value!);
    entry.resolve(q);
    deps.broadcast({ type: 'confirmation_resolved', payload: { id: q.id, status: q.status },
      timestamp: new Date().toISOString() }, 'tools', target => entry.recipients.has(target.id));
  };
  const unsubscribe = hub.subscribe(settle);

  async function present(texte: string, choix: QuestionChoice[], classe: QuestionClass, tool: string, risk: string): Promise<SharedQuestion> {
    if (closed) throw new Error('Question bridge closed');
    const timeout = Number(process.env.CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS ?? 30_000);
    const expiresAt = Date.now() + (Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 86_400_000) : 30_000);
    const q = await hub.publish({ texte: questionText(texte), choix, classe, expiresAt });
    if (closed) { await hub.finish(q.id, 'cancelled'); throw new Error('Question bridge closed'); }
    return new Promise<SharedQuestion>((resolve, reject) => {
      const recipients = new Set(deps.collectApprovalSurfaceIds());
      const timer = setTimeout(() => {
        void hub.finish(q.id, 'expired').catch(() => {
          waiting.delete(q.id);
          reject(new Error('Question store unavailable'));
        });
      }, Math.max(0, q.expiresAt - Date.now()));
      timer.unref();
      waiting.set(q.id, { resolve, timer, recipients, tool, risk });
      emitPrompt(q, recipients, tool, risk);
      // An answer given between publication and this waiter sent its event to
      // nobody. Reads are serialised with writes: a later change still emits.
      void hub.get(q.id).then((latest) => { if (latest) settle(latest); }).catch(() => undefined);
    });
  }

  const handle: WebSocketExtensionRegistration['handle'] = async (ctx, payload) => {
    const error = (code: string): void => { ctx.send({ type: 'error', error: { code, message: code }, timestamp: new Date().toISOString() }); };
    if (ctx.principal.anonymousRemote || !ctx.principal.scopes.length) return error('UNAUTHORIZED');
    if (!ctx.principal.scopes.includes('tools')) return error('FORBIDDEN');
    if (!hasApprovalAuthority(ctx.principal)) return error('FORBIDDEN');
    const body = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    const id = typeof body.id === 'string' ? body.id : '';
    const entry = waiting.get(id);
    if (!entry) {
      const previous = settled.get(id);
      return error(previous?.recipients.has(ctx.connectionId)
        ? previous.status === 'answered' ? 'ALREADY_ANSWERED' : previous.status.toUpperCase()
        : 'UNKNOWN_CONFIRMATION');
    }
    if (!entry.recipients.has(ctx.connectionId)) return error('FORBIDDEN');
    const choice = typeof body.choix === 'string' ? body.choix
      : typeof body.approved === 'boolean' ? body.approved ? 'yes' : 'no' : '';
    try {
      const result = await hub.answer(id, choice, 'android');
      if (result.status !== 'accepted') error(result.status.toUpperCase());
    } catch { error('QUESTION_UNAVAILABLE'); }
  };
  const unregister = deps.registerExtension({ type: 'confirmation_response', bypassLane: true, handle });
  const unregisterReplay = deps.registerExtension({ type: 'questions_pending', bypassLane: true, handle: async ctx => {
    if (ctx.principal.anonymousRemote || !hasApprovalAuthority(ctx.principal)
      || !deps.collectApprovalSurfaceIds().includes(ctx.connectionId)) return;
    for (const q of await hub.listPending()) {
      const entry = waiting.get(q.id);
      if (!entry) continue;
      entry.recipients.add(ctx.connectionId);
      emitPrompt(q, new Set([ctx.connectionId]), entry.tool, entry.risk);
    }
  } });

  const bridge = async (options: ConfirmationOptions): Promise<ConfirmationResult | null> => {
    const classe = confirmationClass(options);
    if (classe === 'argent' && deps.collectApprovalSurfaceIds().length === 0) return null;
    try {
      const q = await present(`${options.operation}: ${options.filename}`,
        [{ id: 'yes', texte: 'Confirmer' }, { id: 'no', texte: 'Refuser' }], classe,
        options.toolName ?? options.operation, options.riskLevel ?? 'medium');
      return q.answer ? { confirmed: q.answer.choix === 'yes' }
        : { confirmed: false, feedback: q.status === 'expired' ? 'Confirmation timed out' : 'Confirmation cancelled' };
    } catch { return { confirmed: false, feedback: 'Question store unavailable' }; }
  };
  ConfirmationService.getInstance().setWsApprovalBridge(bridge);
  ConfirmationService.getInstance().setWsBridgeRestorer(() => {
    ConfirmationService.getInstance().setWsApprovalBridge(bridge);
  });
  setSharedQuestionUIProvider({ isAvailable: () => !closed, ask: async input => {
    const answers: Record<string, string> = {};
    for (const item of input.questions) {
      if (item.multiSelect) throw new Error('Shared questions require one choice');
      const choix = item.options.map((opt, i) => ({ id: `c${i}`, texte: questionText(opt.label, 80) }));
      const q = await present(item.question, choix, isMoneyQuestion(JSON.stringify(item)) ? 'argent' : 'info', item.header, 'low');
      if (!q.answer) throw new Error('Question expired or cancelled');
      const index = choix.findIndex(choice => choice.id === q.answer?.choix);
      answers[item.header] = item.options[index]!.label;
    }
    return answers;
  } });
  return () => {
    closed = true;
    unregister();
    unregisterReplay();
    unsubscribe();
    ConfirmationService.getInstance().setWsApprovalBridge(null);
    ConfirmationService.getInstance().setWsBridgeRestorer(null);
    setSharedQuestionUIProvider(null);
    for (const [id, entry] of waiting) {
      clearTimeout(entry.timer);
      entry.resolve({ id, texte: '', choix: [], classe: 'confirmation', expiresAt: 0, status: 'cancelled' });
      void hub.finish(id, 'cancelled').catch(() => undefined);
    }
    waiting.clear();
  };
}
