// Independent QA oracle. Never sends input, changes app state, or supplies an
// answer to the pilot. A successful click/send is not a successful conversation.
export const replyText = message => (Array.isArray(message.content)
  ? message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
  : typeof message.content === 'string' ? message.content : '').trim();

// Cowork appends this accounting line even when there is no answer body.
const substantiveText = text => (text ?? '').replace(
  /(?:\s*\[tokens: [\d,]+ in \/ [\d,]+ out \| cost: \$\d+(?:\.\d+)?\])+\s*$/u, '',
).trim();

export class ReplyLedger {
  users = new Map();
  receipts = new Map();
  errors = new Map();

  recordError(episode, error) {
    this.errors.set(episode, [...(this.errors.get(episode) ?? []), String(error)]);
  }

  observe(snapshot, episode) {
    if (!Array.isArray(snapshot.sessions) || !Array.isArray(snapshot.rendered)) {
      throw new Error('Incomplete reply observation');
    }
    for (const receipt of snapshot.rendered) {
      if (substantiveText(receipt.text)) this.receipts.set(receipt.id, receipt);
    }
    for (const session of snapshot.sessions) {
      for (let i = 0; i < session.messages.length; i++) {
        const user = session.messages[i];
        if (user.role !== 'user') continue;
        const key = `${session.id}/${user.id}`;
        if (!this.users.has(key)) this.users.set(key, {
          episode, sessionId: session.id, userId: user.id, userText: replyText(user), reply: null,
        });
        const record = this.users.get(key);
        for (const candidate of session.messages.slice(i + 1)) {
          // Queued sends may precede the first answer. Prefer the real turn ID;
          // older transcripts without one use adjacent user/assistant turns.
          const turn = user.metadata?.turn?.id;
          if (!turn && candidate.role === 'user') break;
          if (turn && candidate.metadata?.turn?.id !== turn) continue;
          const receipt = this.receipts.get(candidate.id);
          const text = substantiveText(replyText(candidate));
          // SessionManager and the executor persist provider failures as text.
          // These exact wrappers are local error messages, not model answers.
          const providerError = /^(?:\*\*Error\*\*:|Sorry, I encountered an error:)/u.test(text);
          if (candidate.role === 'assistant' && text && !providerError && receipt) {
            record.reply = { id: candidate.id, text, rendered: receipt };
            break;
          }
        }
      }
    }
  }

  report(episode) {
    const messages = [...this.users.values()].filter(row => row.episode === episode);
    const errors = this.errors.get(episode) ?? [];
    const answered = messages.filter(row => row.reply).length;
    return structuredClone({ status: errors.length || answered < messages.length ? 'failed'
      : messages.length ? 'passed' : 'not-applicable',
    sent: messages.length, answered, messages, errors });
  }
}

export function enforceReplyGuard(judgment, check) {
  return check?.status === 'failed'
    ? { ...judgment, verdict: 'E', replyRequirementFailed: true }
    : judgment;
}

// Serialized into the isolated Cowork renderer. The MutationObserver preserves
// a reply that appears then disappears when the pilot navigates to another view.
export function installReplyObserver() {
  const receipts = new Map();
  const studio = new Map();
  const visible = element => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0
      && box.top < window.innerHeight && box.left < window.innerWidth
      && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const remember = (id, text, source) => {
    if (text && receipts.get(id)?.text !== text) receipts.set(id, { id, text, at: Date.now(), source });
  };
  const scan = () => {
    for (const element of document.querySelectorAll('[id^="message-"]')) {
      const parts = [...element.querySelectorAll('.prose-chat')].filter(visible);
      const text = parts.map(part => part.innerText).join('\n').trim();
      remember(element.id.slice('message-'.length), text, 'chat-message-id');
    }
    for (const article of document.querySelectorAll('[data-testid="studio-chat"] article[aria-label="Assistant message"]')) {
      const text = [...article.querySelectorAll('p')].filter(visible).map(element => element.innerText).join('\n').trim();
      if (!text || text === 'Iterating…') continue;
      // Studio removes plan blocks and concatenates text blocks for display.
      // Compare the persisted identity, never its differently formatted text.
      if (article.dataset.messageId) remember(article.dataset.messageId, text, 'studio-message-id');
      else if (!studio.has(text)) studio.set(text, { text, at: Date.now() });
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  scan();
  window.__computerUseReplies = { receipts, studio, scan, observer };
}

export async function readReplySnapshot() {
  const state = window.__computerUseReplies;
  if (!state) throw new Error('Permanent reply observer not installed');
  state.scan();
  const list = await window.electronAPI.invoke({ type: 'session.list', payload: {} });
  if (!Array.isArray(list)) throw new Error('Session list unavailable');
  const sessions = await Promise.all(list.map(async session => ({
    id: session.id,
    messages: await window.electronAPI.invoke({ type: 'session.getMessages', payload: { sessionId: session.id } }),
  })));
  const rendered = [...state.receipts.values()];
  // Older Studio builds lack message identity attributes. Their fallback
  // accepts exact text only when it identifies a unique persisted message.
  const assistants = sessions.flatMap(session => session.messages.filter(message => message.role === 'assistant'));
  for (const [text, receipt] of state.studio) {
    const matches = assistants.filter(message => Array.isArray(message.content)
      && message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim() === text);
    if (matches.length === 1) rendered.push({ ...receipt, id: matches[0].id, source: 'studio-exact-unique-text' });
  }
  return { at: Date.now(), sessions, rendered };
}
