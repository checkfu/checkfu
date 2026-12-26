import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as HttpMethod from "effect/http/HttpMethod"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

export interface GeneratedToolDescriptor {
	readonly name: string
	readonly title: string
	readonly description: string
	readonly method: HttpMethod.HttpMethod
	readonly path: string
	readonly readOnly: boolean
	/** The TypeScript type of the query parameters the operation takes. */
	readonly query?: string
	/** What the query parameters mean, a line for each. */
	readonly queryFields?: string
	/** The TypeScript type of the JSON body the operation takes. */
	readonly body?: string
	/** What the fields at the top of the body mean, a line for each. */
	readonly bodyFields?: string
	readonly idempotencyKey?: "required" | "optional"
	readonly idempotent: boolean
	/** Set on a write that can remove or overwrite what is there. */
	readonly destructive?: true
}

/** An operation of the API that MCP does not offer. */
export type ExcludedOperation = Pick<
	GeneratedToolDescriptor,
	"name" | "method" | "path" | "title" | "description"
>

export class CheckfuApiClient extends Context.Service<CheckfuApiClient, HttpClient.HttpClient>()(
	"@checkfu/mcp/CheckfuApiClient",
) {}

export class ApiBinding extends Context.Service<
	ApiBinding,
	{ readonly fetch: typeof globalThis.fetch }
>()("@checkfu/mcp/ApiBinding") {}

const CREDENTIAL_HEADERS = ["authorization", "x-api-key", WORKSPACE_HEADER] as const

export const hasCredential = (headers: Readonly<Record<string, string | undefined>>): boolean =>
	(headers["x-api-key"] ?? "").length > 0 ||
	!/^(?:bearer)?\s*$/iu.test(headers["authorization"] ?? "")

export const credentialHeaders = (
	headers: Readonly<Record<string, string | undefined>>,
): Record<string, string> =>
	Object.fromEntries(
		CREDENTIAL_HEADERS.flatMap((name) => {
			const value = headers[name]
			return value === undefined ? [] : [[name, value]]
		}),
	)

export const MAX_TOOL_RESULT_CHARACTERS = 200_000
const DECODE_SLICE_BYTES = 16_384
export const TOOL_RESPONSE_TIMEOUT = 60_000
export const oversizedToolResult = Symbol("oversized tool result")
export const unreadableToolResult = Symbol("unreadable tool result")

export const readToolBody = Effect.fn(function* (response: HttpClientResponse.HttpClientResponse) {
	const reader = yield* Effect.acquireRelease(
		Effect.try({
			try: () => Option.getOrUndefined(HttpClientResponse.toWeb(response))?.body?.getReader(),
			catch: () => unreadableToolResult,
		}),
		(reader) =>
			reader === undefined
				? Effect.void
				: Effect.sync(() => {
						void reader.cancel().catch(() => undefined)
						reader.releaseLock()
					}),
	)
	if (reader === undefined) {
		return undefined
	}
	const read = Effect.tryPromise({ try: () => reader.read(), catch: () => unreadableToolResult })
	const decoder = new TextDecoder()
	let text = ""
	const append = (decoded: string) => {
		if (text.length + decoded.length > MAX_TOOL_RESULT_CHARACTERS) {
			return false
		}
		text += decoded
		return true
	}
	for (let chunks = 0; ; chunks++) {
		if (chunks > 0 && chunks % 512 === 0) {
			yield* Effect.sleep("1 milli")
		}
		const next = yield* read
		if (next.done) {
			break
		}
		const chunk = next.value
		for (let offset = 0; offset < chunk.length; offset += DECODE_SLICE_BYTES) {
			const slice = chunk.subarray(offset, offset + DECODE_SLICE_BYTES)
			if (!append(decoder.decode(slice, { stream: true }))) {
				return yield* Effect.fail(oversizedToolResult)
			}
		}
	}
	return append(decoder.decode()) ? text : yield* Effect.fail(oversizedToolResult)
})

export const decodeJsonObject = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
)

export const isApiError = Schema.is(
	Schema.Struct({
		type: Schema.Literal("error"),
		error: Schema.Struct({ type: Schema.String, message: Schema.String }),
	}),
)

export const toolError = (type: string, message: string) => ({
	type: "error" as const,
	error: { type, message },
})

export const noUsableReply = (
	repeatable: boolean,
	hasRetryKey: boolean,
	accepted: boolean,
	index?: number,
) => {
	if (repeatable) {
		return toolError(
			"service_unavailable",
			"The Checkfu API did not return a usable response. Retrying is safe.",
		)
	}
	const outcome = accepted
		? "The Checkfu API accepted this call but its response could not be read, so whether this call took effect is unknown."
		: "The Checkfu API did not return a usable response, so whether this call took effect is unknown."
	const action = hasRetryKey
		? `Retry ${index === undefined ? "this tool" : `only calls[${index}]`} with the same arguments and idempotency_key.`
		: "Read the resource to confirm the result before retrying."
	return toolError("service_unavailable", `${outcome} ${action}`)
}

export const callerCredentials = Effect.map(
	Effect.serviceOption(HttpServerRequest.HttpServerRequest),
	Option.match({ onNone: () => ({}), onSome: (request) => credentialHeaders(request.headers) }),
)
