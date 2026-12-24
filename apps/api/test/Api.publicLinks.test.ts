import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it } from "vitest"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"
import { makeOAuthClientTestStore } from "./helpers/OAuthClientTestStore.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

interface Made {
	readonly id: string
	readonly url: string
	readonly accept_url: string
	readonly redirect_uri: string
}

it(
	"builds the links it hands out from the deployment's domain, whatever address the request came in on",
	{ timeout: 30_000 },
	async () => {
		const store = makeOAuthClientTestStore()
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				vaults: makeVaultsTestLayer().layer,
				env: {
					CHECKFU_API_KEY: TEST_API_KEY,
					CHECKFU_INBOUND_REGISTRATION_ORIGIN: "https://api.example.com",
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path,
							body,
							headers: AUTH_HEADERS,
						})
						expect(response.status, path).toBe(201)
						return yield* Effect.promise(() => response.json() as Promise<Made>)
					})
					const vault = yield* post("/v1/vaults", { display_name: "Keys" })
					const connect = yield* post(`/v1/vaults/${vault.id}/connect_sessions`, {})
					expect(connect.url).toMatch(/^https:\/\/api\.example\.com\/connect\/cns_tok_/u)
					const invite = yield* post("/v1/workspaces/ws_default/invites", {
						identifier: "sam@example.com",
						role: "member",
					})
					expect(invite.accept_url).toMatch(/^https:\/\/api\.example\.com\/v1\/invites\/accept#/u)
					const client = yield* post("/v1/oauth_clients", {
						service: "github",
						client_id: "client_fixture",
						client_secret: "client_secret_fixture",
					})
					expect(client.redirect_uri).toMatch(/^https:\/\/api\.example\.com\/connect\/callback\//u)
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.provideMerge(layer, Layer.succeed(OAuthClientRegistry, store.registry)),
					),
				),
			)
		} finally {
			await closeAll()
			store.close()
		}
	},
)
