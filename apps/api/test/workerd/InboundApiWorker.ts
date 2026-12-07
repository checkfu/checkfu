import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import { DiscordNetwork, INBOUND_REGISTRATION_ORIGIN_ENV } from "../../src/Incoming/Inbound.ts"

export default ApiWorker.make(
	Effect.gen(function* () {
		const props = yield* apiWorkerProps
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		return {
			...props,
			main: import.meta.url,
			env: {
				...props.env,
				OAUTH_PROVIDER_URL: discord,
				[INBOUND_REGISTRATION_ORIGIN_ENV]: "https://inbound-registration.example.com",
			},
		}
	}),
	Effect.gen(function* () {
		const discord = yield* Config.String("OAUTH_PROVIDER_URL")
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const upstream = new URL(request.url)
			if (upstream.origin !== "https://discord.com") {
				throw new Error("Unexpected Discord origin")
			}
			return fetch(new URL(upstream.pathname, discord), {
				method: request.method,
				headers: request.headers,
				body: await request.arrayBuffer(),
				redirect: request.redirect,
				signal: request.signal,
			})
		}
		return yield* apiWorkerImplementation.pipe(Effect.provideService(DiscordNetwork, network))
	}),
)
