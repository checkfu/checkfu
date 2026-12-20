import { ApiKeyId, DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import type * as HttpRouter from "effect/http/HttpRouter"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { AuditActor } from "../Audit/AuditStore.ts"
import { optionalSecret } from "../Secrets.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { parseTenantApiKey } from "../Tenant/TenantStore.ts"
import { SESSION_TOKEN_PREFIX } from "../Session/SessionToken.ts"
import { ApiCaller, Authentication } from "./Api.ts"
import type { ERRORS } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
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
 * For a caller that used a named API key: asks again whether the key still authenticates, so an answer that stays
 * open, such as an event stream, can end once the key is archived. `null` for every other caller.
 */
export const CallerKeyCheck = Context.Reference<Effect.Effect<boolean> | null>(
	"@checkfu/api/CallerKeyCheck",
	{ defaultValue: () => null },
)

interface NamedAuthResult {
	readonly caller: "named" | "none"
	readonly workspaceId: WorkspaceId | null
	readonly keyId: string
}

const NO_CALLER: NamedAuthResult = { caller: "none", workspaceId: null, keyId: "" }

const isWorkspaceId = (value: string): value is WorkspaceId => value.length > 0

export const NamedApiKeysEnabled = Context.Reference<boolean>("@checkfu/api/NamedApiKeysEnabled", {
	defaultValue: () => true,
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
			return {
				caller: "named",
				keyId: state.id,
				workspaceId: isWorkspaceId(state.workspace_id)
					? WorkspaceId.make(state.workspace_id)
					: null,
			}
		})
})

// Each scheme is tried in turn and the last refusal is returned, so every scheme reads the same
// session token: a refusal is not then replaced by another scheme's missing header.
const presentedSessionToken = Effect.gen(function* () {
	for (const security of Object.values(Authentication.security)) {
		const credential = Redacted.value(yield* HttpApiBuilder.securityDecode(security))
		if (credential.startsWith(SESSION_TOKEN_PREFIX)) {
			return credential
		}
	}
	return null
})

const authenticationLayer = <R>(
	loadFallback: Effect.Effect<(presented: string) => Effect.Effect<NamedAuthResult>, never, R>,
) =>
	Layer.effect(
		Authentication,
		Effect.gen(function* () {
			const mac = yield* Mac.Mac
			const fallback = yield* loadFallback
			const verifySessionToken = yield* makeSessionTokenVerifier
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
			): Effect.Effect<
				A,
				E | (typeof ERRORS)[401 | 403 | 503]["Type"],
				Exclude<R, ApiCaller> | HttpRouter.Provided
			> =>
				Effect.gen(function* () {
					if (root === null) {
						return yield* reject(503, "API authentication is not configured. Set CHECKFU_API_KEY.")
					}
					const presented = Redacted.value(credential)
					const sessionToken = yield* presentedSessionToken
					if (sessionToken !== null) {
						const claims = yield* verifySessionToken(sessionToken, endpoint)
						return yield* handler.pipe(
							Effect.provideService(ApiCaller, "session"),
							Effect.provideService(
								AuthenticatedApiKeyWorkspace,
								WorkspaceId.make(claims.tenantId),
							),
							Effect.provideService(SessionTokenGrant, claims),
							Effect.provideService(AuditActor, claims.sessionId),
						)
					}
					const isRoot = yield* mac
						.verify(root.key, root.tag, utf8.encode(presented))
						.pipe(Effect.orDie)
					if (isRoot) {
						return yield* handler.pipe(
							Effect.provideService(ApiCaller, "root"),
							Effect.provideService(AuthenticatedApiKeyWorkspace, null),
							Effect.provideService(AuditActor, ROOT_ACTOR),
						)
					}
					const named = yield* fallback(presented)
					if (named.caller === "none") {
						return yield* reject(401, "Invalid or missing API key.")
					}
					return yield* handler.pipe(
						Effect.provideService(ApiCaller, named.caller),
						Effect.provideService(AuthenticatedApiKeyWorkspace, named.workspaceId),
						Effect.provideService(AuditActor, named.keyId),
						Effect.provideService(
							CallerKeyCheck,
							// A check that cannot reach the key's record keeps the stream: only a refusal ends it.
							Effect.map(fallback(presented), (again) => again.caller !== "none").pipe(
								Effect.catchDefect(() => Effect.succeed(true)),
							),
						),
					)
				})
			return {
				bearer: (handler, { credential, endpoint }) => guard(handler, credential, endpoint),
				apiKey: (handler, { credential, endpoint }) => guard(handler, credential, endpoint),
			}
		}),
	)

export const makeApiKeyWorkspaceVerifier = Effect.gen(function* () {
	const mac = yield* Mac.Mac
	const fallback = yield* loadNamedCaller
	const secret = yield* optionalSecret("CHECKFU_API_KEY").pipe(Effect.orDie)
	const root =
		secret === null
			? null
			: yield* Effect.gen(function* () {
					const key = yield* mac.generateKey(Mac.hmacSha256)
					const tag = yield* mac.sign(key, utf8.encode(Redacted.value(secret)))
					return { key, tag }
				}).pipe(Effect.orDie)
	return (presented: string, workspaceId: WorkspaceId): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			if (root === null || presented.length === 0) {
				return false
			}
			const isRoot = yield* mac
				.verify(root.key, root.tag, utf8.encode(presented))
				.pipe(Effect.orDie)
			if (isRoot) {
				return true
			}
			const named = yield* fallback(presented)
			if (named.caller === "none") {
				return false
			}
			return named.workspaceId === null || named.workspaceId === workspaceId
		})
})

export const AuthenticationLive = authenticationLayer(loadNamedCaller)

export const rootOnly = <A, E, R>(effect: Effect.Effect<A, E, R>, action = "manage API keys") =>
	Effect.gen(function* () {
		if ((yield* ApiCaller) !== "root") {
			return yield* reject(403, `Only the deployment's root API key can ${action}.`)
		}
		return yield* handled(effect)
	})
