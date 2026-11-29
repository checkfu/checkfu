import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { McpCallOutcome } from "../Pi/PiMcpTypes.ts"

export const MAX_API_RESPONSE_BYTES = 1024 * 1024
export const API_CALL_TIMEOUT_MS = 60_000

export const ApiRequest = Schema.Struct({
	method: Schema.String,
	url: Schema.String,
	headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
	body: Schema.optionalKey(Schema.String),
})
export type ApiRequest = typeof ApiRequest.Type

export const ApiAnswer = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		status: Schema.Int,
		content_type: Schema.NullOr(Schema.String),
		location: Schema.NullOr(Schema.String),
		body: Schema.String,
	}),
	Schema.Struct({ ok: Schema.Literal(false), message: Schema.String }),
])
export type ApiAnswer = typeof ApiAnswer.Type

const tooLarge = (limit: number): ApiAnswer => ({
	ok: false,
	message: `The API answered with more than ${limit} bytes, more than a tool result can hold. Ask for less: a smaller page, a narrower filter, or fewer fields.`,
})

export const answerOf = async (
	response: Response,
	limit = MAX_API_RESPONSE_BYTES,
): Promise<ApiAnswer> => {
	const declared = Number(response.headers.get("content-length") ?? "")
	if (Number.isFinite(declared) && declared > limit) {
		await response.body?.cancel().catch(() => undefined)
		return tooLarge(limit)
	}
	const reader = response.body?.getReader()
	const decoder = new TextDecoder()
	let body = ""
	let size = 0
	if (reader !== undefined) {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) {
				break
			}
			size += value.byteLength
			if (size > limit) {
				await reader.cancel().catch(() => undefined)
				return tooLarge(limit)
			}
			body += decoder.decode(value, { stream: true })
		}
		body += decoder.decode()
	}
	return {
		ok: true,
		status: response.status,
		content_type: response.headers.get("content-type"),
		location: response.headers.get("location"),
		body,
	}
}

const parseObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

export const outcomeOf = (operation: OpenApiOperation, answer: ApiAnswer): McpCallOutcome => {
	if (!answer.ok) {
		return { ok: false, message: answer.message }
	}
	const head = [
		`HTTP ${answer.status}`,
		...(answer.content_type === null ? [] : [`content-type: ${answer.content_type}`]),
		...(answer.location === null ? [] : [`location: ${answer.location}`]),
	].join("\n")
	const parsed =
		operation.output_schema !== undefined && answer.status >= 200 && answer.status < 300
			? Option.getOrUndefined(parseObject(answer.body))
			: undefined
	return {
		ok: true,
		content: [{ type: "text", text: answer.body === "" ? head : `${head}\n\n${answer.body}` }],
		...(parsed === undefined ? {} : { structuredContent: parsed }),
		isError: answer.status >= 400,
	}
}

export const fetchAnswer = async (
	send: typeof fetch,
	request: ApiRequest,
	signal: AbortSignal,
): Promise<ApiAnswer> => {
	try {
		return await answerOf(await send(requestOf(request, []), { signal }))
	} catch {
		return { ok: false, message: `${new URL(request.url).origin} could not be reached.` }
	}
}

export const requestOf = (request: ApiRequest, extra: ReadonlyArray<readonly [string, string]>) =>
	new Request(request.url, {
		method: request.method,
		headers: [...request.headers, ...extra].map(([name, value]) => [name, value]),
		...(request.body === undefined ? {} : { body: request.body }),
		redirect: "manual",
	})
