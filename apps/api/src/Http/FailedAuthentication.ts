import * as Cloudflare from "@alchemy.run/cloudflare"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { rateLimited } from "./HttpHelpers.ts"
import { rateLimitNamespace } from "./WorkspaceRateLimit.ts"

export const FAILED_KEYS_PER_MINUTE = 100
const REFUSE_MS = 60_000
const REMEMBERED = 1000

/** Counts one refused key against its caller's address. False once the address has sent too many. */
export const FailedKeyLimiter = Context.Reference<(address: string) => Effect.Effect<boolean>>(
	"@checkfu/api/FailedKeyLimiter",
	{ defaultValue: () => () => Effect.succeed(true) },
)

export const FailedKeyLimiterLive = Layer.effect(
	FailedKeyLimiter,
	Effect.gen(function* () {
		const stage = Option.getOrElse(yield* Effect.serviceOption(Stage), () => "local")
		const runtime = yield* Cloudflare.Worker
		const binding = yield* Cloudflare.RateLimit("FAILED_KEY_RATE", {
			namespaceId: rateLimitNamespace(stage, "failed-keys"),
			simple: { limit: FAILED_KEYS_PER_MINUTE, period: 60 },
		})
		return (address: string) =>
			binding.limit({ key: address }).pipe(
				Effect.map((outcome) => outcome.success),
				Effect.provideService(RuntimeContext, runtime),
				Effect.catch((error) =>
					Effect.as(Effect.logWarning("Failed key rate limit unavailable", error), true),
				),
			)
	}),
).pipe(Layer.provide(Cloudflare.Workers.RateLimitBinding))

const addressOf = (request: HttpServerRequest.HttpServerRequest) =>
	request.headers["cf-connecting-ip"]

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

/**
 * Refuses keys from an address that keeps sending wrong ones, before they reach the directory
 * object that every workspace shares. A key that has worked here is let through, so a broken
 * client does not lock out the others at its address.
 */
export const makeFailedKeys = Effect.gen(function* () {
	const limiter = yield* FailedKeyLimiter
	const refusedUntil = new Map<string, number>()
	const worked = new Map<string, true>()
	// both security schemes try the same key, so a request fails twice
	const counted = new WeakSet<HttpServerRequest.HttpServerRequest>()
	return {
		check: (keyHash: string) =>
			Effect.gen(function* () {
				const address = addressOf(yield* HttpServerRequest.HttpServerRequest)
				const until = address === undefined ? undefined : refusedUntil.get(address)
				if (
					until === undefined ||
					worked.has(keyHash) ||
					until <= (yield* Clock.currentTimeMillis)
				) {
					return
				}
				return yield* rateLimited("Too many wrong API keys were sent from this address.", until)
			}),
		worked: (keyHash: string) => Effect.sync(() => remember(worked, keyHash, true)),
		failed: Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			const address = addressOf(request)
			if (address === undefined || counted.has(request)) {
				return
			}
			counted.add(request)
			if (!(yield* limiter(address))) {
				remember(refusedUntil, address, (yield* Clock.currentTimeMillis) + REFUSE_MS)
			}
		}),
	}
})
