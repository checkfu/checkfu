import { dashboardSessionData } from "./DashboardSessionData.ts"
import type { ApiCalls } from "../ApiCalls.ts"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Base64Url from "effect/encoding/Base64Url"
import type { TenantNamedApiKeyRecord, TenantStore } from "../Tenant/TenantStore.ts"
import { ApiKeyId, DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import type * as HttpRouter from "effect/http/HttpRouter"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { AuditActor } from "../Audit/AuditStore.ts"
import { optionalSecret } from "../Secrets.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { parseTenantApiKey } from "../Tenant/TenantStore.ts"
import { SESSION_TOKEN_PREFIX } from "../Session/SessionToken.ts"
import type { SessionTokenClaims } from "../Session/SessionToken.ts"
import type { MemberRole } from "@checkfu/sdk/SchemaPrimitives"
import { namedKeyScopes, ApiCaller, Authentication, endpointAccess, operationScope } from "./Api.ts"
import type { ERRORS } from "./Api.ts"
import { FailedKeyLimiter, LOOKUP_SECONDS, makeFailedKeys } from "./FailedAuthentication.ts"
import { reject } from "./HttpHelpers.ts"
import { memberScopes } from "./MemberScopes.ts"
import { makeSessionTokenVerifier, SessionTokenGrant } from "./SessionTokenAuth.ts"

export const NAMED_KEY_PREFIX = "cfk_"
const ROOT_ACTOR = "root"
const NAMED_KEY = /^cfk_[A-Za-z0-9_-]{43}$/

const utf8 = new TextEncoder()

export const hashApiKey = (digest: Digest.Digest["Service"], secret: string) =>
	digest.digestHex(Digest.sha256, utf8.encode(secret))

export const apiKeyIdOf = (hash: string): ApiKeyId => ApiKeyId.make(`key_${hash.slice(0, 24)}`)

/**
 * When the authenticated caller used a workspace-scoped named API key, holds the
 * WorkspaceId that key is permanently pinned to; `null` for root or unscoped keys.
 */
export const AuthenticatedApiKeyWorkspace = Context.Reference<WorkspaceId | null>(
	"@checkfu/api/AuthenticatedApiKeyWorkspace",
	{ defaultValue: () => null },
)

/**
 * For a caller whose key or session token can be withdrawn: asks again whether it still authenticates, so an answer
 * that stays open, such as an event stream, can end once it does not. `null` for every other caller.
 */
export const CallerKeyCheck = Context.Reference<Effect.Effect<boolean> | null>(
	"@checkfu/api/CallerKeyCheck",
	{ defaultValue: () => null },
)

// A check that cannot reach the record keeps the answer open: only a refusal ends it.
const keepUnlessRefused = (check: Effect.Effect<boolean>) =>
	check.pipe(Effect.catchDefect(() => Effect.succeed(true)))

/** What limits a caller; `scopes` is `null` when it may use every one. */
interface CallerLimits {
	readonly scopes: ReadonlyArray<string> | null
	/** The role of the member a key belongs to. */
	readonly role?: MemberRole
	/** Whether the caller holds an app's sign-in rather than the key itself. */
	readonly delegated?: boolean
}
const CallerScopes = Context.Reference<CallerLimits>("@checkfu/api/CallerScopes", {
	defaultValue: () => ({ scopes: null }),
})

export const ActingMember = Context.Reference<string | null>("@checkfu/api/ActingMember", {
	defaultValue: () => null,
})
/** The sign-in a caller's credential belongs to, for a session token made with it; `null` for a key. */
export const CallerSignIn = Context.Reference<
	| (NonNullable<SessionTokenClaims["signIn"]> & {
			/** Left out by a directory on code from before it answered this. */
			readonly expiresAt?: number
	  })
	| null
>("@checkfu/api/CallerSignIn", { defaultValue: () => null })

type NamedAuthResult =
	| (CallerLimits & {
			readonly caller: "named"
			readonly memberId?: string | null
			readonly workspaceId: WorkspaceId | null
			readonly keyId: string
	  })
	| { readonly caller: "expired"; readonly keyId: string; readonly expiresAt: number }
	| { readonly caller: "none" }

const NO_CALLER: NamedAuthResult = { caller: "none" }

/** A named key's last use is written once in this long, so a request seldom writes. */
const NAMED_KEY_USE_INTERVAL_MS = 60 * 60 * 1000

const isWorkspaceId = (value: string): value is WorkspaceId => value.length > 0

export const NamedApiKeysEnabled = Context.Reference<boolean>("@checkfu/api/NamedApiKeysEnabled", {
	defaultValue: () => true,
})

const currentKey = (
	client: TenantClient["Service"],
	state: TenantNamedApiKeyRecord,
	readMember?: ReturnType<TenantStore["activeMember"]>,
) =>
	Effect.gen(function* (): Effect.fn.Return<NamedAuthResult> {
		const now = yield* Clock.currentTimeMillis
		if (state.expires_at !== null && state.expires_at <= now) {
			return { caller: "expired", keyId: state.id, expiresAt: state.expires_at }
		}
		let limits: CallerLimits = { scopes: state.scopes }
		if (state.member_id !== undefined && state.member_id !== null) {
			const member =
				readMember ?? (yield* client.directory.activeMember(state.workspace_id, state.member_id))
			if (!member) {
				return NO_CALLER
			}
			limits = { scopes: memberScopes(member.role, state.scopes), role: member.role }
		}
		if (state.last_used_at === null || now - state.last_used_at >= NAMED_KEY_USE_INTERVAL_MS) {
			yield* client.directory.recordNamedApiKeyUse(state.id)
		}
		return {
			caller: "named",
			keyId: state.id,
			workspaceId: isWorkspaceId(state.workspace_id) ? WorkspaceId.make(state.workspace_id) : null,
			...limits,
			memberId: state.member_id ?? null,
		}
	})

const DASHBOARD_TOKEN = /^cfds_[A-Za-z0-9_-]{43}$/u
const DELEGATED_TOKEN = /^cfo[am]_[rw]_[A-Za-z0-9_-]{43}$/u
const delegatedScopes = (token: string, allowed: ReadonlyArray<string> | null) =>
	(allowed ?? namedKeyScopes()).filter((scope) => {
		const [group, mode] = scope.split(":")
		return (
			["auth", "agents", "sessions", "files", "artifacts", "models", "environments"].includes(
				group ?? "",
			) &&
			(mode === "read" ||
				((token.startsWith("cfom_w_") || token.startsWith("cfoa_w_")) &&
					(group === "agents" || group === "sessions")))
		)
	})
const makeDashboardAccess = Effect.gen(function* () {
	const tenants = yield* Effect.serviceOption(TenantClient)
	const enabled = yield* NamedApiKeysEnabled
	const digest = yield* Digest.Digest
	const secret = yield* optionalSecret("CHECKFU_API_KEY").pipe(Effect.orDie)
	const rootId =
		secret === null
			? null
			: "root_" + (yield* hashApiKey(digest, "dashboard-root:" + Redacted.value(secret)))
	/** The sign-in kept under this digest and what its caller may do now, or null once it or its key ended. */
	const signedIn = (hash: string) =>
		Effect.gen(function* () {
			if (rootId === null || Option.isNone(tenants)) {
				return null
			}
			const client = tenants.value
			const session = dashboardSessionData(yield* client.directory.getDashboard(hash))
			if (session === null) {
				return null
			}
			if (session.principal === rootId) {
				return { session, auth: { caller: "root" as const } }
			}
			if (!enabled || session.member === null) {
				return null
			}
			// A directory still on code from before it answered `access` is asked for each part.
			const { access } = session
			const key = access ? access.key : yield* client.directory.getNamedApiKey(session.principal)
			if (
				!key ||
				key.status !== "active" ||
				key.workspace_id !== session.workspace ||
				key.member_id !== session.member
			) {
				return null
			}
			const auth = yield* currentKey(client, key, access?.member)
			return auth.caller === "named" ? { session, auth } : null
		})
	const resolve = (token: string) =>
		Effect.gen(function* () {
			const delegated = DELEGATED_TOKEN.test(token)
			if ((!DASHBOARD_TOKEN.test(token) && !delegated) || Option.isNone(tenants)) {
				return null
			}
			const hash = yield* hashApiKey(digest, token)
			const parent = delegated
				? yield* tenants.value.directory.oauthGrant({ type: "resolve", hash })
				: hash
			const grant = parent === null ? null : yield* signedIn(parent)
			if (parent === null || grant === null) {
				return null
			}
			const { session, auth } = grant
			const signIn = {
				session: parent,
				...(delegated ? { access: hash } : {}),
				expiresAt: session.expires_at,
			}
			if (!delegated) {
				return { session, signIn, auth }
			}
			return auth.caller === "root"
				? null
				: {
						session,
						signIn,
						auth: { ...auth, scopes: delegatedScopes(token, auth.scopes), delegated },
					}
		})
	/** The scopes a session token's sign-in allows now, or null once the sign-in, the app access or the key ended. */
	const standing = ({ session, access }: NonNullable<SessionTokenClaims["signIn"]>) =>
		Effect.gen(function* () {
			if (Option.isNone(tenants)) {
				return null
			}
			const [app, grant] = yield* Effect.all(
				[
					access === undefined
						? Effect.succeed(session)
						: tenants.value.directory.oauthGrant({ type: "standing", hash: access }),
					signedIn(session),
				],
				{ concurrency: 2 },
			)
			// A directory from before it knew this question answers undefined for an access that stands.
			if (app === null || grant === null) {
				return null
			}
			return { scopes: grant.auth.caller === "root" ? null : grant.auth.scopes }
		})
	return { resolve, standing, rootId, secret }
})

type DashboardCall = typeof ApiCalls.dashboardSession

/** Only the dashboard binding can exchange a submitted key or manage its own sign-ins. */
export const dashboardSession = (command: DashboardCall["args"]["Type"][0]) =>
	Effect.gen(function* (): Effect.fn.Return<
		DashboardCall["result"]["Type"],
		never,
		TenantClient | Digest.Digest | SecureRandom.SecureRandom | Mac.Mac
	> {
		const { directory } = yield* TenantClient
		const { resolve, rootId, secret } = yield* makeDashboardAccess
		if (secret === null || rootId === null) {
			return null
		}
		if (command.type === "open") {
			// Counted before the key is checked, so a right guess after too many wrong ones is refused too.
			if (
				command.address !== undefined &&
				!(yield* (yield* FailedKeyLimiter).lookUp(`sign-in ${command.address}`))
			) {
				return { type: "limited", retry_after_seconds: LOOKUP_SECONDS }
			}
			const mac = yield* Mac.Mac
			const salt = yield* mac.generateKey(Mac.hmacSha256).pipe(Effect.orDie)
			const tag = yield* mac.sign(salt, utf8.encode(Redacted.value(secret))).pipe(Effect.orDie)
			const root = yield* mac.verify(salt, tag, utf8.encode(command.key)).pipe(Effect.orDie)
			let principal = rootId
			let workspace: string | null = null
			let member: string | null = null
			let expires = (yield* Clock.currentTimeMillis) + 3_600_000
			if (!root) {
				if (!NAMED_KEY.test(command.key)) {
					return null
				}
				const check = yield* loadNamedCaller
				const named = yield* check(command.key)
				if (named.caller !== "named" || !named.memberId || !named.workspaceId) {
					return null
				}
				const key = yield* directory.getNamedApiKey(named.keyId)
				if (!key || key.status !== "active") {
					return null
				}
				principal = named.keyId
				workspace = named.workspaceId
				member = named.memberId
				expires = Math.min(expires, key.expires_at ?? expires)
			}
			const random = yield* SecureRandom.SecureRandom
			const token = "cfds_" + Base64Url.encode(yield* random.randomBytes(32))
			const hash = yield* hashApiKey(yield* Digest.Digest, token)
			const id = yield* directory.openDashboard(hash, principal, workspace, member, expires)
			return { type: "opened", token, id }
		}
		const digest = yield* Digest.Digest
		const hash = (value: string) => hashApiKey(digest, value)
		if (command.type === "invalidate") {
			yield* directory.oauthGrant({ type: "revoke", hash: yield* hash(command.token) })
			return { type: "revoked" }
		}
		if (command.type === "exchange") {
			if (!DELEGATED_TOKEN.test(command.access)) {
				return null
			}
			const session = yield* directory.oauthGrant({
				type: "exchange",
				hash: yield* hash(command.token),
				binding: command.binding,
				proof: command.proof,
				access: yield* hash(command.access),
				refresh: yield* hash(command.refresh),
			})
			if (!session || !(yield* resolve(command.access))) {
				return null
			}
			return { type: "granted" }
		}
		if (!DASHBOARD_TOKEN.test(command.token)) {
			return null
		}
		const grant = yield* resolve(command.token)
		if (!grant) {
			return null
		}
		const { principal, workspace, id } = grant.session
		switch (command.type) {
			case "authorize": {
				if (grant.auth.caller !== "named") {
					return null
				}
				const issued = yield* directory.oauthGrant({
					type: "issue",
					session: yield* hash(command.token),
					hash: yield* hash(command.code),
					binding: command.binding,
					proof: command.proof,
				})
				return issued ? { type: "granted" } : null
			}
			case "inspect":
				return { type: "active", id, workspace_id: workspace }
			case "list":
				return {
					type: "sessions",
					sessions: dashboardSessionData(yield* directory.listDashboards(principal)),
				}
			case "revoke":
				return (yield* directory.revokeDashboard(principal, command.id))
					? { type: "revoked" }
					: null
		}
	})

const loadNamedCaller = Effect.gen(function* () {
	const digest = yield* Digest.Digest
	const enabled = yield* NamedApiKeysEnabled
	const tenants = yield* Effect.serviceOption(TenantClient)
	if (!enabled || Option.isNone(tenants)) {
		return () => Effect.succeed(NO_CALLER)
	}
	const client = tenants.value
	return (presented: string) =>
		Effect.gen(function* (): Effect.fn.Return<NamedAuthResult> {
			const routed = parseTenantApiKey(presented)
			if (routed !== null) {
				if (routed.tenantId !== DEFAULT_WORKSPACE_ID) {
					const workspace = yield* client.directory.getWorkspace(routed.tenantId)
					if (
						workspace === null ||
						workspace.status === "erased" ||
						workspace.status === "erasing"
					) {
						return NO_CALLER
					}
				}
				const verified = yield* client.forTenant(routed.tenantId).verifyApiKey(presented)
				if (verified !== null) {
					return {
						caller: "named",
						workspaceId: WorkspaceId.make(routed.tenantId),
						keyId: verified.id,
						scopes: null,
					}
				}
				return NO_CALLER
			}
			if (!NAMED_KEY.test(presented)) {
				return NO_CALLER
			}
			const hash = yield* hashApiKey(digest, presented)
			const state = yield* client.directory.getNamedApiKeyByHash(hash)
			if (state === null || state.status !== "active" || state.secret_hash !== hash) {
				return NO_CALLER
			}
			return yield* currentKey(client, state)
		})
})

// Each scheme is tried in turn and the last refusal is returned, so a scheme whose header is
// missing reads another scheme's credential: a refusal is not then replaced by "missing".
const presentedCredential = (own: string) =>
	Effect.gen(function* () {
		if (own.length > 0) {
			return own
		}
		for (const security of Object.values(Authentication.security)) {
			const credential = Redacted.value(yield* HttpApiBuilder.securityDecode(security))
			if (credential.length > 0) {
				return credential
			}
		}
		return ""
	})

const missingScope = (
	scope: string,
	{ role, delegated }: CallerLimits,
	need = `This call needs the ${scope} scope.`,
) => {
	const byRole = role === undefined ? null : memberScopes(role, null)
	const cause =
		byRole !== null && !byRole.includes(scope)
			? `Your role in this workspace is ${role}, which does not allow it.`
			: delegated
				? "The access given to this app does not include it."
				: "The API key was made without it."
	return reject(403, `${need} ${cause}`)
}

const requireWithin = (scope: string, limits: CallerLimits, need?: string) =>
	limits.scopes === null || limits.scopes.includes(scope)
		? Effect.void
		: missingScope(scope, limits, need)

/** The role of the workspace member behind the caller's credential, as this request read it. */
export const callerRole = Effect.map(CallerScopes, ({ role }) => role)

/** Whether the caller's key has a scope that only part of an answer needs. */
export const callerMay = (scope: string) =>
	Effect.map(CallerScopes, ({ scopes }) => scopes === null || scopes.includes(scope))

/** Whether an API key or a Dashboard sign-in with the scope reads the answer. Work without a caller and a session's own token read no more than the session. */
export const keyMay = (scope: string) =>
	Effect.flatMap(Effect.serviceOption(ApiCaller), (caller) =>
		Option.isSome(caller) && caller.value !== "session" ? callerMay(scope) : Effect.succeed(false),
	)

/** Refuses a caller whose key lacks a scope that only part of an operation needs. `need` says which part. */
export const requireScope = (scope: string, need?: string) =>
	Effect.flatMap(CallerScopes, (limits) => requireWithin(scope, limits, need))

/** Refuses a caller who could not save an artifact themselves when a mount would let the agent save it. */
export const requireMountScopes = (
	resources: ReadonlyArray<{ readonly type: string; readonly access?: string | undefined }>,
) =>
	resources.some(({ type, access }) => type === "artifact" && access === "read_write")
		? requireScope("artifacts:write")
		: Effect.void

/** Refuses an API key the endpoint does not name, or a named key without the operation's scope, before its handler runs. */
const admit = (
	endpoint: HttpApiEndpoint.Top,
	group: HttpApiGroup.Top,
	key: "root_key" | "named_key",
	limits: CallerLimits = { scopes: null },
) => {
	const accepted = endpointAccess(endpoint) ?? []
	if (accepted.includes(key)) {
		return requireWithin(operationScope(group, endpoint), limits)
	}
	const summary = Context.getOption(endpoint.annotations, OpenApi.Summary).pipe(
		Option.map((text) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`),
		Option.getOrElse(() => "call this endpoint"),
	)
	return reject(
		403,
		accepted.includes("root_key")
			? `Only the deployment's root API key can ${summary}.`
			: "An API key cannot call this endpoint.",
	)
}

const authenticationLayer = <R>(
	loadFallback: Effect.Effect<(presented: string) => Effect.Effect<NamedAuthResult>, never, R>,
) =>
	Layer.effect(
		Authentication,
		Effect.gen(function* () {
			const mac = yield* Mac.Mac
			const digest = yield* Digest.Digest
			const failedKeys = yield* makeFailedKeys
			const fallback = yield* loadFallback
			const dashboard = yield* makeDashboardAccess
			const verifySessionToken = yield* makeSessionTokenVerifier(dashboard.standing)
			const secret = yield* optionalSecret("CHECKFU_API_KEY").pipe(Effect.orDie)
			const root =
				secret === null
					? null
					: yield* Effect.gen(function* () {
							const key = yield* mac.generateKey(Mac.hmacSha256)
							const tag = yield* mac.sign(key, utf8.encode(Redacted.value(secret)))
							return { key, tag }
						}).pipe(Effect.orDie)
			const guard = <A, E, R>(
				handler: Effect.Effect<A, E, R>,
				credential: Redacted.Redacted<string>,
				endpoint: HttpApiEndpoint.Top,
				group: HttpApiGroup.Top,
			): Effect.Effect<
				A,
				E | (typeof ERRORS)[401 | 403 | 429 | 503]["Type"],
				Exclude<R, ApiCaller> | HttpRouter.Provided
			> =>
				Effect.gen(function* () {
					if (root === null) {
						return yield* reject(503, "API authentication is not configured. Set CHECKFU_API_KEY.")
					}
					const presented = yield* presentedCredential(Redacted.value(credential))
					if (presented.startsWith(SESSION_TOKEN_PREFIX)) {
						const { claims, checks } = yield* verifySessionToken(presented, endpoint)
						return yield* handler.pipe(
							Effect.provideService(ApiCaller, "session"),
							Effect.provideService(
								AuthenticatedApiKeyWorkspace,
								WorkspaceId.make(claims.tenantId),
							),
							Effect.provideService(SessionTokenGrant, claims),
							Effect.provideService(
								CallerKeyCheck,
								Effect.map(
									Effect.forEach(checks, keepUnlessRefused, { concurrency: 2 }),
									(answers) => !answers.includes(false),
								),
							),
							Effect.provideService(AuditActor, claims.sessionId),
						)
					}
					if (presented.length === 0) {
						return yield* reject(
							401,
							"No API key was sent. Send it as Authorization: Bearer <key> or in the x-api-key header.",
						)
					}
					const keyHash = yield* hashApiKey(digest, presented)
					yield* failedKeys.check(keyHash)
					const isRoot = yield* mac
						.verify(root.key, root.tag, utf8.encode(presented))
						.pipe(Effect.orDie)
					const grant = yield* dashboard.resolve(presented)
					if (isRoot || grant?.auth.caller === "root") {
						yield* failedKeys.worked(keyHash)
						yield* admit(endpoint, group, "root_key")
						return yield* handler.pipe(
							Effect.provideService(ApiCaller, "root"),
							Effect.provideService(AuthenticatedApiKeyWorkspace, null),
							Effect.provideService(AuditActor, grant?.session.id ?? ROOT_ACTOR),
							Effect.provideService(CallerSignIn, grant?.signIn ?? null),
							Effect.provideService(
								CallerKeyCheck,
								grant
									? Effect.map(
											dashboard.resolve(presented),
											(again) => again?.auth.caller === "root",
										)
									: null,
							),
						)
					}
					const lookup = grant
						? Effect.map(dashboard.resolve(presented), (again) =>
								again?.auth.caller === "named" ? again.auth : NO_CALLER,
							)
						: fallback(presented)
					const named = grant?.auth ?? (yield* lookup)
					if (named.caller === "none") {
						return yield* failedKeys.wrong(keyHash)
					}
					if (named.caller === "expired") {
						return yield* reject(
							401,
							`API key ${named.keyId} expired at ${DateTime.formatIso(DateTime.makeUnsafe(named.expiresAt))}. Create a new key with POST /v1/api_keys.`,
							{ code: ERROR_CODES.apiKeyExpired },
						)
					}
					yield* failedKeys.worked(keyHash)
					yield* admit(endpoint, group, "named_key", named)
					return yield* handler.pipe(
						Effect.provideService(ApiCaller, named.caller),
						Effect.provideService(AuthenticatedApiKeyWorkspace, named.workspaceId),
						Effect.provideService(CallerScopes, named),
						Effect.provideService(ActingMember, named.memberId ?? null),
						Effect.provideService(CallerSignIn, grant?.signIn ?? null),
						Effect.provideService(AuditActor, named.memberId ?? named.keyId),
						Effect.provideService(
							CallerKeyCheck,
							keepUnlessRefused(
								Effect.map(
									lookup,
									(again) =>
										again.caller === "named" &&
										(again.scopes === null ||
											again.scopes.includes(operationScope(group, endpoint))),
								),
							),
						),
					)
				})
			return {
				bearer: (handler, { credential, endpoint, group }) =>
					guard(handler, credential, endpoint, group),
				apiKey: (handler, { credential, endpoint, group }) =>
					guard(handler, credential, endpoint, group),
			}
		}),
	)

export const AuthenticationLive = authenticationLayer(loadNamedCaller)
