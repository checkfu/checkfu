import { readFile } from "node:fs/promises"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const decodeSpec = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(
				Schema.String,
				Schema.Record(
					Schema.String,
					Schema.Struct({
						parameters: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))),
					}),
				),
			),
		}),
	),
)

it("names only query parameters GET /v1/sessions takes in the Sessions guide's filter table", async () => {
	const guide = await readFile(
		new URL("../../apps/docs/concepts/sessions.mdx", import.meta.url),
		"utf8",
	)
	const spec = decodeSpec(await readFile(new URL("../../openapi.json", import.meta.url), "utf8"))
	const taken = new Set((spec.paths["/v1/sessions"]?.get?.parameters ?? []).map(({ name }) => name))
	const table = guide.split("| Parameter ")[1]?.split("\n\n")[0]
	if (table === undefined) {
		throw new Error("Expected the Sessions guide's list filter table.")
	}
	const named = table
		.split("\n")
		.slice(2)
		.flatMap((row) =>
			[...(row.split("|")[1] ?? "").matchAll(/`([^`]+)`/gu)].map(([, name]) => name),
		)
		.flatMap((name) =>
			name === undefined
				? []
				: name.includes("[")
					? ["gt", "gte", "lt", "lte"].map((bound) => `${name.split("[")[0]}[${bound}]`)
					: [name],
		)

	expect(named.length).toBeGreaterThan(5)
	expect(named.filter((name) => !taken.has(name))).toEqual([])
})
