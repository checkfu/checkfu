import { ApiKey } from "@checkfu/domain/ApiKeys/ApiKey.aggregate"
import { ApiKeyId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { optionalSecret } from "../Secrets.ts"
import { ApiCaller, Authentication } from "./Api.ts"
import type { ERRORS } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"

export const NAMED_KEY_PREFIX = "cfk_"
const NAMED_KEY = /^cfk_[A-Za-z0-9_-]{43}$/

const utf8 = new TextEncoder()

export const hashApiKey = (digest: Digest.Digest["Service"], secret: string) =>
	digest.digestHex(Digest.sha256, utf8.encode(secret))

export const apiKeyIdOf = (hash: string): ApiKeyId => ApiKeyId.make(`key_${hash.slice(0, 24)}`)

type Caller = ApiCaller["Service"] | "none"

const loadNamedCaller = Effect.gen(function* () {
	const digest = yield* Digest.Digest
	const apiKeys = yield* ApiKey
	return (presented: string) =>
		Effect.gen(function* (): Effect.fn.Return<"named" | "none"> {
			if (!NAMED_KEY.test(presented)) {
				return "none"
			}
			const hash = yield* hashApiKey(digest, presented)
			const state = yield* apiKeys.get(apiKeyIdOf(hash))
			return state.status === "active" && state.secret_hash === hash ? "named" : "none"
		})
})

const authenticationLayer = <R>(
	loadFallback: Effect.Effect<(presented: string) => Effect.Effect<"named" | "none">, never, R>,
) =>
	Layer.effect(
		Authentication,
		Effect.gen(function* () {
			const mac = yield* Mac.Mac
			const fallback = yield* loadFallback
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
			): Effect.Effect<A, E | (typeof ERRORS)[401 | 503]["Type"], Exclude<R, ApiCaller>> =>
				Effect.gen(function* () {
					if (root === null) {
						return yield* reject(503, "API authentication is not configured. Set CHECKFU_API_KEY.")
					}
					const presented = Redacted.value(credential)
					const isRoot = yield* mac
						.verify(root.key, root.tag, utf8.encode(presented))
						.pipe(Effect.orDie)
					const caller: Caller = isRoot ? "root" : yield* fallback(presented)
					if (caller === "none") {
						return yield* reject(401, "Invalid or missing API key.")
					}
					return yield* Effect.provideService(handler, ApiCaller, caller)
				})
			return {
				bearer: (handler, { credential }) => guard(handler, credential),
				apiKey: (handler, { credential }) => guard(handler, credential),
			}
		}),
	)

export const AuthenticationLive = authenticationLayer(loadNamedCaller)
export const HostedAuthenticationLive = authenticationLayer(
	Effect.succeed(() => Effect.succeed("none")),
)

export const rootOnly = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		if ((yield* ApiCaller) !== "root") {
			return yield* reject(403, "Only the deployment's root API key can manage API keys.")
		}
		return yield* handled(effect)
	})
