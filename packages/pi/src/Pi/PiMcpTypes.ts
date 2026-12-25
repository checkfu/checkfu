import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { clampToolTitle } from "../Protocol/ToolEventBounds.ts"
import type { ToolDisplay } from "../Protocol/ToolEventBounds.ts"
import { McpServerView, McpView, McpViewUri } from "../Protocol/SessionFields.ts"

const McpToolAnnotations = Schema.Struct({
	readOnlyHint: Schema.optionalKey(Schema.Boolean),
	destructiveHint: Schema.optionalKey(Schema.Boolean),
	idempotentHint: Schema.optionalKey(Schema.Boolean),
})

/** Schema describing a single MCP tool's metadata, input/output schemas, and behavioral hints. */
export const McpToolDescriptor = Schema.Struct({
	name: Schema.String,
	title: Schema.optionalKey(Schema.String),
	description: Schema.String,
	inputSchema: Schema.JsonObject,
	outputSchema: Schema.optionalKey(Schema.JsonObject),
	annotations: Schema.optionalKey(McpToolAnnotations),
	view: Schema.optionalKey(McpViewUri),
})
/** Decoded metadata and schema descriptor for a single MCP tool. */
export type McpToolDescriptor = typeof McpToolDescriptor.Type

/** Projects an `McpToolDescriptor` into clamped title and display annotations for tool events. */
export const toolDisplay = ({ title, annotations }: McpToolDescriptor): ToolDisplay => {
	const shown = {
		...(annotations?.readOnlyHint === undefined ? {} : { read_only: annotations.readOnlyHint }),
		...(annotations?.destructiveHint === undefined
			? {}
			: { destructive: annotations.destructiveHint }),
		...(annotations?.idempotentHint === undefined
			? {}
			: { idempotent: annotations.idempotentHint }),
	}
	return {
		...(title === undefined ? {} : { title: clampToolTitle(title) }),
		...(Object.keys(shown).length === 0 ? {} : { annotations: shown }),
	}
}

/** Schema for an array of `McpToolDescriptor` entries. */
export const McpToolDescriptors = Schema.Array(McpToolDescriptor)

/** Schema for normalized text or inline base64 image blocks returned by MCP tool calls. */
export const McpContent = Schema.Union([
	Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
	Schema.Struct({ type: Schema.Literal("image"), data: Schema.String, mimeType: Schema.String }),
])
/** Decoded content block returned by an MCP tool call. */
export type McpContent = typeof McpContent.Type

/** Schema classifying MCP failures as either connection or authentication errors. */
export const McpFailureKind = Schema.Literals(["connection", "authentication"])
/** Classification tag for MCP failures (`"connection"` or `"authentication"`). */
export type McpFailureKind = typeof McpFailureKind.Type

/** Schema representing a failed MCP discovery or tool-call outcome with diagnostic flags. */
export const McpFailure = Schema.Struct({
	ok: Schema.Literal(false),
	kind: McpFailureKind,
	message: Schema.String,
	tooLarge: Schema.optionalKey(Schema.Boolean),
	interrupted: Schema.optionalKey(Schema.Boolean),
	busy: Schema.optionalKey(Schema.Boolean),
	unconfirmed: Schema.optionalKey(Schema.Literal(true)),
})
/** Decoded failure payload from an MCP discovery or tool-call operation. */
export type McpFailure = typeof McpFailure.Type

/** Marks an `McpFailure` as unconfirmed when the remote server may already have executed the call. */
export const unconfirmedMcp = (failure: McpFailure) => ({ ...failure, unconfirmed: true as const })

/** Tool result detail key flagging an MCP call whose remote side effects could not be confirmed. */
export const MCP_UNCONFIRMED_KEY = "checkfu.mcp-outcome-unconfirmed"

/** Tool result detail key storing the sanitized text summary published in turn tool events. */
export const MCP_PUBLISHED_KEY = "checkfu.mcp-published"

const PublishedResult = Schema.Struct({
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
	truncated: Schema.optionalKey(Schema.Literal(true)),
	ui: Schema.optionalKey(McpServerView),
})
const decodePublished = Schema.decodeUnknownOption(PublishedResult)

/** Decodes the published MCP tool result summary stored under `MCP_PUBLISHED_KEY`, if present. */
export const publishedIn = (details: unknown): typeof PublishedResult.Type | undefined =>
	typeof details === "object" && details !== null && MCP_PUBLISHED_KEY in details
		? Option.getOrUndefined(decodePublished(details[MCP_PUBLISHED_KEY]))
		: undefined

const MCP_CHECK_OUTCOME =
	"The tool may have changed provider state. Check the provider before retrying."

/** Added to an unconfirmed result of a tool the agent's owner marked idempotent. */
export const MCP_IDEMPOTENT_RETRY =
	"The agent's owner marked this tool idempotent, so calling it again with the same input is safe."

/** Formats an MCP failure message, prepending a side-effect warning when `unconfirmed` is set. */
export const mcpFailureText = (failure: Pick<McpFailure, "message" | "unconfirmed">): string =>
	failure.unconfirmed === true ? `${MCP_CHECK_OUTCOME} ${failure.message}` : failure.message

/** Schema for the result of listing tools from an MCP server, either descriptors or failure. */
export const McpListOutcome = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true), tools: Schema.optionalKey(McpToolDescriptors) }),
	McpFailure.mapFields((fields) => ({
		...fields,
		credentialEnded: Schema.optionalKey(Schema.Literal(true)),
	})),
])
/** Decoded outcome of an MCP tool-listing operation. */
export type McpListOutcome = typeof McpListOutcome.Type

/** A server's requests for more input, keyed as it sent them: `elicitation/create` with a form for a person. */
export const McpInputRequests = Schema.Record(
	Schema.String,
	Schema.Struct({ method: Schema.String, params: Schema.optionalKey(Schema.JsonObject) }),
)
/** A server's input requests. */
export type McpInputRequests = typeof McpInputRequests.Type

/** A tool call the server paused until the client answers its input requests (protocol 2026-07-28). */
export const McpInputRequired = Schema.Struct({
	ok: Schema.Literal(false),
	kind: Schema.Literal("input_required"),
	inputRequests: McpInputRequests,
	requestState: Schema.optionalKey(Schema.String),
})
/** A tool call paused for input. */
export type McpInputRequired = typeof McpInputRequired.Type

/** Session task negotiation, a task operation, or an answer to an input request. */
export const McpContinuation = Schema.Union([
	Schema.Struct({ task: Schema.Literal("start") }),
	Schema.Struct({ task: Schema.Literals(["get", "cancel"]), taskId: Schema.String }),
	Schema.Struct({
		inputResponses: Schema.Record(Schema.String, Schema.JsonObject),
		requestState: Schema.optionalKey(Schema.String),
	}),
])
/** A task request or answers to a paused call. */
export type McpContinuation = typeof McpContinuation.Type

/** Declines every input request of a paused call, for a caller no person answers. */
export const declineInput = (paused: McpInputRequired): McpContinuation => ({
	inputResponses: Object.fromEntries(
		Object.keys(paused.inputRequests).map((key) => [key, { action: "decline" }]),
	),
	...(paused.requestState === undefined ? {} : { requestState: paused.requestState }),
})

/** Schema for the result of invoking an MCP tool: content blocks, a pause for input, or failure. */
export const McpCallOutcome = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		content: Schema.Array(McpContent),
		structuredContent: Schema.optionalKey(Schema.Json),
		isError: Schema.Boolean,
		view: Schema.optionalKey(McpView),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		kind: Schema.Literal("working"),
		taskId: Schema.String,
		pollIntervalMs: Schema.optionalKey(Schema.Int),
	}),
	McpInputRequired,
	McpFailure,
])
/** Decoded outcome of an MCP tool invocation. */
export type McpCallOutcome = typeof McpCallOutcome.Type

/** Error message returned when an MCP server's credential or Vault was archived or deleted. */
export const MCP_CREDENTIAL_ENDED =
	"The credential for this MCP server is no longer available because it or its Vault was archived or deleted. Select an active credential to try again."

/** Error message returned when an MCP server's credential has no stored secret value. */
export const MCP_CREDENTIAL_EMPTY =
	"The credential for this MCP server holds no secret. Send its token again with an update to the credential."

/** Default per-call timeout in milliseconds for invoking a remote MCP tool. */
export const MCP_CALL_TIMEOUT_MS = 300_000
/** Outer timeout in milliseconds for Vault-relayed MCP tool calls, exceeding the inner call timeout. */
export const MCP_RELAY_TIMEOUT_MS = MCP_CALL_TIMEOUT_MS + 5000
/** Default timeout in milliseconds for listing tools from an MCP server. */
export const MCP_LIST_TIMEOUT_MS = 10_000

/** Constructs a connection `McpFailure` reporting that an MCP server timed out after `ms`. */
export const mcpTimedOut = (ms: number): McpFailure => ({
	ok: false,
	kind: "connection",
	message: `The MCP server did not answer within ${ms / 1000} seconds.`,
})

/** Runs an async MCP request bounded by both a caller abort signal and a millisecond deadline. */
export const withMcpDeadline = <A>(
	request: (signal: AbortSignal) => Promise<A>,
	signal: AbortSignal | undefined,
	ms = MCP_LIST_TIMEOUT_MS,
	timedOut: () => A | McpFailure = () => mcpTimedOut(ms),
): Promise<A | McpFailure> =>
	Effect.runPromise(
		Effect.promise((deadline) =>
			request(signal === undefined ? deadline : AbortSignal.any([signal, deadline])),
		).pipe(Effect.timeoutOption(ms), Effect.map(Option.getOrElse(timedOut))),
	)

/** Maximum response payload size in bytes accepted from an MCP server tool call. */
export const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024
/** Maximum serialized byte size accepted for a single MCP server's tool list. */
export const MAX_TOOL_LIST_BYTES = 256 * 1024

/** Per-request tracking state for turn binding, abort signal, response byte budget, and dispatch status. */
export interface McpCallScope {
	readonly turn: number
	readonly signal?: AbortSignal | undefined
	readonly budget: { bytes: number; readonly limit: number; exceeded: boolean }
	readonly sent: Set<string>
	readonly dispatch: { attempted: boolean }
	readonly idempotencyKey?: string | undefined
	readonly callerToken?: string | undefined
}

/** Initializes a fresh `McpCallScope` for a turn with the given byte budget and optional abort signal. */
export const mcpCallScope = (
	turn: number,
	limit: number,
	signal?: AbortSignal,
	idempotencyKey?: string,
	callerToken?: string,
): McpCallScope => ({
	turn,
	signal,
	budget: { bytes: 0, limit, exceeded: false },
	sent: new Set(),
	dispatch: { attempted: false },
	...(idempotencyKey === undefined ? {} : { idempotencyKey }),
	...(callerToken === undefined ? {} : { callerToken }),
})

/** How a call came to run: its tool's policy allowed it, or a person approved it. */
export type CallerApproval = "allowed" | "approved"

/** What a caller token names: the server it is for and who makes the call. */
export interface CallerClaims {
	readonly audience: string
	readonly workspace_id: string
	readonly agent_id: string
	readonly session_id: string
	readonly tool_use_id: string
	/** The model's own ID for the call. */
	readonly call_id?: string
	readonly approval?: CallerApproval
	/** The person the turn is for, as the message that started it named them. */
	readonly actor?: string
}

/** HTTP header carrying the signed token that names who makes a tool call. */
export const CALLER_TOKEN_HEADER = "x-checkfu-caller"

/** What the model is told when a tool that asks for a caller token gets a call that cannot be signed. */
export const CALLER_TOKEN_UNAVAILABLE =
	"This tool asks for a signed caller token, and none could be signed: the deployment has no vault encryption key."

/** What the model is told when a tool that asks for a caller token gets a call in a turn that named no caller. */
export const CALLER_NOT_NAMED =
	"This tool asks for a signed caller token, and this turn did not name who asked, so the request was not sent. Send the message again."

/** HTTP header carrying a tool call's idempotency key. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key"
/** MCP `_meta` key carrying a tool call's idempotency key. */
export const IDEMPOTENCY_KEY_META = "checkfu/idempotency_key"

/** Key that is the same for one tool call of a session and different for every other call. */
export const toolCallIdempotencyKey = async (session: string, callId: string): Promise<string> =>
	Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${session}\n${callId}`)),
		),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("")

/** Context reference carrying the active `McpCallScope` into the MCP HTTP transport layer. */
export const McpCall = Context.Reference<McpCallScope>("checkfu/McpCall", {
	defaultValue: () => mcpCallScope(-1, 0),
})

/** Authorized egress credentials, secret redaction values, and validity hooks for an MCP HTTP request. */
export interface McpPass {
	readonly headers: ReadonlyArray<readonly [string, string]>
	readonly secrets: ReadonlyArray<string>
	readonly valid?: () => boolean
	readonly rejected?: () => void
}

/** Empty `McpPass` used for unauthenticated MCP server connections. */
export const NO_CREDENTIAL: McpPass = { headers: [], secrets: [] }

/** Egress refusal payload preventing an MCP HTTP request from being sent. */
export interface McpRefusal {
	readonly refused: string
	readonly kind: McpFailureKind
}

/** Egress guard callback authorizing or refusing an outbound MCP HTTP request. */
export type McpExit = (
	url: string,
	scope: McpCallScope,
) => McpPass | McpRefusal | Promise<McpPass | McpRefusal>
