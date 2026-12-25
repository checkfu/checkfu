import { readdirSync } from "node:fs"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

// @checkfu/pi carries its own copy of what both enforce. The API validates with one copy and the
// agent loop with the other.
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
	if (Predicate.isRegExp(value)) {
		return String(value)
	}
	return typeof value === "function" ? undefined : JSON.stringify(value)
}

// Loading takes seconds on a busy machine, so it happens before the test's time starts.
const theirs = await exportsOf("../../../packages/sdk/src/")
// The two names the engine shares with the SDK outside its Protocol folder. The rest of those folders
// is left out, because some of it loads only in a Worker.
const [turn, openApi] = await Promise.all([
	import("../../../packages/pi/src/Harness/TurnContract.ts"),
	import("../../../packages/pi/src/OpenApi/OpenApiTypes.ts"),
])
const ours = new Map<string, unknown>([
	...(await exportsOf("../../../packages/pi/src/Protocol/")),
	["MAX_IMAGE_INPUT_BYTES", turn.MAX_IMAGE_INPUT_BYTES],
	["HEADER_NAME", openApi.HEADER_NAME],
])

it("agrees with the SDK on every limit and schema both packages export", () => {
	const shared = [...ours].flatMap(([name, value]) => {
		const mine = comparable(value)
		return theirs.has(name) && mine !== undefined
			? [{ name, pi: mine, sdk: comparable(theirs.get(name)) }]
			: []
	})
	expect(shared.map(({ name }) => name)).toEqual(
		expect.arrayContaining(["HEADER_NAME", "MAX_IMAGE_INPUT_BYTES"]),
	)
	expect(shared.length).toBeGreaterThan(30)
	expect(shared.filter((entry) => entry.pi !== entry.sdk)).toEqual([])
})
