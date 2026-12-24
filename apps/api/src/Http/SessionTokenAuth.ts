import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpRouter from "effect/http/HttpRouter"
import * as Option from "effect/Option"
import { verifySessionToken } from "../Session/SessionToken.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { SessionTokenClaims, SessionTokenScope } from "../Session/SessionToken.ts"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"
import { SessionTokenAccess } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"

export const SessionTokenSigningSecret = Context.Reference<string>(
	"@checkfu/api/SessionTokenSigningSecret",
	{ defaultValue: () => "" },
)

/** The claims of the session token that authenticated the request, or null for an API key. */
export const SessionTokenGrant = Context.Reference<SessionTokenClaims | null>(
	"@checkfu/api/SessionTokenGrant",
	{ defaultValue: () => null },
)

export const makeSessionTokenSigningSecretResolver = Effect.gen(function* () {
	const configured = yield* SessionTokenSigningSecret
	const mac = yield* Effect.serviceOption(Mac.Mac)
	const masterKey = yield* Effect.serviceOption(WebhookSigningMasterKey)
	return (): Effect.Effect<string | null> =>
		Effect.gen(function* () {
			if (configured.trim().length > 0) {
				return configured
			}
			const explicit = yield* SessionTokenSigningSecret
			if (explicit.trim().length > 0) {
				return explicit
			}
			if (Option.isNone(mac) || Option.isNone(masterKey)) {
				return null
			}
			const derived = yield* Effect.flatMap(masterKey.value.key, (master) =>
				deriveWebhookSigningSecret(mac.value, master, {
					webhookId: "session-token",
					secretRevision: 1,
					secretSalt: "session-token",
				}),
			).pipe(Effect.catchDefect(() => Effect.succeed(null)))
			return derived !== null && derived.length > 0 ? derived : null
		})
})

export const resolveSessionTokenSigningSecret: Effect.Effect<string | null> = Effect.flatMap(
	makeSessionTokenSigningSecretResolver,
	(resolve) => resolve(),
)

export const verifyConfiguredSessionToken = (
	token: string,
	nowSec?: number,
): Effect.Effect<SessionTokenClaims | null> =>
	Effect.flatMap(resolveSessionTokenSigningSecret, (secret) =>
		secret === null
			? Effect.succeed(null)
			: Effect.promise(() => verifySessionToken(token, secret, nowSec)),
	)

/**
 * Verifies a session token for one endpoint: the endpoint must accept session tokens, the token must
 * carry one of the scopes it accepts, and the session in the path must be the token's session.
 */
export const makeSessionTokenVerifier = Effect.gen(function* () {
	const resolveSecret = yield* makeSessionTokenSigningSecretResolver
	const tenants = yield* Effect.serviceOption(TenantClient)
	return (token: string, endpoint: HttpApiEndpoint.Top) =>
		Effect.gen(function* () {
			const secret = yield* resolveSecret()
			const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000)
			const claims =
				secret === null
					? null
					: yield* Effect.promise(() => verifySessionToken(token, secret, nowSec))
			if (claims === null) {
				return yield* reject(401, "Invalid or expired session token.")
			}
			// a token issued before its session's tokens were revoked opens nothing
			const notBefore = Option.isNone(tenants)
				? null
				: yield* tenants.value.forTenant(claims.tenantId).sessionTokensNotBefore(claims.sessionId)
			if (notBefore !== null && claims.iat < notBefore) {
				return yield* reject(401, "This session token was revoked. Mint a new one.")
			}
			const accepted = Context.getOption(endpoint.annotations, SessionTokenAccess)
			if (Option.isNone(accepted)) {
				return yield* reject(403, "A session token cannot call this endpoint.")
			}
			if ((yield* HttpRouter.params).session_id !== claims.sessionId) {
				return yield* reject(403, "A session token can only reach its own session.")
			}
			yield* requireSessionTokenScope(claims, accepted.value)
			return claims
		})
})

/** Refuses a session token that carries none of the scopes. */
export const requireSessionTokenScope = (
	claims: SessionTokenClaims,
	scopes: ReadonlyArray<SessionTokenScope>,
) =>
	scopes.some((scope) => claims.scopes.includes(scope))
		? Effect.void
		: reject(403, `This session token needs the ${scopes.join(" or ")} scope.`)

const requireTokenActor = (grant: SessionTokenClaims, named: string | undefined, where: string) =>
	named === undefined || named === grant.actor
		? Effect.void
		: reject(
				403,
				`${where} names a person this session token was not minted for. Mint a token with actor set to that person.`,
			)

/** The input as its sender: for the person a session token was minted for, or as given with an API key. */
export const asTokenActor = <T extends object>(
	input: T,
): Effect.Effect<T | (T & { readonly actor: string })> =>
	Effect.map(SessionTokenGrant, (grant) =>
		grant?.actor === undefined ? input : { ...input, actor: grant.actor },
	)

/** A session token's message steers only a turn of the token's own person, or of no one when it has none. */
export const sessionTokenSteering = Effect.map(SessionTokenGrant, (grant) =>
	grant === null ? {} : { steers_own_turn_only: true as const },
)

/**
 * Refuses the events a session token may not send: system messages, events outside its scopes, and events
 * that name anyone but its own person.
 */
export const authorizeSessionTokenEvents = (
	events: ReadonlyArray<{ readonly type: string; readonly actor?: string }>,
) =>
	Effect.gen(function* () {
		const grant = yield* SessionTokenGrant
		if (grant === null) {
			return
		}
		for (const [index, event] of events.entries()) {
			if (event.type === "system.message") {
				return yield* reject(403, "A session token cannot send system.message events.")
			}
			yield* requireSessionTokenScope(
				grant,
				event.type === "user.tool_confirmation" || event.type === "user.custom_tool_result"
					? ["actions:respond"]
					: ["events:write"],
			)
			yield* requireTokenActor(grant, event.actor, `events[${index}]`)
		}
	})

/**
 * Refuses a run a session token may not start: one with a verify command, which runs in the session's
 * machine, and one that names anyone but its own person.
 */
export const authorizeSessionTokenRun = (run: {
	readonly verify?: unknown
	readonly actor?: string
}) =>
	Effect.gen(function* () {
		const grant = yield* SessionTokenGrant
		if (grant === null) {
			return
		}
		if (run.verify !== undefined) {
			return yield* reject(403, "A session token cannot start a run with verify; use an API key.")
		}
		yield* requireTokenActor(grant, run.actor, "The run")
	})
