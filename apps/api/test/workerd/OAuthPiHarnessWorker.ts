import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { ConnectionNetwork } from "../../src/Connection/Connection.do.ts"
import { PiHarnessWorker } from "../../src/Pi/PiHarness.ts"
import { PI_HARNESS_WORKER_PROPS, piHarnessImplementation } from "../../src/Pi/PiHarnessWorker.ts"

export default PiHarnessWorker.make(
	Effect.map(Config.String("OAUTH_PROVIDER_URL"), (url) => ({
		...PI_HARNESS_WORKER_PROPS,
		main: import.meta.url,
		env: { OAUTH_PROVIDER_URL: url },
	})),
	Effect.gen(function* () {
		const proxy = yield* Config.String("OAUTH_PROVIDER_URL")
		const network: typeof fetch = (input, init) => {
			const request = new Request(input, init)
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			return fetch(new Request(new Request(proxy, request), { headers }))
		}
		return yield* piHarnessImplementation.pipe(Effect.provideService(ConnectionNetwork, network))
	}),
)
