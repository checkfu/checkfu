import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { ApiWorker } from "../../src/Api.ts"
import { apiWorkerImplementation, apiWorkerProps } from "../../src/ApiWorker.ts"
import { CatalogCredentialNetwork } from "../../src/Http/VaultsHandlers.ts"

const proxyUrl = Config.String("OAUTH_PROVIDER_URL")
const providerOrigin = Config.String("OAUTH_PROVIDER_ORIGIN")

export default ApiWorker.make(
	Effect.gen(function* () {
		const props = yield* apiWorkerProps
		return {
			...props,
			main: import.meta.url,
			env: {
				...props.env,
				OAUTH_PROVIDER_URL: yield* proxyUrl,
				OAUTH_PROVIDER_ORIGIN: yield* providerOrigin,
			},
		}
	}),
	Effect.gen(function* () {
		const proxy = yield* proxyUrl
		const origin = yield* providerOrigin
		const network: typeof fetch = (input, init) => {
			const request = new Request(input, init)
			if (new URL(request.url).origin !== origin) {
				return Promise.reject(new Error("Unexpected catalog credential test recipient."))
			}
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			return fetch(new Request(new Request(proxy, request), { headers }))
		}
		return yield* apiWorkerImplementation.pipe(
			Effect.provideService(CatalogCredentialNetwork, network),
		)
	}),
)
