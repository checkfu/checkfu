/** A script runs for up to 15 minutes of active time, and never past the end of the turn that ran it. */
export const SCRIPT_DEADLINE = { defaultMs: 300_000, maxMs: 900_000 } as const

/** The shortest deadline a script gets, however little of its turn is left. */
const MIN_SCRIPT_DEADLINE_MS = 1000

/** The deadline limited to the time left before `endsAtMs`, the end of the turn, when the turn has one. */
export const deadlineBeforeTurnEnds = (
	deadline: ScriptDeadline,
	endsAtMs: number | undefined,
	nowMs: number,
): ScriptDeadline => {
	if (endsAtMs === undefined) {
		return deadline
	}
	const left = Math.max(MIN_SCRIPT_DEADLINE_MS, endsAtMs - nowMs)
	return { defaultMs: Math.min(deadline.defaultMs, left), maxMs: Math.min(deadline.maxMs, left) }
}

export const SCRIPT_LIMITS = {
	callArgumentBytes: 512 * 1024,
	argumentBytes: 1024 * 1024,
	toolCalls: 64,
	globalCalls: 128,
	maxOutputTokens: 32_000,
	resultBytes: 512 * 1024,
	storeBytes: 256 * 1024,
} as const

export type ScriptLimits = { readonly [Key in keyof typeof SCRIPT_LIMITS]: number }

export type ScriptDeadline = { readonly defaultMs: number; readonly maxMs: number }
