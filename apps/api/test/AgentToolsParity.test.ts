import { AgentTools as piAgentTools } from "../../../packages/pi/src/Protocol/ProtocolSchemas.ts"
import { AgentTools } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const JsonSchemaDocument = Schema.Struct({
	schema: Schema.Json,
	definitions: Schema.Record(Schema.String, Schema.Json),
})

/** What Pi drops: details of how an API's operations were read, which no turn uses. */
const UNUSED_BY_PI = new Set(["sign_in", "path_item", "omit_query_parameters", "response_schemas"])

/** The JSON Schema with its references followed, and its prose and unused properties left out. */
const accepted = (schema: Schema.Top): Schema.Json => {
	const { schema: root, definitions } = Schema.decodeUnknownSync(JsonSchemaDocument)(
		Schema.toJsonSchemaDocument(schema),
	)
	const follow = (node: Schema.Json, inProperties = false): Schema.Json => {
		if (Array.isArray(node)) {
			return node.map((item) => follow(item))
		}
		if (typeof node !== "object" || node === null) {
			return node
		}
		if ("$ref" in node && typeof node.$ref === "string") {
			const name = node.$ref.slice(node.$ref.lastIndexOf("/") + 1)
			const definition = definitions[name]
			if (definition === undefined) {
				throw new Error(`The schema does not define ${name}.`)
			}
			return follow(definition)
		}
		return Object.fromEntries(
			Object.entries(node)
				.filter(([key]) => (inProperties ? !UNUSED_BY_PI.has(key) : key !== "description"))
				.map(([key, value]) => [key, follow(value, !inProperties && key === "properties")]),
		)
	}
	return follow(root)
}

// @checkfu/pi ships without @checkfu/sdk, so it carries its own copy of these schemas.
it("accepts the same agent tools in the SDK and in Pi", () => {
	expect(accepted(piAgentTools)).toEqual(accepted(AgentTools))
})
