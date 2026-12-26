// Hand-written file transfer methods. Forge skips `files.upload` and `files.content` (`x-forge-skip`:
// raw byte bodies), so these sit beside the generated `list`/`retrieve`/`delete` with the same retry,
// idempotency and error behavior. They are installed on `client.files` for both clients.
import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import { CheckfuApi } from "./Api.ts"
import { checkFileContentRange, collectBinaryContent, downloadByteLimit } from "./BinaryContent.ts"
import type { DownloadLimits } from "./BinaryContent.ts"
import {
	inferContentType,
	inferFilename,
	missingFilename,
	sha256Hex,
	snapshotUploadBytes as snapshotBody,
	unreadable,
	uploadParts,
	uploadsInParts,
} from "./UploadBody.ts"
import type { Uploadable, UploadFileParams } from "./UploadBody.ts"
import { CheckfuConfigError } from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { MAX_PART_UPLOAD_FILE_BYTES } from "./Limits.ts"
import { mergeHeaderMaps } from "./TransportCore.ts"
import { EffectFilesResource } from "./generated/Resources.ts"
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
	EndpointSuccess,
	PathParam,
	RequestBody,
	RequestOptions,
	WithResponse,
	WithResponseRequestOptions,
} from "./Runtime.ts"

export { toFile } from "./UploadBody.ts"
export type { Uploadable, UploadFileParams } from "./UploadBody.ts"

export const decodeFileContentResponse = HttpApiClient.decodeResponse(CheckfuApi, {
	group: "files",
	endpoint: "content",
})

export const decodeArtifactContentResponse = HttpApiClient.decodeResponse(CheckfuApi, {
	group: "artifacts",
	endpoint: "getFileContent",
})

const snapshotUploadBytes = (body: Uploadable) =>
	Effect.tryPromise({
		try: (signal) => snapshotBody(body, signal),
		catch: (cause) => (cause instanceof CheckfuConfigError ? cause : unreadable(cause)),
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
		return yield* Effect.fail(
			new CheckfuConfigError({ message: "Unexpected file download response." }),
		)
	})

const uploadInParts = (
	rt: EffectSdkRuntime,
	files: EffectFilesResource,
	requestOptions: AnyRequestOptions | undefined,
	bytes: Uint8Array,
	start: RequestBody<"files", "createUpload">,
) =>
	Effect.gen(function* () {
		// A file sent in parts takes no key: each part is retried on its own.
		const callOptions = {
			headers: mergeHeaderMaps(requestOptions?.headers, { "idempotency-key": null }),
			timeout: requestOptions?.timeout,
			maxRetries: requestOptions?.maxRetries,
		}
		const upload = yield* files.createUpload(start, callOptions)
		for (const [index, part] of uploadParts(bytes, upload.part_size).entries()) {
			const params = yield* decodeEndpointParams("files", "uploadPart", {
				file_id: upload.id,
				part_number: index + 1,
			})
			yield* executeWithRetries(rt, "checkfu.files.uploadPart", "idempotent", callOptions, () =>
				rt.raw.files.uploadPart({
					params,
					payload: part,
					responseMode: "decoded-and-response",
				}),
			)
		}
		const sha256 = yield* Effect.tryPromise({ try: () => sha256Hex(bytes), catch: unreadable })
		return yield* files.completeUpload(
			upload.id,
			{ sha256 },
			{ ...callOptions, withResponse: true },
		)
	})

export class EffectFiles extends EffectFilesResource {
	readonly #rt: EffectSdkRuntime

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.#rt = runtime
	}

	/**
	 * Upload one file of up to 500 MiB. A file over 16 MiB is sent in parts, each retried on its own;
	 * a smaller one in one request, retried only when an idempotency key is set.
	 */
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
		const files = this
		const requestOptions = snapshotRequestOptions(options)
		return unwrapResponse(
			Effect.gen(function* () {
				const { body, expires_in_seconds } = params
				const key = yield* resolveCallIdempotencyKey(rt, requestOptions)
				const filename = params.filename ?? inferFilename(body)
				if (filename === undefined) {
					return yield* Effect.fail(missingFilename(body))
				}
				const content_type = params.content_type ?? inferContentType(body)
				const bytes = yield* snapshotUploadBytes(body)
				if (uploadsInParts(bytes.byteLength)) {
					return yield* uploadInParts(rt, files, requestOptions, bytes, {
						filename,
						size: bytes.byteLength,
						...(content_type === undefined ? {} : { content_type }),
						...(expires_in_seconds === undefined ? {} : { expires_in_seconds }),
					})
				}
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
				const maxBytes = yield* downloadByteLimit(
					requestOptions?.maxBytes,
					MAX_PART_UPLOAD_FILE_BYTES,
				)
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
