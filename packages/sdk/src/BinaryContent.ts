import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { APIConnectionError, CheckfuConfigError } from "./Errors.ts"
import { cancelResponseBody, streamResponseBody } from "./Transport.ts"

export interface DownloadLimits {
	/** Maximum response bytes to buffer. The SDK's file limit still applies. */
	readonly maxBytes?: number | undefined
}

export const unreadWebResponse = (response: HttpClientResponse.HttpClientResponse) =>
	Effect.gen(function* () {
		const web = HttpClientResponse.toWeb(response)
		if (Option.isSome(web) && !web.value.bodyUsed) {
			return web.value
		}
		const { status } = response
		const empty = status === 204 || status === 205 || status === 304
		const context = yield* Effect.context<never>()
		return new Response(empty ? null : Stream.toReadableStreamWith(response.stream, context), {
			status,
			headers: response.headers,
		})
	})

export const downloadByteLimit = (maxBytes: number | undefined, ceiling: number) => {
	const requested = maxBytes === undefined ? ceiling : maxBytes
	if (!Number.isSafeInteger(requested) || requested < 0) {
		return Effect.fail(
			new CheckfuConfigError({ message: "maxBytes must be a non-negative safe integer." }),
		)
	}
	return Effect.succeed(Math.min(requested, ceiling))
}

const byteCount = (value: string | undefined): bigint | undefined =>
	value !== undefined && /^\d+$/u.test(value) ? BigInt(value) : undefined

const contentRange = (value: string | undefined) => {
	const match = value === undefined ? null : /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(value)
	if (match === null) {
		return undefined
	}
	const start = byteCount(match[1])
	const end = byteCount(match[2])
	const total = byteCount(match[3])
	if (
		start === undefined ||
		end === undefined ||
		end < start ||
		(match[3] !== "*" && (total === undefined || end >= total))
	) {
		return undefined
	}
	return { start, end, total }
}

const requestedRange = (value: string | undefined) => {
	const match = value === undefined ? null : /^bytes=(\d*)-(\d*)$/iu.exec(value.trim())
	if (match === null) {
		return undefined
	}
	const start = byteCount(match[1])
	const end = byteCount(match[2])
	if (start === undefined) {
		return end === undefined ? undefined : { type: "suffix" as const, length: end }
	}
	return end !== undefined && end < start ? undefined : { type: "from" as const, start, end }
}

const matchesRange = (
	requested: NonNullable<ReturnType<typeof requestedRange>>,
	received: NonNullable<ReturnType<typeof contentRange>>,
): boolean => {
	const { start, end, total } = received
	if (requested.type === "suffix") {
		if (total === undefined) {
			const length = end - start + 1n
			return length === requested.length || (start === 0n && length < requested.length)
		}
		return (
			end === total - 1n && start === (total > requested.length ? total - requested.length : 0n)
		)
	}
	if (start !== requested.start) {
		return false
	}
	if (total === undefined) {
		return requested.end === undefined || end <= requested.end
	}
	const stop = requested.end === undefined || requested.end >= total ? total - 1n : requested.end
	return end === stop
}

export const checkFileContentRange = (response: HttpClientResponse.HttpClientResponse) =>
	Effect.gen(function* () {
		const requested = requestedRange(response.request.headers["range"])
		if (requested === undefined || response.status !== 206) {
			return
		}
		const received = contentRange(response.headers["content-range"])
		if (received === undefined || !matchesRange(requested, received)) {
			yield* cancelResponseBody(response)
			return yield* new APIConnectionError({
				message: "File content has a Content-Range that does not match the requested byte range.",
				transient: false,
			})
		}
	})

export const collectBinaryContent = (
	response: HttpClientResponse.HttpClientResponse,
	maxBytes: number,
	label: string,
) =>
	Effect.gen(function* () {
		const { headers, status } = response
		const coding = headers["content-encoding"]?.trim().toLowerCase()
		const identity = coding === undefined || coding === "identity"
		const length = identity ? byteCount(headers["content-length"]) : undefined
		const interval = identity && status === 206 ? contentRange(headers["content-range"]) : undefined
		const range = interval === undefined ? undefined : interval.end - interval.start + 1n
		if (length !== undefined && range !== undefined && length !== range) {
			yield* cancelResponseBody(response)
			return yield* new APIConnectionError({
				message: `${label} has conflicting Content-Length and Content-Range headers.`,
				transient: false,
			})
		}
		const expected = range ?? length
		if (expected !== undefined && expected > BigInt(maxBytes)) {
			yield* cancelResponseBody(response)
			return yield* new APIConnectionError({
				message: `${label} exceeds ${maxBytes} bytes.`,
				transient: false,
			})
		}
		const expectedBytes = expected === undefined ? undefined : Number(expected)
		let bytes = new Uint8Array(0)
		let size = 0
		let reads = 0
		const web = HttpClientResponse.toWeb(response)
		const body =
			Option.isSome(web) && web.value.body === null ? Stream.empty : streamResponseBody(response)
		return yield* body.pipe(
			Stream.runForEach(
				Effect.fn(function* (chunk) {
					reads += 1
					if (reads % 512 === 0) {
						yield* Effect.sleep("1 milli")
					}
					if (chunk.byteLength === 0) {
						return
					}
					const nextSize = size + chunk.byteLength
					if (nextSize > maxBytes) {
						return yield* new APIConnectionError({
							message: `${label} exceeds ${maxBytes} bytes.`,
							transient: false,
						})
					}
					if (expectedBytes !== undefined && nextSize > expectedBytes) {
						return yield* new APIConnectionError({
							message: `${label} exceeds the expected ${expectedBytes} bytes.`,
							transient: false,
						})
					}
					if (nextSize > bytes.byteLength) {
						const next = new Uint8Array(
							Math.min(maxBytes, Math.max(nextSize, bytes.byteLength * 2)),
						)
						next.set(bytes.subarray(0, size))
						bytes = next
					}
					bytes.set(chunk, size)
					size = nextSize
				}),
			),
			Effect.flatMap(() =>
				expectedBytes !== undefined && size !== expectedBytes
					? Effect.fail(
							new APIConnectionError({
								message: `Expected ${expectedBytes} bytes of ${label.toLowerCase()} and received ${size}.`,
								transient: true,
							}),
						)
					: Effect.succeed(size === bytes.byteLength ? bytes : bytes.slice(0, size)),
			),
		)
	})
