import type { AutomationGraph, AutomationRunStep, WorkspaceId } from "@checkfu/sdk/Schemas"
import { MAX_AUTOMATION_NODES } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { Automation } from "./Automation.aggregate.ts"
import { automationRunId, inlineWorkflowRunId } from "./Automation.id.ts"
import type { AutomationId } from "./Automation.id.ts"
import { AutomationRunControl } from "./AutomationRunControl.aggregate.ts"
import { AutomationRunDelivery } from "./AutomationRunDelivery.aggregate.ts"
import { makeAutomationRunProgressReader } from "./AutomationRunProgress.view.ts"
import { AutomationView } from "./AutomationView.view.ts"
import type { AutomationViewState } from "./AutomationView.view.ts"
import { decodeGraph, workflowFailedInlineFork, workflowRecoveryPoint } from "./Graph.ts"
import { decodeAutomationBranchRecovery } from "./RunAutomation.command.ts"
import type { AutomationFired } from "./RunAutomation.command.ts"
import { workflowForkBranchId, workflowForkId } from "./SettleWorkflowForkBranch.decision.ts"
import { WorkflowFork } from "./WorkflowFork.aggregate.ts"
import { WorkflowForkBranch } from "./WorkflowForkBranch.aggregate.ts"
import { WorkflowOutputs } from "./WorkflowOutputs.external.ts"

export const WORKFLOW_RECOVERY_SOURCE_UNAVAILABLE = {
	kind: "failed",
	steps: [],
	error_type: "workflow_recovery_source_unavailable",
	message: "The original workflow, delivery or step outputs are no longer available.",
	unrecoverable: false,
} as const

interface WorkflowRecoveryOwner {
	readonly workspace_id: WorkspaceId
	readonly automation_id: AutomationId
	readonly run_id: string
}

const makeHydrateRecoverySteps = Effect.gen(function* () {
	const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
	return Effect.fnUntraced(function* (
		owner: WorkflowRecoveryOwner,
		steps: ReadonlyArray<AutomationRunStep>,
	) {
		const hydrated = yield* Effect.forEach(
			steps,
			(step) => {
				const { stored_output: reference, ...inline } = step
				if (reference === undefined) {
					return Effect.succeed(inline)
				}
				return outputs === undefined
					? Effect.undefined
					: outputs.get({ ...owner, reference }).pipe(
							Effect.map(({ stored }) =>
								stored === null ? undefined : { ...inline, output: stored.output },
							),
							Effect.orElseSucceed(() => undefined),
						)
			},
			{ concurrency: 4 },
		)
		const available = hydrated.filter((step) => step !== undefined)
		return available.length === steps.length ? available : undefined
	})
})

interface FailedWorkflowFork {
	readonly branch: string
	readonly index: number
	readonly branch_id: string
	readonly node: string
	readonly position: number
	readonly siblings: Readonly<Record<string, Schema.Json>>
	readonly priorSteps: ReadonlyArray<AutomationRunStep>
}

const isSiblingReceipts = Schema.is(Schema.Record(Schema.String, Schema.Json))

export const makeReadFailedInlineWorkflowPath = Effect.gen(function* () {
	const digest = yield* Digest.Digest
	const controls = yield* AutomationRunControl
	const forks = yield* WorkflowFork
	const branches = yield* WorkflowForkBranch
	const readProgress = yield* makeAutomationRunProgressReader
	const hydrate = yield* makeHydrateRecoverySteps
	const utf8 = new TextEncoder()
	return Effect.fnUntraced(function* (
		owner: WorkflowRecoveryOwner,
		graph: AutomationGraph,
		rootSteps: ReadonlyArray<AutomationRunStep>,
	) {
		const path: Array<FailedWorkflowFork> = []
		let runId = owner.run_id
		let steps = rootSteps
		const errorType = rootSteps.at(-1)?.error?.type
		while (
			path.length < MAX_AUTOMATION_NODES &&
			errorType !== undefined &&
			steps.at(-1)?.error?.type === errorType
		) {
			const fork = workflowFailedInlineFork(graph, steps)
			if (fork === undefined) {
				const leaf = workflowRecoveryPoint(graph, steps)
				if (path.length === 0 || leaf === undefined) {
					return undefined
				}
				const priorSteps = yield* hydrate(owner, steps.slice(0, -1))
				return priorSteps === undefined
					? undefined
					: { path, leaf: { ...leaf, branch_id: runId, priorSteps } }
			}
			const forkId = workflowForkId(runId, fork.position)
			const receiptId = workflowForkBranchId(forkId, fork.index)
			const hash = yield* digest.digestHex(Digest.sha256, utf8.encode(receiptId))
			if (
				fork.branch_id !== inlineWorkflowRunId(hash) ||
				(yield* forks.get(forkId)).phase !== "joined" ||
				(yield* branches.get(receiptId)).exit !== "error"
			) {
				return undefined
			}
			const hydrated = yield* hydrate(owner, steps)
			if (hydrated === undefined || workflowFailedInlineFork(graph, hydrated) === undefined) {
				return undefined
			}
			const output = hydrated.at(-1)?.output
			if (!isSiblingReceipts(output)) {
				return undefined
			}
			const { completed: _names, ...selected } = fork
			path.push({ ...selected, siblings: output, priorSteps: hydrated.slice(0, -1) })
			runId = fork.branch_id
			const control = yield* controls.get(runId)
			const count = control.step_count ?? 0
			if (control.stop !== "finished" || count === 0) {
				return undefined
			}
			steps = yield* readProgress(runId, count).pipe(Effect.orElseSucceed(() => []))
			if (steps.length !== count) {
				return undefined
			}
		}
		return undefined
	})
})

export const makeReadWorkflowRecovery = Effect.gen(function* () {
	const automations = yield* Automation
	const deliveries = yield* AutomationRunDelivery
	const views = yield* AutomationView
	const readProgress = yield* makeAutomationRunProgressReader
	const hydrate = yield* makeHydrateRecoverySteps
	const readPath = yield* makeReadFailedInlineWorkflowPath
	return Effect.fn(function* (
		automation_id: AutomationId,
		queued: typeof AutomationViewState.Type,
		firing: AutomationFired,
	) {
		const { recovery } = firing
		if (
			recovery === undefined ||
			(recovery.branch === undefined) !== (recovery.fork_branch_index === undefined)
		) {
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
		const owner = { workspace_id: queued.workspace_id, automation_id, run_id }
		if (recovery.branch !== undefined) {
			const selected = decodeAutomationBranchRecovery(recovery.branch)
			if (selected === undefined) {
				return undefined
			}
			const path = yield* readPath(owner, graph, steps)
			const fork = path?.path[0]
			if (
				path === undefined ||
				fork?.node !== recovery.node ||
				fork.position !== recovery.position ||
				fork.index !== recovery.fork_branch_index ||
				path.leaf.branch_id !== selected.branch_id ||
				path.leaf.node !== selected.node ||
				path.leaf.position !== selected.position
			) {
				return undefined
			}
			const latest = yield* automations.get(automation_id)
			return (latest.delivery_erasure_revision ?? 0) === erasureRevision
				? {
						snapshot: original.state,
						inputEvent: original.event,
						priorSteps: fork.priorSteps,
						path,
					}
				: undefined
		}
		const point = workflowRecoveryPoint(graph, steps)
		if (point?.node !== recovery.node || point.position !== recovery.position) {
			return undefined
		}
		const priorSteps = yield* hydrate(owner, steps.slice(0, -1))
		const latest = yield* automations.get(automation_id)
		return priorSteps !== undefined && (latest.delivery_erasure_revision ?? 0) === erasureRevision
			? { snapshot: original.state, inputEvent: original.event, priorSteps }
			: undefined
	})
})
