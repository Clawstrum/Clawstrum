import { z } from 'zod';

const keyEnv = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const decisionsSchema = z
  .object({
    enabled: z.boolean().default(true),
    // Chosen here, never from which key happens to be set: an ambient key must not pick a paid service.
    provider: z.enum(['jev', 'openrouter']).default('jev'),
    // With provider "jev", the model name selects the backend: jev-x.y.z (TypeSafe) or
    // gemini-decision-N (Google's Decisions API).
    model: z
      .string()
      .regex(/^(?:jev-\d+\.\d+\.\d+|gemini-decision-\d+)$/)
      .default('jev-1.13.0'),
    // Unset: JEV_API_KEY for Jev, GEMINI_DECISIONS_API_KEY for Gemini (see decisionKeyEnv).
    apiKeyEnv: keyEnv.optional(),
    // Used only with provider "openrouter"; the Jev/Gemini settings above are then ignored.
    openrouter: z
      .object({
        // One fixed model, so answers and cache entries stay tied to it; router ids pick per request.
        model: z
          .string()
          .regex(/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i)
          .refine((id) => !id.toLowerCase().startsWith('openrouter/'), {
            message: 'use a fixed model id, not an OpenRouter router',
          })
          .default('openai/gpt-4.1-nano'),
        apiKeyEnv: keyEnv.default('OPENROUTER_API_KEY'),
        // A chat model takes longer than Jev for the same short answer.
        foregroundTimeoutMs: z.number().int().min(50).max(10000).default(3000),
        inputUsdPerMillion: z.number().finite().min(0).default(0.1),
        outputUsdPerMillion: z.number().finite().min(0).default(0.4),
      })
      .strict()
      .prefault({}),
    foregroundTimeoutMs: z.number().int().min(50).max(10000).default(1000),
    backgroundTimeoutMs: z.number().int().min(100).max(60000).default(10000),
    maxConcurrent: z.number().int().min(1).max(32).default(4),
    maxRetries: z.number().int().min(0).max(3).default(1),
    // Bytes are a conservative request bound, not a claim to know the model's tokenization.
    maxRequestBytes: z.number().int().min(2000).max(28000).default(24000),
    dailyBudgetUsd: z.number().finite().min(0).default(1),
    // Unset: the backend's list price (see decisionUsdPerMillion).
    inputUsdPerMillion: z.number().finite().min(0).optional(),
    cacheTtlMs: z
      .number()
      .int()
      .min(0)
      .max(7 * 86400000)
      .default(86400000),
    history: z.boolean().default(true),
    skills: z.boolean().default(true),
    workers: z.boolean().default(true),
    // Compatibility setting: observational per-chunk calls were removed; they changed no decision.
    memoryReview: z.boolean().default(false),
  })
  .strict()
  .prefault({});
export type DecisionsConfig = z.output<typeof decisionsSchema>;

export type DecisionBackend = 'jev' | 'gemini';
export function decisionBackend(config: Pick<DecisionsConfig, 'model'>): DecisionBackend {
  return config.model.startsWith('gemini-decision-') ? 'gemini' : 'jev';
}
/**
 * Gemini uses its own variable, never GEMINI_API_KEY: that name is removed from every provider
 * environment so the Gemini CLI cannot switch to per-use API billing.
 */
export const GEMINI_DECISIONS_KEY_ENV = 'GEMINI_DECISIONS_API_KEY';
export function decisionKeyEnv(config: Pick<DecisionsConfig, 'model' | 'apiKeyEnv'>): string {
  return (
    config.apiKeyEnv ??
    (decisionBackend(config) === 'gemini' ? GEMINI_DECISIONS_KEY_ENV : 'JEV_API_KEY')
  );
}
/** Input list price per 1M tokens: Jev 0.042 USD, Gemini Decision 0.10 USD (it bills no output). */
export function decisionUsdPerMillion(
  config: Pick<DecisionsConfig, 'model' | 'inputUsdPerMillion'>,
): number {
  return config.inputUsdPerMillion ?? (decisionBackend(config) === 'gemini' ? 0.1 : 0.042);
}
