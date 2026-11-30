import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import { DiscordNetwork } from "../../src/Incoming/Inbound.ts"

export default ApiWorker.make(
	Effect.gen(function* () {
		const props = yield* apiWorkerProps
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		return { ...props, main: import.meta.url, env: { ...props.env, OAUTH_PROVIDER_URL: discord } }
	}),
	Effect.gen(function* () {
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		const network: typeof fetch = (input, init) => {
			const request = new Request(input, init)
			const upstream = new URL(request.url)
			if (upstream.origin !== "https://discord.com") {
				return Promise.reject(new Error("Unexpected Discord origin"))
			}
			return fetch(new Request(new URL(upstream.pathname, discord), request))
		}
		return yield* apiWorkerImplementation.pipe(Effect.provideService(DiscordNetwork, network))
	}),
)
