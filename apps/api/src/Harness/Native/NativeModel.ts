import { SessionId } from "@checkfu/domain/Session/Session.id"
import { createProviderModels, modelPriceEvidence } from "@checkfu/pi-providers/runtime"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { MAX_NATIVE_REQUEST_BYTES } from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import type { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { requestCost, snapshotRequestPricing } from "../../Pi/PiRequestPricing.ts"
import { readNativeBody } from "./NativeBody.ts"
import * as Schema from "effect/Schema"
import * as Sse from "effect/encoding/Sse"
import type { ModelUsageRecorder, SettleUsageInput } from "../../Pi/ModelUsageCalls.ts"
import type { RuntimeResponsePreview } from "../TurnPreviews.ts"

type NativeProvider = "openai" | "anthropic"
type Counts = { [K in keyof typeof emptyTokenCounts]: number }
const isObject = Schema.is(Schema.JsonObject)
const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const encode = new TextEncoder()

const catalogConfig = { env: {} }
let catalog: ReturnType<typeof createProviderModels> | undefined
export const nativeModelPrice = (provider: NativeProvider, model: string): ModelPricingSnapshot => {
	catalog ??= createProviderModels(catalogConfig)
	const entry = catalog.getModel(provider, model)
	return entry === undefined
		? { type: "unknown", reason: "unlisted_model" }
		: snapshotRequestPricing(entry, modelPriceEvidence(catalogConfig, entry))
}

export interface NativeModelBinding {
	readonly provider: NativeProvider
	readonly endpoint: string
	readonly key: string
}

export interface NativeModelScope {
	readonly session: string
	readonly turn: number
	readonly model: string
	readonly pricing: ModelPricingSnapshot
	readonly history: NativeStepRequest["history"]
	readonly names: ReadonlySet<string>
	readonly active: () => boolean
	readonly signal: AbortSignal
	readonly record: ModelUsageRecorder
	readonly observed: (usage: Pick<SettleUsageInput, "input_tokens" | "output_tokens">) => void
	readonly startPreview?: () =>
		| (RuntimeResponsePreview & { readonly complete: () => void })
		| undefined
}

const allowedTool = (value: unknown, names: ReadonlySet<string>): value is Schema.JsonObject =>
	isObject(value) && typeof value["name"] === "string" && names.has(value["name"])

const openAIFields = [
	"model",
	"input",
	"instructions",
	"stream",
	"reasoning",
	"max_output_tokens",
	"temperature",
	"top_p",
	"text",
	"truncation",
	"include",
	"prompt_cache_key",
]
const anthropicFields = [
	"model",
	"messages",
	"system",
	"stream",
	"max_tokens",
	"thinking",
	"output_config",
	"temperature",
	"top_p",
	"top_k",
]

const providerBody = (
	body: Schema.JsonObject,
	scope: NativeModelScope,
	provider: NativeProvider,
) => {
	if (body["model"] !== scope.model || body["stream"] !== true) {
		return undefined
	}
	const fields = provider === "openai" ? openAIFields : anthropicFields
	const payload = Object.fromEntries(Object.entries(body).filter(([name]) => fields.includes(name)))
	const tools = Schema.is(Schema.Array(Schema.Json))(body["tools"])
		? body["tools"].filter(
				(tool) =>
					allowedTool(tool, scope.names) &&
					(provider === "openai"
						? tool["type"] === "function" && isObject(tool["parameters"])
						: (tool["type"] === undefined || tool["type"] === "custom") &&
							isObject(tool["input_schema"])),
			)
		: []
	if (provider === "openai") {
		return { ...payload, tools, tool_choice: "auto", parallel_tool_calls: false, store: false }
	}
	const messages: unknown = payload["messages"]
	if (!Schema.is(Schema.Array(Schema.JsonObject))(messages)) {
		return undefined
	}
	// The SDK's native transcript holds this turn. The broker adds Checkfu's
	// published dialogue to each provider request with its original roles.
	const prefix: Array<Schema.JsonObject> = scope.history.map(({ role, text: content }) => ({
		role,
		content,
	}))
	return {
		...payload,
		messages: prefix.concat(messages),
		tools,
		...(tools.length > 0 ? { tool_choice: { type: "auto", disable_parallel_tool_use: true } } : {}),
	}
}

const costOf = (pricing: ModelPricingSnapshot, counts: Counts | undefined) =>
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

const openAICounts = (usage: Schema.JsonObject): Counts | undefined => {
	const input = tokenCount(usage["input_tokens"])
	const output = tokenCount(usage["output_tokens"])
	const details = usage["input_tokens_details"]
	const cached = isObject(details) ? (tokenCount(details["cached_tokens"]) ?? 0) : 0
	return input === undefined || output === undefined || cached > input
		? undefined
		: {
				...emptyTokenCounts,
				input_tokens: input - cached,
				output_tokens: output,
				cache_read_input_tokens: cached,
			}
}

const optionalTokenCount = (value: unknown): number | undefined =>
	value === undefined || value === null ? 0 : tokenCount(value)

const anthropicCounts = (
	usage: Schema.JsonObject,
	output: number | undefined,
): Counts | undefined => {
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

const validateOutputItem = (item: unknown, names: ReadonlySet<string>) => {
	if (
		!isObject(item) ||
		(item["type"] === "function_call"
			? !allowedTool(item, names)
			: !["message", "reasoning"].some((kind) => kind === item["type"]))
	) {
		throw new Error("Codex provider returned an item outside the admitted tool catalog.")
	}
}

const validateOutput = (event: Schema.JsonObject, names: ReadonlySet<string>) => {
	if (
		event["type"] === "response.output_item.added" ||
		event["type"] === "response.output_item.done"
	) {
		validateOutputItem(event["item"], names)
	}
	const native = event["response"]
	if (isObject(native)) {
		const output = native["output"]
		if (Schema.is(Schema.Array(Schema.Json))(output)) {
			for (const item of output) {
				validateOutputItem(item, names)
			}
		}
	}
	const message = event["message"]
	if (event["type"] === "message_start" && isObject(message)) {
		const content = message["content"]
		if (content !== undefined && !Schema.is(Schema.Tuple([]))(content)) {
			throw new Error("Claude provider returned content before the stream began.")
		}
	}
	if (event["type"] === "content_block_start") {
		const block = event["content_block"]
		if (
			!isObject(block) ||
			(block["type"] === "tool_use"
				? !allowedTool(block, names)
				: !["text", "thinking", "redacted_thinking"].some((kind) => kind === block["type"]))
		) {
			throw new Error("Claude provider returned a block outside the admitted tool catalog.")
		}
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
	return (frame: string): Schema.JsonObject | undefined => {
		payload = ""
		const invalid = parser.feed(frame)
		if (invalid !== undefined) {
			throw invalid
		}
		return payload === "" || payload.trim() === "[DONE]" ? undefined : decodeObject(payload)
	}
}

const previewPartLimit = 128
const previewIndex = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value < previewPartLimit

const observePreview = (scope: NativeModelScope, active: () => boolean) => {
	const start = scope.startPreview
	let response = start?.()
	if (response === undefined) {
		return undefined
	}
	const assistantItems = new Set<string>()
	const textBlocks = new Set<number>()
	const parts = new Map<string, number>()
	let lastAssistantItem: string | undefined
	let finalAnswer = false
	const openAIText = (itemId: string, index: number, text: string) => {
		const key = `${itemId}/${index}`
		let part = parts.get(key)
		if (part === undefined) {
			if (parts.size >= previewPartLimit) {
				return
			}
			part = parts.size
			parts.set(key, part)
			if (lastAssistantItem !== undefined && lastAssistantItem !== itemId) {
				response?.text(part, "\n\n")
			}
			lastAssistantItem = itemId
		}
		response?.text(part, text)
	}
	return {
		event: (event: Schema.JsonObject) => {
			if (!active()) {
				return
			}
			if (event["type"] === "response.output_item.added") {
				const item = event["item"]
				if (
					isObject(item) &&
					item["type"] === "message" &&
					item["role"] === "assistant" &&
					typeof item["id"] === "string" &&
					item["id"].length <= 128
				) {
					const phase = item["phase"]
					if (phase === "final_answer" && !finalAnswer) {
						finalAnswer = true
						if (parts.size > 0) {
							response = start?.()
						}
						parts.clear()
						assistantItems.clear()
						lastAssistantItem = undefined
					}
					if (
						(phase === "final_answer" || (!finalAnswer && phase !== "commentary")) &&
						assistantItems.size < previewPartLimit
					) {
						assistantItems.add(item["id"])
					}
				}
				if (isObject(item) && item["type"] === "reasoning") {
					response?.thinking()
				}
			}
			if (
				event["type"] === "response.output_item.done" &&
				isObject(event["item"]) &&
				typeof event["item"]["id"] === "string"
			) {
				assistantItems.delete(event["item"]["id"])
			}
			if (
				event["type"] === "response.output_text.delta" &&
				typeof event["item_id"] === "string" &&
				assistantItems.has(event["item_id"]) &&
				previewIndex(event["content_index"]) &&
				typeof event["delta"] === "string" &&
				event["delta"] !== ""
			) {
				openAIText(event["item_id"], event["content_index"], event["delta"])
			}
			const index = event["index"]
			if (!previewIndex(index)) {
				return
			}
			if (event["type"] === "content_block_stop") {
				textBlocks.delete(index)
			}
			const block = event["content_block"]
			if (event["type"] === "content_block_start" && isObject(block)) {
				if (block["type"] === "text") {
					textBlocks.add(index)
				}
				if (block["type"] === "thinking" || block["type"] === "redacted_thinking") {
					response?.thinking()
				}
			}
			const delta = event["delta"]
			if (
				event["type"] === "content_block_delta" &&
				textBlocks.has(index) &&
				isObject(delta) &&
				delta["type"] === "text_delta" &&
				typeof delta["text"] === "string"
			) {
				response?.text(index, delta["text"])
			}
		},
		complete: () => {
			if (active()) {
				response?.complete()
			}
		},
	}
}

const meteredStream = (
	body: ReadableStream<Uint8Array>,
	provider: NativeProvider,
	scope: NativeModelScope,
	settle: (counts?: Counts) => Promise<void>,
	signal: AbortSignal,
) => {
	const upstream = body.getReader()
	let cancelled = false
	const previews = observePreview(scope, () => !cancelled && !signal.aborted && scope.active())
	const cancelUpstream = () => {
		void upstream.cancel().catch(() => undefined)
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
	let terminalOutput: number | undefined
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
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				if (!scope.active()) {
					throw new Error("The engine step has ended.")
				}
				const next = await nextFrame()
				if (next === undefined) {
					await settle()
					controller.close()
					return
				}
				const { frame, bytes } = next
				const event = eventFrom(frame)
				if (event !== undefined) {
					validateOutput(event, scope.names)
					previews?.event(event)
					const type = event["type"]
					const part = event["message"]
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
									? openAICounts(usage)
									: undefined
						await settle(counts)
						if (type !== "response.failed") {
							previews?.complete()
						}
						controller.enqueue(bytes)
						controller.close()
						cancelUpstream()
						return
					}
				}
				controller.enqueue(bytes)
			} catch (error) {
				cancelUpstream()
				await settle().catch(() => undefined)
				controller.error(error)
			}
		},
		async cancel() {
			cancelled = true
			cancelUpstream()
			await settle().catch(() => undefined)
		},
	})
}

export const makeNativeModel = (binding: NativeModelBinding, scope: NativeModelScope) => {
	let meteringFailed = false
	let inFlight = false
	return async (request: Request): Promise<Response> => {
		const signal = AbortSignal.any([request.signal, scope.signal])
		const raw = await readNativeBody(request, signal)
		if (raw === null) {
			return new Response(null, { status: 413 })
		}
		const body = providerBody(decodeObject(raw), scope, binding.provider)
		if (body === undefined || !scope.active()) {
			return new Response(null, { status: 403 })
		}
		if (inFlight || meteringFailed) {
			return new Response(null, { status: 409 })
		}
		inFlight = true
		const session_id = SessionId.make(scope.session)
		const request_id = crypto.randomUUID()
		const record = scope.record
		try {
			await record.begin({
				session_id,
				request_id,
				turn: scope.turn,
				provider: binding.provider,
				model: scope.model,
				pricing_json: JSON.stringify(scope.pricing),
			})
		} catch {
			meteringFailed = true
			inFlight = false
			return new Response(null, { status: 502 })
		}
		let settlement: Promise<void> | undefined
		let dispatched = false
		const settle = (counts?: Counts) =>
			(settlement ??= record
				.settle({
					session_id,
					request_id,
					usage_known: !dispatched || counts !== undefined,
					...(counts ?? emptyTokenCounts),
					cost: dispatched
						? costOf(scope.pricing, counts)
						: { type: "cancelled_before_dispatch", micro_usd: 0 },
				})
				.then(() => {
					if (counts !== undefined) {
						scope.observed(counts)
					}
				})
				.catch((error: unknown) => {
					meteringFailed = true
					throw error
				})
				.finally(() => {
					inFlight = false
				}))
		if (!scope.active() || signal.aborted) {
			await settle()
			return new Response(null, { status: 403 })
		}
		const headers = new Headers({ "content-type": "application/json", accept: "text/event-stream" })
		if (binding.provider === "openai") {
			headers.set("authorization", `Bearer ${binding.key}`)
		} else {
			headers.set("x-api-key", binding.key)
			headers.set("anthropic-version", "2023-06-01")
		}
		try {
			dispatched = true
			const upstream = await fetch(binding.endpoint, {
				method: "POST",
				body: JSON.stringify(body),
				headers,
				signal,
				redirect: "manual",
			})
			if (
				!upstream.ok ||
				upstream.body === null ||
				upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
					"text/event-stream"
			) {
				void upstream.body?.cancel().catch(() => undefined)
				await settle()
				return new Response(null, { status: 502 })
			}
			return new Response(meteredStream(upstream.body, binding.provider, scope, settle, signal), {
				headers: { "content-type": "text/event-stream" },
			})
		} catch (error) {
			await settle()
			throw error
		}
	}
}
