import * as Effect from "effect/Effect"
import { collectBinaryContent, downloadByteLimit, unreadWebResponse } from "./BinaryContent.ts"
import type { DownloadLimits } from "./BinaryContent.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import {
	ArtifactsResource,
	ArtifactsVersionsResource,
	EffectArtifactsResource,
	EffectArtifactsVersionsResource,
} from "./generated/Resources.ts"
import { MAX_ARTIFACT_FILE_BYTES } from "./Limits.ts"
import { executeResponsePromise, executeUnaryPromise } from "./PromiseRuntime.ts"
import type { APIPromise, PromiseRequestOptions, PromiseSdkRuntime } from "./PromiseRuntime.ts"
import {
	decodeEndpointParams,
	executeWithRetries,
	forbidIdempotencyKey,
	snapshotRequestOptions,
	unwrapResponse,
} from "./Runtime.ts"
import type {
	AnyRequestOptions,
	EffectSdkRuntime,
	EndpointQuery,
	PathParam,
	RequestOptions,
	WithResponse,
	WithResponseRequestOptions,
} from "./Runtime.ts"

type ArtifactId = PathParam<"artifacts", "getFileContent", "artifact_id">
type ArtifactVersion = PathParam<"artifacts", "getFileContent", "version">
type ArtifactContentQuery = EndpointQuery<"artifacts", "getFileContent">

const openArtifactFileContent = (
	runtime: EffectSdkRuntime,
	artifactId: ArtifactId,
	version: ArtifactVersion,
	{ file }: ArtifactContentQuery,
	options: RequestOptions<never> | undefined,
): Effect.Effect<WithResponse<Response>, CheckfuSdkError> => {
	const requestOptions = snapshotRequestOptions(options)
	return Effect.gen(function* () {
		yield* forbidIdempotencyKey("artifacts.versions.content", requestOptions)
		const params = yield* decodeEndpointParams("artifacts", "getFileContent", {
			artifact_id: artifactId,
			version,
		})
		return yield* executeWithRetries(
			runtime,
			"checkfu.artifacts.versions.content",
			"idempotent",
			requestOptions,
			() =>
				Effect.gen(function* () {
					const [, response] = yield* runtime.raw.artifacts.getFileContent({
						params,
						query: { file },
						responseMode: "decoded-and-response",
					})
					return [yield* unreadWebResponse(response), response] as const
				}),
		)
	})
}

class EffectArtifactFileVersions extends EffectArtifactsVersionsResource {
	readonly #runtime: EffectSdkRuntime

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.#runtime = runtime
	}

	/** Download the bytes of one file in the specified immutable version. */
	content(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		options: WithResponseRequestOptions<never> & DownloadLimits,
	): Effect.Effect<WithResponse<Uint8Array>, CheckfuSdkError>
	content(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		options?: RequestOptions<never> & DownloadLimits,
	): Effect.Effect<Uint8Array, CheckfuSdkError>
	content(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		options?: AnyRequestOptions<never> & DownloadLimits,
	): Effect.Effect<unknown, CheckfuSdkError> {
		const runtime = this.#runtime
		const requestOptions = snapshotRequestOptions(options)
		return unwrapResponse(
			Effect.gen(function* () {
				yield* forbidIdempotencyKey("artifacts.versions.content", requestOptions)
				const maxBytes = yield* downloadByteLimit(requestOptions?.maxBytes, MAX_ARTIFACT_FILE_BYTES)
				const { file } = query
				const params = yield* decodeEndpointParams("artifacts", "getFileContent", {
					artifact_id: artifactId,
					version,
				})
				return yield* executeWithRetries(
					runtime,
					"checkfu.artifacts.versions.content",
					"idempotent",
					requestOptions,
					() =>
						Effect.gen(function* () {
							const [, response] = yield* runtime.raw.artifacts.getFileContent({
								params,
								query: { file },
								responseMode: "decoded-and-response",
							})
							const bytes = yield* collectBinaryContent(response, maxBytes, "Artifact file content")
							return [bytes, response] as const
						}),
				)
			}),
			requestOptions,
		)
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
		options?: PromiseRequestOptions<never>,
	): APIPromise<Response> {
		return executeResponsePromise(this.#runtime, options, (runtime, effectOptions) =>
			openArtifactFileContent(runtime, artifactId, version, query, effectOptions),
		)
	}

	/** Download the bytes of one file in the specified immutable version, at most `maxBytes`. */
	bytes(
		artifactId: ArtifactId,
		version: ArtifactVersion,
		query: ArtifactContentQuery,
		options?: PromiseRequestOptions<never> & DownloadLimits,
	): APIPromise<Uint8Array> {
		const maxBytes = options?.maxBytes
		return executeUnaryPromise<Uint8Array>(this.#runtime, options, (runtime, effectOptions) =>
			new EffectArtifactFileVersions(runtime).content(artifactId, version, query, {
				...effectOptions,
				maxBytes,
				withResponse: true,
			}),
		)
	}
}

export class EffectArtifactsWithContent extends EffectArtifactsResource {
	override readonly versions: EffectArtifactFileVersions

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.versions = new EffectArtifactFileVersions(runtime)
	}
}

export class ArtifactsWithContent extends ArtifactsResource {
	override readonly versions: ArtifactFileVersions

	constructor(runtime: PromiseSdkRuntime) {
		super(runtime)
		this.versions = new ArtifactFileVersions(runtime)
	}
}
