import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import {
	Connection,
	ConnectionLive,
	ConnectionNetwork,
} from "../../src/Connection/Connection.do.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../../src/Connection/CustodyCipherLive.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../../src/Connection/ProviderCredentialRegistry.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { unusedPiHarnessRoutes } from "./UnusedPiHarness.ts"

const providerUrl = Config.String("OAUTH_PROVIDER_URL")

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const proxy = yield* providerUrl
		return {
			main: import.meta.url,
			compatibility: { date: COMPATIBILITY_DATE },
			workersDev: false,
			env: { OAUTH_PROVIDER_URL: proxy, ...(yield* vaultEncryptionEnv) },
		}
	}),
	Effect.gen(function* () {
		const proxy = yield* providerUrl
		const network: typeof fetch = (input, init) => {
			const request = new Request(input, init)
			const headers = new Headers(request.headers)
			headers.set("x-fixture-provider-url", request.url)
			return fetch(new Request(new Request(proxy, request), { headers }))
		}
		return yield* Effect.gen(function* () {
			const where = yield* placement
			const connection = placedStub(yield* Connection, where)
			const credentials = () => connection(PROVIDER_CREDENTIAL_REGISTRY)
			return SessionHostWorker.of({
				...unusedPiHarnessRoutes,
				putSecret: (vault, ...args) => Effect.orDie(connection(vault).putSecret(...args)),
				eraseSecret: (vault, ...args) => Effect.orDie(connection(vault).eraseSecret(...args)),
				toolAuthorization: (vault, ...args) =>
					Effect.orDie(connection(vault).toolAuthorization(...args)),
				apiCall: (vault, ...args) => Effect.orDie(connection(vault).apiCall(...args)),
				apiCallWithFixedHeaders: (vault, ...args) =>
					Effect.orDie(connection(vault).apiCallWithFixedHeaders(...args)),
				getProviderCredential: (...args) =>
					Effect.orDie(credentials().getProviderCredential(...args)),
				createProviderCredential: (...args) =>
					Effect.orDie(credentials().createProviderCredential(...args)),
				listProviderModels: (...args) => Effect.orDie(credentials().listProviderModels(...args)),
				deleteProviderCredential: (...args) =>
					Effect.orDie(credentials().deleteProviderCredential(...args)),
				eraseProviderCredentials: (...args) =>
					Effect.orDie(credentials().eraseProviderCredentials(...args)),
				dispatchJudgment: (...args) => Effect.orDie(credentials().dispatchJudgment(...args)),
				dispatchWorkflowModel: (...args) =>
					Effect.orDie(credentials().dispatchWorkflowModel(...args)),
			})
		}).pipe(
			Effect.provide(
				ConnectionLive.pipe(
					Layer.provide(CustodyCipherLive),
					Layer.provide(Layer.succeed(ConnectionNetwork, network)),
				),
			),
		)
	}),
)
