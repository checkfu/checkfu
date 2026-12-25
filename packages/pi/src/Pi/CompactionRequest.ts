/**
 * Marks an internal compaction call without inspecting or changing its messages: `idle` for one that a caller asked
 * for between turns, `turn` for one a turn needs.
 */
export const compactionRequest = Symbol("compaction")
