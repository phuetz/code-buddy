const START = '\x1b[200~';
const END = '\x1b[201~';

export interface TerminalPart { text: string; paste: boolean }

/** Frame boundaries and UTF-8 text can arrive in separate stdin reads. */
export class BracketedPaste {
  private pending = '';
  private content: string[] | undefined;

  takePrefix(): string {
    const prefix = this.pending;
    this.pending = '';
    return prefix;
  }

  get waitingForStart(): boolean { return !this.content && !!this.pending; }

  read(chunk: string): TerminalPart[] {
    let rest = this.takePrefix() + chunk;
    const parts: TerminalPart[] = [];
    while (rest) {
      const marker = this.content ? END : START;
      const index = rest.indexOf(marker);
      let end = index;
      if (index < 0) {
        end = rest.length;
        for (let size = Math.min(marker.length - 1, rest.length); size > 0; size--) {
          if (rest.endsWith(marker.slice(0, size))) { end -= size; break; }
        }
        this.pending = rest.slice(end);
      }
      const text = rest.slice(0, end);
      if (this.content) this.content.push(text);
      else if (text) parts.push({ text, paste: false });
      if (index < 0) break;
      if (this.content) {
        parts.push({ text: this.content.join(''), paste: true });
        this.content = undefined;
      } else {
        this.content = [];
      }
      rest = rest.slice(index + marker.length);
    }
    return parts;
  }
}
