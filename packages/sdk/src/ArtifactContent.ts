import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import { CheckfuApi } from "./Api.ts"
import { CheckfuConfigError } from "./Errors.ts"
import { checkFileContentRange, collectBinaryContent, downloadByteLimit } from "./BinaryContent.ts"
import type { DownloadLimits } from "./BinaryContent.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { EffectArtifactsResource, EffectArtifactsVersionsResource } from "./generated/Resources.ts"
import { MAX_ARTIFACT_FILE_BYTES } from "./Limits.ts"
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

const decodeArtifactResponse = HttpApiClient.decodeResponse(CheckfuApi, {
	group: "artifacts",
	endpoint: "getFileContent",
})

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
							const response = yield* runtime.raw.artifacts.getFileContent({
								params,
								query: { file },
								responseMode: "response-only",
							})
							if (response.status === 304) {
								return [new Uint8Array(0), response] as const
							}
							if (response.status !== 200 && response.status !== 206) {
								yield* decodeArtifactResponse(response)
								return yield* Effect.fail(
									new CheckfuConfigError({
										message: "Unexpected artifact file download response.",
									}),
								)
							}
							yield* checkFileContentRange(response)
							const bytes = yield* collectBinaryContent(response, maxBytes, "Artifact file content")
							return [bytes, response] as const
						}),
				)
			}),
			requestOptions,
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
