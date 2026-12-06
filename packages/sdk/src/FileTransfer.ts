// Hand-written file transfer methods. Forge skips `files.upload` and `files.content` (`x-forge-skip`:
// raw byte bodies), so these sit beside the generated `list`/`retrieve`/`delete` with the same retry,
// idempotency and error behavior. They are installed on `client.files` for both clients.
import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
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

export type FileBytes = Uint8Array | ArrayBuffer | Blob

export interface UploadFileParams {
	/** The file's bytes. A file never changes after upload. */
	readonly body: FileBytes
	readonly filename: NonNullable<EndpointQuery<"files", "upload">["filename"]>
	/** Media type; inferred from the filename extension when omitted. */
	readonly content_type?: EndpointQuery<"files", "upload">["content_type"]
	/** Seconds until the file is deleted automatically (1 hour to 365 days); kept until deleted when omitted. */
	readonly expires_in_seconds?: EndpointQuery<"files", "upload">["expires_in_seconds"]
}

const fileTooLarge = () =>
	new CheckfuConfigError({ message: `File uploads may be at most ${MAX_FILE_BYTES} bytes.` })

const unreadable = () => new CheckfuConfigError({ message: "Could not read the file upload body." })

const isByteView = (body: FileBytes): body is Uint8Array => ArrayBuffer.isView(body)

const isArrayBuffer = (body: FileBytes): body is ArrayBuffer =>
	Object.prototype.toString.call(body) === "[object ArrayBuffer]"

const readBlob = (blob: Blob): Promise<ArrayBuffer> =>
	typeof blob.arrayBuffer === "function" ? blob.arrayBuffer() : new Response(blob).arrayBuffer()

const snapshotUploadBytes = (body: FileBytes) =>
	Effect.tryPromise({
		try: async () => {
			if (isByteView(body) || isArrayBuffer(body)) {
				if (body.byteLength > MAX_FILE_BYTES) {
					throw fileTooLarge()
				}
				return new Uint8Array(isByteView(body) ? body : new Uint8Array(body))
			}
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
		catch: (cause) =>
			cause instanceof CheckfuConfigError
				? cause
				: new CheckfuConfigError({ message: "Could not read the file upload body.", cause }),
	})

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

/** Effect client file transfer methods. */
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
				const { body, filename, content_type, expires_in_seconds } = params
				const key = yield* resolveCallIdempotencyKey(rt, requestOptions)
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

/** Promise client file transfer methods. */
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
