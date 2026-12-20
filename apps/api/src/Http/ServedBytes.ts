import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Stream from "effect/Stream"
import { attachmentNamed, contentRange, matchesETag, requestedRange } from "../Files/ByteRange.ts"
import type { ByteRange } from "../Files/ByteRange.ts"

// The Workers runtime sends a body stream of unknown length chunked, without its Content-Length
// header; piped through a FixedLengthStream it keeps the length. Other runtimes keep the header.
declare global {
	var FixedLengthStream:
		| (new (length: number) => TransformStream<Uint8Array, Uint8Array>)
		| undefined
}

const sized = (
	body: Stream.Stream<Uint8Array, unknown>,
	options: HttpServerResponse.Options & { readonly contentLength: number },
): HttpServerResponse.HttpServerResponse =>
	globalThis.FixedLengthStream === undefined
		? HttpServerResponse.stream(body, options)
		: HttpServerResponse.raw(
				Stream.toReadableStream(body).pipeThrough(
					new globalThis.FixedLengthStream(options.contentLength),
				),
				options,
			)

/** Stored bytes to download: what they are, and how to read them whole or by one range. */
export interface ServedBytes<E, R> {
	/** A strong entity tag, quoted, such as the bytes' sha256 in quotes. */
	readonly etag: string
	readonly size: number
	readonly contentType: string
	/** The name a download saves the bytes under. */
	readonly filename: string
	readonly read: (
		range: ByteRange | undefined,
	) => Effect.Effect<Stream.Stream<Uint8Array, unknown>, E, R>
}

/**
 * Answers stored bytes as a download: 304 for a matching `If-None-Match`, the length alone for
 * HEAD, 206 with `Content-Range` for one satisfiable `Range` (unless `If-Range` names other
 * bytes), 416 for an unsatisfiable one, and otherwise all of them.
 */
export const serveBytes = <E, R>(
	request: {
		readonly method?: string
		readonly headers: Readonly<Record<string, string | undefined>>
	},
	bytes: ServedBytes<E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => {
	const headers = {
		"content-disposition": attachmentNamed(bytes.filename),
		"content-security-policy": "sandbox",
		"x-content-type-options": "nosniff",
		"accept-ranges": "bytes",
		etag: bytes.etag,
	}
	if (matchesETag(request.headers["if-none-match"], bytes.etag)) {
		return Effect.succeed(HttpServerResponse.empty({ status: 304, headers }))
	}
	if (request.method === "HEAD") {
		return Effect.succeed(
			HttpServerResponse.empty({
				status: 200,
				headers: {
					...headers,
					"content-type": bytes.contentType,
					"content-length": String(bytes.size),
				},
			}),
		)
	}
	const range = requestedRange(
		request.headers.range,
		request.headers["if-range"],
		bytes.etag,
		bytes.size,
	)
	if (range === "unsatisfiable") {
		return Effect.succeed(
			HttpServerResponse.empty({
				status: 416,
				headers: { ...headers, "content-range": `bytes */${bytes.size}` },
			}),
		)
	}
	return Effect.map(bytes.read(range), (body) =>
		sized(body, {
			status: range === undefined ? 200 : 206,
			contentType: bytes.contentType,
			contentLength: range?.length ?? bytes.size,
			headers:
				range === undefined
					? headers
					: { ...headers, "content-range": contentRange(range, bytes.size) },
		}),
	)
}
