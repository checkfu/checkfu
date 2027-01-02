import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpRouter from "effect/http/HttpRouter"
import * as Option from "effect/Option"
import { verifySessionToken } from "../Session/SessionToken.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { SessionTokenClaims, SessionTokenScope } from "../Session/SessionToken.ts"
import { SessionTokenAccess } from "./Api.ts"
import { reject, RetryHint } from "./HttpHelpers.ts"
import { memberScopes } from "./MemberScopes.ts"

/** The claims of the session token that authenticated the request, or null for an API key. */
export const SessionTokenGrant = Context.Reference<SessionTokenClaims | null>(
	"@checkfu/api/SessionTokenGrant",
	{ defaultValue: () => null },
)

const keyScopeOf = (scope: SessionTokenScope) =>
	scope === "events:read" ? "sessions:read" : "sessions:write"

type SignIn = NonNullable<SessionTokenClaims["signIn"]>

const within = (allowed: ReadonlyArray<string> | null, claims: SessionTokenClaims) =>
	allowed === null || claims.scopes.every((scope) => allowed.includes(keyScopeOf(scope)))

/** What a sign-in allows now, or null once it ended. */
type SignInStanding = (
	signIn: SignIn,
) => Effect.Effect<{ readonly scopes: ReadonlyArray<string> | null } | null>

/** Whether the member whose key made a token is still in the workspace, in a role that allows all its scopes. */
const memberAllows = (tenants: TenantClient["Service"], claims: SessionTokenClaims) =>
	claims.memberId === undefined
		? Effect.succeed(true)
		: Effect.map(tenants.directory.activeMember(claims.tenantId, claims.memberId), (member) => {
				return member !== null && within(memberScopes(member.role, null), claims)
			})

/** Whether what made the token still allows it: its sign-in, or else the member whose key made it. */
const makerAllows = (
	tenants: TenantClient["Service"],
	standing: SignInStanding,
	claims: SessionTokenClaims,
) =>
	claims.signIn === undefined
		? memberAllows(tenants, claims)
		: Effect.map(
				standing(claims.signIn),
				(answer) => answer !== null && within(answer.scopes, claims),
			)

const memberUnknown = Effect.flatMap(RetryHint, (hint) => {
	hint.retry = true
	return reject(503, "The session token could not be checked. Retry shortly.")
})

/**
 * Verifies a session token for one endpoint: the endpoint must accept session tokens, the token must
 * carry one of the scopes it accepts, and the session in the path must be the token's session.
 */
export const makeSessionTokenVerifier = Effect.fnUntraced(function* (standing: SignInStanding) {
	const signing = yield* Effect.serviceOption(TokenSigning)
	const tenants = yield* Effect.serviceOption(TenantClient)
	return (token: string, endpoint: HttpApiEndpoint.Top) =>
		Effect.gen(function* () {
			const keys = Option.isNone(signing) ? [] : yield* signing.value("session")
			const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000)
			const claims = yield* Effect.promise(() => verifySessionToken(token, keys, nowSec))
			if (claims === null) {
				return yield* reject(401, "Invalid or expired session token. Mint a new one.")
			}
			// a token issued before its session's tokens were revoked opens nothing
			const uncut = Option.isNone(tenants)
				? Effect.succeed(true)
				: tenants.value
						.forTenant(claims.tenantId)
						.sessionTokensNotBefore(claims.sessionId)
						.pipe(Effect.map((notBefore) => notBefore === null || claims.iat >= notBefore))
			const allowed = Option.isNone(tenants)
				? Effect.succeed(true)
				: makerAllows(tenants.value, standing, claims)
			const [isUncut, isAllowed] = yield* Effect.all(
				[uncut, allowed.pipe(Effect.catchDefect(() => memberUnknown))],
				{ concurrency: 2 },
			)
			if (!isUncut) {
				return yield* reject(401, "This session token was revoked. Mint a new one.")
			}
			if (!isAllowed) {
				return yield* reject(
					401,
					claims.signIn === undefined
						? "The workspace member whose key made this session token was removed, or their role no longer allows it. Mint a new one."
						: "The sign-in or app access that made this session token has ended, or its member's role no longer allows it. Mint a new one.",
				)
			}
			const accepted = Context.getOption(endpoint.annotations, SessionTokenAccess)
			if (Option.isNone(accepted)) {
				return yield* reject(403, "A session token cannot call this endpoint.")
			}
			if ((yield* HttpRouter.params).session_id !== claims.sessionId) {
				return yield* reject(403, "A session token can only reach its own session.")
			}
			yield* requireSessionTokenScope(claims, accepted.value)
			return { claims, checks: [uncut, allowed] }
		})
})

/** Refuses a session token that carries none of the scopes. */
const requireSessionTokenScope = (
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
 * Refuses the events a session token may not send: system messages, messages that repeat after the token
 * has expired, changed input for a tool call, events outside its scopes, and events that name anyone but its own person.
 */
export const authorizeSessionTokenEvents = (
	events: ReadonlyArray<{
		readonly type: string
		readonly actor?: string
		readonly repeat?: unknown
		readonly edited_input?: unknown
	}>,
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
			if (event.repeat !== undefined) {
				return yield* reject(
					403,
					`events[${index}] sets repeat, which a session token cannot; use an API key.`,
				)
			}
			if (event.edited_input !== undefined) {
				return yield* reject(
					403,
					`events[${index}] sets edited_input, which a session token cannot; it allows or denies the call as the agent made it.`,
				)
			}
			yield* requireSessionTokenScope(
				grant,
				event.type === "user.tool_confirmation" || event.type === "user.custom_tool_result"
					? ["actions:respond"]
					: event.type === "user.answer"
						? ["events:write", "actions:respond"]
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
