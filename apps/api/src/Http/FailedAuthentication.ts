import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { rateLimited, reject } from "./HttpHelpers.ts"
import { rateLimitNamespace } from "./WorkspaceRateLimit.ts"

export const FAILED_KEYS_PER_MINUTE = 100
const REFUSE_MS = 60_000
export const LOOKUP_SECONDS = 10
const REMEMBERED = 1000
const TOO_MANY = "Too many wrong API keys were sent from this address."

interface FailedKeyLimits {
	/** Counts one refused key against its caller. False once the caller has sent too many. */
	readonly failed: (caller: string) => Effect.Effect<boolean>
	/** Counts one lookup for a caller that sent too many. False once it has used its share. */
	readonly lookUp: (caller: string) => Effect.Effect<boolean>
}

export const FailedKeyLimiter = Context.Reference<FailedKeyLimits>(
	"@checkfu/api/FailedKeyLimiter",
	{
		defaultValue: () => ({
			failed: () => Effect.succeed(true),
			lookUp: () => Effect.succeed(true),
		}),
	},
)

export const FailedKeyLimiterLive = Layer.effect(
	FailedKeyLimiter,
	Effect.gen(function* () {
		const stage = Option.getOrElse(yield* Effect.serviceOption(Stage), () => "local")
		const runtime = yield* Cloudflare.Worker
		const failed = yield* Cloudflare.RateLimit("FAILED_KEY_RATE", {
			namespaceId: rateLimitNamespace(stage, "failed-keys"),
			simple: { limit: FAILED_KEYS_PER_MINUTE, period: 60 },
		})
		const lookUp = yield* Cloudflare.RateLimit("FAILED_KEY_LOOKUP_RATE", {
			namespaceId: rateLimitNamespace(stage, "failed-key-lookups"),
			simple: { limit: 10, period: LOOKUP_SECONDS },
		})
		const counted = (binding: typeof failed) => (caller: string) =>
			binding.limit({ key: caller }).pipe(
				Effect.map((outcome) => outcome.success),
				Effect.provideService(RuntimeContext, runtime),
				Effect.catch((error) =>
					Effect.as(Effect.logWarning("Failed key rate limit unavailable", error), true),
				),
			)
		return { failed: counted(failed), lookUp: counted(lookUp) }
	}),
).pipe(Layer.provide(Cloudflare.Workers.RateLimitBinding))

/**
 * Cloudflare gives every Worker that calls from another zone this one address, and names the zone
 * in a header the Worker cannot set.
 * https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests
 */
const WORKERS_ADDRESS = "2a06:98c0:3600::103"

const callerOf = (request: HttpServerRequest.HttpServerRequest) => {
	const address = request.headers["cf-connecting-ip"]
	return address === WORKERS_ADDRESS ? `${address} ${request.headers["cf-worker"] ?? ""}` : address
}

const remember = <K, V>(map: Map<K, V>, key: K, value: V) => {
	map.delete(key)
	map.set(key, value)
	if (map.size > REMEMBERED) {
		for (const oldest of map.keys()) {
			map.delete(oldest)
			break
		}
	}
}

const refuse = (blockedUntil: number | undefined) =>
	blockedUntil === undefined
		? reject(401, "Invalid or missing API key.")
		: rateLimited(TOO_MANY, blockedUntil)

/**
 * Refuses wrong keys from an address that keeps sending them, and limits how many it can have
 * looked up in the directory object that every workspace shares. A key that has worked here is let
 * through, and one just refused is refused again without a lookup or a count, so one broken client
 * does not lock out the others at its address.
 */
export const makeFailedKeys = Effect.gen(function* () {
	const limits = yield* FailedKeyLimiter
	const refusedUntil = new Map<string, number>()
	const worked = new Map<string, true>()
	const wrongUntil = new Map<string, number>()
	const caller = Effect.gen(function* () {
		const address = callerOf(yield* HttpServerRequest.HttpServerRequest)
		const now = yield* Clock.currentTimeMillis
		const until = address === undefined ? undefined : refusedUntil.get(address)
		return { address, now, blockedUntil: until !== undefined && until > now ? until : undefined }
	})
	return {
		check: (keyHash: string) =>
			Effect.gen(function* () {
				if (worked.has(keyHash)) {
					return
				}
				const { address, now, blockedUntil } = yield* caller
				if ((wrongUntil.get(keyHash) ?? 0) > now) {
					return yield* refuse(blockedUntil)
				}
				if (
					address !== undefined &&
					blockedUntil !== undefined &&
					!(yield* limits.lookUp(address))
				) {
					return yield* rateLimited(TOO_MANY, now + LOOKUP_SECONDS * 1000)
				}
			}),
		worked: (keyHash: string) => Effect.sync(() => remember(worked, keyHash, true)),
		/** Refuses a key the directory does not know. */
		wrong: (keyHash: string) =>
			Effect.gen(function* () {
				const { address, now, blockedUntil } = yield* caller
				remember(wrongUntil, keyHash, now + REFUSE_MS)
				if (
					address === undefined ||
					blockedUntil !== undefined ||
					(yield* limits.failed(address))
				) {
					return yield* refuse(blockedUntil)
				}
				remember(refusedUntil, address, now + REFUSE_MS)
				return yield* refuse(now + REFUSE_MS)
			}),
	}
})
