import { makeCheckfuHttpApiClientWith } from "@checkfu/sdk/Api"
import type {
	EnvironmentId,
	RunnerMounts,
	RunnerWorkItem,
	RunnerWorkResult,
} from "@checkfu/sdk/Schemas"
import { makeAuthorizedHttpClient } from "@checkfu/sdk/Transport"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import type * as Redacted from "effect/Redacted"
import { formatClientError } from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"

export interface Heartbeat {
	readonly cancel: ReadonlyArray<string>
	readonly expired: ReadonlyArray<string>
}

export interface WorkClient {
	readonly lease: (
		capacity: number,
		waitSeconds: number,
	) => Effect.Effect<ReadonlyArray<RunnerWorkItem>, CliFailure>
	readonly heartbeat: (
		leased: ReadonlyArray<string>,
		stopping?: true,
	) => Effect.Effect<Heartbeat, CliFailure>
	readonly report: (item: string, result: RunnerWorkResult) => Effect.Effect<void, CliFailure>
	readonly input: (item: string) => Effect.Effect<Uint8Array, CliFailure>
	readonly output: (item: string, stdout: Uint8Array) => Effect.Effect<string, CliFailure>
}

export const makeWorkClient = (options: {
	readonly baseUrl: string
	readonly environmentId: EnvironmentId
	readonly runnerId: string
	readonly key: Redacted.Redacted<string>
	/** The folders of this machine every session sees, as the API shows them. */
	readonly mounts: RunnerMounts
}): Effect.Effect<WorkClient, never, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const http = makeAuthorizedHttpClient(yield* HttpClient.HttpClient, options.key, {
			redirectErrorMessage: (status) =>
				`Unexpected HTTP ${status} redirect (redirects are not followed). Check --base-url.`,
		})
		const api = yield* makeCheckfuHttpApiClientWith({ baseUrl: options.baseUrl, httpClient: http })
		const params = { environment_id: options.environmentId }
		const item = (item_id: string) => ({ ...params, item_id })
		const runner_id = options.runnerId
		const folders = options.mounts.length === 0 ? {} : { mounts: options.mounts }
		return {
			lease: (capacity, wait_seconds) =>
				api.runner
					.leaseWork({ params, payload: { runner_id, capacity, wait_seconds, ...folders } })
					.pipe(
						Effect.mapBoth({ onSuccess: (lease) => lease.items, onFailure: formatClientError }),
					),
			heartbeat: (leased, stopping) =>
				api.runner
					.heartbeatWork({
						params,
						payload: {
							runner_id,
							leased: [...leased],
							...(stopping === undefined ? {} : { stopping }),
						},
					})
					.pipe(
						Effect.mapBoth({
							onSuccess: ({ cancel, expired }) => ({ cancel, expired }),
							onFailure: formatClientError,
						}),
					),
			report: (id, result) =>
				api.runner
					.reportWork({ params: item(id), payload: { runner_id, ...result } })
					.pipe(Effect.asVoid, Effect.mapError(formatClientError)),
			input: (id) =>
				api.runner.workInput({ params: item(id) }).pipe(Effect.mapError(formatClientError)),
			output: (id, stdout) =>
				api.runner
					.workOutput({ params: item(id), payload: stdout })
					.pipe(
						Effect.mapBoth({ onSuccess: (stored) => stored.file_id, onFailure: formatClientError }),
					),
		} satisfies WorkClient
	})
