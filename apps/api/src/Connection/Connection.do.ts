import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Schema from "effect/Schema"
import type { McpToolDescriptor } from "../Pi/PiMcpTypes.ts"
import type { ApiRequest } from "../OpenApi/OpenApiCall.ts"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { makeMachineFetch } from "./MachineFetch.ts"
import { makeVaultApi } from "./VaultApi.ts"
import { makeSecretCustody } from "./SecretCustody.ts"
import { makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import { makeOAuthCredentials } from "./OAuthCredentials.ts"
import type { HeldSecret, PutMode, PutOutcome } from "./SecretCustody.ts"
import { makeVaultConnection, makeVaultMcp } from "./VaultMcp.ts"

const connectionInit = Effect.gen(function* () {
	const state = yield* Cloudflare.DurableObjectState
	const ownerApi = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
	const run = Effect.runPromiseWith(yield* Effect.context<never>())
	return { state, ownerApi, run }
})

export class Connection extends Cloudflare.DurableObject<Connection>()(
	"Connection",
	Effect.map(connectionInit, ({ state, ownerApi, run }) => {
		const { storage } = state.raw
		const sql = {
			exec: (query: string, ...bindings: ReadonlyArray<string | number | null>) =>
				storage.sql.exec(query, ...bindings),
			transaction: <A>(run: () => A) => storage.transactionSync(run),
		}
		let made: ReturnType<typeof makeSecretCustody> | undefined
		let grantsMade: ReturnType<typeof makeOAuthGrantStore> | undefined
		const grants = (): ReturnType<typeof makeOAuthGrantStore> =>
			(grantsMade ??= makeOAuthGrantStore(sql, {
				read: (credentialId) => custody().read(credentialId),
				ended: (credentialId) => custody().ended(credentialId),
			}))
		const custody = (): ReturnType<typeof makeSecretCustody> =>
			(made ??= makeSecretCustody(sql, {
				replaced: (credentialId) => grants().replaced(credentialId),
				erased: (credentialId) => grants().erased(credentialId),
				sealed: () => grants().sealed(),
			}))
		let credentialsMade: ReturnType<typeof makeOAuthCredentials> | undefined
		const credentials = () =>
			(credentialsMade ??= makeOAuthCredentials(custody(), grants(), {
				fetch,
				now: Date.now,
				live: async (credentialId) => {
					const vaultId = state.raw.id.name
					return (
						vaultId !== undefined &&
						(await run(ownerApi.credentialAccess(vaultId, credentialId))) === "held"
					)
				},
				retain: (promise) => state.raw.waitUntil(promise),
			}))
		let mcpMade: ReturnType<typeof makeVaultMcp> | undefined
		const mcp = () => (mcpMade ??= makeVaultMcp(custody(), fetch, credentials().resolve))
		let connectionMade: ReturnType<typeof makeVaultConnection> | undefined
		const connection = () =>
			(connectionMade ??= makeVaultConnection(custody(), mcp(), credentials().changed))
		let machineMade: ReturnType<typeof makeMachineFetch> | undefined
		const machine = () =>
			(machineMade ??= makeMachineFetch(custody(), fetch, credentials().resolve))
		let apiMade: ReturnType<typeof makeVaultApi> | undefined
		const api = () => (apiMade ??= makeVaultApi(custody(), fetch, credentials().resolve))
		return Effect.succeed({
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
				return HttpServerResponse.fromWeb(yield* Effect.promise(() => machine()(request)))
			}).pipe(Effect.orDie),
			putSecret: (
				credentialId: string,
				secret: HeldSecret,
				mode: PutMode,
			): Effect.Effect<PutOutcome> =>
				Effect.promise(() => connection().put(credentialId, secret, mode)),
			eraseSecret: (credentialId: string): Effect.Effect<void> =>
				Effect.promise(() => connection().erase(credentialId)),
			seal: (): Effect.Effect<void> => Effect.promise(() => connection().seal()),
			mcpList: (
				credentialId: string,
				sessionKey: string,
				url: string,
				limit: number,
				callId: string,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() => mcp().list(credentialId, sessionKey, url, limit, callId)),
			mcpCall: (
				credentialId: string,
				sessionKey: string,
				url: string,
				tool: McpToolDescriptor,
				args: Schema.JsonObject,
				callId: string,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() => mcp().call(credentialId, sessionKey, url, tool, args, callId)),
			mcpCancel: (callId: string): Effect.Effect<void> => Effect.sync(() => mcp().cancel(callId)),
			apiCall: (
				credentialId: string,
				request: ApiRequest,
				callId: string,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() =>
					mcp().withCall(callId, (signal) => api()(credentialId, request, signal)),
				),
		})
	}),
) {}
