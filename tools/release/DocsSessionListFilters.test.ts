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
						parameters: Schema.optionalKey(
							Schema.Array(Schema.Struct({ name: Schema.String, in: Schema.String })),
						),
					}),
				),
			),
		}),
	),
)

it("covers every Session filter separately from the four list controls", async () => {
	const snippet = await readFile(
		new URL("../../apps/docs/snippets/generated/session-list-filters.mdx", import.meta.url),
		"utf8",
	)
	const spec = decodeSpec(await readFile(new URL("../../openapi.json", import.meta.url), "utf8"))
	const controls = new Set(["page", "limit", "order", "include_archived"])
	const query = (spec.paths["/v1/sessions"]?.get?.parameters ?? [])
		.filter((p) => p.in === "query")
		.map((p) => p.name)
	expect(new Set(query.filter((name) => controls.has(name)))).toEqual(controls)
	for (const name of query.filter((name) => !controls.has(name))) {
		expect(snippet).toContain(`| \`${name}\``)
	}
	for (const name of controls) {
		expect(snippet).not.toContain(`| \`${name}\``)
	}
})
