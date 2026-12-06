import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as ByteSize from "effect/ByteSize"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import type { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { RunnerAuthentication, RunnerCredential, WorkBodyLimit } from "@checkfu/sdk/Api"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { RunnerKeyVerifier } from "../RunnerKey.ts"
import { RunnerWork } from "../SelfHosted/RunnerWork.ts"
import { INLINE_WORK_BYTES } from "../SelfHosted/WorkQueue.ts"
import type { WorkResult } from "../SelfHosted/WorkQueue.ts"

const MAX_WORK_BODY_BYTES = 2 * INLINE_WORK_BYTES + 64 * 1024

export const WorkBodyLimitLive = Layer.succeed(WorkBodyLimit, (httpEffect) =>
	Effect.provideService(
		httpEffect,
		HttpIncomingMessage.MaxBodySize,
		ByteSize.bytes(MAX_WORK_BODY_BYTES),
	),
)

export const RunnerAuthenticationLive = Layer.succeed(RunnerAuthentication, {
	runnerKey: (httpEffect, { credential }) =>
		Effect.provideService(httpEffect, RunnerCredential, credential),
})

const OUTPUT_TOO_LARGE =
	"The command's output was over 1 MiB, which self-hosted runners cannot return yet."

const unavailable = () => reject(503, "Machine work is unavailable right now; retry.")

const inline = (result: WorkResult): WorkResult =>
	"exit_code" in result && result.stdout.length + result.stderr.length > INLINE_WORK_BYTES
		? { error: OUTPUT_TOO_LARGE }
		: result

export const RunnerLive = HttpApiBuilder.group(CheckfuApi, "runner", (handlers) =>
	Effect.gen(function* () {
		const verify = yield* RunnerKeyVerifier
		const work = yield* RunnerWork

		const authorized = (environmentId: EnvironmentId) =>
			Effect.gen(function* () {
				const credential = yield* RunnerCredential
				if (!(yield* verify(environmentId, Redacted.value(credential)))) {
					return yield* reject(401, "Invalid runner key for this environment.")
				}
			})

		const guarded =
			(environmentId: EnvironmentId) =>
			<A, E, R>(work: Effect.Effect<A, E, R>) =>
				Effect.andThen(authorized(environmentId), work)

		return handlers
			.handle("leaseWork", ({ params, payload }) =>
				Effect.gen(function* () {
					const items = yield* work
						.lease(
							params.environment_id,
							payload.runner_id,
							payload.capacity ?? 1,
							(payload.wait_seconds ?? 25) * 1000,
						)
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))
					return { type: "work_lease" as const, items }
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handle("heartbeatWork", ({ params, payload }) =>
				Effect.gen(function* () {
					const beat = yield* work
						.heartbeat(params.environment_id, payload.runner_id, payload.leased)
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))
					return { type: "work_heartbeat" as const, ...beat }
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handle("reportWork", ({ params, payload }) =>
				Effect.gen(function* () {
					const { runner_id, ...result } = payload
					const receipt = yield* work
						.report(params.environment_id, runner_id, params.item_id, inline(result))
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))
					if (receipt._tag === "unknown") {
						return yield* reject(404, `Work item ${params.item_id} not found.`)
					}
					if (receipt._tag === "late") {
						return yield* reject(409, receipt.message)
					}
					return { type: "work_result" as const, item_id: params.item_id, result: receipt.result }
				}).pipe(handled, guarded(params.environment_id)),
			)
	}),
)
