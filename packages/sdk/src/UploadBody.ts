import { joinBytes } from "./JoinBytes.ts"
import { CheckfuConfigError } from "./ErrorClasses.ts"
import {
	MAX_ARTIFACT_CONTENT_TYPE_LENGTH,
	MAX_MULTIPART_FILE_BYTES,
	MAX_PART_UPLOAD_FILE_BYTES,
} from "./Limits.ts"
import { makeReadPacer } from "./TransportCore.ts"

/**
 * A file body to upload: a `File` or `Blob`, a fetch `Response`, a `ReadableStream`, any async iterable of
 * bytes (such as a Node `fs.ReadStream`), a `Uint8Array` or an `ArrayBuffer`.
 */
export type Uploadable =
	| Blob
	| Response
	| ReadableStream<Uint8Array>
	| AsyncIterable<Uint8Array | ArrayBuffer>
	| Uint8Array
	| ArrayBuffer

export interface UploadFileParams {
	/** The file's bytes, or a `Blob`, `File`, `Response` or stream of them, not a path: read a local file first. A file never changes after upload. */
	readonly body: Uploadable
	/** Inferred from a `File` name, a read stream's path or a `Response` URL when omitted. */
	readonly filename?: string | undefined
	/** Media type; taken from a `File` or `Blob` type, else inferred from the filename extension, when omitted. */
	readonly content_type?: string | undefined
	/** Seconds until the file is deleted automatically (1 hour to 365 days); kept until deleted when omitted. */
	readonly expires_in_seconds?: number | undefined
}

export const fileTooLarge = () =>
	new CheckfuConfigError({
		message: `File uploads may be at most ${MAX_PART_UPLOAD_FILE_BYTES} bytes.`,
	})

/** Whether an upload of this many bytes is sent in parts rather than in one request. */
export const uploadsInParts = (size: number) => size > MAX_MULTIPART_FILE_BYTES

/** The bytes of each part, in order, for an upload whose parts are `partSize` bytes. */
export const uploadParts = (bytes: Uint8Array, partSize: number): ReadonlyArray<Uint8Array> =>
	Array.from({ length: Math.ceil(bytes.byteLength / partSize) }, (_, index) =>
		bytes.subarray(index * partSize, (index + 1) * partSize),
	)

export const sha256Hex = async (bytes: Uint8Array): Promise<string> =>
	Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("")

export const unreadable = (cause?: unknown) =>
	new CheckfuConfigError({ message: "Could not read the file upload body.", cause })

// A body or a chunk that no kind of upload takes.
const notBytes = (value: unknown) =>
	typeof value === "string"
		? new CheckfuConfigError({
				message: "The upload body is text, not bytes. For text, pass new Blob([text]).",
			})
		: value === undefined || value === null
			? new CheckfuConfigError({
					message:
						"The upload body is missing. Pass a File, a Blob, a Response, a stream, a Uint8Array or an ArrayBuffer as body.",
				})
			: unreadable()

const isObject = (value: unknown): boolean => typeof value === "object" && value !== null

/** Why no filename was found for a body: it has none to infer, or is no body at all. */
export const missingFilename = (body: unknown) =>
	isObject(body)
		? new CheckfuConfigError({
				message:
					"Pass a filename: it could not be inferred from the upload body (a File name, a read stream path or a Response URL).",
			})
		: notBytes(body)

const tagOf = (value: unknown): string => Object.prototype.toString.call(value)

const isArrayBuffer = <Value>(value: Value): value is Value & ArrayBuffer =>
	tagOf(value) === "[object ArrayBuffer]"

export const isBlob = (value: Uploadable): value is Blob =>
	tagOf(value) === "[object Blob]" || tagOf(value) === "[object File]"

const isResponse = (value: Uploadable): value is Response => tagOf(value) === "[object Response]"

const isReadableStream = (value: Uploadable): value is ReadableStream<Uint8Array> =>
	tagOf(value) === "[object ReadableStream]"

const lastSegment = (path: string): string | undefined => {
	const name = path.replaceAll("\\", "/").split("/").pop()
	return name === undefined || name.length === 0 ? undefined : name
}

export const inferFilename = (body: Uploadable): string | undefined => {
	if (isBlob(body)) {
		return "name" in body && typeof body.name === "string" && body.name.length > 0
			? body.name
			: undefined
	}
	if (isResponse(body)) {
		if (body.url.length === 0) {
			return undefined
		}
		try {
			return lastSegment(decodeURIComponent(new URL(body.url).pathname))
		} catch {
			return undefined
		}
	}
	return isObject(body) && "path" in body && typeof body.path === "string"
		? lastSegment(body.path)
		: undefined
}

const CONTENT_TYPE =
	/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:; ?[ -~]+)?$/u

/** Whether a media type is one the API accepts for a file or artifact. */
export const isContentType = (value: string): boolean => {
	const codePoints = Array.from(value).length
	return (
		codePoints >= 3 && codePoints <= MAX_ARTIFACT_CONTENT_TYPE_LENGTH && CONTENT_TYPE.test(value)
	)
}

export const inferContentType = (body: Uploadable): string | undefined =>
	isBlob(body) && isContentType(body.type) ? body.type : undefined

const readBlob = (blob: Blob): Promise<ArrayBuffer> =>
	typeof blob.arrayBuffer === "function" ? blob.arrayBuffer() : new Response(blob).arrayBuffer()

const readPending = async <A>(read: () => Promise<A>, signal?: AbortSignal): Promise<A> => {
	if (signal === undefined) {
		return read()
	}
	signal.throwIfAborted()
	const interrupted = Promise.withResolvers<never>()
	const abort = () => interrupted.reject(signal.reason)
	signal.addEventListener("abort", abort, { once: true })
	try {
		return await Promise.race([read(), interrupted.promise])
	} finally {
		signal.removeEventListener("abort", abort)
	}
}

const snapshotBlob = async (body: Blob, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> => {
	if (typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0) {
		throw unreadable()
	}
	if (body.size > MAX_PART_UPLOAD_FILE_BYTES) {
		throw fileTooLarge()
	}
	let source: ArrayBuffer
	try {
		source = await readPending(() => readBlob(body), signal)
	} catch (error) {
		throw unreadable(error)
	}
	if (source.byteLength !== body.size) {
		throw unreadable()
	}
	return new Uint8Array(new Uint8Array(source))
}

const collectCapped = async (chunks: AsyncIterable<unknown>): Promise<Uint8Array<ArrayBuffer>> => {
	const parts: Array<Uint8Array> = []
	let size = 0
	const pace = makeReadPacer()
	try {
		for await (const chunk of chunks) {
			await pace()
			const bytes = ArrayBuffer.isView(chunk)
				? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
				: isArrayBuffer(chunk)
					? new Uint8Array(chunk)
					: undefined
			if (bytes === undefined) {
				throw notBytes(chunk)
			}
			if (bytes.byteLength > MAX_PART_UPLOAD_FILE_BYTES - size) {
				throw fileTooLarge()
			}
			parts.push(bytes.slice())
			size += bytes.byteLength
		}
	} catch (error) {
		throw error instanceof CheckfuConfigError ? error : unreadable(error)
	}
	return joinBytes(parts)
}

async function* readChunks(
	body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | ArrayBuffer>,
	signal?: AbortSignal,
): AsyncGenerator<Uint8Array | ArrayBuffer> {
	const source = isReadableStream(body) ? body.getReader() : body[Symbol.asyncIterator]()
	const cancel = () => {
		if ("next" in source) {
			void Promise.resolve()
				.then(() => source.return?.())
				.catch(() => undefined)
		} else {
			void source.cancel().catch(() => undefined)
			source.releaseLock()
		}
	}
	signal?.addEventListener("abort", cancel, { once: true })
	let finished = false
	try {
		if (signal?.aborted) {
			cancel()
			signal.throwIfAborted()
		}
		for (;;) {
			const next =
				"next" in source ? await readPending(() => source.next(), signal) : await source.read()
			signal?.throwIfAborted()
			if (next.done) {
				finished = true
				return
			}
			yield next.value
		}
	} finally {
		signal?.removeEventListener("abort", cancel)
		if (!signal?.aborted) {
			if (!finished) {
				cancel()
			} else if ("releaseLock" in source) {
				source.releaseLock()
			}
		}
	}
}

const snapshotResponse = async (
	body: Response,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
	const declared = Number(body.headers.get("content-length") ?? "0")
	if (Number.isFinite(declared) && declared > MAX_PART_UPLOAD_FILE_BYTES) {
		void body.body?.cancel().catch(() => undefined)
		throw fileTooLarge()
	}
	if (body.bodyUsed) {
		throw unreadable()
	}
	const stream = body.body
	return stream === null ? new Uint8Array(0) : collectCapped(readChunks(stream, signal))
}

/** Read an upload body into memory, failing closed past the file size limit. */
export const snapshotUploadBytes = async (
	body: Uploadable,
	signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> => {
	signal?.throwIfAborted()
	if (ArrayBuffer.isView(body) || isArrayBuffer(body)) {
		if (body.byteLength > MAX_PART_UPLOAD_FILE_BYTES) {
			throw fileTooLarge()
		}
		return new Uint8Array(ArrayBuffer.isView(body) ? body : new Uint8Array(body))
	}
	if (isBlob(body)) {
		return snapshotBlob(body, signal)
	}
	if (isResponse(body)) {
		return snapshotResponse(body, signal)
	}
	if (
		isObject(body) &&
		(isReadableStream(body) || typeof body[Symbol.asyncIterator] === "function")
	) {
		return collectCapped(readChunks(body, signal))
	}
	throw notBytes(body)
}

/**
 * Read any `Uploadable` into a `File`. The name defaults to the body's own (a `File` name, a read stream
 * path or a `Response` URL) and the type to a `Blob`'s type.
 */
export const toFile = async (
	value: Uploadable,
	name?: string,
	options?: { readonly type?: string | undefined },
): Promise<File> => {
	const filename = name ?? inferFilename(value)
	if (filename === undefined) {
		throw missingFilename(value)
	}
	const bytes = await snapshotUploadBytes(value)
	const type = options?.type ?? (isBlob(value) ? value.type : "")
	return new File([bytes], filename, { type })
}
