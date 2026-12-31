/** Match the cron opt-in convention; all other values leave the old path active. */
export function isServiceReliabilityEnabled(value = process.env.CODEBUDDY_SERVICE_RELIABILITY): boolean {
  return ['true', '1'].includes((value ?? '').trim().toLowerCase());
}
