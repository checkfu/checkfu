import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { HarnessCallFailed } from "../HarnessCall.ts"
import { makeWorkQueue } from "./WorkQueue.ts"
import type {
	ConnectedRunner,
	Heartbeat,
	ResultReceipt,
	WorkItem,
	WorkOutcome,
	WorkQueue,
	WorkRequest,
	WorkResult,
} from "./WorkQueue.ts"

export interface RunnerWorkService {
	readonly lease: (
		environmentId: string,
		runner: string,
		capacity: number,
		waitMs: number,
		mounts?: RunnerMounts,
	) => Effect.Effect<ReadonlyArray<WorkItem>, HarnessCallFailed>
	readonly runner: (
		environmentId: string,
	) => Effect.Effect<ConnectedRunner | null, HarnessCallFailed>
	readonly heartbeat: (
		environmentId: string,
		runner: string,
		leased: ReadonlyArray<string>,
		stopping?: boolean,
		notReceived?: ReadonlyArray<string>,
	) => Effect.Effect<Heartbeat, HarnessCallFailed>
	readonly leased: (
		environmentId: string,
		item: string,
	) => Effect.Effect<WorkItem | null, HarnessCallFailed>
	readonly report: (
		environmentId: string,
		runner: string,
		item: string,
		result: WorkResult,
	) => Effect.Effect<ResultReceipt, HarnessCallFailed>
}

const unavailable = () =>
	Effect.fail(new HarnessCallFailed({ cause: "Machine work is not wired in this runtime." }))

export const RunnerWork = Context.Reference<RunnerWorkService>("@checkfu/api/RunnerWork", {
	defaultValue: () => ({
		lease: unavailable,
		runner: unavailable,
		heartbeat: unavailable,
		leased: unavailable,
		report: unavailable,
	}),
})

export interface LocalRunnerWork {
	readonly service: RunnerWorkService
	readonly submit: (environmentId: string, request: WorkRequest) => Effect.Effect<WorkOutcome>
}

export const makeLocalRunnerWork: Effect.Effect<LocalRunnerWork> = Effect.sync(() => {
	const queues = new Map<string, WorkQueue>()
	const queueOf = (environmentId: string) =>
		Effect.gen(function* () {
			const existing = queues.get(environmentId)
			if (existing !== undefined) {
				return existing
			}
			const made = yield* makeWorkQueue()
			queues.set(environmentId, made)
			return made
		})
	return {
		service: {
			lease: (environmentId, runner, capacity, waitMs, mounts) =>
				Effect.flatMap(queueOf(environmentId), (queue) =>
					queue.lease(runner, capacity, waitMs, mounts),
				),
			runner: (environmentId) => Effect.flatMap(queueOf(environmentId), (queue) => queue.runner()),
			heartbeat: (environmentId, runner, leased, stopping, notReceived) =>
				Effect.flatMap(queueOf(environmentId), (queue) =>
					queue.heartbeat(runner, leased, stopping, notReceived),
				),
			leased: (environmentId, item) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.leased(item)),
			report: (environmentId, runner, item, result) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.result(runner, item, result)),
		},
		submit: (environmentId, request) =>
			Effect.flatMap(queueOf(environmentId), (queue) => queue.submit(request)),
	}
})
