import { z } from 'zod';

export const BMP_VERSION = '1.0';
export const BMP_APP = 'buddy-mobile';
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
  .refine((value) => !['__proto__', 'constructor', 'prototype'].includes(value));
const base = { version: z.string().max(16), appId: z.literal(BMP_APP) };
const conversation = { ...base, conversationId: id };
export const bmpSchemas = {
  'bmp.hello': z
    .object({
      appId: z.literal(BMP_APP),
      versions: z.array(z.string().max(16)).min(1).max(8),
      extensions: z.array(id).max(16),
    })
    .strict(),
  'bmp.capabilities.set': z
    .object({ ...base, catalogVersion: z.literal('1.0'), capabilities: z.array(id).max(32) })
    .strict(),
  'bmp.conversation.open': z.object({ ...base, conversationId: id.optional() }).strict(),
  'bmp.conversation.subscribe': z
    .object({ ...conversation, cursor: z.number().int().nonnegative() })
    .strict(),
  'bmp.message.create': z
    .object({
      ...conversation,
      clientMessageId: id,
      purpose: z.literal('conversation'),
      parts: z
        .array(
          z.discriminatedUnion('type', [
            z
              .object({ type: z.literal('text'), text: z.string().trim().min(1).max(16000) })
              .strict(),
            z.object({ type: z.literal('media'), mediaId: id }).strict(),
          ])
        )
        .min(1)
        .max(8),
    })
    .strict(),
  'bmp.response.cancel': z.object({ ...conversation, responseId: id }).strict(),
  'bmp.sync.ack': z.object({ ...conversation, cursor: z.number().int().nonnegative() }).strict(),
} as const;
export type BmpType = keyof typeof bmpSchemas;
export const bmpEnvelope = z
  .object({ type: z.string().startsWith('bmp.').max(128), id, requestId: id, payload: z.unknown() })
  .strict();
export type BmpEnvelope = z.infer<typeof bmpEnvelope>;

export const bmpRequest = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bmp.hello'), payload: bmpSchemas['bmp.hello'] }),
  z.object({
    type: z.literal('bmp.capabilities.set'),
    payload: bmpSchemas['bmp.capabilities.set'],
  }),
  z.object({
    type: z.literal('bmp.conversation.open'),
    payload: bmpSchemas['bmp.conversation.open'],
  }),
  z.object({
    type: z.literal('bmp.conversation.subscribe'),
    payload: bmpSchemas['bmp.conversation.subscribe'],
  }),
  z.object({ type: z.literal('bmp.message.create'), payload: bmpSchemas['bmp.message.create'] }),
  z.object({ type: z.literal('bmp.response.cancel'), payload: bmpSchemas['bmp.response.cancel'] }),
  z.object({ type: z.literal('bmp.sync.ack'), payload: bmpSchemas['bmp.sync.ack'] }),
]);
