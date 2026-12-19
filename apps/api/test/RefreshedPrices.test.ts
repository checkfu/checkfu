import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { REFRESHED_PRICES_KEY, readRefreshedPrices } from "../src/Pi/RefreshedPrices.ts"
import { TEST_RUNTIME } from "./helpers/ApiHarness.ts"

const bucketWith = (text: string | null) => ({
	get: (key: string) =>
		Effect.succeed(
			text === null || key !== REFRESHED_PRICES_KEY
				? null
				: ({ text: () => Effect.succeed(text) } as never),
		),
})

describe("refreshed price table", () => {
	it("reads a stored table, and falls back to the catalog when it is missing or unreadable", async () => {
		const table = {
			source: "openrouter",
			refreshed_at: "2026-12-19T00:00:00.000Z",
			prices: { openrouter: { "a/b": { input: 1, output: 2, cache_read: 0, cache_write: 0 } } },
			later_field: true,
		}
		const read = (text: string | null) =>
			Effect.runPromise(readRefreshedPrices(bucketWith(text), TEST_RUNTIME))
		expect(await read(JSON.stringify(table))).toEqual({
			source: table.source,
			refreshed_at: table.refreshed_at,
			prices: table.prices,
		})
		expect(await read(null)).toBeNull()
		expect(await read("not json")).toBeNull()
		expect(await read(JSON.stringify({ ...table, prices: { x: { y: { input: -1 } } } }))).toBeNull()
	})
})
