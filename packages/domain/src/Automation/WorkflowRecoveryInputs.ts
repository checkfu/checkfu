import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { Automation } from "./Automation.aggregate.ts"
import { automationRunId } from "./Automation.id.ts"
import type { AutomationId } from "./Automation.id.ts"
import { AutomationRunDelivery } from "./AutomationRunDelivery.aggregate.ts"
import { makeAutomationRunProgressReader } from "./AutomationRunProgress.view.ts"
import { AutomationView } from "./AutomationView.view.ts"
import type { AutomationViewState } from "./AutomationView.view.ts"
import { decodeGraph, workflowRecoveryPoint } from "./Graph.ts"
import type { AutomationFired } from "./RunAutomation.command.ts"
import { WorkflowOutputs } from "./WorkflowOutputs.external.ts"

export const WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE = {
	kind: "failed",
	steps: [],
	error_type: "workflow_recovery_source_unavailable",
	message: "The original workflow, delivery or step outputs are no longer available.",
	unrecoverable: false,
} as const

export const makeReadWorkflowRecovery = Effect.gen(function* () {
	const automations = yield* Automation
	const deliveries = yield* AutomationRunDelivery
	const views = yield* AutomationView
	const readProgress = yield* makeAutomationRunProgressReader
	const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
	return Effect.fn(function* (
		automation_id: AutomationId,
		queued: typeof AutomationViewState.Type,
		firing: AutomationFired,
	) {
		const { recovery } = firing
		if (recovery === undefined) {
			return undefined
		}
		const erasureRevision = queued.delivery_erasure_revision ?? 0
		const current = yield* automations.get(automation_id)
		if ((current.delivery_erasure_revision ?? 0) !== erasureRevision) {
			return undefined
		}
		const run_id = automationRunId(automation_id, recovery.from)
		const claim = yield* deliveries.get(run_id)
		if (claim.recovery_run !== firing.run || claim.sealed) {
			return undefined
		}
		const {
			entries: [original],
		} = yield* views.list(Automation.ref(automation_id), {
			where: { _tag: "automation.fired", run: recovery.from },
			take: 1,
		})
		if (
			original?.event._tag !== "automation.fired" ||
			original.event.run !== recovery.from ||
			original.event.delivery_erased === true ||
			original.event.recovery !== undefined ||
			original.state === null ||
			original.state.workspace_id !== queued.workspace_id ||
			original.state.revision !== recovery.revision
		) {
			return undefined
		}
		const graph = Option.getOrUndefined(decodeGraph(original.state.graph))
		if (graph === undefined) {
			return undefined
		}
		const steps = yield* readProgress(run_id, recovery.position).pipe(
			Effect.orElseSucceed(() => []),
		)
		const point = workflowRecoveryPoint(graph, steps)
		if (point?.node !== recovery.node || point.position !== recovery.position) {
			return undefined
		}
		const previous = yield* Effect.forEach(
			steps.slice(0, -1),
			(step) => {
				const { stored_output: reference, ...inline } = step
				if (reference === undefined) {
					return Effect.succeed(inline)
				}
				return outputs === undefined
					? Effect.undefined
					: outputs
							.get({ workspace_id: queued.workspace_id, automation_id, run_id, reference })
							.pipe(
								Effect.map(({ stored }) =>
									stored === null ? undefined : { ...inline, output: stored.output },
								),
								Effect.orElseSucceed(() => undefined),
							)
			},
			{ concurrency: 4 },
		)
		const priorSteps = previous.filter((step) => step !== undefined)
		const latest = yield* automations.get(automation_id)
		return priorSteps.length === previous.length &&
			(latest.delivery_erasure_revision ?? 0) === erasureRevision
			? { snapshot: original.state, inputEvent: original.event, priorSteps }
			: undefined
	})
})
