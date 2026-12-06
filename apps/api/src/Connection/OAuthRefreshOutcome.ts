export type RefreshOutcome =
	| { readonly kind: "ended"; readonly reason: string }
	| { readonly kind: "retry"; readonly reason: string; readonly retryAfterMs: number }

export const DEAD_GRANT_ERRORS: ReadonlySet<string> = new Set([
	"invalid_grant",
	"refresh_token_already_used",
	"refresh_token_not_found",
	"session_expired",
	"session_not_found",
	"bad_refresh_token",
	"invalid_refresh_token",
	"token_revoked",
	"TOKEN_EXPIRED",
	"USER_CREDENTIALS_CHANGED",
	"login_required",
	"grant_changed",
])

const SECOND_MS = 1000
const HOUR_MS = 3_600_000
const DEFAULT_RETRY_MS = {
	network: 5 * SECOND_MS,
	server_error: 5 * SECOND_MS,
	timeout: 5 * SECOND_MS,
	rate_limited: 60 * SECOND_MS,
	client_rejected: 60 * SECOND_MS,
	unrecognised: 60 * SECOND_MS,
} as const

const retryAfterMs = (raw: string | null, now: number): number | null => {
	if (raw === null || raw.trim() === "") {
		return null
	}
	const seconds = Number(raw)
	const ms = Number.isFinite(seconds) ? seconds * SECOND_MS : Date.parse(raw) - now
	return Number.isNaN(ms) ? null : Math.min(HOUR_MS, Math.max(SECOND_MS, ms))
}

export const classifyRefreshFailure = (input: {
	readonly status: number | null
	readonly error: string | null
	readonly retryAfter: string | null
	readonly now: number
}): RefreshOutcome => {
	const { status, error } = input
	const retry = (reason: keyof typeof DEFAULT_RETRY_MS): RefreshOutcome => ({
		kind: "retry",
		reason,
		retryAfterMs: retryAfterMs(input.retryAfter, input.now) ?? DEFAULT_RETRY_MS[reason],
	})
	if (status === null) {
		return retry("network")
	}
	if (status >= 500) {
		return retry("server_error")
	}
	if (status === 429) {
		return retry("rate_limited")
	}
	if (status === 408) {
		return retry("timeout")
	}
	if (error !== null && DEAD_GRANT_ERRORS.has(error)) {
		return { kind: "ended", reason: error }
	}
	return retry(
		error === "invalid_client" || error === "unauthorized_client"
			? "client_rejected"
			: "unrecognised",
	)
}
