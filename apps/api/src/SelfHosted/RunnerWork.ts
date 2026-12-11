import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { HarnessCallFailed } from "../HarnessCall.ts"
import { makeWorkQueue } from "./WorkQueue.ts"
import type {
	Heartbeat,
	ResultReceipt,
	RunnerSeen,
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
	) => Effect.Effect<ReadonlyArray<WorkItem>, HarnessCallFailed>
	readonly heartbeat: (
		environmentId: string,
		runner: string,
		leased: ReadonlyArray<string>,
	) => Effect.Effect<Heartbeat, HarnessCallFailed>
	readonly leased: (
		environmentId: string,
		item: string,
	) => Effect.Effect<WorkItem | null, HarnessCallFailed>
	readonly runners: (
		environmentId: string,
	) => Effect.Effect<ReadonlyArray<RunnerSeen>, HarnessCallFailed>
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
		heartbeat: unavailable,
		leased: unavailable,
		runners: unavailable,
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
			lease: (environmentId, runner, capacity, waitMs) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.lease(runner, capacity, waitMs)),
			heartbeat: (environmentId, runner, leased) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.heartbeat(runner, leased)),
			leased: (environmentId, item) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.leased(item)),
			runners: (environmentId) => Effect.flatMap(queueOf(environmentId), (queue) => queue.runners),
			report: (environmentId, runner, item, result) =>
				Effect.flatMap(queueOf(environmentId), (queue) => queue.result(runner, item, result)),
		},
		submit: (environmentId, request) =>
			Effect.flatMap(queueOf(environmentId), (queue) => queue.submit(request)),
	}
})
