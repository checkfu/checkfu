import { createProviderModels, modelPriceEvidence } from "@checkfu/pi-providers/runtime"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { MAX_NATIVE_REQUEST_BYTES } from "@checkfu/native-harness/protocol"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import type { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import * as Schema from "effect/Schema"
import * as Sse from "effect/encoding/Sse"
import { requestCost, snapshotRequestPricing } from "../Pi/PiRequestPricing.ts"

export type MeteredProvider = "openai" | "anthropic"
export type ProviderTokenCounts = { [K in keyof typeof emptyTokenCounts]: number }
type MeteredWire = MeteredProvider | "openai-completions"

const isObject = Schema.is(Schema.JsonObject)
const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const encode = new TextEncoder()

const catalogConfig = { env: {} }
let catalog: ReturnType<typeof createProviderModels> | undefined
export const modelSpendRefusalResponse = () =>
	Response.json(
		{
			type: "error",
			error: {
				type: "permission_error",
				message: "Checkfu blocked this model request under the Session spend limit.",
			},
		},
		{ status: 403, headers: { "x-should-retry": "false" } },
	)

export const providerModelPrice = (provider: string, model: string): ModelPricingSnapshot => {
	catalog ??= createProviderModels(catalogConfig)
	const entry = catalog.getModel(provider, model)
	return entry === undefined
		? { type: "unknown", reason: "unlisted_model" }
		: snapshotRequestPricing(entry, modelPriceEvidence(catalogConfig, entry))
}

export const modelRequestCost = (
	pricing: ModelPricingSnapshot,
	counts: ProviderTokenCounts | undefined,
) =>
	requestCost(
		pricing,
		counts === undefined
			? null
			: {
					input: counts.input_tokens,
					output: counts.output_tokens,
					cacheRead: counts.cache_read_input_tokens,
					cacheWrite: counts.cache_creation_input_tokens,
					cacheWrite1h: counts.cache_creation_1h_input_tokens,
					totalTokens:
						counts.input_tokens +
						counts.output_tokens +
						counts.cache_read_input_tokens +
						counts.cache_creation_input_tokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
	)

const tokenCount = (value: unknown): number | undefined =>
	typeof value === "number" &&
	Number.isSafeInteger(value) &&
	value >= 0 &&
	value <= MAX_QUERY_INTEGER
		? value
		: undefined

const openAICounts = (
	inputTokens: unknown,
	outputTokens: unknown,
	details: unknown,
): ProviderTokenCounts | undefined => {
	if (details !== undefined && details !== null && !isObject(details)) {
		return undefined
	}
	const input = tokenCount(inputTokens)
	const output = tokenCount(outputTokens)
	const cached = optionalTokenCount(details?.["cached_tokens"])
	return input === undefined || output === undefined || cached === undefined || cached > input
		? undefined
		: {
				...emptyTokenCounts,
				input_tokens: input - cached,
				output_tokens: output,
				cache_read_input_tokens: cached,
			}
}

const chatCompletionCounts = (usage: Schema.JsonObject) =>
	openAICounts(usage["prompt_tokens"], usage["completion_tokens"], usage["prompt_tokens_details"])

const optionalTokenCount = (value: unknown): number | undefined =>
	value === undefined || value === null ? 0 : tokenCount(value)

const anthropicCounts = (
	usage: Schema.JsonObject,
	output: number | undefined,
): ProviderTokenCounts | undefined => {
	const input = tokenCount(usage["input_tokens"])
	const read = optionalTokenCount(usage["cache_read_input_tokens"])
	const totalWrite = optionalTokenCount(usage["cache_creation_input_tokens"])
	const creation = usage["cache_creation"]
	if (creation !== undefined && creation !== null && !isObject(creation)) {
		return undefined
	}
	const longWrite = optionalTokenCount(creation?.["ephemeral_1h_input_tokens"])
	const shortWrite = creation?.["ephemeral_5m_input_tokens"]
	if (
		input === undefined ||
		output === undefined ||
		read === undefined ||
		totalWrite === undefined ||
		longWrite === undefined ||
		longWrite > totalWrite ||
		(shortWrite !== undefined && tokenCount(shortWrite) !== totalWrite - longWrite)
	) {
		return undefined
	}
	return {
		...emptyTokenCounts,
		input_tokens: input,
		output_tokens: output,
		cache_read_input_tokens: read,
		cache_creation_input_tokens: totalWrite,
		cache_creation_5m_input_tokens: totalWrite - longWrite,
		cache_creation_1h_input_tokens: longWrite,
	}
}

const makeEventReader = () => {
	let payload = ""
	const parser = Sse.makeParser(
		(event) => {
			if (event._tag === "Event") {
				payload = event.data
			}
		},
		{ maxEventSize: MAX_NATIVE_REQUEST_BYTES },
	)
	return (frame: string): Schema.JsonObject | "done" | undefined => {
		payload = ""
		const invalid = parser.feed(frame)
		if (invalid !== undefined) {
			throw invalid
		}
		if (payload === "") {
			return undefined
		}
		return payload.trim() === "[DONE]" ? "done" : decodeObject(payload)
	}
}

export const meteredModelStream = (
	body: ReadableStream<Uint8Array>,
	provider: MeteredWire,
	options: {
		readonly active: () => boolean
		readonly signal: AbortSignal
		readonly event?: (event: Schema.JsonObject) => void
		readonly complete?: () => void
	},
	settle: (counts?: ProviderTokenCounts) => Promise<void>,
) => {
	const upstream = body.getReader()
	let cancelled = false
	let abort: (() => void) | undefined
	const cancelUpstream = () => {
		void upstream.cancel().catch(() => undefined)
	}
	const stop = () => {
		if (abort !== undefined) {
			options.signal.removeEventListener("abort", abort)
		}
		cancelUpstream()
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
	const eventFrom = makeEventReader()
	let buffered = ""
	let scanned = 0
	let lineStart = 0
	let frameBytes = 0
	let started = false
	let ended = false
	let skipLineFeed = false
	let usage: Schema.JsonObject = {}
	let sawTerminalDelta = false
	let chatStopped = false
	let chatFailed = false
	let terminalOutput: number | undefined
	const isChatCompletion = provider === "openai-completions"
	const nextFrame = async () => {
		for (;;) {
			if (!started && buffered.length > 0) {
				started = true
				lineStart = buffered.startsWith("\uFEFF") ? 1 : 0
			}
			if (skipLineFeed && scanned === 0 && buffered.startsWith("\n")) {
				buffered = buffered.slice(1)
				skipLineFeed = false
			}
			for (; scanned < buffered.length; scanned += 1) {
				const newline = buffered[scanned]
				if (skipLineFeed) {
					skipLineFeed = false
					if (newline === "\n") {
						lineStart = scanned + 1
						continue
					}
				}
				if (newline !== "\n" && newline !== "\r") {
					const unit = buffered.charCodeAt(scanned)
					if (unit >= 0xd8_00 && unit <= 0xdb_ff) {
						// The streaming decoder only emits complete Unicode scalars.
						frameBytes += 4
						scanned += 1
					} else {
						frameBytes += unit < 0x80 ? 1 : unit < 0x8_00 ? 2 : 3
					}
					if (frameBytes > MAX_NATIVE_REQUEST_BYTES) {
						throw new Error("The provider sent an oversized stream frame.")
					}
					continue
				}
				const blank = scanned === lineStart
				if (newline === "\r") {
					if (buffered[scanned + 1] === "\n") {
						scanned += 1
					} else {
						skipLineFeed = scanned + 1 === buffered.length
					}
				}
				// Charge a complete CRLF for every CR so a split delimiter has the same limit.
				frameBytes += newline === "\r" ? 2 : 1
				if (frameBytes > MAX_NATIVE_REQUEST_BYTES) {
					throw new Error("The provider sent an oversized stream frame.")
				}
				lineStart = scanned + 1
				if (blank) {
					const frame = buffered.slice(0, lineStart).replaceAll(/\r(?!\n)/gu, "\r\n")
					const bytes = encode.encode(frame)
					buffered = buffered.slice(lineStart)
					scanned = 0
					lineStart = 0
					frameBytes = 0
					return { frame, bytes }
				}
			}
			if (ended) {
				if (buffered.trim() !== "") {
					throw new Error("The provider ended a partial stream frame.")
				}
				return undefined
			}
			const read = await upstream.read()
			ended = read.done === true
			buffered += ended ? decoder.decode() : decoder.decode(read.value, { stream: true })
		}
	}
	const observeChatFrame = (event: Schema.JsonObject) => {
		const error = event["error"]
		chatFailed ||= event["type"] === "error" || (error !== undefined && error !== null)
		if (isObject(event["usage"])) {
			usage = event["usage"]
		}
		const choices = event["choices"]
		let hasFinishReason = false
		if (Array.isArray(choices)) {
			for (const choice of choices as ReadonlyArray<unknown>) {
				const reason = isObject(choice) ? choice["finish_reason"] : undefined
				hasFinishReason ||= typeof reason === "string"
				chatStopped = reason === "stop"
			}
		}
		return hasFinishReason
	}
	const finishChat = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		frame: Uint8Array,
	) => {
		// A client can close on finish_reason. Retain the terminal frames until the
		// provider's following usage trailer has been read and its receipt settled.
		const tail = [frame]
		let tailBytes = frame.byteLength
		let doneFrame = false
		for (;;) {
			const next = await nextFrame()
			if (cancelled) {
				return
			}
			if (!options.active()) {
				throw new Error("The engine step has ended.")
			}
			if (next === undefined) {
				break
			}
			tailBytes += next.bytes.byteLength
			if (tailBytes > MAX_NATIVE_REQUEST_BYTES) {
				throw new Error("The provider sent an oversized stream tail.")
			}
			tail.push(next.bytes)
			const event = eventFrom(next.frame)
			if (event === "done") {
				doneFrame = true
				break
			}
			if (event !== undefined) {
				options.event?.(event)
				observeChatFrame(event)
			}
		}
		await settle(chatCompletionCounts(usage))
		if (cancelled) {
			return
		}
		if (!options.active()) {
			throw new Error("The engine step has ended.")
		}
		if (doneFrame || (chatStopped && !chatFailed)) {
			options.complete?.()
		}
		for (const bytes of tail) {
			controller.enqueue(bytes)
		}
		controller.close()
		stop()
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			abort = () => {
				cancelled = true
				stop()
				void settle().catch(() => undefined)
				controller.error(options.signal.reason)
			}
			if (options.signal.aborted) {
				abort()
			} else {
				options.signal.addEventListener("abort", abort, { once: true })
			}
		},
		async pull(controller) {
			try {
				if (!options.active()) {
					throw new Error("The engine step has ended.")
				}
				const next = await nextFrame()
				if (cancelled) {
					return
				}
				if (!options.active()) {
					throw new Error("The engine step has ended.")
				}
				if (next === undefined) {
					await settle()
					if (!cancelled) {
						stop()
						controller.close()
					}
					return
				}
				const { frame, bytes } = next
				const event = eventFrom(frame)
				if (event === "done" && isChatCompletion) {
					await settle()
					if (!cancelled) {
						if (!options.active()) {
							throw new Error("The engine step has ended.")
						}
						options.complete?.()
						controller.enqueue(bytes)
						controller.close()
						stop()
					}
					return
				}
				if (event !== undefined && event !== "done") {
					options.event?.(event)
					const type = event["type"]
					const part = event["message"]
					if (isChatCompletion && observeChatFrame(event)) {
						await finishChat(controller, bytes)
						return
					}
					if (type === "message_start" && isObject(part) && isObject(part["usage"])) {
						usage = part["usage"]
						sawTerminalDelta = false
						terminalOutput = undefined
					}
					const delta = event["usage"]
					if (type === "message_delta") {
						const stop = event["delta"]
						const hasStopReason = isObject(stop) && typeof stop["stop_reason"] === "string"
						const output = isObject(delta) ? delta["output_tokens"] : undefined
						if (hasStopReason || (sawTerminalDelta && output !== undefined)) {
							terminalOutput = tokenCount(output)
						}
						sawTerminalDelta ||= hasStopReason
						if (isObject(delta)) {
							usage = Object.fromEntries([
								...Object.entries(usage),
								...Object.entries(delta).filter(([, count]) => count !== null),
							])
						}
					}
					const native = event["response"]
					if (isObject(native) && isObject(native["usage"])) {
						usage = native["usage"]
					}
					if (
						type === "message_stop" ||
						type === "response.completed" ||
						type === "response.incomplete" ||
						type === "response.failed"
					) {
						const counts =
							type === "message_stop"
								? provider === "anthropic"
									? anthropicCounts(usage, terminalOutput)
									: undefined
								: provider === "openai"
									? openAICounts(
											usage["input_tokens"],
											usage["output_tokens"],
											usage["input_tokens_details"],
										)
									: undefined
						await settle(counts)
						if (cancelled) {
							return
						}
						if (!options.active()) {
							throw new Error("The engine step has ended.")
						}
						if (type !== "response.failed") {
							options.complete?.()
						}
						controller.enqueue(bytes)
						controller.close()
						stop()
						return
					}
				}
				controller.enqueue(bytes)
			} catch (error) {
				cancelUpstream()
				await settle().catch(() => undefined)
				if (!cancelled) {
					stop()
					controller.error(error)
				}
			}
		},
		async cancel() {
			cancelled = true
			stop()
			await settle().catch(() => undefined)
		},
	})
}
