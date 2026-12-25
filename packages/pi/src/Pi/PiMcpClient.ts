import * as McpClient from "effect/ai/McpClient"
import { McpClientError, UnsupportedError } from "effect/ai/McpClientError"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpSchema from "effect/ai/McpSchema"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import {
	CALLER_TOKEN_HEADER,
	IDEMPOTENCY_KEY_HEADER,
	IDEMPOTENCY_KEY_META,
	MAX_MCP_RESPONSE_BYTES,
	McpCall,
	McpInputRequests,
	McpToolDescriptors,
} from "./PiMcpTypes.ts"
import { clampToolTitle } from "../Protocol/ToolEventBounds.ts"
import type {
	McpCallOutcome,
	McpCallScope,
	McpContent,
	McpContinuation,
	McpExit,
	McpFailureKind,
	McpToolDescriptor,
} from "./PiMcpTypes.ts"
import { isJsonObject } from "../Protocol/Json.ts"
import { McpView, McpViewUri } from "../Protocol/SessionFields.ts"

const MAX_STRUCTURED_CHARS = 262_144

const passesOut = (name: string): boolean => {
	const lower = name.toLowerCase()
	return lower === "accept" || lower === "content-type" || lower.startsWith("mcp-")
}

const decodeCancellation = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			...McpSchema.JsonRpcNotification.fields,
			id: Schema.optionalKey(Schema.Never),
			method: Schema.Literal(McpSchema.CancelledNotification._tag),
			params: McpSchema.CancelledNotification.payloadSchema,
		}),
	),
)

const decodeToolCall = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ method: Schema.Literal(McpSchema.CallTool._tag) })),
)

const decodeMessage = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const keyedToolCall = (body: string, key: string): string =>
	Option.match(decodeMessage(body), {
		onNone: () => body,
		onSome: (message) => {
			const params = isJsonObject(message["params"]) ? message["params"] : {}
			const meta = isJsonObject(params["_meta"]) ? params["_meta"] : {}
			return JSON.stringify({
				...message,
				params: Object.fromEntries([
					...Object.entries(params),
					["_meta", Object.fromEntries([...Object.entries(meta), [IDEMPOTENCY_KEY_META, key]])],
				]),
			})
		},
	})

const metered = (response: Response, budget: McpCallScope["budget"]): Response => {
	if (response.body === null) {
		return response
	}
	const meter = new TransformStream<Uint8Array, Uint8Array>({
		transform: (chunk, controller) => {
			budget.bytes += chunk.byteLength
			if (budget.bytes > budget.limit) {
				budget.exceeded = true
				controller.error(new Error("The MCP server sent more than this call may read."))
				return
			}
			controller.enqueue(chunk)
		},
	})
	return new Response(response.body.pipeThrough(meter), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	})
}

class Refused extends Data.TaggedClass("McpRefused")<{ readonly kind: McpFailureKind }> {}

const isRefused = (cause: unknown): cause is Refused => Predicate.isTagged(cause, "McpRefused")

const leaving = (target: string, exit: McpExit, fetchFn: typeof fetch): HttpClient.HttpClient =>
	HttpClient.make((request, url, interrupted) =>
		Effect.gen(function* () {
			const scope = yield* McpCall
			const refuse = (description: string, kind: McpFailureKind = "connection") =>
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description,
						cause: new Refused({ kind }),
					}),
				})
			if (url.href !== target) {
				return yield* refuse("This connection is for a different MCP server.")
			}
			const decoded =
				request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : undefined
			const cancelling =
				scope.signal?.aborted === true &&
				request.method === "POST" &&
				decoded !== undefined &&
				Option.isSome(decodeCancellation(decoded))
			const toolCall =
				request.method === "POST" && decoded !== undefined && Option.isSome(decodeToolCall(decoded))
			const idempotencyKey = toolCall ? scope.idempotencyKey : undefined
			const body =
				decoded === undefined || idempotencyKey === undefined
					? decoded
					: keyedToolCall(decoded, idempotencyKey)
			const call = cancelling ? { ...scope, signal: undefined } : scope
			const send = Effect.gen(function* () {
				const pass = yield* Effect.tryPromise({
					try: async () => exit(target, call),
					catch: () => refuse("The connection could not be authorized."),
				})
				if ("refused" in pass) {
					return yield* refuse(pass.refused, pass.kind)
				}
				const headers = new Headers(
					Object.entries(request.headers).filter(([name]) => passesOut(name)),
				)
				for (const [name, value] of pass.headers) {
					headers.set(name, value)
					call.sent.add(value)
				}
				if (idempotencyKey !== undefined) {
					headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
				}
				if (
					(toolCall ||
						headers.get("mcp-method") === "tasks/get" ||
						headers.get("mcp-method") === "tasks/cancel") &&
					call.callerToken !== undefined
				) {
					headers.set(CALLER_TOKEN_HEADER, call.callerToken)
				}
				for (const secret of pass.secrets) {
					call.sent.add(secret)
				}
				if (pass.valid?.() === false) {
					return yield* refuse("The connection changed before this request.")
				}
				const response = yield* Effect.tryPromise({
					try: () => {
						call.signal?.throwIfAborted()
						if (toolCall) {
							call.dispatch.attempted = true
						}
						return fetchFn(target, {
							method: request.method,
							headers,
							...(body === undefined ? {} : { body }),
							redirect: "manual",
							signal:
								call.signal === undefined
									? interrupted
									: AbortSignal.any([interrupted, call.signal]),
						})
					},
					catch: (cause) =>
						refuse(
							cause instanceof Error && Predicate.isTagged(cause, "DestinationRefused")
								? cause.message
								: `Could not reach the MCP server at ${url.hostname}. Check its URL and that it is running, then try again.`,
						),
				})
				if (response.status === 401) {
					pass.rejected?.()
				}
				return { response, renewable: pass.rejected !== undefined }
			})
			const first = yield* send
			// A token can lapse in flight. Discovery is safe to resend with a renewed token; a tool call is not.
			const replays = first.response.status === 401 && first.renewable && !toolCall
			if (replays) {
				void first.response.body?.cancel().catch(() => undefined)
			}
			const { response } = replays ? yield* send : first
			return HttpClientResponse.fromWeb(request, metered(response, call.budget))
		}),
	)

const ANOTHER_PROTOCOL = new Set([400, 404, 405, 406, 415])

const speaksAnotherProtocol = (error: McpClientError): boolean => {
	const { reason } = error
	return (
		reason._tag === "ProtocolError" ||
		reason._tag === "UnsupportedError" ||
		(reason._tag === "HttpError" && ANOTHER_PROTOCOL.has(reason.status))
	)
}

const MCP_PROTOCOLS = [
	McpProtocol.v2026_07_28,
	McpProtocol.v2025_11_25,
	McpProtocol.v2025_06_18,
	McpProtocol.v2025_03_26,
] as const

const rejectsVersion = (error: McpClientError): boolean => {
	const { reason } = error
	return (
		reason._tag === "UnsupportedError" ||
		((reason._tag === "ProtocolError" || reason._tag === "HttpError") &&
			reason.code === McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE)
	)
}

const noSharedVersion = (error: McpClientError): McpClientError =>
	rejectsVersion(error)
		? new McpClientError({
				reason: new UnsupportedError({
					description: `The MCP server speaks none of the protocol versions Checkfu supports (${MCP_PROTOCOLS.map(({ protocolVersion }) => protocolVersion).join(", ")}). It said: "${error.reason.message}"`,
				}),
			})
		: error

const TASKS = "io.modelcontextprotocol/tasks"
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
type TaskRequest = Extract<McpContinuation, { readonly task: string }>
const taskRequest = Context.Reference<TaskRequest | undefined>("checkfu/McpTaskRequest", {
	defaultValue: () => undefined,
})
const readTask = Schema.decodeUnknownOption(
	Schema.Struct({
		taskId: Schema.String.check(Schema.isBetweenLength(1, 4096)),
		status: Schema.Literals(["working", "completed", "failed", "cancelled", "input_required"]),
		pollIntervalMs: Schema.optionalKey(
			Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 86_400_000 })),
		),
		result: Schema.optionalKey(Schema.Unknown),
	}),
)

// The client validates ordinary tool results. Intercept task envelopes before that decoder runs.
class TaskOutcome extends McpClientError {
	declare readonly outcome: McpCallOutcome
}
const taskOutcome = (outcome: McpCallOutcome) =>
	Object.assign(
		new TaskOutcome({ reason: new UnsupportedError({ description: "MCP task response" }) }),
		{ outcome },
	)
const record = (value: unknown) => (Predicate.isObject(value) ? value : {})
const withTasks = (transport: McpClient.Transport): McpClient.Transport => ({
	...transport,
	request: (message, tool) =>
		Effect.gen(function* () {
			const request = yield* taskRequest
			if (message.method !== "tools/call" || request === undefined) {
				return yield* transport.request(message, tool)
			}
			const meta = record(message.params?.["_meta"])
			const caps = record(meta[CLIENT_CAPABILITIES])
			const _meta = {
				...meta,
				[CLIENT_CAPABILITIES]: {
					...caps,
					extensions: { ...record(caps["extensions"]), [TASKS]: {} },
				},
			}
			const response =
				request.task === "start"
					? yield* transport.request({ ...message, params: { ...message.params, _meta } }, tool)
					: yield* transport.request({
							...message,
							method: "tasks/" + request.task,
							params: { taskId: request.taskId, _meta },
						})
			if ("error" in response) {
				return response
			}
			const type = record(response.result)["resultType"]
			if (request.task === "start" && type !== "task") {
				return response
			}
			const task = Option.getOrUndefined(readTask(response.result))
			const failure = (message: string) => taskOutcome({ ok: false, kind: "connection", message })
			if (
				!task ||
				(request.task !== "start" && (type !== "complete" || request.taskId !== task.taskId))
			) {
				return yield* failure("The server returned an invalid MCP task.")
			}
			if (request.task === "cancel" || task.status === "cancelled") {
				return yield* failure("The MCP task was cancelled.")
			}
			if (task.status === "failed") {
				return yield* failure("The MCP task failed.")
			}
			if (
				request.task === "get" &&
				task.status === "completed" &&
				record(task.result)["resultType"] !== "input_required"
			) {
				return { ...response, result: task.result }
			}
			if (
				request.task === "get" &&
				(task.status === "input_required" || task.status === "completed")
			) {
				yield* transport
					.request({
						...message,
						id: String(message.id) + "-cancel",
						method: "tasks/cancel",
						params: { taskId: task.taskId, _meta },
					})
					.pipe(Effect.ignore)
				return yield* failure(
					"The MCP task requested additional input, which this session cannot provide to a background task.",
				)
			}
			return yield* taskOutcome({
				ok: false,
				kind: "working",
				taskId: task.taskId,
				...(task.pollIntervalMs === undefined ? {} : { pollIntervalMs: task.pollIntervalMs }),
			})
		}),
})

const VIEWS = "io.modelcontextprotocol/ui"
const VIEW_MIME_TYPE = "text/html;profile=mcp-app"
const declaringViews = (capabilities: unknown) => {
	const declared = record(capabilities)
	return {
		...declared,
		extensions: { ...record(declared["extensions"]), [VIEWS]: { mimeTypes: [VIEW_MIME_TYPE] } },
	}
}
// The client only takes the extensions it implements itself, and it never reads a view.
const withViews = (transport: McpClient.Transport): McpClient.Transport => ({
	...transport,
	request: (message, tool) => {
		const params = record(message.params)
		const meta = record(params["_meta"])
		return transport.request(
			message.method === "initialize"
				? {
						...message,
						params: { ...params, capabilities: declaringViews(params["capabilities"]) },
					}
				: CLIENT_CAPABILITIES in meta
					? {
							...message,
							params: {
								...params,
								_meta: {
									...meta,
									[CLIENT_CAPABILITIES]: declaringViews(meta[CLIENT_CAPABILITIES]),
								},
							},
						}
					: message,
			tool,
		)
	},
})

/**
 * Connects to an HTTP MCP server, negotiating supported protocol versions through the egress `exit` guard. With
 * `views`, the server is told that the client shows its views.
 */
export const connectMcp = (
	url: string,
	exit: McpExit,
	fetchFn: typeof fetch = fetch,
	views = false,
): Effect.Effect<McpClient.McpClient, McpClientError, Scope.Scope> => {
	const target = new URL(url).href
	const speaking = (protocol: (typeof MCP_PROTOCOLS)[number]) =>
		McpClient.make({
			name: "checkfu",
			version: "1",
			// Only 2026-07-28 asks for input as a paused call the turn can answer later.
			...(protocol === McpProtocol.v2026_07_28
				? { capabilities: { elicitation: { form: {} } } }
				: {}),
		}).pipe(
			Effect.provideServiceEffect(
				McpClient.Transport,
				McpClient.http({ url: target, protocol, maxMessageBytes: MAX_MCP_RESPONSE_BYTES }).pipe(
					Effect.map((transport) => withTasks(views ? withViews(transport) : transport)),
				),
			),
			Effect.provideService(HttpClient.HttpClient, leaving(target, exit, fetchFn)),
		)
	const [first, ...rest] = MCP_PROTOCOLS
	return rest
		.reduce(
			(attempt, protocol) =>
				attempt.pipe(Effect.catchIf(speaksAnotherProtocol, () => speaking(protocol))),
			speaking(first),
		)
		.pipe(Effect.mapError(noSharedVersion))
}

const decodeTools = Schema.decodeUnknownOption(McpToolDescriptors)
const MCP_TOOL_HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint"] as const

const decodeViewUri = Schema.decodeUnknownOption(McpViewUri)
const decodeView = Schema.decodeUnknownOption(McpView)

const toolView = (meta: unknown): string | undefined => {
	const declared = record(meta)
	return Option.getOrUndefined(
		decodeViewUri(record(declared["ui"])["resourceUri"] ?? declared["ui/resourceUri"]),
	)
}

/** Lists and validates tool descriptors from a connected MCP client, each with its view when `views` is set. */
export const listMcpTools = (
	client: Pick<McpClient.McpClient, "listTools">,
	views = false,
): Effect.Effect<Option.Option<ReadonlyArray<McpToolDescriptor>>, McpClientError> =>
	Effect.map(client.listTools(), (tools) =>
		decodeTools(
			tools.map((tool) => {
				const title = tool.title ?? tool.annotations?.title
				const hints = Object.fromEntries(
					MCP_TOOL_HINTS.flatMap((hint) => {
						const value: unknown = tool.annotations?.[hint]
						return typeof value === "boolean" ? [[hint, value]] : []
					}),
				)
				const view = views ? toolView(tool._meta) : undefined
				return {
					name: tool.name,
					...(title === undefined ? {} : { title: clampToolTitle(title) }),
					description: tool.description ?? "",
					inputSchema: tool.inputSchema,
					...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
					...(Object.keys(hints).length === 0 ? {} : { annotations: hints }),
					...(view === undefined ? {} : { view }),
				}
			}),
		),
	)

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

const content = (block: McpSchema.ContentBlock): McpContent => {
	switch (block.type) {
		case "text":
			return { type: "text", text: block.text }
		case "image": {
			const mimeType = block.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? ""
			return INLINE_IMAGE_TYPES.has(mimeType)
				? { type: "image", data: Base64.encode(block.data), mimeType }
				: {
						type: "text",
						text: `[${block.mimeType} image left out: only PNG, JPEG, GIF and WebP images can be shown to the model.]`,
					}
		}
		case "resource":
			return "text" in block.resource
				? { type: "text", text: block.resource.text }
				: { type: "text", text: `[${block.resource.mimeType ?? "binary"} resource]` }
		case "resource_link":
			return {
				type: "text",
				text: JSON.stringify({
					type: block.type,
					name: block.name,
					uri: block.uri,
					mimeType: block.mimeType,
				}),
			}
		default:
			return { type: "text", text: `[${block.type}]` }
	}
}

/** The view a result carries itself, else the one its tool names. */
const resultView = (
	blocks: ReadonlyArray<McpSchema.ContentBlock>,
	tool: McpToolDescriptor,
): typeof McpView.Type | undefined => {
	for (const block of blocks) {
		if (block.type === "resource") {
			const { uri, mimeType } = block.resource
			const view = decodeView({ uri, ...(mimeType === undefined ? {} : { mime_type: mimeType }) })
			if (Option.isSome(view)) {
				return view.value
			}
		}
	}
	return tool.view === undefined ? undefined : { uri: tool.view }
}

const asTool = Schema.decodeUnknownOption(McpSchema.Tool)
const isJson = Schema.is(Schema.Json)

/** Invokes a tool on a connected MCP client and normalizes content blocks and structured output limits. */
export const callMcpTool = (
	client: McpClient.McpClient,
	descriptor: McpToolDescriptor,
	args: Schema.JsonObject,
	continuation?: McpContinuation,
	views = false,
): Effect.Effect<McpCallOutcome, McpClientError> =>
	Option.match(asTool(descriptor), {
		onNone: () =>
			Effect.succeed({
				ok: false as const,
				kind: "connection" as const,
				message: "The MCP tool's stored description is unreadable.",
			}),
		onSome: (tool) => {
			const tasks =
				client.protocolVersion === "2026-07-28" &&
				Predicate.isObject(client.capabilities.extensions?.[TASKS])
			const request = continuation && "task" in continuation ? continuation : undefined
			if (!tasks && request && request.task !== "start") {
				return Effect.succeed<McpCallOutcome>({
					ok: false,
					kind: "connection",
					message: "The server no longer supports MCP tasks.",
				})
			}
			return client
				.callTool({
					tool,
					arguments: args,
					...(continuation && "inputResponses" in continuation ? continuation : {}),
				})
				.pipe(
					Effect.provideService(taskRequest, tasks ? request : undefined),
					Effect.map((result): McpCallOutcome => {
						const blocks = result.content.map(content)
						const view = views ? resultView(result.content, descriptor) : undefined
						const structured = isJson(result.structuredContent)
							? result.structuredContent
							: undefined
						const size = structured === undefined ? 0 : JSON.stringify(structured).length
						if (size > MAX_STRUCTURED_CHARS) {
							return {
								ok: true as const,
								content: [
									{
										type: "text" as const,
										text: `The tool ran, but its structured result of ${size} characters was left out: a tool result carries at most ${MAX_STRUCTURED_CHARS}.`,
									},
									...blocks,
								],
								isError: true,
							}
						}
						return {
							ok: true as const,
							content: blocks,
							...(structured === undefined ? {} : { structuredContent: structured }),
							isError: result.isError === true,
							...(view === undefined ? {} : { view }),
						}
					}),
					Effect.catchIf(
						(error): error is TaskOutcome => "outcome" in error,
						(error) => Effect.succeed(error.outcome),
					),
					Effect.catchIf(
						(error) => error.reason._tag === "InputRequiredError",
						(error) =>
							Effect.succeed<McpCallOutcome>(
								error.reason._tag === "InputRequiredError"
									? pausedForInput(error.reason.result)
									: { ok: false, kind: "connection", message: error.message },
							),
					),
				)
		},
	})

const decodeInputRequests = Schema.decodeUnknownOption(McpInputRequests)

const pausedForInput = (result: {
	readonly inputRequests?: unknown
	readonly requestState?: string | undefined
}): McpCallOutcome => ({
	ok: false,
	kind: "input_required",
	inputRequests: Option.getOrElse(decodeInputRequests(result.inputRequests ?? {}), () => ({})),
	...(result.requestState === undefined ? {} : { requestState: result.requestState }),
})

const refusalOf = (error: McpClientError): HttpClientError.HttpClientError | undefined => {
	const cause = error.reason._tag === "TransportError" ? error.reason.cause : undefined
	return HttpClientError.isHttpClientError(cause) ? cause : undefined
}

/** Classifies an `McpClientError` as either an authentication or connection failure. */
export const mcpFailureKind = (error: McpClientError): McpFailureKind => {
	const { reason } = error
	if (reason._tag === "HttpError") {
		return reason.status === 401 ? "authentication" : "connection"
	}
	const refused = refusalOf(error)?.reason.cause
	return isRefused(refused) ? refused.kind : "connection"
}

/** Formats an actionable user-facing error message describing an `McpClientError`. */
export const describeMcpFailure = (error: McpClientError, credentialed: boolean): string => {
	const { reason } = error
	if (reason._tag === "HttpError" && reason.status === 401) {
		return "The MCP server did not accept the credential (401). Check the connection before trying again."
	}
	if (reason._tag === "HttpError" && reason.status === 403) {
		return credentialed
			? "The MCP server refused the request (403). Check the connected account's permissions before trying again."
			: "The MCP server refused the request (403)."
	}
	if (reason._tag === "HttpError" && reason.status === 429) {
		return reason.retryAfter === undefined
			? "The MCP server is limiting requests (429). Try again later."
			: `The MCP server is limiting requests (429). Try again after ${reason.retryAfter}.`
	}
	if (reason._tag === "UnsupportedError") {
		return reason.description
	}
	const refused = refusalOf(error)
	return refused?.reason.description !== undefined
		? refused.reason.description
		: `The MCP server request failed: ${reason.message}`
}

/** Returns true when an `McpClientError` indicates the underlying client transport has closed. */
export const mcpClientEnded = (error: McpClientError): boolean =>
	error.reason._tag === "ClosedError"
