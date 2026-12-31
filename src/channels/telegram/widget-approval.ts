import { loadTelegramWidgetsConfig } from '../../config/telegram-widgets.js';
import { randomBytes } from 'node:crypto';
import { redactSecrets } from '../../security/data-redaction.js';
import type { ScopedAuthManager } from '../pro/scoped-auth.js';

export interface WidgetOperation { toolName: string; summary: string }

/** Transport binding supplements the existing scoped-auth one-use confirmation. */
export class WidgetApprovals {
  private pending = new Map<string, {
    chat: string; user: string; message?: number; expires: number; confirm: string;
    seen: Set<string>; decide?: (approved: boolean) => Promise<boolean>;
    view?: () => Promise<void>; details?: string; status: string; terminal: boolean;
  }>();
  constructor(private auth: ScopedAuthManager) {}
  create(chat: string, user: string, expires: number, decide: (approved: boolean) => Promise<boolean>, view?: () => Promise<void>, operation?: WidgetOperation): string {
    const config = loadTelegramWidgetsConfig();
    for (const [id, item] of this.pending) if (item.expires + config.approvalRetentionMs <= Date.now()) this.pending.delete(id);
    while (this.pending.size >= config.maxApprovalRecords) this.pending.delete(this.pending.keys().next().value!);
    const id = randomBytes(12).toString('hex');
    const details = operation ? redactSecrets(`${operation.toolName}: ${operation.summary}`) : undefined;
    // Never invite approval of a truncated operation: use the full legacy message.
    if (details && Buffer.byteLength(details) > config.stateBytes) throw new Error('Telegram widget operation exceeds private answer byte limit');
    const confirm = this.auth.requireDoubleConfirm(user, 'telegram-widget');
    this.pending.set(id, { chat, user, expires: Math.min(expires, confirm.expiresAt), confirm: confirm.id, seen: new Set(), decide, view, details, status: 'En attente', terminal: false });
    return id;
  }
  bind(id: string, message: number): void { const p = this.pending.get(id); if (p) p.message = message; }
  remove(id: string): void { this.pending.delete(id); }
  state(id: string, user: string, chat: string, message?: number, notice?: string) {
    const p = this.pending.get(id);
    if (!p || p.user !== user || p.chat !== chat || p.message !== message) return undefined;
    if (!p.terminal && p.expires <= Date.now()) this.finish(p, 'Expirée');
    return { id, status: p.status, terminal: p.terminal, canViewDiff: !!p.view, canViewDetails: !!p.details, ...(notice ? { notice } : {}) };
  }
  private finish(p: { terminal: boolean; status: string; decide?: (approved: boolean) => Promise<boolean>; view?: () => Promise<void>; details?: string }, status: string) {
    p.terminal = true; p.status = status; p.decide = undefined; p.view = undefined; p.details = undefined;
  }
  async handle(data: string, user: string, chat: string, message: number, query: string, beforeWork?: () => Promise<void>): Promise<string> {
    const [id, action, extra] = data.split(':');
    const p = id ? this.pending.get(id) : undefined;
    const state = id ? this.state(id, user, chat, message) : undefined;
    if (!p || !state || state.terminal || extra || !['approve', 'deny', 'diff', 'details'].includes(action ?? '') || p.seen.has(query)) return 'Requête refusée ou expirée';
    if (p.seen.size >= loadTelegramWidgetsConfig().maxQueriesPerApproval) return 'Trop de requêtes';
    p.seen.add(query);
    if (action === 'details') return p.details || 'Aucune opération disponible';
    if (action === 'diff') {
      await beforeWork?.();
      await p.view?.();
      return p.view ? 'Diff envoyé dans la conversation' : 'Aucun diff disponible pour cette opération';
    }
    if (!this.auth.verifyDoubleConfirm(p.confirm, user).valid) { this.finish(p, 'Expirée'); return 'Confirmation expirée'; }
    const decide = p.decide!;
    this.finish(p, 'Traitement en cours'); // consume before any await
    try {
      await beforeWork?.();
      const accepted = await decide(action === 'approve');
      p.status = accepted ? (action === 'approve' ? 'Approuvé' : 'Refusé') : 'Expirée';
      return p.status;
    } catch (error) { p.status = 'Échec'; throw error; }
  }
}
