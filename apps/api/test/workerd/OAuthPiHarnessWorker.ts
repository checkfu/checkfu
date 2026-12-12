import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ConnectionNetwork } from "../../src/Connection/Connection.do.ts"
import { vaultEncryptionEnv } from "../../src/Connection/CustodyCipherLive.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import {
	SESSION_HOST_WORKER_PROPS,
	sessionHostImplementation,
} from "../../src/Harness/SessionHostWorker.ts"

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const proxy = yield* Config.String("OAUTH_PROVIDER_URL")
		const origin = yield* Config.option(Config.String("OAUTH_PROVIDER_ORIGIN"))
		return {
			...SESSION_HOST_WORKER_PROPS,
			main: import.meta.url,
			env: {
				OAUTH_PROVIDER_URL: proxy,
				...(Option.isNone(origin) ? {} : { OAUTH_PROVIDER_ORIGIN: origin.value }),
				...(yield* vaultEncryptionEnv),
			},
		}
	}),
	Effect.gen(function* () {
		const proxy = yield* Config.String("OAUTH_PROVIDER_URL")
		const origin = yield* Config.option(Config.String("OAUTH_PROVIDER_ORIGIN"))
		const network: typeof fetch = (input, init) => {
			const request = new Request(input, init)
			if (Option.isSome(origin) && new URL(request.url).origin !== origin.value) {
				return fetch(request)
			}
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			return fetch(new Request(new Request(proxy, request), { headers }))
		}
		return yield* sessionHostImplementation.pipe(Effect.provideService(ConnectionNetwork, network))
	}),
)
