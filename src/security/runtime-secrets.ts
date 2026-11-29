/** Process-local values already resolved by the runtime. No vault reads or I/O. */
const knownValues = new Set<string>();

export function isSecretBoundaryEnabled(): boolean {
  return process.env.CODEBUDDY_SECRET_BOUNDARY === 'true';
}

/** Retained until process exit; also covers late errors after credential replacement. */
export function rememberRuntimeSecret(value: string | undefined | null): void {
  if (isSecretBoundaryEnabled() && value) knownValues.add(value);
}

export function runtimeSecretValues(): string[] {
  const values = new Set(knownValues);
  for (const [name, value] of Object.entries(process.env)) {
    if (value && /(?:^|_)(?:API_KEY|KEY|TOKEN|PASSWORD|PASSWD|SECRET|CREDENTIAL|AUTHORIZATION)$/i.test(name)) {
      values.add(value);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}
