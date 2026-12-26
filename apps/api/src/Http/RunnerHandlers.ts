import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as ByteSize from "effect/ByteSize"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Stream from "effect/Stream"
import { MAX_WORK_BODY_BYTES } from "@checkfu/sdk/Limits"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { FileStoreError } from "../Files/FileStore.ts"
import { makeWorkBodies } from "../SelfHosted/WorkBodies.ts"
import type { EnvironmentId } from "@checkfu/domain/Environment"
import {
	RELAY_METHOD_HEADER,
	RELAY_URL_HEADER,
	RelayMethod,
	WORKSPACE_STORAGE_ORIGIN,
	isRelayUrl,
	RunnerAuthentication,
	RunnerCredential,
	WorkBodyLimit,
} from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { WorkspaceRelay } from "../SelfHosted/WorkspaceRelay.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject, rejectEnded } from "./HttpHelpers.ts"
import { RunnerKeyVerifier } from "../RunnerKey.ts"
import { RunnerWork } from "../SelfHosted/RunnerWork.ts"
import { INLINE_WORK_BYTES } from "../SelfHosted/WorkQueue.ts"
import type { WorkItem, WorkResult } from "../SelfHosted/WorkQueue.ts"

const MAX_WORK_JSON_BYTES = 2 * INLINE_WORK_BYTES + 64 * 1024

export const WorkBodyLimitLive = Layer.succeed(WorkBodyLimit, (httpEffect) =>
	Effect.provideService(
		httpEffect,
		HttpIncomingMessage.MaxBodySize,
		ByteSize.bytes(MAX_WORK_JSON_BYTES),
	),
)

export const RunnerAuthenticationLive = Layer.succeed(RunnerAuthentication, {
	runnerKey: (httpEffect, { credential }) =>
		Effect.provideService(httpEffect, RunnerCredential, credential),
})

const isRelayMethod = Schema.is(RelayMethod)

// The runner's own credential and hop headers stay here; the machine's headers go on.
const RELAY_DROPPED_HEADERS = new Set([
	"authorization",
	"connection",
	"content-length",
	"host",
	"keep-alive",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
])

const OUTPUT_TOO_LARGE =
	"The command's output was over 1 MiB inline: upload stdout to the item's output endpoint and name it as stdout_file."

const unavailable = () => reject(503, "Machine work is unavailable right now; retry.")

const inline = (result: WorkResult): WorkResult =>
	"error" in result
		? result
		: ("stdout" in result ? result.stdout.length : 0) + result.stderr.length > INLINE_WORK_BYTES
			? { error: OUTPUT_TOO_LARGE }
			: result

const stored = <A, E, R>(effect: Effect.Effect<A, E | FileStoreError, R>) =>
	Effect.catchTag(effect, "FileStoreError", (error) =>
		Effect.andThen(
			Effect.logError("Work body storage failed", error),
			reject(503, "Work body storage is unavailable; retry."),
		),
	)

export const RunnerLive = HttpApiBuilder.group(CheckfuApi, "runner", (handlers) =>
	Effect.gen(function* () {
		const verify = yield* RunnerKeyVerifier
		const work = yield* RunnerWork
		const tenants = yield* TenantClient
		const bodies = yield* makeWorkBodies
		const sessions = yield* SessionRunner
		const relay = yield* WorkspaceRelay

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

		/** The key may be replaced while a lease waits: its work then goes to the next runner. */
		const stillAuthorized = (
			environmentId: EnvironmentId,
			runner: string,
			items: ReadonlyArray<WorkItem>,
		) =>
			authorized(environmentId).pipe(
				Effect.tapCause(() =>
					Effect.ignore(
						work.heartbeat(
							environmentId,
							runner,
							[],
							false,
							items.map(({ id }) => id),
						),
					),
				),
			)

		const leasedItem = (environmentId: EnvironmentId, itemId: string) =>
			work.leased(environmentId, itemId).pipe(
				Effect.catchTag("HarnessCallFailed", unavailable),
				Effect.filterOrElse(
					(item) => item !== null,
					() => reject(404, `Work item ${itemId} is not leased to a runner of this environment.`),
				),
			)

		const checkedOutput = (environmentId: EnvironmentId, itemId: string, result: WorkResult) =>
			Effect.gen(function* () {
				if (!("stdout_file" in result)) {
					return result
				}
				if (result.stdout_file !== (yield* bodies.outputId(environmentId, itemId))) {
					return yield* reject(
						400,
						"stdout_file must be the file_id this item's output upload returned.",
					)
				}
				const held = yield* bodies.has(result.stdout_file)
				const pending =
					!held &&
					(yield* work
						.leased(environmentId, itemId)
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))) !== null
				if (pending) {
					return yield* reject(
						404,
						`The output of work item ${itemId} expired or was never uploaded; upload it again.`,
					)
				}
				return result
			})

		return handlers
			.handle("leaseWork", ({ params, payload }) =>
				work
					.lease(
						params.environment_id,
						payload.runner_id,
						payload.capacity ?? 1,
						(payload.wait_seconds ?? 25) * 1000,
						payload.mounts,
					)
					.pipe(
						Effect.catchTag("HarnessCallFailed", unavailable),
						handled,
						Effect.tap((items) =>
							items.length === 0
								? Effect.void
								: stillAuthorized(params.environment_id, payload.runner_id, items),
						),
						Effect.map((items) => ({ type: "work_lease" as const, items })),
						guarded(params.environment_id),
					),
			)
			.handle("heartbeatWork", ({ params, payload }) =>
				Effect.gen(function* () {
					const beat = yield* work
						.heartbeat(params.environment_id, payload.runner_id, payload.leased, payload.stopping)
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))
					return { type: "work_heartbeat" as const, ...beat }
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handle("reportWork", ({ params, payload }) =>
				Effect.gen(function* () {
					const { runner_id, ...reported } = payload
					const result = yield* checkedOutput(
						params.environment_id,
						params.item_id,
						inline(reported),
					)
					const receipt = yield* work
						.report(params.environment_id, runner_id, params.item_id, result)
						.pipe(Effect.catchTag("HarnessCallFailed", unavailable))
					if (receipt._tag === "unknown") {
						return yield* reject(404, `Work item ${params.item_id} not found.`, {
							resource_id: params.item_id,
						})
					}
					if (receipt._tag === "late") {
						return yield* reject(409, receipt.message)
					}
					return { type: "work_result" as const, item_id: params.item_id, result: receipt.result }
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handleRaw("workInput", ({ params }) =>
				Effect.gen(function* () {
					const item = yield* leasedItem(params.environment_id, params.item_id)
					if (item.stdin_file === null) {
						return yield* reject(404, `Work item ${params.item_id} has no stored input.`)
					}
					const opened = yield* stored(bodies.open(item.stdin_file))
					if (opened === null) {
						return yield* reject(
							404,
							`The input of work item ${params.item_id} expired or was removed.`,
						)
					}
					return HttpServerResponse.stream(opened.body, {
						status: 200,
						contentType: "application/octet-stream",
						contentLength: opened.size,
					})
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handleRaw("workOutput", ({ params, request }) =>
				Effect.gen(function* () {
					const size = Number(request.headers["content-length"] ?? Number.NaN)
					if (!Number.isSafeInteger(size) || size < 0) {
						return yield* reject(400, "Send the output with a Content-Length header.")
					}
					if (size > MAX_WORK_BODY_BYTES) {
						return yield* reject(
							413,
							`A work output may be at most ${MAX_WORK_BODY_BYTES} bytes; report an error result instead.`,
						)
					}
					yield* leasedItem(params.environment_id, params.item_id)
					const id = yield* bodies.outputId(params.environment_id, params.item_id)
					let received = 0
					const body = request.stream.pipe(
						Stream.takeUntil((chunk) => {
							received += chunk.byteLength
							return received > size
						}),
						Stream.mapError((cause) => new FileStoreError({ cause })),
					)
					const workspaceId = WorkspaceId.make(
						yield* tenants.resolveEnvironmentWorkspace(params.environment_id),
					)
					const outcome = yield* stored(bodies.put(id, body, size, workspaceId))
					if (outcome._tag === "Taken") {
						return yield* reject(409, "A different output was already uploaded for this item.")
					}
					if (outcome._tag === "Busy") {
						return yield* reject(503, "The upload took too long; retry it.")
					}
					if (outcome._tag === "SizeMismatch") {
						return yield* reject(
							400,
							`The body was ${outcome.received} bytes, not the ${outcome.declared} its Content-Length declared.`,
						)
					}
					return HttpServerResponse.jsonUnsafe({
						type: "work_output",
						item_id: params.item_id,
						file_id: id,
						size: outcome.state.size,
					})
				}).pipe(handled, guarded(params.environment_id)),
			)
			.handleRaw("relayEgress", ({ params, request }) =>
				Effect.gen(function* () {
					const method = request.headers[RELAY_METHOD_HEADER]
					const url = request.headers[RELAY_URL_HEADER]
					if (!isRelayMethod(method) || url === undefined || !isRelayUrl(url)) {
						return yield* reject(
							400,
							`Name the machine's request with ${RELAY_METHOD_HEADER} and a ${RELAY_URL_HEADER} that is https or on ${WORKSPACE_STORAGE_ORIGIN}.`,
						)
					}
					const workspaceId = WorkspaceId.make(
						yield* tenants.resolveEnvironmentWorkspace(params.environment_id),
					)
					const session = yield* sessions.getSession(params.session_id, workspaceId)
					if (session === null || session.environment_id !== params.environment_id) {
						return yield* reject(
							404,
							`Session ${params.session_id} does not run on environment ${params.environment_id}.`,
							{ resource_id: params.session_id },
						)
					}
					if (session.status === "terminated") {
						return yield* rejectEnded(params.session_id, session)
					}
					const headers = new Headers()
					for (const [name, value] of Object.entries(request.headers)) {
						if (!RELAY_DROPPED_HEADERS.has(name) && !name.startsWith("x-checkfu-")) {
							headers.set(name, value)
						}
					}
					const body =
						method === "GET" || method === "HEAD" ? null : Stream.toReadableStream(request.stream)
					const answer = yield* relay
						.relay(
							params.session_id,
							new Request(url, {
								method,
								headers,
								body,
								redirect: "manual",
								...(body === null ? {} : { duplex: "half" }),
							}),
						)
						.pipe(Effect.catchTag("WorkspaceRelayFailed", unavailable))
					return HttpServerResponse.fromWeb(answer)
				}).pipe(handled, guarded(params.environment_id)),
			)
	}),
)
