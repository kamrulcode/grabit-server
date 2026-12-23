// Analytics validation (docs/08 §12). Dashboard scopes always come from
// the token — there are deliberately no userId/sellerId query parameters
// here, so a seller cannot request another seller's figures.

import { z } from 'zod';

export const trendsQuerySchema = z.object({
  months: z.coerce
    .number()
    .int('months must be an integer')
    .min(1, 'months must be at least 1')
    .max(24, 'months must not exceed 24')
    .default(6),
});

export type TrendsQuery = z.infer<typeof trendsQuerySchema>;
