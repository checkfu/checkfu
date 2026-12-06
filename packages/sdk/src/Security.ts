import * as Mac from "effect/crypto/Mac"
import * as Schema from "effect/Schema"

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

export type CanonicalJsonValue =
	| null
	| boolean
	| number
	| string
	| ReadonlyArray<CanonicalJsonValue>
	| { readonly [key: string]: CanonicalJsonValue }

const isJsonArray = (value: CanonicalJsonValue): value is ReadonlyArray<CanonicalJsonValue> =>
	Array.isArray(value)

type CanonicalTask =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "value"; readonly value: CanonicalJsonValue }

/**
 * Deterministic iterative canonical JSON serializer with lexicographically sorted object keys.
 * Builds directly from sorted key lists to avoid JS array-index key hoisting.
 */
export const canonicalJson = (value: CanonicalJsonValue): string => {
	const output: Array<string> = []
	const pending: Array<CanonicalTask> = [{ kind: "value", value }]
	while (pending.length > 0) {
		const task = pending.pop()
		if (task === undefined) {
			continue
		}
		if (task.kind === "text") {
			output.push(task.value)
			continue
		}
		const current = task.value
		if (current === null || typeof current !== "object") {
			output.push(JSON.stringify(current))
			continue
		}
		if (isJsonArray(current)) {
			pending.push({ kind: "text", value: "]" })
			for (let index = current.length - 1; index >= 0; index -= 1) {
				const child = current[index]
				if (child === undefined) {
					continue
				}
				pending.push({ kind: "value", value: child })
				if (index > 0) {
					pending.push({ kind: "text", value: "," })
				}
			}
			pending.push({ kind: "text", value: "[" })
			continue
		}
		const keys = Object.keys(current).toSorted()
		pending.push({ kind: "text", value: "}" })
		for (let index = keys.length - 1; index >= 0; index -= 1) {
			const key = keys[index]
			if (key === undefined) {
				continue
			}
			pending.push(
				{ kind: "value", value: current[key] ?? null },
				{ kind: "text", value: ":" },
				{ kind: "text", value: JSON.stringify(key) },
			)
			if (index > 0) {
				pending.push({ kind: "text", value: "," })
			}
		}
		pending.push({ kind: "text", value: "{" })
	}
	return output.join("")
}

const LegacyIpv4Label = /^(?:[0-9]+|0x[0-9a-f]+)$/u

/** Returns true when a lowercase hostname is localhost, private/local suffix, IP literal, or malformed. */
export const forbiddenHostname = (host: string): boolean =>
	host === "localhost" ||
	host.endsWith(".localhost") ||
	host.endsWith(".local") ||
	host.endsWith(".internal") ||
	host.endsWith(".lan") ||
	host.endsWith(".localdomain") ||
	host.endsWith(".home.arpa") ||
	!host.includes(".") ||
	host.split(".").every((label) => LegacyIpv4Label.test(label)) ||
	host
		.split(".")
		.some(
			(label) =>
				label.length === 0 ||
				label.length > 63 ||
				!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
		) ||
	host.includes(":")

export const PublicHostname = Schema.String.pipe(
	Schema.check(Schema.isMinLength(1)),
	Schema.check(Schema.isMaxLength(253)),
	Schema.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u)),
	Schema.check(
		Schema.makeFilter((host) => !forbiddenHostname(host), {
			identifier: "PublicHostname",
			expected: "a lower-case public DNS hostname, never localhost or an IP literal",
			description: "a lower-case public DNS hostname, never localhost or an IP literal",
		}),
	),
)

export type PublicHostname = typeof PublicHostname.Type

export const isPublicHostname = Schema.is(PublicHostname)

const utf8 = new TextEncoder()

/** Constant-time UTF-8 string equality check using WebCrypto/Effect timingSafeEqual. */
export const equalConstantTime = (left: string, right: string): boolean => {
	const a = utf8.encode(left)
	const b = utf8.encode(right)
	return a.byteLength === b.byteLength && Mac.timingSafeEqual(a, b)
}
