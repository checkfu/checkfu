// The nightly deep proofs set CHECKFU_DEEP=1 to explore two instances of each aggregate.
export const PROOF_INSTANCES = process.env.CHECKFU_DEEP === "1" ? 2 : 1
