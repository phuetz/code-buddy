/** Engine diagnostics carried as legacy content events, never assistant prose. */
export function isInternalUsageContent(content: string): boolean {
  return /^\s*\[tokens:\s[\s\S]*\|\scost:\s\$/.test(content);
}

export function isInternalContextNotice(content: string): boolean {
  return /Context (Info|Notice|Warning|Critical):\sYou have used /.test(content);
}

export function isInternalStreamContent(content: string): boolean {
  return isInternalUsageContent(content) || isInternalContextNotice(content);
}
