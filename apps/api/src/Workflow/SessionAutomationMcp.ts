import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { SESSION_AUTOMATION_MCP_MAX_BODY } from "./SessionAutomationConnector.ts"
import type { SessionAutomationMcpReply } from "./SessionAutomationConnector.ts"
import { makeSessionAutomations, SESSION_AUTOMATION_TOOLS } from "./SessionAutomations.ts"
import type { SessionAutomationToolName } from "./SessionAutomations.ts"

const decodeRequest = Schema.decodeOption(
	Schema.fromJsonString(
		Schema.Struct({
			jsonrpc: Schema.Literal("2.0"),
			id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Finite]))),
			method: Schema.String,
			params: Schema.optionalKey(Schema.JsonObject),
		}),
	),
)

const versions = new Set(["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"])

const jsonReply = (status: number, value: Schema.Json): SessionAutomationMcpReply => ({
	status,
	body: JSON.stringify(value),
})

const errorReply = (id: string | number | null, code: number, message: string) =>
	jsonReply(200, { jsonrpc: "2.0", id, error: { code, message } })

const annotations = (readOnly: boolean) => ({ readOnlyHint: readOnly })

const idInput = {
	type: "object",
	required: ["automation_id"],
	properties: { automation_id: { type: "string" } },
	additionalProperties: false,
}

const resolveToolInput = {
	type: "object",
	required: ["toolset", "name"],
	properties: {
		toolset: { type: "string", description: "The MCP server or OpenAPI toolset name." },
		name: {
			type: "string",
			description: "The tool or OpenAPI operation name within that toolset.",
		},
	},
	additionalProperties: false,
}

const createInput = {
	type: "object",
	required: ["idempotency_key", "name", "schedule", "start", "nodes"],
	properties: {
		idempotency_key: {
			type: "string",
			description: "Reuse this key when retrying the same creation.",
		},
		name: { type: "string" },
		schedule: {
			oneOf: [
				{
					type: "object",
					required: ["type", "expression", "timezone"],
					properties: {
						type: { const: "cron" },
						expression: { type: "string" },
						timezone: { type: "string" },
					},
				},
				{
					type: "object",
					required: ["type", "at"],
					properties: { type: { const: "once" }, at: { type: "string", format: "date-time" } },
				},
			],
		},
		start: { type: "string", description: "The ID of the first workflow node." },
		nodes: {
			type: "object",
			additionalProperties: { type: "object" },
			description:
				'Graph keyed by node ID. A reminder can use one node: {"remind":{"type":"message","session_id":"<creating Session ID>","text":"Check the build.","then":{"out":null,"error":null}}}. For a condition, start with a code node whose script returns a JSON value, then use an if node to read {{nodes.<id>.output}}. For script tools, add the resolved tool declaration to code.tools under the name the script calls.',
		},
	},
	additionalProperties: false,
}

const tools = Object.entries(SESSION_AUTOMATION_TOOLS).map(([name, tool]) => ({
	name,
	description: tool.description,
	annotations: annotations(tool.readOnly),
	inputSchema:
		name === "create_follow_up"
			? createInput
			: name === "list_follow_ups"
				? { type: "object", properties: {}, additionalProperties: false }
				: name === "resolve_follow_up_tool"
					? resolveToolInput
					: idInput,
}))

const isToolName = (value: unknown): value is SessionAutomationToolName =>
	typeof value === "string" && Object.hasOwn(SESSION_AUTOMATION_TOOLS, value)

const toolReply = (id: string | number | null, text: string, isError: boolean) =>
	jsonReply(200, {
		jsonrpc: "2.0",
		id,
		result: { content: [{ type: "text", text }], isError },
	})

export const makeSessionAutomationMcp = Effect.gen(function* () {
	const automation = yield* makeSessionAutomations
	return Effect.fn(function* (session: string, turn: number, body: string) {
		if (new TextEncoder().encode(body).length > SESSION_AUTOMATION_MCP_MAX_BODY) {
			return jsonReply(413, { error: "The follow-up request is too large." })
		}
		const request = Option.getOrUndefined(decodeRequest(body))
		if (request === undefined) {
			return errorReply(null, -32_600, "Invalid MCP request.")
		}
		const sessionId = SessionId.make(session)
		const id = request.id ?? null

		if (request.method === "tools/call") {
			if (request.id === undefined || request.id === null) {
				return errorReply(null, -32_600, "A follow-up tool call needs a request ID.")
			}
			const tool = request.params?.name
			if (!isToolName(tool)) {
				return errorReply(id, -32_602, "Unknown follow-up tool.")
			}
			return yield* automation.invoke(sessionId, turn, tool, request.params?.arguments ?? {}).pipe(
				Effect.match({
					onFailure: (error) => toolReply(id, error.message, true),
					onSuccess: (result) => toolReply(id, JSON.stringify(result), false),
				}),
			)
		}

		const access = yield* Effect.result(automation.authorize(sessionId, turn))
		if (access._tag === "Failure") {
			return jsonReply(403, { error: access.failure.message })
		}
		if (request.id === undefined) {
			return { status: 202, body: null }
		}
		switch (request.method) {
			case "initialize": {
				const requested = request.params?.protocolVersion
				return jsonReply(200, {
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion:
							typeof requested === "string" && versions.has(requested) ? requested : "2025-11-25",
						capabilities: { tools: {} },
						serverInfo: { name: "checkfu-session-follow-ups", version: "1.0.0" },
					},
				})
			}
			case "tools/list":
				return jsonReply(200, { jsonrpc: "2.0", id, result: { tools } })
			case "ping":
				return jsonReply(200, { jsonrpc: "2.0", id, result: {} })
			default:
				return errorReply(id, -32_601, "Unknown MCP method.")
		}
	})
})
