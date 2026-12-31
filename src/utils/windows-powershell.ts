/**
 * Arguments that run a constant PowerShell script. Received values never enter
 * the script: the caller passes them as environment variables, which PowerShell
 * reads as plain strings.
 */
export function powershellArgs(script: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}
