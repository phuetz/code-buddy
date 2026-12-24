export function fileTreeDirectory<T extends string | null | undefined>(
  workspacePath: string | null | undefined, workingDir: T,
): string | T {
  return workspacePath || workingDir;
}
