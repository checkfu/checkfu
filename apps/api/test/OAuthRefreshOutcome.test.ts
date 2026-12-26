import { describe, expect, it } from "vitest"
import { classifyRefreshFailure, DEAD_GRANT_ERRORS } from "../src/Connection/OAuthRefreshOutcome.ts"

const now = Date.parse("2026-12-06T12:00:00Z")
const outcome = (status: number | null, error: string | null, retryAfter: string | null = null) =>
	classifyRefreshFailure({ status, error, retryAfter, now })

describe("token endpoint refusal outcomes", { tags: ["acceptance"] }, () => {
	it.each(
		[...DEAD_GRANT_ERRORS].flatMap((code) =>
			[400, 401, 200].map((status) => [status, code] as const),
		),
	)("%d %s ends the grant", (status, code) => {
		expect(outcome(status, code)).toEqual({ kind: "ended", reason: code })
	})

	it.each([
		[null, null, "network", 5000],
		[null, "invalid_grant", "network", 5000],
		[500, null, "server_error", 5000],
		[503, "invalid_grant", "server_error", 5000],
		[429, "invalid_grant", "rate_limited", 60_000],
		[408, null, "timeout", 5000],
		[401, "invalid_client", "client_rejected", 60_000],
		[400, "unauthorized_client", "client_rejected", 60_000],
		[200, "incorrect_client_credentials", "client_rejected", 60_000],
		[200, "bad_client_secret", "client_rejected", 60_000],
		[200, "invalid_client_id", "client_rejected", 60_000],
		[400, null, "unrecognised", 60_000],
		[400, "temporarily_unavailable", "unrecognised", 60_000],
		[400, "invalid_request", "unrecognised", 60_000],
		[200, null, "unrecognised", 60_000],
		[400, "INVALID_GRANT", "unrecognised", 60_000],
	] as const)("%s %s retries as %s after %d ms", (status, error, reason, retryAfterMs) => {
		expect(outcome(status, error)).toEqual({ kind: "retry", reason, retryAfterMs })
	})

	it.each([
		["5", 5000],
		["0", 1000],
		["-3", 1000],
		["86400", 3_600_000],
		["Sat, 06 Dec 2026 12:00:30 GMT", 30_000],
		["Sat, 06 Dec 2026 11:00:00 GMT", 1000],
		["soon", 60_000],
		["", 60_000],
	] as const)("Retry-After %j waits %d ms", (retryAfter, retryAfterMs) => {
		expect(outcome(429, null, retryAfter)).toEqual({
			kind: "retry",
			reason: "rate_limited",
			retryAfterMs,
		})
	})
})
