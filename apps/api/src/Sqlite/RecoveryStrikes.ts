/** Rolling window in which crash-recovery strikes accumulate (15 minutes). */
export const RECOVERY_STRIKE_WINDOW_MS = 15 * 60 * 1000

/** Maximum crash-recovery strikes permitted within one rolling window before failing. */
export const MAX_RECOVERY_STRIKES = 3

/** Standard failure message when a session or automation run exhausts its recovery strikes. */
export const RECOVERY_STRIKE_EXHAUSTED_MESSAGE =
	"Recovery strike budget exhausted (3 strikes in 15 minutes)."

/** Result of appending a crash-recovery strike within a rolling window. */
export interface RecoveryStrikeOutcome {
	readonly strikes: ReadonlyArray<number>
	readonly strikesInWindow: number
	readonly exhausted: boolean
}

/**
 * Records a recovery strike at `atMs`, pruning timestamps older than the rolling window,
 * and reports whether the strike budget is exhausted.
 */
export const recordWindowedRecoveryStrike = (
	previousStrikes: ReadonlyArray<number>,
	atMs: number,
	options?: {
		readonly windowMs?: number
		readonly maxStrikes?: number
	},
): RecoveryStrikeOutcome => {
	const windowMs = options?.windowMs ?? RECOVERY_STRIKE_WINDOW_MS
	const maxStrikes = options?.maxStrikes ?? MAX_RECOVERY_STRIKES
	const cutoff = atMs - windowMs
	const strikes = [...previousStrikes.filter((ts) => ts >= cutoff), atMs]
	return {
		strikes,
		strikesInWindow: strikes.length,
		exhausted: strikes.length >= maxStrikes,
	}
}
