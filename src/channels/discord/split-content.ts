/**
 * Discord message splitting, kept free of the Discord client so callers that
 * must not load the gateway client (channel handlers, stream edits) can reuse
 * the exact split the client applies on send.
 */

/** Discord's hard limit on a message `content`. */
export const DISCORD_MAX_CONTENT = 2000;

/** Split at the last line break within the limit, else hard-cut. */
export function splitDiscordContent(content: string): string[] {
  const chunks: string[] = [];
  let rest = content;
  while (rest.length > DISCORD_MAX_CONTENT) {
    const window = rest.slice(0, DISCORD_MAX_CONTENT);
    const newline = window.lastIndexOf('\n');
    const cut = newline > 0 ? newline : DISCORD_MAX_CONTENT;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(newline > 0 ? cut + 1 : cut);
  }
  chunks.push(rest);
  return chunks;
}
