import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import { WORKSPACE_HEADER } from "../src/Schemas.ts"

const mockJson = (body: unknown) =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" },
	})

const emptyList = { data: [], next_page: null }

describe("SDK workspace option", () => {
	it("sends X-Checkfu-Workspace from constructor option and withOptions", async () => {
		const seen: Array<string | null> = []
		const customFetch: typeof globalThis.fetch = async (_input, init) => {
			seen.push(new Headers(init?.headers).get(WORKSPACE_HEADER))
			return mockJson(emptyList)
		}

		const client = new Checkfu({
			apiKey: "test-key",
			baseURL: "http://127.0.0.1:1337",
			workspace: "ws_alpha",
			fetch: customFetch,
		})
		try {
			await client.workspaces.list()
			const switched = client.withOptions({ workspace: "ws_beta" })
			try {
				await switched.workspaces.list()
			} finally {
				await switched.close()
			}
			const cleared = client.withOptions({ workspace: "" })
			try {
				await cleared.workspaces.list()
			} finally {
				await cleared.close()
			}
		} finally {
			await client.close()
		}

		expect(seen).toEqual(["ws_alpha", "ws_beta", null])
	})

	it("rejects invalid workspace IDs before issuing requests", () => {
		expect(
			() =>
				new Checkfu({
					apiKey: "test-key",
					baseURL: "http://127.0.0.1:1337",
					workspace: "bad/id",
				}),
		).toThrow(/Invalid workspace ID/)
	})

	it.effect("reads CHECKFU_WORKSPACE in Effect CheckfuClient.layerFromEnv", () =>
		Effect.gen(function* () {
			const seen: Array<string | undefined> = []
			const mockClient = HttpClient.make((request) => {
				seen.push(request.headers[WORKSPACE_HEADER])
				return Effect.succeed(HttpClientResponse.fromWeb(request, mockJson(emptyList)))
			})
			const client = yield* CheckfuClient.pipe(
				Effect.provide(
					CheckfuClient.layerFromEnv().pipe(
						Layer.provide(Layer.succeed(HttpClient.HttpClient, mockClient)),
						Layer.provide(SecureRandom.layerWebCrypto),
						Layer.provide(
							Layer.succeed(
								ConfigProvider.ConfigProvider,
								ConfigProvider.fromUnknown({
									CHECKFU_API_KEY: "test-key",
									CHECKFU_BASE_URL: "http://127.0.0.1:1337",
									CHECKFU_WORKSPACE: "ws_env_1",
								}),
							),
						),
					),
				),
			)
			yield* client.workspaces.list()
			expect(seen).toEqual(["ws_env_1"])
		}),
	)
})
