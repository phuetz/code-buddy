/** Work on canonical transcripts. Never cut into a run of parallel results. */
type Entry = { role: string };

// Live turn metadata stays off the wire. Text alone cannot distinguish a
// generated marker from a genuine assistant reply, or a steer from a new turn.
const summaries = new WeakMap<Entry, number>();
const steering = new WeakSet<Entry>();

export function steeringMessage(content: string) {
  const message = { role: 'user' as const, content };
  steering.add(message);
  return message;
}

export function startsTurn(message: Entry): boolean {
  return message.role === 'user';
}

export function groupStart(messages: readonly Entry[], offset: number): number {
  let index = Math.max(0, offset);
  while (index > 0 && messages[index]?.role === 'tool') index--;
  return index;
}

/** The active request includes all subsequent tool rounds and the final reply.
 * A resumed fragment without a user still has a newest atomic group. */
export function lastTurnStart(messages: readonly Entry[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (startsTurn(messages[i]!) && !steering.has(messages[i]!)) return i;
  }
  return groupStart(messages, messages.length - 1);
}

export function recentStart(messages: readonly Entry[], count: number): number {
  return Math.min(lastTurnStart(messages), groupStart(messages, messages.length - count));
}

function generatedSummary(content: unknown): boolean {
  if (typeof content !== 'string') return false;
  const text = content.replace(/^\[segment:[^\]]+\] /, '');
  return /^\[Summary: \d+\]$/.test(text) || text === '[Transition context follows]' ||
    /^\[Conversation Summary(?: \(fallback\))?\]\n/.test(text) ||
    /^\[Previous \d+ messages summarized due to context limits\]$/.test(text) ||
    /^\[Context Summary - \d+ earlier messages\]\n/.test(text) ||
    /^\[Intelligent Summary of \d+ messages\]\n/.test(text);
}

/** Reserve historical instructions separately, then restore them at their
 * original boundaries. Instructions in the active turn never leave it. */
export function partitionHistory<T extends Entry & { content?: unknown }>(messages: T[]) {
  const active = lastTurnStart(messages);
  const positions = new Map<T, number>();
  const instructions: number[] = [];
  const offsets: number[] = [];
  const system: T[] = [];
  const conversation: T[] = [];
  let carried = 0;
  messages.forEach((message, index) => {
    positions.set(message, index);
    const count = summaries.get(message);
    if (count !== undefined) {
      // Replace the marker's one slot with the number it represents.
      carried += count - 1;
      return;
    }
    if (index < active && message.role === 'assistant' && !('tool_calls' in message) && generatedSummary(message.content)) return;
    if (index < active && message.role === 'system') {
      // Generated summaries are replaceable history, not permanent instructions.
      if (generatedSummary(message.content)) return;
      instructions.push(index);
      system.push(message);
    } else {
      offsets.push(index);
      conversation.push(message);
    }
  });
  function restore(retained: T[]): T[] {
    const result: T[] = [];
    let cursor = 0;
    const through = (index: number) => {
      while (cursor < system.length && instructions[cursor]! < index) {
        result.push(system[cursor++]!);
      }
    };
    // Match retained subsequences from the end. Identical cloned prompts
    // must bind to the newest occurrence, not to an older user turn.
    let before = messages.length;
    let candidate = offsets.length - 1;
    const indices = new Array<number>(retained.length);
    for (let i = retained.length - 1; i >= 0; i--) {
      const item = retained[i]!;
      let pos = positions.get(item);
      if (pos === undefined || pos >= before) {
        pos = -1;
        for (let j = candidate; j >= 0; j--) {
          const offset = offsets[j]!;
          if (offset >= before || item.role !== messages[offset]!.role) continue;
          const original = messages[offset]!;
          // Truncation can change the body of a historical tool result.
          if ((item.role === 'tool' && 'tool_call_id' in item && 'tool_call_id' in original &&
              item.tool_call_id === original.tool_call_id) ||
              JSON.stringify(item) === JSON.stringify(original)) {
            candidate = j - 1;
            pos = offset;
            break;
          }
        }
      }
      if (pos >= 0) before = pos;
      indices[i] = pos;
    }
    through(offsets[0] ?? messages.length);
    for (const [i, message] of retained.entries()) {
      through(indices[i]!);
      result.push(message);
    }
    through(messages.length);
    return result;
  }
  // A window can discard even the summary produced by an earlier stage.
  // Leave a bounded extract before the last exchange, at the gap in history.
  // Never promote historical user or tool data into a system instruction.
  function restoreCompacted(retained: T[], fits?: (items: T[]) => boolean): T[] {
    const removed = carried + messages.length - system.length -
      retained.filter(m => !generatedSummary(m.content) || positions.has(m)).length;
    if (removed <= 0 || retained.some(m => !positions.has(m) &&
      m.content !== '[Transition context follows]' && generatedSummary(m.content))) return restore(retained);
    const kept = new Set(retained);
    const older = messages.slice(0, active).filter(m => !kept.has(m) && m.role !== 'system');
    const source = older.find(m => startsTurn(m)) ?? older.find(m => m.content);
    const excerpt = typeof source?.content === 'string'
      ? source.content.slice(0, 80).replace(/\s+/g, ' ').trim() : '';
    const summary = {
      role: 'assistant',
      content: `[Conversation Summary]\n${removed} earlier message${removed === 1 ? '' : 's'}${excerpt ? ' — ' + excerpt : ''}`,
    } as T;
    // When the only omissions are early rounds of this request, the
    // summary belongs after the request that triggered them, even on clones.
    const withinTurn = active === system.length && retained[0]?.role === 'user';
    function withSummary(items: T[], marker: T, count: number): T[] {
      summaries.set(marker, count);
      const result = items.slice();
      result.splice(withinTurn ? 1 : 0, 0, marker);
      return restore(result);
    }
    const full = withSummary(retained, summary, removed);
    if (!fits || fits(full)) return full;
    function compact(items: T[]): T[] {
      const count = removed + retained.length - items.length;
      return withSummary(items, { role: 'assistant', content: `[Summary: ${count}]` } as T, count);
    }
    // Budget the marker with the restored instructions at every boundary.
    const limit = lastTurnStart(retained);
    let cut = 0;
    for (;;) {
      const small = compact(retained.slice(cut));
      if (fits(small)) return small;
      if (cut >= limit) break;
      do { cut++; } while (cut < limit && retained[cut]?.role === 'tool');
    }
    const tail = fitActiveRounds(retained.slice(limit), items => fits(compact(items)));
    const small = compact(tail);
    // Only an intra-turn marker can yield to the last exchange. A missing
    // earlier conversation must still be signalled, even at very small limits.
    return fits(small) || !withinTurn ? small : restore(tail);
  }
  return { system, conversation, restore, restoreCompacted };
}

/** Under extreme pressure only earlier complete tool rounds may go. */
export function fitActiveRounds<T extends Entry>(turn: T[], fits: (candidate: T[]) => boolean): T[] {
  const latest = groupStart(turn, turn.map(m => m.role).lastIndexOf('tool'));
  if (turn[0]?.role !== 'user' || latest < 2) return turn;
  const kept: T[] = [];
  for (let i = 0; i < latest; i++) {
    if (turn[i + 1]?.role !== 'tool') {
      kept.push(turn[i]!);
      continue;
    }
    while (turn[i + 1]?.role === 'tool') i++;
    const candidate = [...kept, ...turn.slice(i + 1)];
    if (fits(candidate)) return candidate;
  }
  return [...kept, ...turn.slice(latest)];
}
