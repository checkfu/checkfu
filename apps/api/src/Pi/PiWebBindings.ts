import * as Cloudflare from "@alchemy.run/cloudflare"
import type { PiWebBindings } from "@checkfu/pi/pi"
import { CLOUDFLARE_GATEWAY_ID_ENV } from "@checkfu/pi/providers"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"

const isWorkersAi = (value: unknown): value is PiWebBindings["ai"] =>
	typeof value === "object" &&
	value !== null &&
	"toMarkdown" in value &&
	typeof value.toMarkdown === "function"

/** The Workers AI binding in a Worker environment, or `undefined` when the deployment has none. */
export const extractWebAi = (workerEnv: unknown): PiWebBindings["ai"] | undefined =>
	typeof workerEnv === "object" &&
	workerEnv !== null &&
	"AI" in workerEnv &&
	isWorkersAi(workerEnv.AI)
		? workerEnv.AI
		: undefined

/**
 * The bindings `web_fetch` and `web_search` run through. The deployment binds `AI` when an AI
 * Gateway is configured; searches go through that gateway.
 */
export const readWebBindings: Effect.Effect<PiWebBindings | undefined> = Effect.gen(function* () {
	const env = yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment)
	const ai = extractWebAi(Option.getOrUndefined(env))
	if (ai === undefined) {
		return undefined
	}
	const gateway = Option.getOrUndefined(
		yield* Config.option(Config.String(CLOUDFLARE_GATEWAY_ID_ENV)),
	)?.trim()
	return {
		ai,
		...(gateway === undefined || gateway.length === 0 ? {} : { gateway }),
	} satisfies PiWebBindings
}).pipe(Effect.orDie)
