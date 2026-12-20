/** A script runs for up to 15 minutes of active time, and never past the end of the turn that ran it. */
export const SCRIPT_DEADLINE = { defaultMs: 300_000, maxMs: 900_000 } as const

/** The shortest deadline a script gets, however little of its turn is left. */
const MIN_SCRIPT_DEADLINE_MS = 1000

/** The time a turn keeps after a script it limits, for the model to answer: a quarter of what is left, within these bounds. */
export const TURN_ANSWER_MS = { minMs: 5000, maxMs: 60_000 } as const

/**
 * The deadline limited to end before `endsAtMs`, the end of the turn, when the turn has one, by the
 * time the model needs to answer after the script; a script timed out this way still lets its turn answer.
 */
export const deadlineBeforeTurnEnds = (
	deadline: ScriptDeadline,
	endsAtMs: number | undefined,
	nowMs: number,
): ScriptDeadline => {
	if (endsAtMs === undefined) {
		return deadline
	}
	const turnLeft = endsAtMs - nowMs
	const answer = Math.min(TURN_ANSWER_MS.maxMs, Math.max(TURN_ANSWER_MS.minMs, turnLeft / 4))
	const left = Math.max(MIN_SCRIPT_DEADLINE_MS, Math.floor(turnLeft - answer))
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
