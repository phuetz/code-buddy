export { isLoopbackHostOrAddress, isLoopbackHostOrAddress as isLoopbackHostname } from '../../../../src/providers/loopback.js';
import { isLoopbackHostOrAddress } from '../../../../src/providers/loopback.js';

export function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  const value = baseUrl?.trim();
  if (!value) {
    return false;
  }

  try {
    const normalized = value.includes('://') ? value : `http://${value}`;
    const hostname = new URL(normalized).hostname;
    return isLoopbackHostOrAddress(hostname);
  } catch {
    return false;
  }
}
