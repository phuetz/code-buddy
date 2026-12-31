export { isLoopbackHostOrAddress, isLoopbackHostOrAddress as isLoopbackHostname } from '../../../../src/providers/model-egress';
import { isLoopbackHostOrAddress } from '../../../../src/providers/model-egress';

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
