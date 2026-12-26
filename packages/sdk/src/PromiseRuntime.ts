import { fieldPath } from "./FieldPath.ts"
import { errorBodyLimit } from "./ErrorBodyLimit.ts"
import type { SessionTransportOptions } from "./SessionSocket.ts"
import {
	APIConnectionError,
	APIUserAbortError,
	CheckfuError,
	PaginationCursorCycleError,
} from "./ErrorClasses.ts"
import { RESPONSE_DEFAULTS } from "./generated/ResponseDefaults.ts"
import { isJsonObject, jsonAs, parseJson } from "./JsonParse.ts"
import type { JsonObject, JsonValue } from "./JsonParse.ts"
import { applyDefaults } from "./ResponseDefaults.ts"
import { revealSecret } from "./SecretValue.ts"
import { streamSessionEvents } from "./SseStream.ts"
import type { SseStreamOptions, StreamSessionEventsParams } from "./SseStream.ts"
import { durationMillis } from "./TimeoutInput.ts"
import {
	abortedError,
	checkedKey,
	forbidIdempotencyKey,
	INVALID_TIMEOUT,
	linkSignals,
	readBodyText,
	readBoundedText,
	resolveCallIdempotencyKey,
	resolveRequiredIdempotencyKey,
	sendRequest,
	withKeyHeader,
} from "./PromiseTransport.ts"
import type {
	PreparedRequest,
	PromiseRequestOptions,
	TransportRequestOptions,
	PromiseSdkRuntime,
	ResponseReader,
	SentResponse,
} from "./PromiseTransport.ts"
import { invalidRequest, snapshotHeaders, validatePathSegment } from "./TransportCore.ts"
import type { HeaderMap, RetrySafety } from "./TransportCore.ts"

export type { PromiseRequestOptions, PromiseSdkRuntime }

/** Options for a session event stream. */
export interface PromiseStreamOptions extends SseStreamOptions, SessionTransportOptions {
	readonly signal?: AbortSignal | undefined
	/** Called once when the stream first opens, before any event is read. */
	readonly onOpen?:
		| ((status: 200 | 204, response: Response) => void | PromiseLike<void>)
		| undefined
}

export interface PromiseWithResponse<T> {
	readonly data: T
	readonly response: Response
	readonly status: number
	readonly headers: Headers
	readonly request_id: string | null
	readonly requestId: string | undefined
}

export interface PageEnvelope<Item> {
	readonly data: ReadonlyArray<Item>
	readonly next_page: string | null
	readonly prev_page?: string | null
}

const streamDisposal = new WeakMap<AbortController, AbortSignal>()
interface StreamOpening {
	owner?: symbol
	delivering?: boolean
	cancel: (() => Promise<void>) | undefined
}
const openingStreams = new WeakMap<Promise<unknown>, StreamOpening>()
const streamResponses = new WeakMap<
	EventStream<unknown>,
	Omit<PromiseWithResponse<never>, "data">
>()
const awaitedStreamOwner = Symbol()

export const isSignalAborted = (signal: AbortSignal | undefined): boolean =>
	signal?.aborted === true

const toHeaders = (headers: Readonly<Record<string, string>>): Headers => {
	const out = new Headers()
	for (const [key, value] of Object.entries(headers)) {
		out.set(key, value)
	}
	return out
}

export interface LazyPromiseResponse<T> {
	readonly data: T
	readonly status: number
	readonly headers: Readonly<Record<string, string>>
	readonly requestId: string | undefined
	readonly buildResponse: () => Promise<Response>
}

export class APIPromise<T> extends Promise<T> {
	readonly #promise: Promise<PromiseWithResponse<T> | LazyPromiseResponse<T>>
	#withResponsePromise: Promise<PromiseWithResponse<T>> | undefined

	static override get [Symbol.species](): PromiseConstructor {
		return Promise
	}

	constructor(promise: Promise<PromiseWithResponse<T> | LazyPromiseResponse<T>>) {
		super((resolve, reject) => {
			void promise.then((res) => {
				resolve(res.data)
			}, reject)
		})
		void this.catch(() => undefined)
		this.#promise = promise
	}

	withResponse(): Promise<PromiseWithResponse<T>> {
		this.#withResponsePromise ??= this.#promise.then(async (res) =>
			"buildResponse" in res
				? {
						data: res.data,
						response: await res.buildResponse(),
						status: res.status,
						headers: toHeaders(res.headers),
						request_id: res.requestId ?? null,
						requestId: res.requestId,
					}
				: res,
		)
		return this.#withResponsePromise
	}

	asResponse(): Promise<Response> {
		return this.withResponse().then((res) => res.response)
	}
}

export class CursorPage<Item, Fields = unknown> implements AsyncIterable<Item> {
	readonly data: ReadonlyArray<Item>
	readonly next_page: string | null
	declare readonly prev_page?: string | null
	readonly #fetchNext: (page: string) => Promise<CursorPage<Item, Fields> & Fields>
	readonly #requestedPage: string | undefined

	constructor(
		{ data, next_page, prev_page }: PageEnvelope<Item>,
		fetchNext: (page: string) => Promise<CursorPage<Item, Fields> & Fields>,
		requestedPage: string | undefined,
	) {
		this.data = data
		this.next_page = next_page
		if (prev_page !== undefined) {
			this.prev_page = prev_page
		}
		this.#fetchNext = fetchNext
		this.#requestedPage = requestedPage
	}

	/** A page that also holds `fields`, what the list answers beside its items and cursors. */
	static of<Item, Fields>(
		envelope: PageEnvelope<Item>,
		fields: Fields,
		fetchNext: (page: string) => Promise<CursorPage<Item, Fields> & Fields>,
		requestedPage: string | undefined,
	): CursorPage<Item, Fields> & Fields {
		return Object.assign(new CursorPage(envelope, fetchNext, requestedPage), fields)
	}

	getPaginatedItems(): ReadonlyArray<Item> {
		return this.data
	}

	hasNextPage(): boolean {
		return this.next_page !== null
	}

	async getNextPage(): Promise<CursorPage<Item, Fields> & Fields> {
		if (this.next_page === null) {
			throw new CheckfuError(
				"No next page expected. Check `.hasNextPage()` before calling `.getNextPage()`.",
			)
		}
		return this.#fetchNext(this.next_page)
	}

	async *iterPages(
		this: CursorPage<Item, Fields> & Fields,
	): AsyncGenerator<CursorPage<Item, Fields> & Fields, void, undefined> {
		const seen = new Set<string>(this.#requestedPage === undefined ? [] : [this.#requestedPage])
		let current = this
		yield current
		while (current.next_page !== null) {
			const next = current.next_page
			if (seen.has(next)) {
				throw new PaginationCursorCycleError({
					message: `Pagination cursor did not advance (${current.#requestedPage} -> ${next}).`,
				})
			}
			seen.add(next)
			current = await current.getNextPage()
			yield current
		}
	}

	async *[Symbol.asyncIterator](
		this: CursorPage<Item, Fields> & Fields,
	): AsyncGenerator<Item, void, undefined> {
		for await (const page of this.iterPages()) {
			for (const item of page.data) {
				yield item
			}
		}
	}
}

export class PagePromise<
	PageClass extends AsyncIterable<Item>,
	Item = PageClass extends AsyncIterable<infer Entry> ? Entry : never,
>
	extends APIPromise<PageClass>
	implements AsyncIterable<Item>
{
	async *[Symbol.asyncIterator](): AsyncGenerator<Item, void, undefined> {
		const firstPage = await this
		for await (const item of firstPage) {
			yield item
		}
	}
}

const completedEventRead = () => ({ value: undefined, done: true as const })

const eventStreamAborted = () => new APIUserAbortError({ message: "Event stream was aborted." })

const readableFrom = <T, Chunk>(
	source: AsyncIterable<T>,
	encode: (value: T) => Chunk,
): ReadableStream<Chunk> => {
	const iterator = source[Symbol.asyncIterator]()
	return new ReadableStream<Chunk>({
		async pull(streamController) {
			try {
				const step = await iterator.next()
				if (step.done) {
					streamController.close()
					return
				}
				streamController.enqueue(encode(step.value))
			} catch (error) {
				streamController.error(error)
			}
		},
		async cancel() {
			await iterator.return?.()
		},
	})
}

export class EventStream<T> implements AsyncIterable<T> {
	readonly controller: AbortController
	readonly #nextItem: () => Promise<IteratorResult<T, undefined>>
	readonly #close: () => Promise<void>
	#consumed = false

	constructor(
		controller: AbortController,
		nextItem: () => Promise<IteratorResult<T, undefined>>,
		close: () => Promise<void>,
	) {
		this.controller = controller
		this.#nextItem = nextItem
		this.#close = close
	}

	[Symbol.asyncIterator](): AsyncIterator<T, undefined> {
		if (this.#consumed) {
			throw new APIConnectionError({
				message: "Cannot iterate over a consumed EventStream; streams can only be read once.",
				transient: false,
			})
		}
		this.#consumed = true
		return {
			next: () => this.#nextItem(),
			return: async () => {
				await this.#close()
				return { value: undefined, done: true }
			},
		}
	}

	tee(): readonly [EventStream<T>, EventStream<T>] {
		type Result = IteratorResult<T, undefined>
		type Outcome =
			| { readonly kind: "result"; readonly result: Result }
			| { readonly kind: "error"; readonly error: unknown }
		type Waiter = (outcome: Outcome) => void
		type Step = { readonly subscribe: (waiter: Waiter) => () => void }

		const source = this[Symbol.asyncIterator]()
		const controller = this.controller
		const disposal = streamDisposal.get(controller)
		const leftQueue: Array<Step> = []
		const rightQueue: Array<Step> = []
		let leftClosed = false
		let rightClosed = false

		const pullIntoBoth = (): void => {
			let outcome: Outcome | undefined
			const waiters = new Set<Waiter>()
			const publish = (value: Outcome): void => {
				outcome = value
				for (const waiter of waiters) {
					waiter(value)
				}
				waiters.clear()
			}
			const step: Step = {
				subscribe(waiter) {
					if (outcome === undefined) {
						waiters.add(waiter)
					} else {
						waiter(outcome)
					}
					return () => {
						waiters.delete(waiter)
					}
				},
			}
			void source.next().then(
				(result) => publish({ kind: "result", result }),
				(error: unknown) => publish({ kind: "error", error }),
			)
			if (!leftClosed) {
				leftQueue.push(step)
			}
			if (!rightClosed) {
				rightQueue.push(step)
			}
		}

		const makeBranch = (queue: Array<Step>, isLeft: boolean): EventStream<T> => {
			let branchClosed = false
			const pending = new Set<() => void>()

			const nextBranch = async (): Promise<Result> => {
				if (branchClosed || isSignalAborted(disposal)) {
					queue.length = 0
					return completedEventRead()
				}
				if (controller.signal.aborted) {
					queue.length = 0
					throw eventStreamAborted()
				}
				if (queue.length === 0) {
					pullIntoBoth()
				}
				const head = queue.shift()
				if (head === undefined) {
					return completedEventRead()
				}
				const outcome = await new Promise<Outcome>((resolve) => {
					const closeRead = () => {
						unsubscribe()
						resolve(
							controller.signal.aborted
								? { kind: "error", error: eventStreamAborted() }
								: { kind: "result", result: completedEventRead() },
						)
					}
					pending.add(closeRead)
					const unsubscribe = head.subscribe((outcome) => {
						pending.delete(closeRead)
						if (controller.signal.aborted) {
							queue.length = 0
							resolve({ kind: "error", error: eventStreamAborted() })
						} else {
							resolve(outcome)
						}
					})
				})
				if (isSignalAborted(disposal)) {
					queue.length = 0
					return completedEventRead()
				}
				if (outcome.kind === "error") {
					throw outcome.error
				}
				if (branchClosed) {
					return completedEventRead()
				}
				if (controller.signal.aborted) {
					queue.length = 0
					throw eventStreamAborted()
				}
				return outcome.result
			}
			const closeBranch = async (): Promise<void> => {
				if (branchClosed) {
					return
				}
				branchClosed = true
				// Settle only this branch's reads. The other queue keeps its shared steps.
				for (const closeRead of pending) {
					closeRead()
				}
				pending.clear()
				queue.length = 0
				if (isLeft) {
					leftClosed = true
				} else {
					rightClosed = true
				}
				if (leftClosed && rightClosed) {
					await source.return?.()
				}
			}
			return new EventStream(controller, nextBranch, closeBranch)
		}

		return [makeBranch(leftQueue, true), makeBranch(rightQueue, false)] as const
	}

	toReadableStream(): ReadableStream<Uint8Array> {
		const encoder = new TextEncoder()
		return readableFrom(this, (event) => encoder.encode(`${JSON.stringify(event)}\n`))
	}

	toEventReadableStream(): ReadableStream<T> {
		return readableFrom(this, (event) => event)
	}
}

export class EventStreamPromise<T> implements Promise<EventStream<T>>, AsyncIterable<T> {
	readonly #promise: Promise<EventStream<T>>

	constructor(promise: Promise<EventStream<T>>) {
		this.#promise = promise
	}

	/** The open stream with the response that opened it. The stream reads that response's body, so `response` carries only its status and headers. */
	withResponse(): Promise<PromiseWithResponse<EventStream<T>>> {
		return this.then((stream) => {
			const opened = streamResponses.get(stream)
			if (opened === undefined) {
				throw new APIConnectionError({
					message: "The event stream has no opening response.",
					transient: false,
				})
			}
			return { data: stream, ...opened }
		})
	}

	asResponse(): Promise<Response> {
		return this.withResponse().then((res) => res.response)
	}

	then<TResult1 = EventStream<T>, TResult2 = never>(
		onfulfilled?: ((value: EventStream<T>) => TResult1 | PromiseLike<TResult1>) | null,
		onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		return this.#observeOpening(this.#promise.then(onfulfilled, onrejected))
	}

	catch<TResult = never>(
		onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
	): Promise<EventStream<T> | TResult> {
		return this.#observeOpening(this.#promise.catch(onrejected))
	}

	finally(onfinally?: (() => void) | null): Promise<EventStream<T>> {
		return this.#observeOpening(this.#promise.finally(onfinally))
	}

	#observeOpening<Value>(observed: Promise<Value>): Promise<Value> {
		const opening = openingStreams.get(this.#promise)
		if (opening?.cancel !== undefined && opening.owner === undefined) {
			opening.owner = awaitedStreamOwner
			opening.delivering = true
			return observed.finally(() => {
				opening.delivering = false
			})
		}
		return observed
	}

	[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
		const owner = Symbol()
		const leftOpening = Promise.withResolvers<undefined>()
		let claim: Promise<AsyncIterator<T, undefined> | undefined> | undefined
		let claimed: AsyncIterator<T, undefined> | undefined
		let leftBeforeClaim = false
		let stopped = false
		let closing: Promise<void> | undefined
		const claimStream = (stream: EventStream<T>): AsyncIterator<T, undefined> | undefined => {
			if (!leftBeforeClaim) {
				claimed = stream[Symbol.asyncIterator]()
			}
			return claimed
		}
		const source = (closeOnly = false) => {
			if (claim !== undefined) {
				return claim
			}
			const opening = openingStreams.get(this.#promise)
			if (opening?.cancel !== undefined) {
				opening.owner ??= owner
			}
			// Let an earlier Promise observer finish its same-turn continuation before claiming.
			claim =
				opening?.owner === awaitedStreamOwner
					? this.#promise.then(async (stream) => {
							await new Promise<void>((resume) => {
								setTimeout(resume, 0)
							})
							return closeOnly && opening.delivering === true ? undefined : claimStream(stream)
						})
					: this.#promise.then(claimStream)
			return claim
		}
		const iterator = (async function* (): AsyncGenerator<T, void, undefined> {
			try {
				const stream = await Promise.race([source(), leftOpening.promise])
				if (stream === undefined) {
					return
				}
				while (!stopped) {
					const step = await stream.next()
					if (stopped || step.done) {
						return
					}
					yield step.value
				}
			} catch (error) {
				if (!stopped) {
					throw error
				}
			} finally {
				stopped = true
			}
		})()

		const stopWaiting = (): void => {
			leftBeforeClaim = true
			leftOpening.resolve(undefined)
		}
		const stop = async (): Promise<void> => {
			if (closing !== undefined || stopped) {
				return closing
			}
			stopped = true
			const opening = openingStreams.get(this.#promise)
			if (opening?.cancel !== undefined) {
				opening.owner ??= owner
				if (opening.owner === owner) {
					void this.#promise.catch(() => undefined)
					closing = opening.cancel()
				} else {
					stopWaiting()
				}
			} else if (opening !== undefined || claimed !== undefined) {
				closing = source(true).then(
					async (stream) => {
						await stream?.return?.()
					},
					() => undefined,
				)
			} else {
				stopWaiting()
			}
			return closing
		}
		// Closing the source wakes a pending read before the generator processes its return.
		const complete = iterator.return.bind(iterator)
		iterator.return = async (value) => {
			await stop()
			return complete(value)
		}
		iterator.throw = async (error: unknown) => {
			await stop().catch(() => undefined)
			await complete(undefined)
			throw error
		}
		return iterator
	}

	get [Symbol.toStringTag](): string {
		return "EventStreamPromise"
	}
}

const settle = <T>(step: Promise<T>): Promise<void> =>
	step.then(
		() => undefined,
		() => undefined,
	)

const isBytes = <T>(value: T): value is T & Uint8Array =>
	Object.prototype.toString.call(value) === "[object Uint8Array]"

// An Effect Redacted value prints as "<redacted>", so sending one would send that text instead.
const isEffectRedacted = (value: unknown): boolean =>
	typeof value === "object" && value !== null && "~effect/Redacted" in value

/** JSON text for a request body; a `secret()` value is sent as the string it wraps. */
export const encodeJsonBody = (body: unknown): Uint8Array<ArrayBuffer> => {
	// Where each object sits in the body, so a refusal can name the field. The root holder has none.
	const paths = new WeakMap<object, ReadonlyArray<string | number>>()
	return new TextEncoder().encode(
		JSON.stringify(body, function (this: unknown, key: string, value: unknown) {
			const holder = typeof this === "object" && this !== null ? this : undefined
			// The value before its toJSON ran: a secret's toJSON hides the value it wraps.
			const descriptor =
				holder === undefined ? undefined : Object.getOwnPropertyDescriptor(holder, key)
			const original: unknown = descriptor === undefined ? value : descriptor.value
			const parent = holder === undefined ? undefined : paths.get(holder)
			const path =
				parent === undefined ? [] : [...parent, Array.isArray(holder) ? Number(key) : key]
			if (isEffectRedacted(original)) {
				throw invalidRequest(
					`Invalid request body: Expected a string or secret(value) from @checkfu/sdk\n  at ${fieldPath(path)}`,
				)
			}
			const sent = revealSecret(original) ?? value
			if (typeof sent === "object" && sent !== null) {
				paths.set(sent, path)
			}
			return sent
		}),
	)
}

const withoutKey = (body: JsonObject, key: string): JsonObject => {
	const { [key]: _omitted, ...rest } = body
	return rest
}

/** A result with the request ID the response carried, when it is an object. */
export type WithRequestId<T> = T extends ReadonlyArray<unknown> | Uint8Array
	? T
	: T extends object
		? T & { readonly _request_id?: string | null | undefined }
		: T

/** The item type of a page result. */
export type ItemOf<R> = R extends { readonly data: ReadonlyArray<infer T> }
	? T
	: R extends { readonly items: ReadonlyArray<infer T> }
		? T
		: never

const PAGE_KEYS = ["data", "next_page", "prev_page"] as const

/** What a list answers beside its items and cursors, such as the totals of a usage list. */
export type PageFields<R> = Omit<R, (typeof PAGE_KEYS)[number]>

/** A page of a list, with what the answer holds beside its items. */
export type PageOf<R> = CursorPage<ItemOf<R>, PageFields<R>> & PageFields<R>

/** Request options frozen at call time; a timeout is milliseconds, null, or marked invalid. */
export type RequestOptionsSnapshot<Options extends PromiseRequestOptions> = Omit<
	Options,
	"timeout"
> & { readonly timeout?: number | null | typeof INVALID_TIMEOUT | undefined }

/** Request options as given at call time, so later edits to the caller's objects change nothing. */
export const snapshotRequestOptions = <Options extends PromiseRequestOptions>(
	options: Options | undefined,
): RequestOptionsSnapshot<Options> | undefined => {
	if (options === undefined) {
		return undefined
	}
	const { timeout } = options
	const frozenTimeout =
		timeout === undefined || timeout === null || typeof timeout === "number"
			? timeout
			: (durationMillis(timeout) ?? INVALID_TIMEOUT)
	return {
		...options,
		headers: snapshotHeaders(options.headers),
		idempotencyKey: options.idempotencyKey,
		maxRetries: options.maxRetries,
		signal: options.signal,
		timeout: frozenTimeout,
	}
}

/** The operation a generated resource method calls. */
export interface OperationSpec {
	readonly id: string
	readonly method: string
	/** Path template such as `/v1/agents/{agent_id}`. */
	readonly path: string
	readonly safety: "idempotent" | "pre-commit-only" | "idempotency-key-gated"
	/** Whether the operation takes an idempotency key; absent means it refuses one. */
	readonly key?: "optional" | "required" | undefined
	/** Query parameter names, in the order they are sent. */
	readonly query?: ReadonlyArray<string> | undefined
}

type QueryScalar = string | number | boolean

/** A query parameter value: a scalar, or a list sent as repeated parameters. */
export type QueryValue = QueryScalar | null | ReadonlyArray<QueryScalar>

/** Query parameters by name. */
export type QueryInput = { readonly [name: string]: QueryValue | undefined }

const isQueryList = (value: QueryValue | undefined): value is ReadonlyArray<QueryScalar> =>
	Array.isArray(value)

export interface OperationInput {
	readonly path?: Readonly<Record<string, string | number>> | undefined
	readonly query?: QueryInput | undefined
	readonly body?: unknown
	/** A body field that names the path instead, left out of the body sent. */
	readonly omit?: string | undefined
}

const checkQueryNames = (
	id: string,
	names: ReadonlyArray<string>,
	query: QueryInput,
	otherwise = "",
): void => {
	const unknown = Object.entries(query).flatMap(([name, value]) =>
		value === undefined || value === null || names.includes(name) ? [] : [name],
	)
	if (unknown.length > 0) {
		throw invalidRequest(
			`${id} takes no query parameter ${unknown.join(", ")}. ${
				names.length === 0 ? "It takes none." : `It takes ${names.join(", ")}.`
			}${otherwise}`,
		)
	}
}

const STREAM_PARAMETERS = ["after", "event_deltas", "include"] as const satisfies ReadonlyArray<
	keyof StreamSessionEventsParams
>

const queryPairs = (
	spec: OperationSpec,
	query: QueryInput | undefined,
): ReadonlyArray<readonly [string, string]> => {
	if (query === undefined) {
		return []
	}
	const names = spec.query ?? []
	checkQueryNames(
		spec.id,
		names,
		query,
		" For a parameter this SDK version does not know, call client.request.",
	)
	return names.flatMap((name) => {
		const value = query[name]
		if (value === undefined || value === null) {
			return []
		}
		return (isQueryList(value) ? value : [value]).map((item) => [name, String(item)] as const)
	})
}

const expandPath = (
	template: string,
	values: Readonly<Record<string, string | number>> | undefined,
): string =>
	template.replaceAll(/\{([^{}]+)\}/gu, (_, name: string) => {
		const value = values?.[name]
		if (typeof value === "number") {
			if (!(Number.isSafeInteger(value) && value > 0)) {
				throw invalidRequest(`Invalid ${name}: expected a positive integer.`)
			}
			return String(value)
		}
		if (typeof value !== "string") {
			throw invalidRequest(`Invalid path parameters: missing ${name}.`)
		}
		const error = validatePathSegment(value, name)
		if (error !== undefined) {
			throw invalidRequest(error)
		}
		return encodeURIComponent(value)
	})

interface JsonRead {
	readonly value: JsonValue | undefined
	readonly text: string
}

const readJsonText: ResponseReader<JsonRead> = async (response, { signal }) => {
	if (response.status === 204 || response.status === 205) {
		return { value: undefined, text: "" }
	}
	const text = await readBodyText(response, signal)
	try {
		return { value: parseJson(text), text }
	} catch (error) {
		throw new APIConnectionError({
			message: `Response validation failed: the ${response.status} response body is not JSON.`,
			cause: error,
		})
	}
}

const rebuiltResponse = (sent: SentResponse<unknown>, body: BodyInit | null): Response => {
	const headers = new Headers(sent.response.headers)
	const { status, statusText } = sent.response
	if (status === 204 || status === 205 || status === 304) {
		return new Response(null, { status, statusText, headers })
	}
	headers.delete("content-encoding")
	headers.delete("content-length")
	return new Response(body, { status, statusText, headers })
}

const withRequestId = <T>(data: T, requestId: string | undefined): T => {
	if (typeof data === "object" && data !== null && !ArrayBuffer.isView(data)) {
		Object.defineProperty(data, "_request_id", {
			value: requestId ?? null,
			enumerable: false,
			writable: false,
			configurable: true,
		})
	}
	return data
}

const lazyResponse = <T>(
	data: T,
	sent: SentResponse<unknown>,
	buildResponse: () => Promise<Response>,
): LazyPromiseResponse<T> => ({
	data,
	status: sent.status,
	headers: sent.headers,
	requestId: sent.requestId,
	buildResponse,
})

const prepareOperation = (
	runtime: PromiseSdkRuntime,
	spec: OperationSpec,
	input: OperationInput,
	options: TransportRequestOptions | undefined,
	body: Uint8Array | undefined,
	query: ReadonlyArray<readonly [string, string]>,
): PreparedRequest => {
	const path = expandPath(spec.path, input.path)
	let headers: HeaderMap | undefined = snapshotHeaders(options?.headers)
	let safety: RetrySafety = spec.safety === "idempotent" ? "idempotent" : "pre-commit-only"
	if (spec.key === undefined) {
		forbidIdempotencyKey(spec.id, options)
	} else {
		const key =
			spec.key === "required"
				? resolveRequiredIdempotencyKey(runtime.config, options)
				: resolveCallIdempotencyKey(runtime.config, options)
		headers = withKeyHeader(headers, key)
		if (spec.safety === "idempotency-key-gated" && key !== undefined) {
			safety = "idempotent"
		}
	}
	return {
		method: spec.method,
		path,
		query,
		body,
		contentType: body === undefined ? undefined : "application/json",
		headers,
		label: `checkfu.${spec.id}`,
		errorBodyBytes: errorBodyLimit(spec.id),
		safety,
	}
}

/** Calls a JSON operation and resolves with its JSON result. */
export const callOperation = <A>(
	runtime: PromiseSdkRuntime,
	spec: OperationSpec,
	input: OperationInput,
	rawOptions: PromiseRequestOptions | undefined,
): APIPromise<A> => {
	const options = snapshotRequestOptions(rawOptions)
	const promise = (async (): Promise<LazyPromiseResponse<A>> => {
		if (isSignalAborted(options?.signal)) {
			throw abortedError()
		}
		const body =
			input.body === undefined
				? undefined
				: encodeJsonBody(
						input.omit === undefined || !isJsonObject(input.body)
							? input.body
							: withoutKey(input.body, input.omit),
					)
		const request = prepareOperation(
			runtime,
			spec,
			input,
			options,
			body,
			queryPairs(spec, input.query),
		)
		const sent = await sendRequest(runtime, request, options, readJsonText)
		const data = withRequestId(
			jsonAs<A>(applyDefaults(RESPONSE_DEFAULTS[spec.id], sent.data.value)),
			sent.requestId,
		)
		return lazyResponse(data, sent, async () => rebuiltResponse(sent, sent.data.text))
	})()
	return new APIPromise(promise)
}

/** `__proto__` is left out too: assigned onto a page it would replace the page's methods. */
const pageKeys: ReadonlySet<string> = new Set([...PAGE_KEYS, "__proto__"])

const checkedPage = <Result>(value: JsonValue | undefined) => {
	if (
		!isJsonObject(value) ||
		!Array.isArray(value["data"]) ||
		(value["next_page"] !== null && typeof value["next_page"] !== "string")
	) {
		throw new APIConnectionError({
			message: "Response validation failed: expected a page with data and next_page.",
			transient: false,
		})
	}
	return {
		envelope: jsonAs<PageEnvelope<ItemOf<Result>>>(value),
		fields: jsonAs<PageFields<Result>>(
			Object.fromEntries(Object.entries(value).filter(([key]) => !pageKeys.has(key))),
		),
	}
}

/** Calls a list operation and resolves with its first page; iterate it for every item. */
export const listOperation = <Result>(
	runtime: PromiseSdkRuntime,
	spec: OperationSpec,
	input: OperationInput,
	rawOptions: PromiseRequestOptions | undefined,
): PagePromise<PageOf<Result>, ItemOf<Result>> => {
	const options = snapshotRequestOptions(rawOptions)
	const baseQuery = input.query === undefined ? undefined : snapshotQuery(input.query)
	const initialPage = pageOf(baseQuery)

	const fetchPage = async (
		token: string | undefined,
	): Promise<{
		readonly page: PageOf<Result>
		readonly sent: SentResponse<JsonRead>
	}> => {
		if (isSignalAborted(options?.signal)) {
			throw abortedError()
		}
		const query = { ...baseQuery, ...(token === undefined ? {} : { page: token }) }
		const request = prepareOperation(
			runtime,
			spec,
			input,
			options,
			undefined,
			queryPairs(spec, query),
		)
		const sent = await sendRequest(runtime, request, options, readJsonText)
		const { envelope, fields } = checkedPage<Result>(
			applyDefaults(RESPONSE_DEFAULTS[spec.id], sent.data.value),
		)
		const page = CursorPage.of(
			envelope,
			fields,
			async (next: string) => (await fetchPage(next)).page,
			token,
		)
		return { page, sent }
	}

	const first = fetchPage(initialPage).then(({ page, sent }) =>
		lazyResponse(page, sent, async () => rebuiltResponse(sent, sent.data.text)),
	)
	return new PagePromise(first)
}

const snapshotQuery = (query: QueryInput): QueryInput =>
	Object.fromEntries(
		Object.entries(query).map(([key, value]) => [key, isQueryList(value) ? value.slice() : value]),
	)

const pageOf = (query: QueryInput | undefined): string | undefined => {
	const page = query?.["page"]
	return typeof page === "string" ? page : undefined
}

export type RequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

export type RequestQuery = Readonly<
	Record<string, string | number | boolean | ReadonlyArray<string | number | boolean> | undefined>
>

/** An API call the resource methods do not cover yet. `path` is relative to the base URL, such as `/v1/agents`. */
export interface APIRequest {
	readonly method: RequestMethod
	readonly path: string
	readonly query?: RequestQuery | undefined
	readonly body?: unknown
}

const readAny: ResponseReader<JsonRead> = async (response, context) => {
	if (response.status === 204 || response.status === 205) {
		return { value: undefined, text: "" }
	}
	const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
	if (contentType.includes("json")) {
		return readJsonText(response, context)
	}
	const text = await readBodyText(response, context.signal)
	return { value: text.length === 0 ? undefined : text, text }
}

/** Calls any endpoint by method and path with the client's auth, retries, timeout and errors. */
export const requestOperation = (
	runtime: PromiseSdkRuntime,
	request: APIRequest,
	rawOptions: PromiseRequestOptions | undefined,
): APIPromise<unknown> => {
	const options = snapshotRequestOptions(rawOptions)
	const promise = (async (): Promise<LazyPromiseResponse<unknown>> => {
		if (isSignalAborted(options?.signal)) {
			throw abortedError()
		}
		if (!request.path.startsWith("/") || request.path.startsWith("//")) {
			throw invalidRequest(
				`Request paths start with one slash, such as /v1/agents; got ${JSON.stringify(request.path)}.`,
			)
		}
		const keyed = options?.idempotencyKey !== undefined
		const body = request.body === undefined ? undefined : encodeJsonBody(request.body)
		const query = Object.entries(request.query ?? {}).flatMap(
			([name, value]): ReadonlyArray<readonly [string, string]> =>
				value === undefined
					? []
					: (Array.isArray(value) ? value : [value]).map((item) => [name, String(item)] as const),
		)
		const sent = await sendRequest(
			runtime,
			{
				method: request.method,
				path: request.path,
				query,
				body,
				contentType: body === undefined ? undefined : "application/json",
				accept: "application/json",
				headers: keyed
					? withKeyHeader(options.headers, checkedKey(options.idempotencyKey))
					: snapshotHeaders(options?.headers),
				label: `${request.method} ${request.path}`,
				safety:
					(request.method === "POST" || request.method === "PATCH") && !keyed
						? "pre-commit-only"
						: "idempotent",
			},
			options,
			readAny,
		)
		const data = withRequestId(sent.data.value, sent.requestId)
		return lazyResponse(data, sent, async () => rebuiltResponse(sent, sent.data.text))
	})()
	return new APIPromise(promise)
}

/** Sends a request whose response the caller reads, and resolves with that response. */
export const responseOperation = (
	runtime: PromiseSdkRuntime,
	prepare: () => PreparedRequest | Promise<PreparedRequest>,
	options: TransportRequestOptions | undefined,
	accept: (status: number) => boolean,
	check?: (response: Response) => void,
): APIPromise<Response> => {
	const signal = options?.signal
	const promise = (async (): Promise<LazyPromiseResponse<Response>> => {
		if (isSignalAborted(signal)) {
			throw abortedError()
		}
		const request = await prepare()
		const sent = await sendRequest(
			runtime,
			request,
			options,
			async (response) => {
				check?.(response)
				return response
			},
			accept,
		)
		const data = abortableResponse(sent.data, signal)
		return lazyResponse(data, sent, async () => data)
	})()
	return new APIPromise(promise)
}

const abortableResponse = (response: Response, signal: AbortSignal | undefined): Response =>
	signal === undefined || response.body === null
		? response
		: new Response(response.body.pipeThrough(new TransformStream(), { signal }), {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			})

/** Sends a request and resolves with what `read` makes of the response. */
export const readOperation = <A>(
	runtime: PromiseSdkRuntime,
	prepare: () => PreparedRequest | Promise<PreparedRequest>,
	options: TransportRequestOptions | undefined,
	read: ResponseReader<A>,
	accept?: (status: number) => boolean,
): APIPromise<A> => {
	const promise = (async (): Promise<LazyPromiseResponse<A>> => {
		if (isSignalAborted(options?.signal)) {
			throw abortedError()
		}
		const request = await prepare()
		const sent = await sendRequest(runtime, request, options, read, accept)
		const received = sent.data
		// The response rebuilt later keeps its own copy of the bytes, so edits to the caller's are not seen.
		const kept = isBytes(received) ? received.slice() : undefined
		const data = kept === undefined ? withRequestId(received, sent.requestId) : received
		return lazyResponse(data, sent, async () =>
			rebuiltResponse(sent, kept === undefined ? JSON.stringify(received) : kept.slice()),
		)
	})()
	return new APIPromise(promise)
}

export { readBoundedText }

const completedRead = <T>(): IteratorResult<T, undefined> => ({ value: undefined, done: true })

/** Follows a session's event stream; the promise settles once the stream opens. */
export const streamSessionEventsPromise = <Event>(
	runtime: PromiseSdkRuntime,
	sessionId: string,
	params: StreamSessionEventsParams | undefined,
	streamOptions: PromiseStreamOptions | undefined,
): EventStreamPromise<Event> => {
	let cancelledBeforeStart = false
	const opening: StreamOpening = {
		cancel: () => {
			cancelledBeforeStart = true
			return Promise.resolve()
		},
	}
	const snapshotParams =
		params === undefined
			? undefined
			: {
					...(params.after === undefined ? {} : { after: params.after }),
					...(params.event_deltas === undefined
						? {}
						: { event_deltas: params.event_deltas.slice() }),
					...(params.include === undefined ? {} : { include: params.include }),
				}
	const options: PromiseStreamOptions | undefined =
		streamOptions === undefined
			? undefined
			: {
					transport: streamOptions.transport,
					onToolChannel: streamOptions.onToolChannel,
					idempotencyKey: streamOptions.idempotencyKey,
					maxReconnectAttempts: streamOptions.maxReconnectAttempts,
					baseReconnectDelayMs: streamOptions.baseReconnectDelayMs,
					errorBodyTimeoutMs: streamOptions.errorBodyTimeoutMs,
					healthyIdleDurationMs: streamOptions.healthyIdleDurationMs,
					openTimeoutMs: streamOptions.openTimeoutMs,
					idleTimeoutMs: streamOptions.idleTimeoutMs,
					headers: snapshotHeaders(streamOptions.headers),
					onOpen: streamOptions.onOpen,
					signal: streamOptions.signal,
				}
	const promise = (async (): Promise<EventStream<Event>> => {
		checkQueryNames("sessions.events.stream", STREAM_PARAMETERS, { ...params })
		const externalSignal = options?.signal
		const disposal = runtime.lifecycle
		if (isSignalAborted(externalSignal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}
		// Yield once so an iterator closed in the same tick cancels before any request goes out.
		await Promise.resolve()
		if (cancelledBeforeStart || isSignalAborted(disposal)) {
			throw eventStreamAborted()
		}
		if (isSignalAborted(externalSignal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}
		const controller = new AbortController()
		streamDisposal.set(controller, disposal)
		const linked = linkSignals([controller.signal, disposal])
		const onExternalAbort = (): void => {
			controller.abort(externalSignal?.reason)
		}
		let closed = false
		const cleanup = (): void => {
			externalSignal?.removeEventListener("abort", onExternalAbort)
			disposal.removeEventListener("abort", onDispose)
			linked.release()
		}
		const onDispose = (): void => {
			closed = true
			cleanup()
		}
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
		disposal.addEventListener("abort", onDispose, { once: true })
		let openedBy: Response | undefined
		const opened = Promise.withResolvers<void>()
		const iterator = streamSessionEvents(
			runtime,
			sessionId,
			snapshotParams,
			options,
			linked.controller.signal,
			async (status, response) => {
				await options?.onOpen?.(status, response)
				openedBy = response
				opened.resolve()
			},
		)
		let pending: Promise<IteratorResult<JsonObject, void>> | undefined = iterator.next()
		const closeStream = async (): Promise<void> => {
			if (closed || isSignalAborted(disposal)) {
				return
			}
			closed = true
			controller.abort()
			cleanup()
			const inFlight = pending
			pending = undefined
			if (inFlight !== undefined) {
				await settle(inFlight)
			}
			await iterator.return(undefined).catch(() => undefined)
		}
		opening.cancel = closeStream
		await Promise.race([opened.promise, settle(pending)])
		if (openedBy === undefined) {
			const step = pending
			pending = undefined
			try {
				await step
			} catch (error) {
				cleanup()
				if (controller.signal.aborted && !isSignalAborted(externalSignal)) {
					throw eventStreamAborted()
				}
				if (isSignalAborted(externalSignal) || isSignalAborted(disposal)) {
					throw eventStreamAborted()
				}
				throw error
			}
			cleanup()
			throw eventStreamAborted()
		}

		const nextItem = async (): Promise<IteratorResult<Event, undefined>> => {
			if (closed || isSignalAborted(disposal)) {
				cleanup()
				return completedRead()
			}
			if (controller.signal.aborted) {
				cleanup()
				throw eventStreamAborted()
			}
			const step = pending ?? iterator.next()
			pending = undefined
			let result: IteratorResult<JsonObject, void>
			try {
				result = await step
			} catch (error) {
				cleanup()
				if (closed || isSignalAborted(disposal)) {
					return completedRead()
				}
				if (controller.signal.aborted) {
					throw eventStreamAborted()
				}
				throw error
			}
			if (closed || isSignalAborted(disposal)) {
				cleanup()
				return completedRead()
			}
			if (controller.signal.aborted) {
				cleanup()
				throw eventStreamAborted()
			}
			if (result.done === true) {
				cleanup()
				return completedRead()
			}
			return { value: jsonAs<Event>(result.value), done: false }
		}

		const stream = new EventStream<Event>(controller, nextItem, closeStream)
		const headers = new Headers(openedBy.headers)
		const requestId = headers.get("request-id") ?? headers.get("x-request-id") ?? undefined
		streamResponses.set(stream, {
			response: new Response(null, {
				status: openedBy.status,
				statusText: openedBy.statusText,
				headers,
			}),
			status: openedBy.status,
			headers,
			request_id: requestId ?? null,
			requestId,
		})
		return stream
	})().finally(() => {
		opening.cancel = undefined
	})

	openingStreams.set(promise, opening)
	return new EventStreamPromise(promise)
}

export type { StreamSessionEventsParams }
