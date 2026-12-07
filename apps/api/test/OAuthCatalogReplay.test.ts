import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { catalogAddresses, discoveryOnly, planOf, recordedDirectory } from "./catalog/Catalog.ts"
import type { Recording } from "./catalog/Catalog.ts"

const recordings = readdirSync(recordedDirectory)
	.filter((file) => file.endsWith(".json"))
	.toSorted()
	.map((file) => JSON.parse(readFileSync(join(recordedDirectory, file), "utf8")) as Recording)

const replay = (recording: Recording): typeof fetch => {
	const pending = [...recording.exchanges]
	return async (input, init) => {
		const url = new Request(input, init).url
		const method = discoveryOnly(recording.url, init, url)
		const index = pending.findIndex(
			(exchange) => exchange.method === method && exchange.url === url,
		)
		const exchange = index === -1 ? undefined : pending.splice(index, 1)[0]
		if (exchange === undefined) {
			throw new Error(`Unrecorded request: ${method} ${url}`)
		}
		if (exchange.status === 0) {
			throw new TypeError("fetch failed")
		}
		return new Response(exchange.body, { status: exchange.status, headers: exchange.headers })
	}
}

describe("catalog MCP servers, replayed from the weekly probe", { tags: ["acceptance"] }, () => {
	it("has a recording for every catalog MCP address", async () => {
		expect(recordings.map(({ id, url }) => ({ id, url }))).toEqual(
			(await catalogAddresses()).map(({ id, url }) => ({ id, url })),
		)
	})

	it("reaches the same sign-in plan for every recorded provider", async () => {
		const results: Array<string> = []
		for (const recording of recordings) {
			const result =
				recording.skipped === "templated"
					? "skipped: address has a placeholder"
					: await planOf(recording.url, replay(recording))
			results.push(
				`| ${recording.id} | ${recording.blocked === undefined ? "" : `blocked ${recording.blocked}, `}${result} |`,
			)
		}
		await expect(
			["| provider | result |", "|---|---|", ...results, ""].join("\n"),
		).toMatchFileSnapshot("catalog/results.md")
	}, 60_000)
})
