// Upload validation (docs/08 §14). File bytes are validated in the service
// (MIME sniffing); this covers the non-file inputs.

import { z } from 'zod';

export const deleteUploadParamSchema = z.object({
  publicId: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine(
      (value) =>
        !value.includes('..') &&
        value.startsWith('grabit/') &&
        (value.startsWith('grabit/avatars/') ||
          value.startsWith('grabit/listings/') ||
          value.startsWith('grabit/private/docs/')),
      {
        message: 'Invalid upload public id',
      },
    ),
});
