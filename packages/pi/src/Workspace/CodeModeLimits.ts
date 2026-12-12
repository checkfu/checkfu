export const SCRIPT_DEADLINE = { defaultMs: 120_000, maxMs: 300_000 } as const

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
