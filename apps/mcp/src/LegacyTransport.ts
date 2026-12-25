import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Response from "effect/http/HttpServerResponse"
import { CODE_MODE_TOOLS } from "./CodeMode.ts"
import type { CodeModeToolDefinition } from "./CodeMode.ts"
import { GENERATED_API_VERSION } from "./generated/Tools.ts"

type Handlers = Record<
	CodeModeToolDefinition["name"],
	(args: unknown) => Effect.Effect<Schema.JsonObject, Schema.Json>
>
const supported = Schema.is(Schema.Literals(["2025-03-26", "2025-06-18", "2025-11-25"]))
const decode = Schema.decodeUnknownOption(
	Schema.Struct({
		jsonrpc: Schema.Literal("2.0"),
		id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Int])),
		method: Schema.String,
		params: Schema.optionalKey(Schema.JsonObject),
	}),
)
const initialize = Schema.is(
	Schema.Struct({
		protocolVersion: Schema.String,
		capabilities: Schema.JsonObject,
		clientInfo: Schema.Struct({ name: Schema.String, version: Schema.String }),
	}),
)
const call = Schema.is(
	Schema.Struct({ name: Schema.String, arguments: Schema.optionalKey(Schema.JsonObject) }),
)
const media = (header: string | undefined) =>
	header?.split(",").map((value) => value.split(";")[0]?.trim().toLowerCase()) ?? []
const error = (id: string | number | null, code: number, message: string) => ({
	jsonrpc: "2.0",
	id,
	error: { code, message },
})

const reject = (message: string, status = 400) =>
	Response.jsonUnsafe(error(null, -32_600, message), { status })

// The worker has no session affinity. The 2025 handshake advertises only
// tools, issues no session ID and requires credentials on every POST.
export const legacyRequest = (
	request: HttpServerRequest.HttpServerRequest,
	handlers: Effect.Effect<Handlers, never, HttpClient.HttpClient>,
	instructions: string,
) =>
	Effect.gen(function* () {
		const header = request.headers["mcp-protocol-version"]
		if (request.headers["origin"] !== undefined) {
			return reject("Origin not allowed", 403)
		}
		if (media(request.headers["content-type"])[0] !== "application/json") {
			return reject("Expected application/json", 415)
		}
		const accept = media(request.headers["accept"])
		if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
			return reject("Accept JSON and event streams", 406)
		}
		if (header !== undefined && !supported(header)) {
			return reject("Unsupported MCP protocol revision")
		}
		const parsed = yield* Effect.option(request.json)
		if (Option.isNone(parsed)) {
			return Response.jsonUnsafe(error(null, -32_700, "Parse error"), { status: 400 })
		}
		const batch = Array.isArray(parsed.value)
		const version = header ?? "2025-03-26"
		const frames = batch ? parsed.value : [parsed.value]
		if (batch && (version !== "2025-03-26" || frames.length === 0 || frames.length > 20)) {
			return reject("Only the March revision accepts batches of 1 to 20 messages.")
		}
		const dispatch = (id: string | number, method: string, params: Schema.JsonObject) => {
			const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result })
			const invalid = () => error(id, -32_602, "Invalid parameters")
			return Effect.gen(function* () {
				switch (method) {
					case "initialize": {
						if (!initialize(params)) {
							return invalid()
						}

						return reply({
							protocolVersion: supported(params.protocolVersion)
								? params.protocolVersion
								: "2025-11-25",
							capabilities: { tools: { listChanged: false } },
							serverInfo: { name: "checkfu", version: GENERATED_API_VERSION },
							instructions,
						})
					}
					case "ping":
						return reply({})
					case "tools/list":
						return reply({
							tools: CODE_MODE_TOOLS.map((tool) => ({
								name: tool.name,
								description: tool.description,
								inputSchema: tool.inputSchema,
								annotations: {
									title: tool.title,
									readOnlyHint: tool.readOnly,
									destructiveHint: tool.destructive,
									idempotentHint: tool.idempotent,
								},
							})),
						})
					case "tools/call": {
						if (!call(params)) {
							return invalid()
						}
						const tool = CODE_MODE_TOOLS.find((t) => t.name === params.name)
						if (!tool) {
							return error(
								id,
								-32_602,
								`Unknown tool ${JSON.stringify(params.name)}. The tools are ${CODE_MODE_TOOLS.map(({ name }) => name).join(", ")}.`,
							)
						}
						const result = yield* Effect.result(
							(yield* handlers)[tool.name](params.arguments ?? {}),
						)
						const value = result._tag === "Success" ? result.success : result.failure
						return reply({
							content: [{ type: "text", text: JSON.stringify(value) }],
							isError: result._tag === "Failure",
							...(version === "2025-03-26" || result._tag === "Failure"
								? {}
								: { structuredContent: result.success }),
						})
					}
					default:
						return error(id, -32_601, "Method not found")
				}
			})
		}
		const responses: Array<unknown> = []
		const decoded = frames.map((raw) => decode(raw))
		if (
			batch &&
			decoded.some((frame) => Option.isSome(frame) && frame.value.method === "initialize")
		) {
			return reject("Initialize separately from a batch")
		}
		for (const frame of decoded) {
			if (Option.isNone(frame)) {
				responses.push(error(null, -32_600, "Invalid request"))
				continue
			}
			const { id, method, params = {} } = frame.value
			if (id === undefined) {
				if (!method.startsWith("notifications/")) {
					responses.push(error(null, -32_600, "Missing request ID"))
				}
				continue
			}
			if (method === "initialize" && header !== undefined && header !== params["protocolVersion"]) {
				return reject("Initialize separately with matching protocol revisions")
			}
			responses.push(yield* dispatch(id, method, params))
		}
		return responses.length === 0
			? Response.empty({ status: 202 })
			: Response.jsonUnsafe(batch ? responses : responses[0])
	})
