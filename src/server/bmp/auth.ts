import { z } from 'zod';
import { verifyToken } from '../auth/jwt.js';

const claimsSchema = z
  .object({
    iss: z.literal('codebuddy-bmp'),
    aud: z.literal('buddy-mobile'),
    sub: z.string().min(1).max(128),
    tenantId: z.string().min(1).max(128),
    deviceId: z.string().min(1).max(128),
    jti: z.string().min(1).max(128),
    scopes: z.array(z.literal('bmp:conversation')).min(1).max(1),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict();
export type BmpIdentity = z.infer<typeof claimsSchema>;

/** Environment changes take effect for both new and existing sessions. */
function isJtiRevoked(jti: string): boolean {
  return (process.env.CODEBUDDY_BMP_REVOKED_JTIS ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean)
    .includes(jti);
}

/** Separate signing key: a BMP token cannot become a legacy REST/admin token. */
export function authenticateBmpToken(token: string): BmpIdentity | null {
  const secret = process.env.CODEBUDDY_BMP_JWT_SECRET;
  if (!secret || secret.length < 32 || secret === process.env.JWT_SECRET) return null;
  const header = token.split('.')[0];
  try {
    const decodedHeader = JSON.parse(Buffer.from(header ?? '', 'base64url').toString());
    if (decodedHeader.alg !== 'HS256' || decodedHeader.typ !== 'JWT') return null;
  } catch {
    return null;
  }
  const parsed = claimsSchema.safeParse(verifyToken(token, secret));
  if (!parsed.success) return null;
  const now = Math.floor(Date.now() / 1000);
  if (parsed.data.iat > now || parsed.data.exp <= now || parsed.data.exp <= parsed.data.iat)
    return null;
  return isJtiRevoked(parsed.data.jti) ? null : parsed.data;
}

export function bmpIdentityActive(identity: BmpIdentity): boolean {
  return (
    identity.exp * 1000 > Date.now() &&
    !isJtiRevoked(identity.jti)
  );
}
