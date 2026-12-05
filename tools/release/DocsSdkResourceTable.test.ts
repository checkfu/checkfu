import { readFileSync } from "node:fs"
import Checkfu from "@checkfu/sdk"
import { CheckfuClient, SDK_OPERATION_BINDINGS } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import { expect, it, vi } from "vitest"

const guide = readFileSync(
	new URL("../../apps/docs/reference/typescript-sdk.mdx", import.meta.url),
	"utf8",
)

const documentedResources = (source: string) => {
	const section = source.split(/^## Resources[ \t]*$/mu)[1]?.split(/^## /mu)[0] ?? ""
	const lines = section.split(/\r?\n/u).map((line) => line.trim())
	const header = lines.findIndex((line) => /^\|\s*Property\s*\|\s*Subresources\s*\|$/u.test(line))
	if (header === -1) {
		throw new Error("Missing the TypeScript SDK resource table.")
	}
	const paths: Array<string> = []
	for (const row of lines.slice(header + 2)) {
		if (!row.startsWith("|")) {
			break
		}
		const [, property, subresources] = row.split("|")
		const root = property?.trim().match(/^`(\w+)`$/u)?.[1]
		if (root === undefined || subresources === undefined) {
			throw new Error(`Invalid SDK resource row ${row}`)
		}
		paths.push(root)
		if (subresources.trim() !== "") {
			for (const cell of subresources.split(",")) {
				const child = cell.trim().match(/^`(\w+(?:\.\w+)*)`$/u)?.[1]
				if (child === undefined) {
					throw new Error(`Invalid SDK subresource ${cell.trim()} for ${root}`)
				}
				paths.push(`${root}.${child}`)
			}
		}
	}
	return paths.sort()
}

const sdkResources = [
	...new Set(
		SDK_OPERATION_BINDINGS.flatMap(({ member }) => {
			const parts = member.split(".").slice(0, -1)
			return parts.map((_, index) => parts.slice(0, index + 1).join("."))
		}),
	),
].sort()

it("documents the resource paths available in both SDK clients", async () => {
	const documented = documentedResources(guide)
	expect(documented).toEqual(sdkResources)
	const fetch = vi.fn<typeof globalThis.fetch>()
	const config = { apiKey: "ck_docs_fixture", baseURL: "https://sdk.example.test", fetch }
	const promise = new Checkfu(config)
	try {
		const effect = await Effect.runPromise(
			CheckfuClient.pipe(Effect.provide(CheckfuClient.layerFetch(config))),
		)
		const resource = expect.toSatisfy(Predicate.isObject)
		for (const path of documented) {
			expect(promise, `Promise SDK resource ${path}`).toHaveProperty(path, resource)
			expect(effect, `Effect SDK resource ${path}`).toHaveProperty(path, resource)
		}
		expect(fetch).not.toHaveBeenCalled()
	} finally {
		await promise.close()
	}
})

it("identifies missing and misspelled nested resource paths regardless of row order", () => {
	const table = `## Resources

| Property | Subresources |
| --- | --- |
| \`sessions\` | \`usage\`, \`usage.requests\` |
| \`environments\` | |

## Examples

| \`agents\` | \`versions\` |
`
	const expected = ["environments", "sessions", "sessions.usage", "sessions.usage.requests"]
	expect(documentedResources(table)).toEqual(expected)

	const missing = documentedResources(table.replace(", `usage.requests`", ""))
	expect(expected.filter((path) => !missing.includes(path))).toEqual(["sessions.usage.requests"])

	const misspelled = documentedResources(table.replace("usage.requests", "usage.request"))
	expect(expected.filter((path) => !misspelled.includes(path))).toEqual(["sessions.usage.requests"])
	expect(misspelled.filter((path) => !expected.includes(path))).toEqual(["sessions.usage.request"])
})
