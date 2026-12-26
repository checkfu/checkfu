import { AgentTools as piAgentTools } from "../../../packages/pi/src/Protocol/ProtocolSchemas.ts"
import { CreateAgentBody } from "@checkfu/sdk/Api"
import { AgentTools } from "@checkfu/sdk/Schemas"
import * as Result from "effect/Result"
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

// @checkfu/pi carries its own copy of these schemas.
it("accepts the same agent tools in the SDK and in Pi", () => {
	expect(accepted(piAgentTools)).toEqual(accepted(AgentTools))
})

const operation = {
	name: "list_orders",
	description: "Lists orders.",
	method: "get",
	path: "/orders",
	parameters: [],
	input_schema: { type: "object" },
}
const custom = {
	type: "custom",
	name: "look_up",
	description: "Looks up an order.",
	input_schema: { type: "object" },
	url: "https://tools.example.com/look_up?team=1",
}
const openApi = {
	type: "openapi_toolset",
	name: "orders",
	base_url: "https://api.example.com/v1",
	operations: [operation, { ...operation, name: "list_refunds" }],
}
const workspace = {
	type: "agent_toolset",
	configs: [
		{ name: "bash", enabled: true },
		{ name: "send_channel_message", take_replies: true },
	],
}

const CUSTOM_URL = "A custom tool's url is a public HTTPS address without a fragment."
const BASE_URL = "A base_url uses a public HTTPS address with only a server and optional path."

const ADDRESS = "Use a public HTTPS address."

const notPublicHttps = [
	"not a url",
	"http://api.example.com",
	"https://user@api.example.com",
	"https://:secret@api.example.com",
	"https://api.example.com/#part",
	"https://api.example.com/#",
]

const privateHosts = [
	"https://localhost",
	"https://metadata.internal",
	"https://host.localdomain",
	"https://10.0.0.1",
	"https://169.254.169.254",
	"https://[::1]",
	"https://[::ffff:10.0.0.1]",
]

const refused: ReadonlyArray<readonly [reason: string, tool: unknown]> = [
	...notPublicHttps.map((url) => [CUSTOM_URL, { ...custom, url }] as const),
	...[...notPublicHttps, "https://api.example.com/?team=1", "https://api.example.com/?"].map(
		(base_url) => [BASE_URL, { ...openApi, base_url }] as const,
	),
	[
		"Operations must have distinct names.",
		{ ...openApi, operations: [operation, { ...operation, path: "/refunds" }] },
	],
	[
		"take_replies is a setting of send_channel_message, not bash.",
		{ ...workspace, configs: [{ name: "bash", take_replies: true }] },
	],
	[
		"take_replies is a setting of send_channel_message, not bash.",
		{ ...workspace, configs: [{ name: "bash", take_replies: false }] },
	],
]

// A JSON Schema leaves these rules out, so the test above cannot compare them.
it.each([
	["the SDK", AgentTools],
	["Pi", piAgentTools],
] as const)("refuses in %s what no JSON Schema can say", (_, schema) => {
	const decode = Schema.decodeUnknownResult(schema)
	for (const tool of [custom, openApi, workspace]) {
		expect(Result.isSuccess(decode([tool])), JSON.stringify(tool)).toBe(true)
	}
	for (const [reason, tool] of refused) {
		const decoded = decode([tool])
		expect(Result.isFailure(decoded) ? String(decoded.failure) : "accepted").toContain(reason)
	}
	// A saved agent is read whatever its hosts; the request that saves one and the call itself refuse them.
	for (const url of privateHosts) {
		expect(Result.isSuccess(decode([{ ...custom, url }])), url).toBe(true)
		expect(Result.isSuccess(decode([{ ...openApi, base_url: url }])), url).toBe(true)
	}
})

it("refuses a private host in a request that saves an agent", () => {
	const decode = Schema.decodeUnknownResult(CreateAgentBody)
	const agent = { name: "Caller", model: "gpt-4o-mini" }
	expect(Result.isSuccess(decode({ ...agent, tools: [custom, openApi] }))).toBe(true)
	for (const url of privateHosts) {
		for (const [reason, tool] of [
			[CUSTOM_URL, { ...custom, url }],
			[BASE_URL, { ...openApi, base_url: url }],
			[ADDRESS, { ...openApi, source: { document_url: url } }],
			[
				ADDRESS,
				{
					...openApi,
					source: { document_url: "https://api.example.com/openapi.json", base_url: url },
				},
			],
			[ADDRESS, { ...openApi, sign_in: { base_url: url, credentials: [] } }],
		] as const) {
			const decoded = decode({ ...agent, tools: [tool] })
			expect(
				Result.isFailure(decoded) ? String(decoded.failure) : "accepted",
				JSON.stringify(tool),
			).toContain(reason)
		}
	}
})
