// Hand-written file transfer methods. Forge skips `files.upload` and `files.content` (`x-forge-skip`:
// raw byte bodies), so these sit beside the generated `list`/`retrieve`/`delete` with the same retry,
// idempotency and error behavior. They are installed on `client.files` for both clients.
import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { CheckfuApi } from "./Api.ts"
import {
	checkFileContentRange,
	collectBinaryContent,
	downloadByteLimit,
	unreadWebResponse,
} from "./BinaryContent.ts"
import type { DownloadLimits } from "./BinaryContent.ts"
import type { IsoDateTimes } from "./Boundary.ts"
import { CheckfuConfigError } from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { MAX_FILE_BYTES } from "./Limits.ts"
import { ArtifactContentType } from "./Schemas.ts"
import { EffectFilesResource, FilesResource } from "./generated/Resources.ts"
import { executeResponsePromise, executeUnaryPromise } from "./PromiseRuntime.ts"
import type { APIPromise, PromiseRequestOptions, PromiseSdkRuntime } from "./PromiseRuntime.ts"
import {
	decodeEndpointParams,
	executeWithRetries,
	forbidIdempotencyKey,
	resolveCallIdempotencyKey,
	snapshotRequestOptions,
	unwrapResponse,
	withResolvedIdempotencyKey,
} from "./Runtime.ts"
import type {
	AnyRequestOptions,
	EffectSdkRuntime,
	EndpointDecodedParams,
	EndpointQuery,
	EndpointSuccess,
	PathParam,
	RequestOptions,
	WithResponse,
	WithResponseRequestOptions,
} from "./Runtime.ts"

export const decodeFileContentResponse = HttpApiClient.decodeResponse(CheckfuApi, {
	group: "files",
	endpoint: "content",
})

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
	/** The file's bytes. A file never changes after upload. */
	readonly body: Uploadable
	/** Inferred from a `File` name, a read stream's path or a `Response` URL when omitted. */
	readonly filename?: NonNullable<EndpointQuery<"files", "upload">["filename"]> | undefined
	/** Media type; taken from a `File` or `Blob` type, else inferred from the filename extension, when omitted. */
	readonly content_type?: EndpointQuery<"files", "upload">["content_type"]
	/** Seconds until the file is deleted automatically (1 hour to 365 days); kept until deleted when omitted. */
	readonly expires_in_seconds?: EndpointQuery<"files", "upload">["expires_in_seconds"]
}

const fileTooLarge = () =>
	new CheckfuConfigError({ message: `File uploads may be at most ${MAX_FILE_BYTES} bytes.` })

const unreadable = (cause?: unknown) =>
	new CheckfuConfigError({ message: "Could not read the file upload body.", cause })

const missingFilename = () =>
	new CheckfuConfigError({
		message:
			"Pass a filename: it could not be inferred from the upload body (a File name, a read stream path or a Response URL).",
	})

const tagOf = (value: unknown): string => Object.prototype.toString.call(value)

const isArrayBuffer = (value: Uploadable): value is ArrayBuffer =>
	tagOf(value) === "[object ArrayBuffer]"

const isBlob = (value: Uploadable): value is Blob =>
	tagOf(value) === "[object Blob]" || tagOf(value) === "[object File]"

const isResponse = (value: Uploadable): value is Response => tagOf(value) === "[object Response]"

const isReadableStream = (value: Uploadable): value is ReadableStream<Uint8Array> =>
	tagOf(value) === "[object ReadableStream]"

const lastSegment = (path: string): string | undefined => {
	const name = path.replaceAll("\\", "/").split("/").pop()
	return name === undefined || name.length === 0 ? undefined : name
}

const inferFilename = (body: Uploadable): string | undefined => {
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
	return "path" in body && typeof body.path === "string" ? lastSegment(body.path) : undefined
}

const inferContentType = (body: Uploadable): string | undefined =>
	isBlob(body) ? Option.getOrUndefined(decodeContentType(body.type)) : undefined

const decodeContentType = Schema.decodeOption(ArtifactContentType)

const readBlob = (blob: Blob): Promise<ArrayBuffer> =>
	typeof blob.arrayBuffer === "function" ? blob.arrayBuffer() : new Response(blob).arrayBuffer()

const snapshotBlob = (body: Blob) =>
	Effect.tryPromise({
		try: async () => {
			if (typeof body.size !== "number" || !Number.isSafeInteger(body.size) || body.size < 0) {
				throw unreadable()
			}
			if (body.size > MAX_FILE_BYTES) {
				throw fileTooLarge()
			}
			const source = await readBlob(body)
			if (source.byteLength !== body.size) {
				throw unreadable()
			}
			return new Uint8Array(new Uint8Array(source))
		},
		catch: (cause) => (cause instanceof CheckfuConfigError ? cause : unreadable(cause)),
	})

const collectCapped = (chunks: Stream.Stream<Uint8Array | ArrayBuffer, CheckfuConfigError>) =>
	chunks.pipe(
		Stream.runFoldEffect(
			() => ({ parts: new Array<Uint8Array>(), size: 0 }),
			(collected, chunk) => {
				const bytes = ArrayBuffer.isView(chunk)
					? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
					: isArrayBuffer(chunk)
						? new Uint8Array(chunk)
						: undefined
				if (bytes === undefined) {
					return Effect.fail(unreadable())
				}
				if (bytes.byteLength > MAX_FILE_BYTES - collected.size) {
					return Effect.fail(fileTooLarge())
				}
				collected.parts.push(bytes.slice())
				return Effect.succeed({ parts: collected.parts, size: collected.size + bytes.byteLength })
			},
		),
		Effect.map(({ parts, size }) => {
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const part of parts) {
				bytes.set(part, offset)
				offset += part.byteLength
			}
			return bytes
		}),
	)

const snapshotResponse = (body: Response) => {
	const declared = Number(body.headers.get("content-length") ?? "0")
	if (Number.isFinite(declared) && declared > MAX_FILE_BYTES) {
		return Effect.andThen(
			Effect.promise(() => body.body?.cancel().catch(() => undefined) ?? Promise.resolve()),
			Effect.fail(fileTooLarge()),
		)
	}
	if (body.bodyUsed) {
		return Effect.fail(unreadable())
	}
	const stream = body.body
	return stream === null ? Effect.succeed(new Uint8Array(0)) : snapshotReadable(stream)
}

const snapshotReadable = (stream: ReadableStream<Uint8Array>) =>
	collectCapped(Stream.fromReadableStream({ evaluate: () => stream, onError: unreadable }))

/** Read an upload body into memory, failing closed past the file size limit. */
const snapshotUploadBytes = (
	body: Uploadable,
): Effect.Effect<Uint8Array<ArrayBuffer>, CheckfuConfigError> => {
	if (ArrayBuffer.isView(body) || isArrayBuffer(body)) {
		return body.byteLength > MAX_FILE_BYTES
			? Effect.fail(fileTooLarge())
			: Effect.succeed(new Uint8Array(ArrayBuffer.isView(body) ? body : new Uint8Array(body)))
	}
	if (isBlob(body)) {
		return snapshotBlob(body)
	}
	if (isResponse(body)) {
		return snapshotResponse(body)
	}
	if (isReadableStream(body)) {
		return snapshotReadable(body)
	}
	return typeof body[Symbol.asyncIterator] === "function"
		? collectCapped(Stream.fromAsyncIterable(body, unreadable))
		: Effect.fail(unreadable())
}

/**
 * Read any `Uploadable` into a `File`. The name defaults to the body's own (a `File` name, a read stream
 * path or a `Response` URL) and the type to a `Blob`'s type.
 */
export const toFile = (
	value: Uploadable,
	name?: string,
	options?: { readonly type?: string | undefined },
): Promise<File> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const filename = name ?? inferFilename(value)
			if (filename === undefined) {
				return yield* missingFilename()
			}
			const bytes = yield* snapshotUploadBytes(value)
			const type = options?.type ?? (isBlob(value) ? value.type : "")
			return new File([bytes], filename, { type })
		}),
	)

const requestFileContent = (
	rt: EffectSdkRuntime,
	params: EndpointDecodedParams<"files", "content">,
) =>
	Effect.gen(function* () {
		const response = yield* rt.raw.files.content({ params, responseMode: "response-only" })
		if (response.status === 304) {
			return response
		}
		if (response.status === 200 || response.status === 206) {
			yield* checkFileContentRange(response)
			return response
		}
		yield* decodeFileContentResponse(response)
		return yield* new CheckfuConfigError({ message: "Unexpected file download response." })
	})

const openFileContent = (
	rt: EffectSdkRuntime,
	fileId: PathParam<"files", "content", "file_id">,
	options: RequestOptions<never> | undefined,
): Effect.Effect<WithResponse<Response>, CheckfuSdkError> => {
	const requestOptions = snapshotRequestOptions(options)
	return Effect.gen(function* () {
		yield* forbidIdempotencyKey("files.content", requestOptions)
		const params = yield* decodeEndpointParams("files", "content", { file_id: fileId })
		return yield* executeWithRetries(
			rt,
			"checkfu.files.content",
			"idempotent",
			requestOptions,
			() =>
				Effect.gen(function* () {
					const response = yield* requestFileContent(rt, params)
					return [yield* unreadWebResponse(response), response] as const
				}),
		)
	})
}

export class EffectFiles extends EffectFilesResource {
	readonly #rt: EffectSdkRuntime

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.#rt = runtime
	}

	/** Upload one file (at most the API's file size limit). Retried only when an idempotency key is set. */
	upload(
		params: UploadFileParams,
		options: WithResponseRequestOptions,
	): Effect.Effect<WithResponse<EndpointSuccess<"files", "upload">>, CheckfuSdkError>
	upload(
		params: UploadFileParams,
		options?: RequestOptions,
	): Effect.Effect<EndpointSuccess<"files", "upload">, CheckfuSdkError>
	upload(
		params: UploadFileParams,
		options?: AnyRequestOptions,
	): Effect.Effect<unknown, CheckfuSdkError> {
		const rt = this.#rt
		const requestOptions = snapshotRequestOptions(options)
		return unwrapResponse(
			Effect.gen(function* () {
				const { body, expires_in_seconds } = params
				const key = yield* resolveCallIdempotencyKey(rt, requestOptions)
				const filename = params.filename ?? inferFilename(body)
				if (filename === undefined) {
					return yield* missingFilename()
				}
				const content_type = params.content_type ?? inferContentType(body)
				const bytes = yield* snapshotUploadBytes(body)
				return yield* executeWithRetries(
					rt,
					"checkfu.files.upload",
					key !== undefined ? "idempotent" : "pre-commit-only",
					withResolvedIdempotencyKey(requestOptions, key),
					() =>
						rt.raw.files.upload({
							headers: key === undefined ? {} : { "idempotency-key": key },
							query: {
								filename,
								...(content_type === undefined ? {} : { content_type }),
								...(expires_in_seconds === undefined ? {} : { expires_in_seconds }),
							},
							payload: bytes,
							responseMode: "decoded-and-response",
						}),
				)
			}),
			requestOptions,
		)
	}

	/** Download a file's bytes. An unchanged response has zero bytes and status 304. */
	content(
		fileId: PathParam<"files", "content", "file_id">,
		options: WithResponseRequestOptions<never> & DownloadLimits,
	): Effect.Effect<WithResponse<Uint8Array>, CheckfuSdkError>
	content(
		fileId: PathParam<"files", "content", "file_id">,
		options?: RequestOptions<never> & DownloadLimits,
	): Effect.Effect<Uint8Array, CheckfuSdkError>
	content(
		fileId: PathParam<"files", "content", "file_id">,
		options?: AnyRequestOptions<never> & DownloadLimits,
	): Effect.Effect<unknown, CheckfuSdkError> {
		const rt = this.#rt
		const requestOptions = snapshotRequestOptions(options)
		return unwrapResponse(
			Effect.gen(function* () {
				yield* forbidIdempotencyKey("files.content", requestOptions)
				const maxBytes = yield* downloadByteLimit(requestOptions?.maxBytes, MAX_FILE_BYTES)
				const params = yield* decodeEndpointParams("files", "content", { file_id: fileId })
				return yield* executeWithRetries(
					rt,
					"checkfu.files.content",
					"idempotent",
					requestOptions,
					() =>
						Effect.gen(function* () {
							const response = yield* requestFileContent(rt, params)
							if (response.status === 304) {
								return [new Uint8Array(0), response] as const
							}
							const bytes = yield* collectBinaryContent(response, maxBytes, "File content")
							return [bytes, response] as const
						}),
				)
			}),
			requestOptions,
		)
	}

	/** Download a file's bytes. An unchanged response has zero bytes and status 304. */
	readonly download = this.content.bind(this)
}

export class Files extends FilesResource {
	readonly #rt: PromiseSdkRuntime

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.#rt = runtime
	}

	/** Upload one file. Pass `idempotencyKey` to make retries safe. */
	upload(
		params: UploadFileParams,
		options?: PromiseRequestOptions,
	): APIPromise<IsoDateTimes<EndpointSuccess<"files", "upload">>> {
		return executeUnaryPromise(this.#rt, options, (effectRuntime, effectOpts) =>
			new EffectFiles(effectRuntime).upload(params, { ...effectOpts, withResponse: true }),
		)
	}

	/** Download a file as a streamable `Response`. An unchanged response has status 304 and no body. */
	content(
		fileId: PathParam<"files", "content", "file_id">,
		options?: PromiseRequestOptions<never>,
	): APIPromise<Response> {
		return executeResponsePromise(this.#rt, options, (effectRuntime, effectOpts) =>
			openFileContent(effectRuntime, fileId, effectOpts),
		)
	}

	/** Download a file as a streamable `Response`. */
	readonly download = this.content.bind(this)

	/** Download a file's bytes into memory, at most `maxBytes`. */
	bytes(
		fileId: PathParam<"files", "content", "file_id">,
		options?: PromiseRequestOptions<never> & DownloadLimits,
	): APIPromise<Uint8Array> {
		const maxBytes = options?.maxBytes
		return executeUnaryPromise<Uint8Array>(this.#rt, options, (effectRuntime, effectOpts) =>
			new EffectFiles(effectRuntime).content(fileId, {
				...effectOpts,
				maxBytes,
				withResponse: true,
			}),
		)
	}
}
