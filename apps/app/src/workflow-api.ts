import { Effect, Result } from "effect"
import {
	automationRunsCancel,
	automationRunsDelivery,
	automationRunsResolveApproval,
	automationRunsRetrieve,
	automationsResetState,
	automationsRetrieveState,
	automationsTest,
	automationsTestTools,
} from "@checkfu/sdk/fetch"
import type { FetchInput } from "@checkfu/sdk/fetch"
import { ApiError, apiRequest, withSignal } from "./api.ts"
import { firingLabel, localTimezone } from "./automation-firing-label.ts"

const requestError = (cause: unknown) => ({ cause })
/** The API writes a time in its message as an ISO instant; people read it as on the rest of the page. */
const answerError = (cause: unknown) => {
	if (cause instanceof ApiError) {
		cause.message = cause.message.replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/gu, (at) =>
			firingLabel(at, localTimezone()),
		)
	}
	return { cause }
}
const isClientError = ({ cause }: ReturnType<typeof requestError>) =>
	cause instanceof ApiError && cause.status < 500

const resolveApproval = (
	automation_run_id: string,
	node: string,
	resolution: "approved" | "declined",
	visit?: number,
	branchId?: string,
) => {
	const path = { automation_run_id }
	const body = {
		node,
		resolution,
		...(visit === undefined ? {} : { visit }),
		...(branchId === undefined ? {} : { branch_id: branchId }),
	}
	const submit = Effect.tryPromise({
		try: (signal) => apiRequest(automationRunsResolveApproval, { path, body, signal }),
		catch: answerError,
	}).pipe(Effect.asVoid)
	return submit.pipe(
		Effect.catchIf(
			(failure) => !isClientError(failure),
			(error) => {
				// A lost response may hide a committed decision. Reconcile only the submitted visit.
				return Effect.gen(function* () {
					let retried = false
					for (let attempt = 0; attempt < 3; attempt++) {
						if (attempt > 0) {
							yield* Effect.sleep(250)
						}
						const read = yield* Effect.result(
							Effect.tryPromise({
								try: (signal) =>
									apiRequest(automationRunsRetrieve, {
										path,
										...(branchId === undefined ? {} : { query: { branch_id: branchId } }),
										signal,
									}),
								catch: requestError,
							}),
						)
						if (Result.isFailure(read)) {
							if (isClientError(read.failure)) {
								break
							}
							continue
						}
						const run = read.success
						const steps = branchId === undefined ? run.steps : (run.branch_steps?.steps ?? [])
						const step = steps.find(
							(step) => step.node === node && (step.visit ?? 1) === (visit ?? 1),
						)
						const outcome = (step?.type === "approve" ? step.exit : step?.guard?.approval) ?? null
						if (outcome === resolution) {
							return
						}
						if (outcome !== null || !["queued", "running", "waiting"].includes(run.status)) {
							break
						}
						if (!retried) {
							retried = true
							// A guarded action records its step when it finishes. Until then the same
							// node and visit can acknowledge the existing decision without applying it twice.
							if (yield* Effect.isSuccess(submit)) {
								return
							}
						}
					}
					return yield* Effect.fail(error)
				}).pipe(Effect.timeoutOrElse({ duration: 3000, orElse: () => Effect.fail(error) }))
			},
		),
	)
}

const answerWait = (
	runId: string,
	node: string | null,
	resolution: "approved" | "declined" | "cancelled",
	visit?: number,
) => {
	if (resolution === "cancelled") {
		return Effect.tryPromise({
			try: (signal) =>
				apiRequest(automationRunsCancel, {
					path: { automation_run_id: runId },
					query: { node: node ?? undefined, visit },
					signal,
				}),
			catch: requestError,
		}).pipe(Effect.asVoid)
	}
	if (node === null) {
		return Effect.fail(
			requestError(new Error("Choose a waiting step before answering an approval.")),
		)
	}
	return resolveApproval(runId, node, resolution, visit)
}

export const workflowApi = {
	state: (automation_id: string, signal?: AbortSignal) =>
		apiRequest(automationsRetrieveState, { path: { automation_id }, ...withSignal(signal) }),
	resetState: (automation_id: string, signal?: AbortSignal) =>
		apiRequest(automationsResetState, { path: { automation_id }, ...withSignal(signal) }),
	test: (body: FetchInput<"automations.test">["body"], signal?: AbortSignal) =>
		apiRequest(automationsTest, { body, ...withSignal(signal) }),
	testTools: (body: FetchInput<"automations.testTools">["body"], signal?: AbortSignal) =>
		apiRequest(automationsTestTools, { body, ...withSignal(signal) }),
	delivery: (automation_run_id: string, signal?: AbortSignal) =>
		apiRequest(automationRunsDelivery, { path: { automation_run_id }, ...withSignal(signal) }),
	resolveApproval,
	answerWait,
}
