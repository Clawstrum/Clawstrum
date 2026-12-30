/** Caps on the harness-written blocks in MEMORY / Research state (research.memoryBlocks). */
export interface MemoryBlockLimits {
  notes: number;
  claims: number;
  operationalItems: number;
}
/** The configuration defaults, for callers that have no configuration at hand. */
export const DEFAULT_MEMORY_LIMITS: MemoryBlockLimits = {
  notes: 8,
  claims: 20,
  operationalItems: 20,
};
