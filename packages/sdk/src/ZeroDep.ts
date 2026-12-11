import { parseJsonAs } from "./JsonParse.ts"
import { ERROR_CODES } from "./ErrorCodes.ts"
import { CheckfuFetchError, createFetchClient, operationUrl } from "./Fetch.ts"
import type { FetchClient, FetchInputArgs, FetchResult, JsonOperationId } from "./Fetch.ts"
import { defineTool, isLocalToolJsonObject, runWithLocalTools } from "./LocalTools.ts"
import type {
	ErasedLocalToolDefinition,
	LocalToolContext,
	LocalToolDefinition,
	LocalToolEvent,
	LocalToolJsonObject,
	LocalToolJsonPrimitive,
	LocalToolJsonValue,
	LocalToolOutgoingEvent,
	LocalToolRunRecord,
	LocalToolSessionClient,
	RunWithLocalToolsResult,
} from "./LocalTools.ts"
import {
	emptySessionFold,
	foldSessionEvent,
	foldSessionEvents,
	outstandingCalls,
	startsQueuedTurn,
} from "./SessionFold.ts"

export {
	CheckfuFetchError,
	ERROR_CODES,
	createFetchClient,
	defineTool,
	emptySessionFold,
	foldSessionEvent,
	foldSessionEvents,
	isLocalToolJsonObject,
	operationUrl,
	outstandingCalls,
	runWithLocalTools,
	startsQueuedTurn,
}
export type {
	ErasedLocalToolDefinition,
	FetchClient,
	FetchInputArgs,
	FetchResult,
	JsonOperationId,
	LocalToolContext,
	LocalToolDefinition,
	LocalToolEvent,
	LocalToolJsonObject,
	LocalToolJsonPrimitive,
	LocalToolJsonValue,
	LocalToolOutgoingEvent,
	LocalToolRunRecord,
	LocalToolSessionClient,
	RunWithLocalToolsResult,
}

export interface CheckfuLiteOptions {
	readonly apiKey?: string
	readonly sessionToken?: string
	readonly baseURL?: string
	readonly fetch?: typeof globalThis.fetch
	readonly headers?: Readonly<Record<string, string>>
	readonly maxRetries?: number
	readonly retryBaseDelayMs?: number
	readonly timeoutMs?: number
}

export interface SseFrame {
	readonly id: string | null
	readonly event: string | null
	readonly data: string
}

const DEFAULT_BASE_URL = "https://api.checkfu.com"
const RETRYABLE_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504])

const normalizeBaseUrl = (raw: string): string => {
	const trimmed = raw.replace(/\/+$/u, "")
	return trimmed.endsWith("/v1") ? trimmed.slice(0, -3) : trimmed
}

const sleepMs = (ms: number): Promise<void> =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms)
	})

const timingSafeEqualBytes = (a: Uint8Array, b: Uint8Array): boolean => {
	if (a.byteLength !== b.byteLength) {
		return false
	}
	let diff = 0
	for (let i = 0; i < a.byteLength; i += 1) {
		diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
	}
	return diff === 0
}

const hexToBytes = (hex: string): Uint8Array | null => {
	if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(hex)) {
		return null
	}
	const out = new Uint8Array(hex.length / 2)
	for (let i = 0; i < out.length; i += 1) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
	}
	return out
}

/**
 * Zero-dependency Web Crypto HMAC-SHA256 webhook signature verification (`v1=<hex>`).
 */
export const verifyWebhookSignatureLite = async (input: {
	readonly body: string | Uint8Array
	readonly signatureHeader: string
	readonly timestampHeader: string
	readonly secret: string
	readonly toleranceSeconds?: number
	readonly nowSeconds?: number
}): Promise<boolean> => {
	const timestamp = Number(input.timestampHeader)
	const nowSec = input.nowSeconds ?? Math.floor(Date.now() / 1000)
	const tolerance = input.toleranceSeconds ?? 300
	if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > tolerance) {
		return false
	}
	const bodyText =
		typeof input.body === "string" ? input.body : new TextDecoder().decode(input.body)
	const payload = new TextEncoder().encode(`${input.timestampHeader}.${bodyText}`)
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(input.secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	)
	const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload))
	const candidates = input.signatureHeader
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.startsWith("v1="))
		.map((part) => hexToBytes(part.slice(3)))
	return candidates.some(
		(candidate) => candidate !== null && timingSafeEqualBytes(expected, candidate),
	)
}

/**
 * Zero-dependency Fetch client for the Checkfu API (`@checkfu/sdk/lite`).
 * Imports zero Effect modules at runtime so edge runtimes, browsers, and Node/Bun scripts
 * pay zero dependency overhead while retaining full TypeScript types from Forge OpenAPI routes.
 */
export class CheckfuLite {
	readonly baseURL: string
	readonly #fetchImpl: typeof globalThis.fetch
	readonly #headers: Readonly<Record<string, string>>
	readonly #maxRetries: number
	readonly #retryBaseDelayMs: number
	readonly #timeoutMs: number
	readonly #client: FetchClient

	constructor(options: CheckfuLiteOptions = {}) {
		this.baseURL = normalizeBaseUrl(options.baseURL ?? DEFAULT_BASE_URL)
		this.#maxRetries = Math.max(0, options.maxRetries ?? 2)
		this.#retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 200)
		this.#timeoutMs = Math.max(100, options.timeoutMs ?? 60_000)
		const token = options.sessionToken ?? options.apiKey
		this.#headers = {
			...(options.headers ?? {}),
			...(token === undefined || token.length === 0 ? {} : { authorization: `Bearer ${token}` }),
		}
		const baseFetch: typeof globalThis.fetch =
			options.fetch ?? ((input, init) => globalThis.fetch(input, init))
		this.#fetchImpl = async (input, init) => {
			const rawUrl = typeof input === "string" ? input : "href" in input ? input.href : input.url
			const resolvedUrl =
				rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
					? rawUrl
					: `${this.baseURL}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`
			const method = (init?.method ?? "GET").toUpperCase()
			const reqHeaders = new Headers(init?.headers)
			const canRetry =
				method === "GET" ||
				method === "HEAD" ||
				method === "PUT" ||
				method === "DELETE" ||
				reqHeaders.has("idempotency-key")
			let attempt = 0
			for (;;) {
				const controller = new AbortController()
				const callerSignal = init?.signal
				const onCallerAbort = () => controller.abort(callerSignal?.reason)
				if (callerSignal !== undefined && callerSignal !== null) {
					if (callerSignal.aborted) {
						controller.abort(callerSignal.reason)
					} else {
						callerSignal.addEventListener("abort", onCallerAbort, { once: true })
					}
				}
				const timer = setTimeout(
					() => controller.abort(new Error("Request timed out")),
					this.#timeoutMs,
				)
				try {
					const { mode: _mode, ...restInit } = init ?? {}
					const response = await baseFetch(resolvedUrl, {
						...restInit,
						signal: controller.signal,
					})
					if (
						!RETRYABLE_STATUSES.has(response.status) ||
						!canRetry ||
						attempt >= this.#maxRetries
					) {
						return response
					}
					attempt += 1
				} catch (error) {
					if (!canRetry || attempt >= this.#maxRetries || callerSignal?.aborted) {
						throw error
					}
					attempt += 1
				} finally {
					clearTimeout(timer)
					if (callerSignal !== undefined && callerSignal !== null) {
						callerSignal.removeEventListener("abort", onCallerAbort)
					}
				}
				if (this.#retryBaseDelayMs > 0) {
					await sleepMs(this.#retryBaseDelayMs * 2 ** (attempt - 1))
				}
			}
		}
		this.#client = createFetchClient({
			fetch: this.#fetchImpl,
			headers: this.#headers,
		})
	}

	request<Op extends JsonOperationId>(
		operationId: Op,
		...input: FetchInputArgs<Op>
	): Promise<FetchResult<Op>> {
		return this.#client(operationId, ...input)
	}

	/**
	 * Streams Server-Sent Events from any Checkfu streaming path using native Fetch + ReadableStream.
	 */
	async *streamSse(
		path: string,
		options?: { readonly lastEventId?: string; readonly signal?: AbortSignal },
	): AsyncGenerator<SseFrame> {
		const headers = new Headers(this.#headers)
		headers.set("accept", "text/event-stream")
		if (options?.lastEventId !== undefined) {
			headers.set("last-event-id", options.lastEventId)
		}
		const response = await this.#fetchImpl(path, {
			method: "GET",
			headers,
			...(options?.signal === undefined ? {} : { signal: options.signal }),
		})
		if (!response.ok) {
			throw new CheckfuFetchError(
				response.status,
				null,
				`SSE stream ${path} failed with HTTP ${response.status}.`,
			)
		}
		if (response.body === null) {
			return
		}
		const reader = response.body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""
		try {
			for (;;) {
				const chunk = await reader.read()
				if (chunk.done) {
					break
				}
				buffer += decoder.decode(chunk.value, { stream: true })
				let boundary = buffer.indexOf("\n\n")
				while (boundary !== -1) {
					const rawBlock = buffer.slice(0, boundary)
					buffer = buffer.slice(boundary + 2)
					let id: string | null = null
					let event: string | null = null
					const dataLines: Array<string> = []
					for (const line of rawBlock.split(/\r?\n/u)) {
						if (line.startsWith("id:")) {
							id = line.slice(3).trim()
						} else if (line.startsWith("event:")) {
							event = line.slice(6).trim()
						} else if (line.startsWith("data:")) {
							dataLines.push(line.slice(5).trimStart())
						}
					}
					if (dataLines.length > 0) {
						yield { id, event, data: dataLines.join("\n") }
					}
					boundary = buffer.indexOf("\n\n")
				}
			}
		} finally {
			reader.releaseLock()
		}
	}

	/**
	 * Executes a prompt against a session using in-process local tools over `requires_action`.
	 */
	runWithLocalTools(options: {
		readonly sessionId: string
		readonly prompt: string
		readonly tools: ReadonlyArray<ErasedLocalToolDefinition>
		readonly maxIterations?: number
		readonly pollIntervalMs?: number
		readonly signal?: AbortSignal
	}): Promise<RunWithLocalToolsResult> {
		const adapter: LocalToolSessionClient = {
			sendEvent: async (sessionId, event) => {
				const response = await this.#fetchImpl(
					`/v1/sessions/${encodeURIComponent(sessionId)}/events`,
					{
						method: "POST",
						headers: { ...this.#headers, "content-type": "application/json" },
						body: JSON.stringify({ events: [event] }),
						...(options.signal === undefined ? {} : { signal: options.signal }),
					},
				)
				if (!response.ok) {
					throw new CheckfuFetchError(
						response.status,
						null,
						`Failed to send session event (HTTP ${response.status}).`,
					)
				}
			},
			listEvents: async (sessionId, afterSeq) => {
				const query = afterSeq === undefined ? "" : `?page=${encodeURIComponent(String(afterSeq))}`
				const response = await this.#fetchImpl(
					`/v1/sessions/${encodeURIComponent(sessionId)}/events${query}`,
					{
						method: "GET",
						headers: this.#headers,
						...(options.signal === undefined ? {} : { signal: options.signal }),
					},
				)
				if (!response.ok) {
					throw new CheckfuFetchError(
						response.status,
						null,
						`Failed to list session events (HTTP ${response.status}).`,
					)
				}
				const payload = parseJsonAs<{ readonly data?: ReadonlyArray<LocalToolEvent> }>(
					await response.text(),
				)
				return payload.data ?? []
			},
		}
		return runWithLocalTools(adapter, options)
	}
}

export const createCheckfuClient = (options?: CheckfuLiteOptions): CheckfuLite =>
	new CheckfuLite(options)
