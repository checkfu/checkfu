import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { describe, expect, it } from "vitest"
import { openRouterPriceTable, refreshPrices } from "../src/Pi/PriceRefresh.ts"
import { REFRESHED_PRICES_KEY, readRefreshedPrices } from "../src/Pi/RefreshedPrices.ts"
import { TEST_RUNTIME } from "./helpers/ApiHarness.ts"

const models = {
	data: [
		{
			id: "anthropic/claude-sonnet-5.5",
			pricing: {
				prompt: "0.000003",
				completion: "0.000015",
				input_cache_read: "0.0000003",
				input_cache_write: "0.00000375",
			},
		},
		{ id: "free/model", pricing: { prompt: "0", completion: "0" } },
		{ id: "router/auto", pricing: { prompt: "-1", completion: "-1" } },
		{ id: "broken/model", pricing: { prompt: "cheap", completion: "0.1" } },
	],
}

describe("price refresh", () => {
	it("turns the published per-token prices into per-million rates, leaving out variable and unreadable ones", () => {
		expect(openRouterPriceTable(models, "2026-12-19T03:17:00.000Z")).toEqual({
			source: "openrouter",
			refreshed_at: "2026-12-19T03:17:00.000Z",
			prices: {
				openrouter: {
					"anthropic/claude-sonnet-5.5": {
						input: 3,
						output: 15,
						cache_read: 0.3,
						cache_write: 3.75,
					},
					"free/model": { input: 0, output: 0, cache_read: 0, cache_write: 0 },
				},
			},
		})
	})

	it("stores the refreshed table where sessions read it", async () => {
		const stored = new Map<string, string>()
		const bucket = {
			put: (key: string, value: unknown) =>
				Effect.sync(() => {
					stored.set(key, String(value))
					return {} as never
				}),
		}
		const requested: Array<string> = []
		const client = HttpClient.make((request) =>
			Effect.sync(() => {
				requested.push(request.url)
				return HttpClientResponse.fromWeb(request, Response.json(models))
			}),
		)
		const count = await Effect.runPromise(
			refreshPrices(bucket, TEST_RUNTIME).pipe(
				Effect.provideService(HttpClient.HttpClient, client),
			),
		)
		expect(count).toBe(2)
		expect(requested).toEqual(["https://openrouter.ai/api/v1/models"])
		const read = await Effect.runPromise(
			readRefreshedPrices(
				{
					get: (key: string) =>
						Effect.succeed(
							stored.has(key) ? ({ text: () => Effect.succeed(stored.get(key)) } as never) : null,
						),
				},
				TEST_RUNTIME,
			),
		)
		expect(stored.has(REFRESHED_PRICES_KEY)).toBe(true)
		expect(read?.prices["openrouter"]?.["anthropic/claude-sonnet-5.5"]).toEqual({
			input: 3,
			output: 15,
			cache_read: 0.3,
			cache_write: 3.75,
		})
	})
})
