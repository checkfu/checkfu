export type BoundedBodyFailureReason =
	| "aborted"
	| "body_missing"
	| "invalid_utf8"
	| "read_failed"
	| "too_large"

export type BodyResult<A> =
	| { readonly ok: true; readonly body: A }
	| {
			readonly ok: false
			readonly reason: BoundedBodyFailureReason
			readonly cause?: unknown
	  }

export type BoundedBodyResult = BodyResult<string>

export interface BoundedBodyInput {
	readonly body: ReadableStream<Uint8Array> | null
	readonly contentLength: string | null
	readonly maximumBytes: number
	readonly signal?: AbortSignal | undefined
}

const SLAB_BYTES = 64 * 1024

const cancelBestEffort = (cancel: () => Promise<void>): void => {
	try {
		void cancel().catch(() => undefined)
	} catch {
		return
	}
}

const signalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/**
 * Read one Web API stream through a byte ceiling into owner-allocated storage.
 * Failures are closed tags so callers can translate them without exposing
 * request bytes or host stream exceptions.
 */
const readBoundedBody = async <A>(
	input: BoundedBodyInput,
	decode: (bytes: Uint8Array<ArrayBuffer>) => A,
): Promise<BodyResult<A>> => {
	const { body, contentLength, maximumBytes, signal } = input
	if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
		throw new RangeError("maximumBytes must be a nonnegative safe integer")
	}
	if (signalAborted(signal)) {
		if (body !== null) {
			cancelBestEffort(() => body.cancel())
		}
		return { ok: false, reason: "aborted" }
	}
	const declared = Number(contentLength ?? "0")
	if (Number.isFinite(declared) && declared > maximumBytes) {
		if (body !== null) {
			cancelBestEffort(() => body.cancel())
		}
		return { ok: false, reason: "too_large" }
	}
	if (body === null) {
		return { ok: false, reason: "body_missing" }
	}

	let reader: ReadableStreamDefaultReader<Uint8Array>
	try {
		reader = body.getReader()
	} catch (error) {
		return { ok: false, reason: "read_failed", cause: error }
	}
	const slabs: Array<Uint8Array> = []
	let slab = new Uint8Array(Math.min(SLAB_BYTES, maximumBytes))
	slabs.push(slab)
	let slabOffset = 0
	let length = 0
	let cancelReader = false
	const aborted = Symbol("bounded-body-aborted")
	let abortPendingRead: ((result: typeof aborted) => void) | null = null
	const onAbort = () => abortPendingRead?.(aborted)
	const admit = (view: Uint8Array): boolean => {
		if (view.byteLength > maximumBytes - length) {
			return false
		}
		let offset = 0
		while (offset < view.byteLength) {
			if (slabOffset === slab.length) {
				slab = new Uint8Array(Math.min(SLAB_BYTES, maximumBytes - length))
				slabs.push(slab)
				slabOffset = 0
			}
			const count = Math.min(view.byteLength - offset, slab.length - slabOffset)
			slab.set(view.subarray(offset, offset + count), slabOffset)
			offset += count
			slabOffset += count
			length += count
		}
		return true
	}
	try {
		signal?.addEventListener("abort", onAbort, { once: true })
		while (true) {
			let next: ReadableStreamReadResult<Uint8Array> | typeof aborted
			try {
				next =
					signal === undefined
						? await reader.read()
						: await new Promise<ReadableStreamReadResult<Uint8Array> | typeof aborted>(
								(resolve, reject) => {
									abortPendingRead = resolve
									if (signal.aborted) {
										resolve(aborted)
										return
									}
									void reader.read().then(resolve, reject)
								},
							)
			} catch (error) {
				cancelReader = true
				if (signalAborted(signal)) {
					return { ok: false, reason: "aborted" }
				}
				return { ok: false, reason: "read_failed", cause: error }
			} finally {
				abortPendingRead = null
			}
			if (next === aborted) {
				cancelReader = true
				return { ok: false, reason: "aborted" }
			}
			if (next.done) {
				break
			}
			if (!admit(next.value)) {
				cancelReader = true
				return { ok: false, reason: "too_large" }
			}
		}
		const bytes = new Uint8Array(length)
		let offset = 0
		for (let index = 0; index < slabs.length; index += 1) {
			const piece = slabs[index]
			if (piece === undefined) {
				continue
			}
			const count = index === slabs.length - 1 ? slabOffset : piece.length
			bytes.set(count === piece.length ? piece : piece.subarray(0, count), offset)
			offset += count
		}
		try {
			return { ok: true, body: decode(bytes) }
		} catch (error) {
			cancelReader = true
			return { ok: false, reason: "invalid_utf8", cause: error }
		}
	} finally {
		signal?.removeEventListener("abort", onAbort)
		if (cancelReader) {
			cancelBestEffort(() => reader.cancel())
		}
		slabs.length = 0
		try {
			reader.releaseLock()
		} catch {
			// Ignore release failures after cancellation.
		}
	}
}

export const readBoundedBodyResult = (input: BoundedBodyInput): Promise<BoundedBodyResult> =>
	readBoundedBody(input, (bytes) =>
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
	)

export const readBoundedBodyBytes = (
	input: BoundedBodyInput,
): Promise<BodyResult<Uint8Array<ArrayBuffer>>> => readBoundedBody(input, (bytes) => bytes)
