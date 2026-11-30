import { MAX_NATIVE_REQUEST_BYTES } from "@checkfu/native-harness/protocol"
import { createParser } from "eventsource-parser"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const isObject: (value: unknown) => value is Schema.JsonObject = Schema.is(Schema.JsonObject)
const decodeObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const withField = (object: Schema.JsonObject, key: string, value: Schema.Json): Schema.JsonObject =>
	Object.fromEntries([...Object.entries(object), [key, value]])

export const openRouterMessagesInit = (input: RequestInit): RequestInit => {
	if (typeof input.body !== "string") {
		throw new TypeError("The DeepSeek SDK must send a JSON Messages request.")
	}
	const payload = Option.getOrUndefined(decodeObject(input.body))
	if (payload === undefined) {
		throw new TypeError("The DeepSeek SDK sent an invalid Messages request.")
	}
	const thinking = payload["thinking"]
	const headers = new Headers(input.headers)
	headers.delete("x-deepseek-harness-user-id")
	headers.delete("x-deepseek-harness-session-id")
	if (!isObject(thinking) || thinking["type"] !== "enabled") {
		return { ...input, headers }
	}
	headers.delete("content-length")
	// OpenRouter requires the adaptive variant to receive effort without a token budget.
	return {
		...input,
		headers,
		body: JSON.stringify(withField(payload, "thinking", withField(thinking, "type", "adaptive"))),
	}
}

const normalizedData = (data: string): string => {
	const event = Option.getOrUndefined(decodeObject(data))
	const kind = event?.["type"]
	if (event === undefined || (kind !== "message_start" && kind !== "message_delta")) {
		return data
	}
	const parent = kind === "message_start" ? event["message"] : event
	if (!isObject(parent)) {
		return data
	}
	const usage = parent["usage"]
	if (!isObject(usage)) {
		return data
	}
	const cacheRead = usage["cache_read_input_tokens"]
	const cacheWrite = usage["cache_creation_input_tokens"]
	if (cacheRead !== null && cacheWrite !== null) {
		return data
	}
	// The SDK accepts absent optional counters and rejects null counters.
	const normalized = Object.fromEntries(
		Object.entries(usage).filter(
			([key, value]) =>
				value !== null ||
				(key !== "cache_read_input_tokens" && key !== "cache_creation_input_tokens"),
		),
	)
	return JSON.stringify(
		parent === event
			? withField(event, "usage", normalized)
			: withField(event, "message", withField(parent, "usage", normalized)),
	)
}

export const openRouterMessagesResponse = (response: Response): Response => {
	if (
		!response.ok ||
		response.body === null ||
		response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
			"text/event-stream"
	) {
		return response
	}
	let parser: ReturnType<typeof createParser>
	const body = response.body
		.pipeThrough(new TextDecoderStream("utf8", { fatal: true }))
		.pipeThrough(
			new TransformStream<string, string>({
				start(controller) {
					parser = createParser({
						maxBufferSize: MAX_NATIVE_REQUEST_BYTES,
						onComment: (comment) => controller.enqueue(`: ${comment}\n`),
						onRetry: (delay) => controller.enqueue(`retry: ${delay}\n`),
						onEvent: ({ id, event, data }) => {
							const fields = [
								...(id === undefined ? [] : [`id: ${id}`]),
								...(event === undefined ? [] : [`event: ${event}`]),
								...normalizedData(data)
									.split("\n")
									.map((line) => `data: ${line}`),
							]
							controller.enqueue(fields.join("\n") + "\n\n")
						},
						onError: (error) => {
							if (error.type === "max-buffer-size-exceeded") {
								throw error
							}
						},
					})
				},
				transform(chunk) {
					parser.feed(chunk)
				},
			}),
		)
		.pipeThrough(new TextEncoderStream())
	const headers = new Headers(response.headers)
	headers.delete("content-length")
	headers.delete("content-encoding")
	return new Response(body, { status: response.status, statusText: response.statusText, headers })
}
