import { deadGrantErrors } from "@checkfu/integrations/connectors"
import * as Schema from "effect/Schema"

const DEAD_GRANT = [...deadGrantErrors.map(({ code }) => code), "grant_changed"] as const
type DeadGrant = (typeof DEAD_GRANT)[number]
export const DEAD_GRANT_ERRORS: ReadonlySet<string> = new Set(DEAD_GRANT)
const isDeadGrant = (error: string): error is DeadGrant => DEAD_GRANT_ERRORS.has(error)

const CLIENT_REFUSED: ReadonlySet<string | null> = new Set([
	// https://www.rfc-editor.org/rfc/rfc6749#section-5.2
	"invalid_client",
	"unauthorized_client",
	// https://docs.github.com/en/apps/oauth-apps/maintaining-oauth-apps/troubleshooting-oauth-app-access-token-request-errors
	"incorrect_client_credentials",
	// https://docs.slack.dev/reference/methods/oauth.v2.user.access/
	"bad_client_secret",
	"invalid_client_id",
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
type RetryReason = keyof typeof DEFAULT_RETRY_MS

export const OAuthFailureReason = Schema.Literals([
	...DEAD_GRANT,
	"network",
	"server_error",
	"timeout",
	"rate_limited",
	"client_rejected",
	"unrecognised",
	"credential_removed",
	"attempt_failed",
	"no_refresh_token",
	"refresh_unconfirmed",
])
export type OAuthFailureReason = typeof OAuthFailureReason.Type

export type RefreshOutcome =
	| { readonly kind: "ended"; readonly reason: DeadGrant }
	| { readonly kind: "retry"; readonly reason: RetryReason; readonly retryAfterMs: number }

/** The wait a `Retry-After` header asks for, delay seconds or an HTTP date, kept between a second and an hour. */
export const retryAfterMs = (raw: string | null, now: number): number | null => {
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
	const retry = (reason: RetryReason): RefreshOutcome => ({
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
	if (error !== null && isDeadGrant(error)) {
		return { kind: "ended", reason: error }
	}
	return retry(CLIENT_REFUSED.has(error) ? "client_rejected" : "unrecognised")
}
