import { z } from 'zod';

/** Contract only: no upload route, no allocation, no media-ready assertion. */
export const bmpPhotoManifest = z
  .object({
    clientUploadId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    mimeType: z.enum(['image/jpeg', 'image/png']),
    size: z
      .number()
      .int()
      .positive()
      .max(8 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export const BMP_TUS_PROFILE = Object.freeze({
  enabled: false,
  // Contract only; enforce this per account before enabling disk allocation.
  diskQuotaBytes: 256 * 1024 * 1024,
  version: '1.0.0',
  extensions: ['creation', 'checksum', 'expiration'] as const,
  checksumAlgorithms: ['sha1', 'sha256'] as const,
});
