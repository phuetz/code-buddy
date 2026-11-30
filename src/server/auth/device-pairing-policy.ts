/** Unsafe LAN HTTP pairing must be an explicit operator decision on CLI and server. */
export function isInsecureDevicePairingAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_ALLOW_INSECURE_DEVICE_PAIRING === 'true';
}
