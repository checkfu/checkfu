// Hand-written workspace file download. Forge skips `sessions.downloadWorkspaceFile` (`x-forge-skip`:
// a raw byte body), so it sits beside the generated `sessions.workspace` methods with the same retry
// and error behavior, installed on the Effect client's `sessions.workspace`.
import * as Effect from "effect/Effect"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import { CheckfuApi } from "./Api.ts"
import { checkFileContentRange, collectBinaryContent, downloadByteLimit } from "./BinaryContent.ts"
import type { DownloadLimits } from "./BinaryContent.ts"
import { CheckfuConfigError } from "./Errors.ts"
import type { CheckfuSdkError } from "./Errors.ts"
import { MAX_PART_UPLOAD_FILE_BYTES } from "./Limits.ts"
import { EffectSessionsResource, EffectSessionsWorkspaceResource } from "./generated/Resources.ts"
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

type SessionId = PathParam<"sessions", "downloadWorkspaceFile", "session_id">
type WorkspaceFileDownloadQuery = EndpointQuery<"sessions", "downloadWorkspaceFile">

export const decodeWorkspaceDownloadResponse = HttpApiClient.decodeResponse(CheckfuApi, {
	group: "sessions",
	endpoint: "downloadWorkspaceFile",
})

class EffectSessionsWorkspaceWithDownload extends EffectSessionsWorkspaceResource {
	readonly #runtime: EffectSdkRuntime

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.#runtime = runtime
	}

	/**
	 * Download one file of the session's saved workspace as bytes, of any size up to `maxBytes`, or
	 * one byte range of it with a `Range` header. Pass `at_commit` for the file as it was at an
	 * earlier commit. An unchanged response (`If-None-Match`) has zero bytes and status 304.
	 */
	download(
		sessionId: SessionId,
		query: WorkspaceFileDownloadQuery,
		options: WithResponseRequestOptions<never> & DownloadLimits,
	): Effect.Effect<WithResponse<Uint8Array>, CheckfuSdkError>
	download(
		sessionId: SessionId,
		query: WorkspaceFileDownloadQuery,
		options?: RequestOptions<never> & DownloadLimits,
	): Effect.Effect<Uint8Array, CheckfuSdkError>
	download(
		sessionId: SessionId,
		query: WorkspaceFileDownloadQuery,
		options?: AnyRequestOptions<never> & DownloadLimits,
	): Effect.Effect<unknown, CheckfuSdkError> {
		const runtime = this.#runtime
		const requestOptions = snapshotRequestOptions(options)
		return unwrapResponse(
			Effect.gen(function* () {
				yield* forbidIdempotencyKey("sessions.workspace.download", requestOptions)
				const maxBytes = yield* downloadByteLimit(
					requestOptions?.maxBytes,
					MAX_PART_UPLOAD_FILE_BYTES,
				)
				const params = yield* decodeEndpointParams("sessions", "downloadWorkspaceFile", {
					session_id: sessionId,
				})
				const fileQuery = {
					path: query.path,
					...(query.at_commit === undefined ? {} : { at_commit: query.at_commit }),
				}
				return yield* executeWithRetries(
					runtime,
					"checkfu.sessions.workspace.download",
					"idempotent",
					requestOptions,
					() =>
						Effect.gen(function* () {
							const response = yield* runtime.raw.sessions.downloadWorkspaceFile({
								params,
								query: fileQuery,
								responseMode: "response-only",
							})
							if (response.status === 304) {
								return [new Uint8Array(0), response] as const
							}
							if (response.status !== 200 && response.status !== 206) {
								yield* decodeWorkspaceDownloadResponse(response)
								return yield* Effect.fail(
									new CheckfuConfigError({
										message: "Unexpected workspace file download response.",
									}),
								)
							}
							yield* checkFileContentRange(response)
							const bytes = yield* collectBinaryContent(response, maxBytes, "Workspace file")
							return [bytes, response] as const
						}),
				)
			}),
			requestOptions,
		)
	}
}

/** Generated session methods, with a `workspace.download` for the raw file bytes. */
export class EffectSessionsWithDownload extends EffectSessionsResource {
	override readonly workspace: EffectSessionsWorkspaceWithDownload

	constructor(runtime: EffectSdkRuntime) {
		super(runtime)
		this.workspace = new EffectSessionsWorkspaceWithDownload(runtime)
	}
}
