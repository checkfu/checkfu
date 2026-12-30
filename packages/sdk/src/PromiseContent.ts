// Hand-written Promise methods that move raw bytes (file uploads and downloads, artifact file content)
// and receive webhooks. They sit beside the generated methods with the same retry, idempotency and
// error behavior.
import { contentRange, byteCount, matchesRange, requestedRange } from "./ByteRanges.ts"
import { APIConnectionError, CheckfuConfigError } from "./ErrorClasses.ts"
import {
	ArtifactsResource,
	ArtifactsVersionsResource,
	FilesResource,
	SessionsResource,
	SessionsWorkspaceResource,
	WebhooksResource,
} from "./generated/FetchBindings.ts"
import type { PromiseOperationTypes } from "./generated/FetchBindings.ts"
import { parseJsonAs } from "./JsonParse.ts"
import { MAX_ARTIFACT_FILE_BYTES, MAX_PART_UPLOAD_FILE_BYTES } from "./Limits.ts"
import { isArtifactPath } from "./PathSegment.ts"
import {
	APIPromise,
	readOperation,
	responseOperation,
	snapshotRequestOptions,
} from "./PromiseRuntime.ts"
import type { PromiseRequestOptions, PromiseSdkRuntime, WithRequestId } from "./PromiseRuntime.ts"
import {
	abortedError,
	cancelBody,
	forbidIdempotencyKey,
	linkSignals,
	readBodyText,
	resolveCallIdempotencyKey,
	resolveTimeoutMs,
	withKeyHeader,
} from "./PromiseTransport.ts"
import type { PreparedRequest, ReadContext, TransportRequestOptions } from "./PromiseTransport.ts"
import {
	invalidRequest,
	lookupHeader,
	makeReadPacer,
	mergeHeaderMaps,
	snapshotHeaders,
	validatePathSegment,
} from "./TransportCore.ts"
import {
	inferContentType,
	inferFilename,
	missingFilename,
	sha256Hex,
	snapshotUploadBytes,
	uploadParts,
	uploadsInParts,
} from "./UploadBody.ts"
import type { UploadFileParams } from "./UploadBody.ts"
import { unwrapWebhookEvent, verifyWebhookSignature } from "./WebhookSignature.ts"
import type { WebhookEvent, WebhookHeaderBag } from "./WebhookSignature.ts"

export interface DownloadLimits {
	/** Maximum response bytes to buffer. The SDK's file limit still applies. */
	readonly maxBytes?: number | undefined
}

const downloadByteLimit = (maxBytes: number | undefined, ceiling: number): number => {
	const requested = maxBytes === undefined ? ceiling : maxBytes
	if (!Number.isSafeInteger(requested) || requested < 0) {
		throw new CheckfuConfigError({ message: "maxBytes must be a non-negative safe integer." })
	}
	return Math.min(requested, ceiling)
}

const permanent = (message: string) => new APIConnectionError({ message, transient: false })

/** Reads a binary body into memory, checking it against its declared length and `maxBytes`. */
const collectBinaryContent = async (
	response: Response,
	maxBytes: number,
	label: string,
	{ signal }: ReadContext,
): Promise<Uint8Array> => {
	const { headers, status } = response
	const coding = headers.get("content-encoding")?.trim().toLowerCase()
	const identity = coding === undefined || coding === "identity"
	const length = identity ? byteCount(headers.get("content-length") ?? undefined) : undefined
	const interval =
		identity && status === 206 ? contentRange(headers.get("content-range") ?? undefined) : undefined
	const range = interval === undefined ? undefined : interval.end - interval.start + 1n
	if (length !== undefined && range !== undefined && length !== range) {
		cancelBody(response)
		throw permanent(`${label} has conflicting Content-Length and Content-Range headers.`)
	}
	const expected = range ?? length
	if (expected !== undefined && expected > BigInt(maxBytes)) {
		cancelBody(response)
		throw permanent(`${label} exceeds ${maxBytes} bytes.`)
	}
	const expectedBytes = expected === undefined ? undefined : Number(expected)
	let bytes = new Uint8Array(0)
	let size = 0
	const body = response.body
	if (body !== null) {
		const reader = body.getReader()
		const pace = makeReadPacer()
		const onAbort = () => void reader.cancel().catch(() => undefined)
		signal.addEventListener("abort", onAbort, { once: true })
		try {
			for (;;) {
				await pace()
				if (signal.aborted) {
					throw signal.reason
				}
				const next = await reader.read()
				if (signal.aborted) {
					throw signal.reason
				}
				if (next.done) {
					break
				}
				const chunk = next.value
				if (chunk.byteLength === 0) {
					continue
				}
				const nextSize = size + chunk.byteLength
				if (nextSize > maxBytes) {
					throw permanent(`${label} exceeds ${maxBytes} bytes.`)
				}
				if (expectedBytes !== undefined && nextSize > expectedBytes) {
					throw permanent(`${label} exceeds the expected ${expectedBytes} bytes.`)
				}
				if (nextSize > bytes.byteLength) {
					const grown = new Uint8Array(Math.min(maxBytes, Math.max(nextSize, bytes.byteLength * 2)))
					grown.set(bytes.subarray(0, size))
					bytes = grown
				}
				bytes.set(chunk, size)
				size = nextSize
			}
		} catch (error) {
			void reader.cancel().catch(() => undefined)
			throw error
		} finally {
			signal.removeEventListener("abort", onAbort)
			reader.releaseLock()
		}
	}
	if (expectedBytes !== undefined && size !== expectedBytes) {
		throw new APIConnectionError({
			message: `Expected ${expectedBytes} bytes of ${label.toLowerCase()} and received ${size}.`,
			transient: true,
		})
	}
	return size === bytes.byteLength ? bytes : bytes.slice(0, size)
}

const pathSegment = (value: string | number, name: string): string => {
	if (typeof value === "number" && !(Number.isSafeInteger(value) && value > 0)) {
		throw invalidRequest(`Invalid ${name}: expected a positive integer.`)
	}
	const text = String(value)
	const error = validatePathSegment(text, name)
	if (error !== undefined) {
		throw invalidRequest(error)
	}
	return encodeURIComponent(text)
}

const isFileContentStatus = (status: number): boolean =>
	(status >= 200 && status < 300) || status === 304

// A download answers 200, a 206 for the byte range asked for, or 304 when the validator matched.
const checkDownload = (
	runtime: PromiseSdkRuntime,
	response: Response,
	options: TransportRequestOptions<never> | undefined,
	what: "file" | "workspace file" | "artifact file",
): void => {
	const { status } = response
	if (status === 304) {
		return
	}
	if (status !== 200 && status !== 206) {
		cancelBody(response)
		throw new CheckfuConfigError({ message: `Unexpected ${what} download response.` })
	}
	const range = lookupHeader(
		mergeHeaderMaps(runtime.config.defaultHeaders, options?.headers),
		"range",
	)
	const requested = requestedRange(typeof range === "string" ? range : undefined)
	if (requested === undefined || status !== 206) {
		return
	}
	const received = contentRange(response.headers.get("content-range") ?? undefined)
	if (received === undefined || !matchesRange(requested, received)) {
		cancelBody(response)
		throw permanent(
			`${what === "file" ? "File content" : what === "artifact file" ? "Artifact file" : "Workspace file"} has a Content-Range that does not match the requested byte range.`,
		)
	}
}

// An upload returns the File that `files.retrieve` reads.
type UploadedFile = WithRequestId<PromiseOperationTypes["files.retrieve"]["result"]>
type FileId = string

export class Files extends FilesResource {
	readonly #runtime: PromiseSdkRuntime

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.#runtime = runtime
	}

	/**
	 * Upload one file of up to 500 MiB. A file over 16 MiB is sent in parts, each retried on its own;
	 * for a smaller one pass `idempotencyKey` to make retries safe.
	 */
	upload(params: UploadFileParams, rawOptions?: PromiseRequestOptions): APIPromise<UploadedFile> {
		const runtime = this.#runtime
		const options = snapshotRequestOptions(rawOptions)
		return new APIPromise(
			(async () => {
				const { body, expires_in_seconds } = params
				const key = resolveCallIdempotencyKey(runtime.config, options)
				const filename = params.filename ?? inferFilename(body)
				if (filename === undefined) {
					throw missingFilename(body)
				}
				const content_type = params.content_type ?? inferContentType(body)
				const { controller, release } = linkSignals([options?.signal, runtime.lifecycle])
				let bytes: Uint8Array<ArrayBuffer>
				try {
					bytes = await snapshotUploadBytes(body, controller.signal)
				} catch (error) {
					throw controller.signal.aborted ? abortedError() : error
				} finally {
					release()
				}
				if (!uploadsInParts(bytes.byteLength)) {
					return readOperation(
						runtime,
						(): PreparedRequest => ({
							method: "POST",
							path: "/v1/files",
							query: [
								["filename", filename],
								...(content_type === undefined ? [] : [["content_type", content_type] as const]),
								...(expires_in_seconds === undefined
									? []
									: [["expires_in_seconds", String(expires_in_seconds)] as const]),
							],
							body: bytes,
							contentType: "application/octet-stream",
							headers: withKeyHeader(options?.headers, key),
							label: "checkfu.files.upload",
							safety: key === undefined ? "pre-commit-only" : "idempotent",
						}),
						options,
						readUploadResult,
					).withResponse()
				}
				// A file sent in parts takes no key, as an option or a header: each part is retried on its own.
				const { idempotencyKey: _key, ...keyless } = options ?? {}
				const callOptions = {
					...keyless,
					timeout: resolveTimeoutMs(keyless.timeout, runtime.config.timeoutMs),
					headers: withKeyHeader(keyless.headers, undefined),
				}
				const upload = await this.createUpload(
					{
						filename,
						size: bytes.byteLength,
						...(content_type === undefined ? {} : { content_type }),
						...(expires_in_seconds === undefined ? {} : { expires_in_seconds }),
					},
					callOptions,
				)
				for (const [index, part] of uploadParts(bytes, upload.part_size).entries()) {
					await readOperation(
						runtime,
						(): PreparedRequest => ({
							method: "PUT",
							path: `/v1/files/${encodeURIComponent(upload.id)}/parts/${index + 1}`,
							body: part,
							contentType: "application/octet-stream",
							headers: callOptions.headers,
							label: "checkfu.files.uploadPart",
							safety: "idempotent",
						}),
						callOptions,
						async (response, { signal }) => {
							await readBodyText(response, signal)
						},
					)
				}
				return this.completeUpload(
					upload.id,
					{ sha256: await sha256Hex(bytes) },
					callOptions,
				).withResponse()
			})(),
		)
	}

	/** Download a file as a streamable `Response`. An unchanged response has status 304 and no body. */
	content(fileId: FileId, rawOptions?: PromiseRequestOptions<never>): APIPromise<Response> {
		const runtime = this.#runtime
		const options = snapshotRequestOptions(rawOptions)
		return responseOperation(
			runtime,
			() => this.#prepareContent(fileId, options, undefined),
			options,
			isFileContentStatus,
			(response) => this.#checkContent(response, options),
		)
	}

	/** Download a file as a streamable `Response`. */
	readonly download = this.content.bind(this)

	/** Download a file's bytes into memory, at most `maxBytes`. */
	bytes(
		fileId: FileId,
		rawOptions?: PromiseRequestOptions<never> & DownloadLimits,
	): APIPromise<Uint8Array> {
		const runtime = this.#runtime
		const options = snapshotRequestOptions(rawOptions)
		const maxBytes = options?.maxBytes
		return readOperation(
			runtime,
			() => this.#prepareContent(fileId, options, maxBytes),
			options,
			async (response, context) => {
				this.#checkContent(response, options)
				if (response.status === 304) {
					cancelBody(response)
					return new Uint8Array(0)
				}
				return collectBinaryContent(
					response,
					downloadByteLimit(maxBytes, MAX_PART_UPLOAD_FILE_BYTES),
					"File content",
					context,
				)
			},
			isFileContentStatus,
		)
	}

	#prepareContent(
		fileId: FileId,
		options: TransportRequestOptions<never> | undefined,
		maxBytes: number | undefined,
	): PreparedRequest {
		forbidIdempotencyKey("files.content", options)
		downloadByteLimit(maxBytes, MAX_PART_UPLOAD_FILE_BYTES)
		return {
			method: "GET",
			path: `/v1/files/${pathSegment(fileId, "file_id")}/content`,
			headers: snapshotHeaders(options?.headers),
			label: "checkfu.files.content",
			safety: "idempotent",
		}
	}

	#checkContent(response: Response, options: TransportRequestOptions<never> | undefined): void {
		checkDownload(this.#runtime, response, options, "file")
	}
}

const readUploadResult = async (
	response: Response,
	{ signal }: ReadContext,
): Promise<UploadedFile> => {
	const text = await readBodyText(response, signal)
	try {
		return parseJsonAs<UploadedFile>(text)
	} catch (error) {
		throw new APIConnectionError({
			message: `Response validation failed: the ${response.status} response body is not JSON.`,
			cause: error,
		})
	}
}

type ArtifactId = string
type ArtifactVersion = number
interface ArtifactContentQuery {
	/** Path of the file inside the version. */
	readonly file: string
}

const prepareArtifactContent = (
	artifactId: ArtifactId,
	version: ArtifactVersion,
	query: ArtifactContentQuery,
	options: TransportRequestOptions<never> | undefined,
): PreparedRequest => {
	forbidIdempotencyKey("artifacts.versions.content", options)
	if (!isArtifactPath(query.file)) {
		throw invalidRequest(
			"Invalid file: expected a relative path inside the version, such as docs/index.html.",
		)
	}
	return {
		method: "GET",
		path: `/v1/artifacts/${pathSegment(artifactId, "artifact_id")}/versions/${pathSegment(version, "version")}/content`,
		query: [["file", query.file]],
		headers: snapshotHeaders(options?.headers),
		label: "checkfu.artifacts.versions.content",
		safety: "idempotent",
	}
}

class ArtifactFileVersions extends ArtifactsVersionsResource {
	readonly #runtime: PromiseSdkRuntime

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.#runtime = runtime
	}

	/** Download one file in the specified immutable version as a streamable `Response`. */
	content(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		rawOptions?: PromiseRequestOptions<never>,
	): APIPromise<Response> {
		const options = snapshotRequestOptions(rawOptions)
		const file = { file: query.file }
		return responseOperation(
			this.#runtime,
			() => prepareArtifactContent(artifactId, version, file, options),
			options,
			isFileContentStatus,
			(response) => checkDownload(this.#runtime, response, options, "artifact file"),
		)
	}

	/** Download the bytes of one file in the specified immutable version, at most `maxBytes`. */
	bytes(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		rawOptions?: PromiseRequestOptions<never> & DownloadLimits,
	): APIPromise<Uint8Array> {
		const options = snapshotRequestOptions(rawOptions)
		const file = { file: query.file }
		const maxBytes = options?.maxBytes
		return readOperation(
			this.#runtime,
			() => {
				const request = prepareArtifactContent(artifactId, version, file, options)
				downloadByteLimit(maxBytes, MAX_ARTIFACT_FILE_BYTES)
				return request
			},
			options,
			async (response, context) => {
				checkDownload(this.#runtime, response, options, "artifact file")
				if (response.status === 304) {
					cancelBody(response)
					return new Uint8Array(0)
				}
				return collectBinaryContent(
					response,
					downloadByteLimit(maxBytes, MAX_ARTIFACT_FILE_BYTES),
					"Artifact file content",
					context,
				)
			},
			isFileContentStatus,
		)
	}
}

type SessionId = string
interface WorkspaceFileDownloadQuery {
	/** Absolute path of the file to download. */
	readonly path: string
	/** A commit id from `sessions.workspace.listCommits`: the file as it was at that commit. */
	readonly at_commit?: string | undefined
}

const prepareWorkspaceDownload = (
	sessionId: SessionId,
	query: WorkspaceFileDownloadQuery,
	options: TransportRequestOptions<never> | undefined,
): PreparedRequest => {
	forbidIdempotencyKey("sessions.workspace.download", options)
	return {
		method: "GET",
		path: `/v1/sessions/${pathSegment(sessionId, "session_id")}/workspace/files/raw`,
		query: [
			["path", query.path],
			...(query.at_commit === undefined ? [] : [["at_commit", query.at_commit] as const]),
		],
		headers: snapshotHeaders(options?.headers),
		label: "checkfu.sessions.workspace.download",
		safety: "idempotent",
	}
}

class SessionsWorkspaceWithDownload extends SessionsWorkspaceResource {
	readonly #runtime: PromiseSdkRuntime

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.#runtime = runtime
	}

	/**
	 * Download one file of the session's saved workspace as a streamable `Response`, of any size, or
	 * one byte range of it with a `Range` header. Pass `at_commit` for the file as it was at an
	 * earlier commit. An unchanged response (`If-None-Match`) has status 304 and no body.
	 */
	download(
		sessionId: SessionId,
		query: WorkspaceFileDownloadQuery,
		rawOptions?: PromiseRequestOptions<never>,
	): APIPromise<Response> {
		const runtime = this.#runtime
		const options = snapshotRequestOptions(rawOptions)
		const file = { path: query.path, at_commit: query.at_commit }
		return responseOperation(
			runtime,
			() => prepareWorkspaceDownload(sessionId, file, options),
			options,
			isFileContentStatus,
			(response) => checkDownload(runtime, response, options, "workspace file"),
		)
	}

	/** Download one file of the session's saved workspace into memory, at most `maxBytes`. */
	downloadBytes(
		sessionId: SessionId,
		query: WorkspaceFileDownloadQuery,
		rawOptions?: PromiseRequestOptions<never> & DownloadLimits,
	): APIPromise<Uint8Array> {
		const runtime = this.#runtime
		const options = snapshotRequestOptions(rawOptions)
		const file = { path: query.path, at_commit: query.at_commit }
		const maxBytes = options?.maxBytes
		return readOperation(
			runtime,
			() => {
				const request = prepareWorkspaceDownload(sessionId, file, options)
				downloadByteLimit(maxBytes, MAX_PART_UPLOAD_FILE_BYTES)
				return request
			},
			options,
			async (response, context) => {
				checkDownload(runtime, response, options, "workspace file")
				if (response.status === 304) {
					cancelBody(response)
					return new Uint8Array(0)
				}
				return collectBinaryContent(
					response,
					downloadByteLimit(maxBytes, MAX_PART_UPLOAD_FILE_BYTES),
					"Workspace file",
					context,
				)
			},
			isFileContentStatus,
		)
	}
}

/** Generated session methods, with `workspace.download` and `workspace.downloadBytes` for raw file bytes. */
export class SessionsWithDownload extends SessionsResource {
	override readonly workspace: SessionsWorkspaceWithDownload

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.workspace = new SessionsWorkspaceWithDownload(runtime)
	}
}

export class ArtifactsWithContent extends ArtifactsResource {
	override readonly versions: ArtifactFileVersions

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.versions = new ArtifactFileVersions(runtime)
	}
}

export interface WebhookReceiveOptions {
	/** Overrides the client's `webhookSecret` (or `CHECKFU_WEBHOOK_SECRET`). */
	readonly secret?: string | undefined
	readonly toleranceSeconds?: number | undefined
	readonly nowSeconds?: number | undefined
}

export const missingWebhookSecret = () =>
	new CheckfuConfigError({
		message:
			"Missing webhook signing secret. Pass { webhookSecret } to the client, export CHECKFU_WEBHOOK_SECRET, or pass { secret }.",
	})

/** The secret and replay window a delivery is checked with, or undefined when no secret is set. */
export const resolveWebhookOptions = (
	configured: string | undefined,
	options: WebhookReceiveOptions | undefined,
) => {
	const secret = (options?.secret ?? configured)?.trim()
	if (secret === undefined || secret.length === 0) {
		return undefined
	}
	return {
		secret,
		...(options?.toleranceSeconds === undefined
			? {}
			: { toleranceSeconds: options.toleranceSeconds }),
		...(options?.nowSeconds === undefined ? {} : { nowSeconds: options.nowSeconds }),
	}
}

export class Webhooks extends WebhooksResource {
	readonly #secret: string | undefined

	constructor(runtime: PromiseSdkRuntime, secret: string | undefined) {
		super(runtime)
		this.#secret = secret
	}

	/** Checks the signature and replay window of a delivery's raw body. */
	async verifySignature(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Promise<boolean> {
		const resolved = resolveWebhookOptions(this.#secret, options)
		if (resolved === undefined) {
			throw missingWebhookSecret()
		}
		return verifyWebhookSignature(body, headers, resolved)
	}

	/** Verifies a delivery's raw body and returns the event, including types newer than this SDK. */
	async unwrap(
		body: string | Uint8Array,
		headers: WebhookHeaderBag,
		options?: WebhookReceiveOptions,
	): Promise<WebhookEvent> {
		const resolved = resolveWebhookOptions(this.#secret, options)
		if (resolved === undefined) {
			throw missingWebhookSecret()
		}
		return unwrapWebhookEvent(body, headers, resolved)
	}
}
