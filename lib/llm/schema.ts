import { z } from 'zod';

export const INTENTS = ['SALES', 'PARTNERSHIP', 'SUPPORT', 'SPAM', 'UNKNOWN'] as const;
export const URGENCIES = ['HIGH', 'MEDIUM', 'LOW'] as const;

/**
 * Exactly what the model must return. `missing_fields` is deliberately absent:
 * we compute it in code from the nulls, so the model cannot get it wrong.
 *
 * `z.object` (not strictObject) on purpose: extra keys from the model are
 * stripped rather than failing validation and burning a repair call.
 */
export const LlmExtractionSchema = z.object({
  contact_name: z.string().nullable(),
  email: z.string().nullable(),
  company_name: z.string().nullable(),
  company_domain: z.string().nullable(),
  intent: z.enum(INTENTS),
  urgency: z.enum(URGENCIES),
  budget: z.string().nullable(),
  summary: z.string().max(300),
  confidence_score: z.number().min(0).max(1),
});

/** Public shape returned by the API; matches the assignment spec. */
export const ExtractedSchema = LlmExtractionSchema.extend({
  missing_fields: z.array(z.string()),
});

export type LlmExtraction = z.infer<typeof LlmExtractionSchema>;
export type Extracted = z.infer<typeof ExtractedSchema>;
export type Intent = (typeof INTENTS)[number];
export type Urgency = (typeof URGENCIES)[number];

/** Fields that may be null; `missing_fields` lists whichever of these are null. */
export const NULLABLE_FIELDS = [
  'contact_name',
  'email',
  'company_name',
  'company_domain',
  'budget',
] as const satisfies readonly (keyof LlmExtraction)[];
