import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { TURN_WORKER_PROPS } from "../../src/Compatibility.ts"
import {
	Connection,
	ConnectionLive,
	ConnectionNetwork,
} from "../../src/Connection/Connection.do.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../../src/Connection/CustodyCipherLive.ts"
import { OAUTH_CLIENT_REGISTRY } from "../../src/Connection/OAuthClientRegistry.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"
import { placedStub, placement } from "../../src/Placement.ts"
import { unusedPiHarnessRoutes } from "./UnusedPiHarness.ts"

const proxyUrl = Config.String("OAUTH_PROVIDER_URL")
const providerOrigin = Config.String("OAUTH_PROVIDER_ORIGIN")

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const proxy = yield* proxyUrl
		const origin = yield* providerOrigin
		return {
			...TURN_WORKER_PROPS,
			main: import.meta.url,
			workersDev: false,
			env: {
				OAUTH_PROVIDER_URL: proxy,
				OAUTH_PROVIDER_ORIGIN: origin,
				...(yield* vaultEncryptionEnv),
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
		return yield* Effect.gen(function* () {
			const where = yield* placement
			const connection = placedStub(yield* Connection, where)
			return SessionHostWorker.of({
				...unusedPiHarnessRoutes,
				putSecret: (vaultId, credentialId, secret, mode) =>
					Effect.orDie(connection(vaultId).putSecret(credentialId, secret, mode)),
				putOAuthSecret: (vaultId, credentialId, auth, grant, mode) =>
					Effect.orDie(connection(vaultId).putOAuthSecret(credentialId, auth, grant, mode)),
				oauthSummary: (vaultId, credentialId) =>
					Effect.orDie(connection(vaultId).oauthSummary(credentialId)),
				apiCall: (vaultId, ...args) => Effect.orDie(connection(vaultId).apiCall(...args)),
				apiCallWithFixedHeaders: (vaultId, ...args) =>
					Effect.orDie(connection(vaultId).apiCallWithFixedHeaders(...args)),
				mcpEventRpc: (vaultId, ...args) => Effect.orDie(connection(vaultId).mcpEventRpc(...args)),
				catalogPoll: (vaultId, ...args) => Effect.orDie(connection(vaultId).catalogPoll(...args)),
				toolAuthorization: (vaultId, credentialId) =>
					Effect.orDie(connection(vaultId).toolAuthorization(credentialId)),
				eraseSecret: (vaultId, credentialId) =>
					Effect.orDie(connection(vaultId).eraseSecret(credentialId)),
				listOAuthClients: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).listOAuthClients(...args)),
				getOAuthClient: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).getOAuthClient(...args)),
				createOAuthClient: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).createOAuthClient(...args)),
				updateOAuthClient: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).updateOAuthClient(...args)),
				oauthClientForService: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).oauthClientForService(...args)),
				recordConnectSignIn: (...args) =>
					Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).recordConnectSignIn(...args)),
				beginConnectSignIn: (vaultId, attempt) =>
					Effect.orDie(connection(vaultId).beginConnectSignIn(attempt)),
				takeConnectSignIn: (vaultId, id, nonce) =>
					Effect.orDie(connection(vaultId).takeConnectSignIn(id, nonce)),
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
