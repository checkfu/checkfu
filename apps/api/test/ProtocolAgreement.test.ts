import { readdirSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

// @checkfu/pi ships without @checkfu/sdk, so it carries its own copy of what both enforce. The API
// validates with one copy and the agent loop with the other.
const exportsOf = async (directory: string) => {
	const root = new URL(directory, import.meta.url)
	const files = readdirSync(root).filter((file) => file.endsWith(".ts"))
	const modules = await Promise.all(
		files.map((file): Promise<object> => import(new URL(file, root).pathname)),
	)
	return new Map<string, unknown>(modules.flatMap((module) => Object.entries(module)))
}

const WORDING = new Set(["description", "title", "examples"])
// The API resolves these OpenAPI toolset fields before the agent loop reads the toolset.
const API_ONLY = new Set(["path_item", "omit_query_parameters", "response_schemas", "sign_in"])

/** What a value accepts or equals, without the wording around it. Functions have their own tests. */
const comparable = (value: unknown): string | undefined => {
	if (Schema.isSchema(value)) {
		return JSON.stringify(Schema.toJsonSchemaDocument(value), (key, part: unknown) =>
			API_ONLY.has(key) || (WORDING.has(key) && typeof part !== "object") ? undefined : part,
		)
	}
	return typeof value === "function" ? undefined : JSON.stringify(value)
}

// Loading takes seconds on a busy machine, so it happens before the test's time starts.
const theirs = await exportsOf("../../../packages/sdk/src/")
const ours = await exportsOf("../../../packages/pi/src/Protocol/")

it("agrees with the SDK on every limit and schema both packages export", () => {
	const shared = [...ours].flatMap(([name, value]) => {
		const mine = comparable(value)
		return theirs.has(name) && mine !== undefined
			? [{ name, pi: mine, sdk: comparable(theirs.get(name)) }]
			: []
	})
	expect(shared.length).toBeGreaterThan(30)
	expect(shared.filter((entry) => entry.pi !== entry.sdk)).toEqual([])
})
