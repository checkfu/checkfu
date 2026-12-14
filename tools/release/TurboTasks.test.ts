import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const Turbo = Schema.Struct({
	tasks: Schema.Record(
		Schema.String,
		Schema.Struct({ dependsOn: Schema.optionalKey(Schema.Array(Schema.String)) }),
	),
})

const { tasks } = Schema.decodeSync(Schema.fromJsonString(Turbo))(
	readFileSync(new URL("../../turbo.json", import.meta.url), "utf8"),
)

it("carries every workspace dependency's inputs through a transit task", () => {
	expect(tasks.transit?.dependsOn).toEqual(["^transit"])
})

it("makes every test task depend on the transit task", () => {
	const missing = Object.entries(tasks)
		.filter(([name]) => name === "test" || name.endsWith("#test"))
		.filter(([, task]) => !task.dependsOn?.includes("transit"))
		.map(([name]) => name)
	expect(missing, `test tasks without a transit dependency: ${missing.join(", ")}`).toEqual([])
})
