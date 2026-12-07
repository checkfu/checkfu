import * as Cause from "effect/Cause"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"

import * as Queue from "effect/Queue"
import type * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { asIsoDateTimes, bytesAsIsoDateTimes } from "./Boundary.ts"
import {
	APIConnectionError,
	APIUserAbortError,
	CheckfuError,
	PaginationCursorCycleError,
	isCheckfuError,
} from "./Errors.ts"
import type { CheckfuConfigError, CheckfuSdkError } from "./Errors.ts"
import { snapshotRequestOptions } from "./Runtime.ts"
import type {
	PageEnvelope,
	EffectSdkRuntime,
	IsoDateTimes,
	RequestOptions,
	AnySessionEventsStreamOptions,
	SessionEventsStreamOptions,
	WithResponse,
} from "./Runtime.ts"
import { snapshotSessionStreamOptions } from "./Sse.ts"

export interface PromiseRequestOptions<Key extends string = string> extends RequestOptions<Key> {
	readonly signal?: AbortSignal | undefined
}

export interface PromiseStreamOptions extends SessionEventsStreamOptions {
	readonly signal?: AbortSignal | undefined
}

export type AnyPromiseStreamOptions = AnySessionEventsStreamOptions & {
	readonly signal?: AbortSignal | undefined
}

export interface PromiseWithResponse<T> {
	readonly data: T
	readonly response: Response
	readonly status: number
	readonly headers: Headers
	readonly request_id: string | null
	readonly requestId: string | undefined
}

export interface PromiseSdkRuntime {
	readonly runExit: <A>(
		effect: (runtime: EffectSdkRuntime) => Effect.Effect<A, CheckfuSdkError>,
		signal?: AbortSignal,
	) => Promise<Exit.Exit<A, CheckfuSdkError | CheckfuConfigError>>
	readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>
	readonly runPromiseExit: <A, E>(
		effect: Effect.Effect<A, E>,
	) => Promise<Exit.Exit<A, E | CheckfuConfigError>>
	readonly runFork: <A, E>(
		effect: (runtime: EffectSdkRuntime) => Effect.Effect<A, E>,
	) => Fiber.Fiber<A, E | CheckfuConfigError>
	readonly dispose: () => Promise<void>
}

const runtimeDisposal = new WeakMap<PromiseSdkRuntime, AbortSignal>()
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

export const makePromiseSdkRuntime = <R>(
	managed: ManagedRuntime.ManagedRuntime<R, CheckfuConfigError>,
	getEffectRuntime: Effect.Effect<EffectSdkRuntime, never, R>,
): PromiseSdkRuntime => {
	const lifecycle = new AbortController()
	const runtime: PromiseSdkRuntime = {
		runExit: (effect, signal) =>
			managed.runPromiseExit(
				Effect.flatMap(getEffectRuntime, effect),
				signal === undefined ? undefined : { signal },
			),
		runPromise: (effect) => managed.runPromise(effect),
		runPromiseExit: (effect) => managed.runPromiseExit(effect),
		runFork: (effect) => managed.runFork(Effect.flatMap(getEffectRuntime, effect)),
		dispose: () => {
			lifecycle.abort()
			return managed.dispose()
		},
	}
	runtimeDisposal.set(runtime, lifecycle.signal)
	return runtime
}

const normalizeDatesToJson = (value: unknown): Schema.Json => {
	if (DateTime.isDateTime(value)) {
		return DateTime.formatIso(value)
	}
	if (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return value
	}
	if (Array.isArray(value)) {
		return value.map(normalizeDatesToJson)
	}
	if (typeof value === "object") {
		const entries: Array<readonly [string, Schema.Json]> = []
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) {
				entries.push([key, normalizeDatesToJson(entry)])
			}
		}
		return Object.fromEntries(entries)
	}
	return null
}

export const toIsoJson = <T>(value: T): IsoDateTimes<T> => {
	if (value === undefined) {
		return asIsoDateTimes<T>(undefined)
	}
	// Byte results (files.bytes) pass through untouched: walking a typed array's indices
	// would turn the bytes into a plain object.
	if (ArrayBuffer.isView(value)) {
		return bytesAsIsoDateTimes<T>(value)
	}
	return asIsoDateTimes<T>(normalizeDatesToJson(value))
}

export const isSignalAborted = (signal: AbortSignal | undefined): boolean =>
	signal?.aborted === true

export const toEffectRequestOptions = <Key extends string>(
	options: PromiseRequestOptions<Key> | undefined,
): RequestOptions<Key> | undefined => {
	if (options === undefined) {
		return undefined
	}
	const { headers, timeout, maxRetries, idempotencyKey } = options
	return snapshotRequestOptions({ headers, timeout, maxRetries, idempotencyKey })
}

const toWebResponse = async <A>(
	runtime: PromiseSdkRuntime,
	res: WithResponse<A>,
	jsonData: unknown,
): Promise<Response> => {
	const web = HttpClientResponse.toWeb(res.response)
	if (Option.isSome(web) && !web.value.bodyUsed) {
		return web.value
	}
	const headers = Option.isSome(web) ? new Headers(web.value.headers) : toHeaders(res.headers)
	const statusText = Option.isSome(web) ? web.value.statusText : ""
	if (res.status === 204 || res.status === 205 || res.status === 304) {
		return new Response(null, { status: res.status, statusText, headers })
	}
	headers.delete("content-encoding")
	headers.delete("content-length")
	if (Predicate.isUint8Array(jsonData)) {
		return new Response(new Uint8Array(jsonData), { status: res.status, statusText, headers })
	}
	const rawBytes = await runtime.runPromise(Effect.option(res.response.arrayBuffer))
	if (Option.isSome(rawBytes)) {
		return new Response(rawBytes.value.slice(0), {
			status: res.status,
			statusText,
			headers,
		})
	}
	return new Response(JSON.stringify(jsonData), {
		status: res.status,
		statusText,
		headers,
	})
}

const toHeaders = (headers: Readonly<Record<string, string>>): Headers => {
	const out = new Headers()
	for (const [key, value] of Object.entries(headers)) {
		out.set(key, value)
	}
	return out
}

export const unwrapPromiseExit = <A>(exit: Exit.Exit<A, CheckfuSdkError>, aborted: boolean): A => {
	if (Exit.isSuccess(exit)) {
		return exit.value
	}
	if (aborted || Cause.hasInterruptsOnly(exit.cause)) {
		throw new APIUserAbortError({ message: "Request was aborted." })
	}
	const maybeError = Cause.findErrorOption(exit.cause)
	if (Option.isSome(maybeError)) {
		throw maybeError.value
	}
	const squashed = Cause.squash(exit.cause)
	if (isCheckfuError(squashed)) {
		throw squashed
	}
	if (squashed instanceof Error) {
		throw squashed
	}
	throw new APIConnectionError({ message: String(squashed), cause: squashed })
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

export class CursorPage<Item> implements AsyncIterable<Item> {
	readonly data: ReadonlyArray<Item>
	readonly next_page: string | null
	declare readonly prev_page?: string | null
	readonly #fetchNext: (page: string) => Promise<CursorPage<Item>>
	readonly #requestedPage: string | undefined

	constructor(
		body: PageEnvelope<Item>,
		fetchNext: (page: string) => Promise<CursorPage<Item>>,
		requestedPage: string | undefined,
	) {
		this.data = body.data
		this.next_page = body.next_page
		if (body.prev_page !== undefined) {
			this.prev_page = body.prev_page
		}
		this.#fetchNext = fetchNext
		this.#requestedPage = requestedPage
	}

	getPaginatedItems(): ReadonlyArray<Item> {
		return this.data
	}

	hasNextPage(): boolean {
		return this.next_page !== null
	}

	async getNextPage(): Promise<CursorPage<Item>> {
		if (this.next_page === null) {
			throw new CheckfuError(
				"No next page expected. Check `.hasNextPage()` before calling `.getNextPage()`.",
			)
		}
		return this.#fetchNext(this.next_page)
	}

	async *iterPages(): AsyncGenerator<CursorPage<Item>, void, undefined> {
		const seen = new Set<string>(this.#requestedPage === undefined ? [] : [this.#requestedPage])
		let current: CursorPage<Item> = this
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

	async *[Symbol.asyncIterator](): AsyncGenerator<Item, void, undefined> {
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
		const iterator = this[Symbol.asyncIterator]()
		return new ReadableStream<Uint8Array>({
			async pull(streamController) {
				try {
					const step = await iterator.next()
					if (step.done) {
						streamController.close()
						return
					}
					streamController.enqueue(encoder.encode(`${JSON.stringify(step.value)}\n`))
				} catch (error) {
					streamController.error(error)
				}
			},
			async cancel() {
				await iterator.return?.()
			},
		})
	}

	toEventReadableStream(): ReadableStream<T> {
		const iterator = this[Symbol.asyncIterator]()
		return new ReadableStream<T>({
			async pull(streamController) {
				try {
					const step = await iterator.next()
					if (step.done) {
						streamController.close()
						return
					}
					streamController.enqueue(step.value)
				} catch (error) {
					streamController.error(error)
				}
			},
			async cancel() {
				await iterator.return?.()
			},
		})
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

export const executeUnaryPromise = <A, Key extends string = never>(
	runtime: PromiseSdkRuntime,
	requestOptions: PromiseRequestOptions<Key> | undefined,
	run: (
		effectRuntime: EffectSdkRuntime,
		effectOpts: RequestOptions<Key> | undefined,
	) => Effect.Effect<WithResponse<A>, CheckfuSdkError>,
): APIPromise<IsoDateTimes<A>> => {
	const signal = requestOptions?.signal
	const effectOpts = toEffectRequestOptions(requestOptions)
	const promise = (async (): Promise<LazyPromiseResponse<IsoDateTimes<A>>> => {
		if (isSignalAborted(signal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}
		const exit = await runtime.runExit((effectRuntime) => run(effectRuntime, effectOpts), signal)
		const raw = unwrapPromiseExit(exit, isSignalAborted(signal))
		const responseData = toIsoJson(raw.data)
		const data = Predicate.isUint8Array(responseData)
			? bytesAsIsoDateTimes<A>(responseData.slice())
			: responseData
		if (Predicate.isObject(data) && !ArrayBuffer.isView(data)) {
			Object.defineProperty(data, "_request_id", {
				value: raw.requestId ?? null,
				enumerable: false,
				writable: false,
				configurable: true,
			})
		}
		return {
			data,
			status: raw.status,
			headers: raw.headers,
			requestId: raw.requestId,
			buildResponse: () => toWebResponse(runtime, raw, responseData),
		}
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

export const executeResponsePromise = <Key extends string = never>(
	runtime: PromiseSdkRuntime,
	requestOptions: PromiseRequestOptions<Key> | undefined,
	run: (
		effectRuntime: EffectSdkRuntime,
		effectOpts: RequestOptions<Key> | undefined,
	) => Effect.Effect<WithResponse<Response>, CheckfuSdkError>,
): APIPromise<Response> => {
	const signal = requestOptions?.signal
	const effectOpts = toEffectRequestOptions(requestOptions)
	const promise = (async (): Promise<LazyPromiseResponse<Response>> => {
		if (isSignalAborted(signal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}
		const exit = await runtime.runExit((effectRuntime) => run(effectRuntime, effectOpts), signal)
		const raw = unwrapPromiseExit(exit, isSignalAborted(signal))
		const data = abortableResponse(raw.data, signal)
		return {
			data,
			status: raw.status,
			headers: raw.headers,
			requestId: raw.requestId,
			buildResponse: () => Promise.resolve(data),
		}
	})()
	return new APIPromise(promise)
}

export const executePaginatedPromise = <Item, Key extends string = never>(
	runtime: PromiseSdkRuntime,
	initialPage: string | undefined,
	requestOptions: PromiseRequestOptions<Key> | undefined,
	runPage: (
		effectRuntime: EffectSdkRuntime,
		token: string | undefined,
		effectOpts: RequestOptions<Key> | undefined,
	) => Effect.Effect<WithResponse<PageEnvelope<Item>>, CheckfuSdkError>,
): PagePromise<CursorPage<IsoDateTimes<Item>>, IsoDateTimes<Item>> => {
	const signal = requestOptions?.signal
	const effectOpts = toEffectRequestOptions(requestOptions)

	const fetchPageRaw = async (
		token: string | undefined,
	): Promise<{
		readonly page: CursorPage<IsoDateTimes<Item>>
		readonly body: PageEnvelope<IsoDateTimes<Item>>
		readonly raw: WithResponse<PageEnvelope<Item>>
	}> => {
		if (isSignalAborted(signal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}
		const exit = await runtime.runExit(
			(effectRuntime) => runPage(effectRuntime, token, effectOpts),
			signal,
		)
		const raw = unwrapPromiseExit(exit, isSignalAborted(signal))
		const body = { ...raw.data, data: raw.data.data.map(toIsoJson) }
		const page = new CursorPage<IsoDateTimes<Item>>(
			body,
			async (next) => (await fetchPageRaw(next)).page,
			token,
		)
		return { page, body, raw }
	}

	const firstPagePromise = fetchPageRaw(initialPage).then(
		({ page, body, raw }): LazyPromiseResponse<CursorPage<IsoDateTimes<Item>>> => ({
			data: page,
			status: raw.status,
			headers: raw.headers,
			requestId: raw.requestId,
			buildResponse: () => toWebResponse(runtime, raw, body),
		}),
	)

	return new PagePromise(firstPagePromise)
}

const openingResponse = (
	opened: HttpClientResponse.HttpClientResponse,
): Omit<PromiseWithResponse<never>, "data"> => {
	const headers = toHeaders(opened.headers)
	const web = HttpClientResponse.toWeb(opened)
	const requestId = opened.headers["request-id"] ?? opened.headers["x-request-id"]
	return {
		response: new Response(null, {
			status: opened.status,
			statusText: Option.isSome(web) ? web.value.statusText : "",
			headers,
		}),
		status: opened.status,
		headers,
		request_id: requestId ?? null,
		requestId,
	}
}

export const executeSseStreamPromise = <Event>(
	runtime: PromiseSdkRuntime,
	streamOptions: AnyPromiseStreamOptions | undefined,
	buildStream: (
		effectRuntime: EffectSdkRuntime,
		effectStreamOpts: AnySessionEventsStreamOptions,
	) => Stream.Stream<Event, CheckfuSdkError>,
): EventStreamPromise<IsoDateTimes<Event>> => {
	let cancelledBeforeStart = false
	const opening: StreamOpening = {
		cancel: () => {
			cancelledBeforeStart = true
			return Promise.resolve()
		},
	}
	const promise = (async (): Promise<EventStream<IsoDateTimes<Event>>> => {
		const externalSignal = streamOptions?.signal
		const disposal = runtimeDisposal.get(runtime)
		if (isSignalAborted(externalSignal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}

		const effectStreamOpts = snapshotSessionStreamOptions(streamOptions)
		const controller = new AbortController()
		if (disposal !== undefined) {
			streamDisposal.set(controller, disposal)
		}
		const onExternalAbort = (): void => {
			controller.abort(externalSignal?.reason)
		}

		const queue = await runtime.runPromise(Queue.bounded<Event, CheckfuSdkError | Cause.Done>(64))
		const opened = await runtime.runPromise(Deferred.make<void, CheckfuSdkError>())
		let openedBy: HttpClientResponse.HttpClientResponse | undefined
		let closedByConsumer = false
		let interrupted = false

		if (cancelledBeforeStart) {
			throw eventStreamAborted()
		}
		const cleanup = (): void => {
			externalSignal?.removeEventListener("abort", onExternalAbort)
			disposal?.removeEventListener("abort", onDispose)
			controller.signal.removeEventListener("abort", abortStream)
		}
		const onDispose = (): void => {
			closedByConsumer = true
			interrupted = true
			cleanup()
		}

		if (isSignalAborted(externalSignal)) {
			throw new APIUserAbortError({ message: "Request was aborted." })
		}

		const fiber = runtime.runFork((effectRuntime) => {
			return buildStream(effectRuntime, {
				...effectStreamOpts,
				onOpen: (status, response) =>
					Effect.gen(function* () {
						openedBy = response
						if (effectStreamOpts?.onOpen !== undefined) {
							yield* effectStreamOpts.onOpen(status, response)
						}
						yield* Deferred.succeed(opened, undefined)
					}),
			}).pipe(
				Stream.runForEach((event) => Queue.offer(queue, event)),
				Effect.onExit((exit) => {
					if (Exit.isSuccess(exit)) {
						return Deferred.succeed(opened, undefined).pipe(
							Effect.andThen(Queue.end(queue)),
							Effect.ignore,
						)
					}
					if (Cause.hasInterruptsOnly(exit.cause)) {
						const abortErr = eventStreamAborted()
						return Deferred.fail(opened, abortErr).pipe(
							Effect.andThen(Queue.fail(queue, abortErr)),
							Effect.ignore,
						)
					}
					return Deferred.failCause(opened, exit.cause).pipe(
						Effect.andThen(Queue.failCause(queue, exit.cause)),
						Effect.ignore,
					)
				}),
				Effect.ignore,
				Effect.catchDefect(() => Effect.void),
			)
		})

		const abortStream = (): void => {
			if (interrupted) {
				return
			}
			interrupted = true
			cleanup()
			const abortErr = eventStreamAborted()
			runtime.runFork(() =>
				Deferred.fail(opened, abortErr).pipe(
					Effect.andThen(Queue.failCause(queue, Cause.fail(abortErr))),
					Effect.andThen(Queue.shutdown(queue)),
					Effect.andThen(Fiber.interrupt(fiber)),
					Effect.ignore,
				),
			)
		}

		if (isSignalAborted(disposal)) {
			throw eventStreamAborted()
		}
		controller.signal.addEventListener("abort", abortStream, { once: true })
		disposal?.addEventListener("abort", onDispose, { once: true })
		externalSignal?.addEventListener("abort", onExternalAbort, { once: true })
		if (isSignalAborted(externalSignal)) {
			onExternalAbort()
		}

		const closeStream = async (): Promise<void> => {
			if (closedByConsumer || isSignalAborted(disposal)) {
				return
			}
			closedByConsumer = true
			interrupted = true
			cleanup()
			controller.abort()
			await runtime.runPromise(
				Deferred.fail(opened, eventStreamAborted()).pipe(
					Effect.andThen(Queue.end(queue)),
					Effect.andThen(Queue.shutdown(queue)),
					Effect.andThen(Fiber.interrupt(fiber)),
					Effect.ignore,
				),
			)
		}
		opening.cancel = closeStream

		const openExit = await runtime
			.runPromiseExit(Deferred.await(opened))
			.catch((error: unknown) => {
				cleanup()
				throw error
			})
		if (Exit.isFailure(openExit)) {
			cleanup()
			unwrapPromiseExit(openExit, controller.signal.aborted)
		}

		const nextItem = async (): Promise<IteratorResult<IsoDateTimes<Event>, undefined>> => {
			if (closedByConsumer || isSignalAborted(disposal)) {
				cleanup()
				return { value: undefined, done: true }
			}
			if (controller.signal.aborted) {
				cleanup()
				throw eventStreamAborted()
			}
			const takeExit = await runtime.runPromiseExit(Queue.take(queue))
			if (closedByConsumer) {
				cleanup()
				return { value: undefined, done: true }
			}
			if (controller.signal.aborted) {
				cleanup()
				throw eventStreamAborted()
			}
			if (Exit.isSuccess(takeExit)) {
				return { value: toIsoJson(takeExit.value), done: false }
			}
			cleanup()
			if (closedByConsumer) {
				return { value: undefined, done: true }
			}
			if (controller.signal.aborted) {
				throw eventStreamAborted()
			}
			const err = Cause.findErrorOption(takeExit.cause)
			if (Option.isSome(err)) {
				if (Cause.isDone(err.value)) {
					return { value: undefined, done: true }
				}
				throw err.value
			}
			const squashed = Cause.squash(takeExit.cause)
			if (Cause.isDone(squashed)) {
				return { value: undefined, done: true }
			}
			if (isCheckfuError(squashed)) {
				throw squashed
			}
			if (squashed instanceof Error) {
				throw squashed
			}
			throw new APIConnectionError({ message: String(squashed), cause: squashed })
		}

		const stream = new EventStream(controller, nextItem, closeStream)
		if (openedBy !== undefined) {
			streamResponses.set(stream, openingResponse(openedBy))
		}
		return stream
	})().finally(() => {
		opening.cancel = undefined
	})

	openingStreams.set(promise, opening)
	return new EventStreamPromise(promise)
}
