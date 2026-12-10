// The nightly deep proofs set CHECKFU_DEEP=1 to explore two instances of each aggregate.
const deep = process.env.CHECKFU_DEEP === "1"
export const PROOF_INSTANCES = deep ? 2 : 1
// A deep proof gets three hours before its test times out.
export const proofTimeout = (ms: number): number => (deep ? 10_800_000 : ms)
