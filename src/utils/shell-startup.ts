export const POWERSHELL_STARTUP = ['-NoProfile', '-NonInteractive'] as const;
export const POWERSHELL_ARGS_PREFIX = [...POWERSHELL_STARTUP, '-Command'] as const;
