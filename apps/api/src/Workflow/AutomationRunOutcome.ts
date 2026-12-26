import type { AutomationGraph, GraphOutcome } from "@checkfu/domain/Automation"
import { SessionId } from "@checkfu/domain/Session"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { AutomationClientService } from "./AutomationClient.ts"
import { branchesOf, parseRunProgress } from "./AutomationRunRecords.ts"
import type { AgentSessions } from "./AutomationRunAgentSession.ts"
import type { ExecuteGraphRunParams, RunDrive } from "./AutomationRunDrive.ts"
import type { makeRunSettlement } from "./AutomationRunSettlement.ts"

/** Settles a run by how the walk of its graph ended. A graph that ends in an agent step opens its Session. */
export const makeGraphOutcome = ({
	automations,
	openAgentSession,
	stoppedByCancel,
	settleRunOutcome,
}: {
	readonly automations: AutomationClientService
	readonly openAgentSession: AgentSessions["openAgentSession"]
	readonly stoppedByCancel: AgentSessions["stoppedByCancel"]
	readonly settleRunOutcome: ReturnType<typeof makeRunSettlement>["settleRunOutcome"]
}) => {
	const readInlineBranchSteps = (
		steps: ReadonlyArray<AutomationRunStep>,
		embedded: ReadonlyMap<string, ReadonlyArray<AutomationRunStep>>,
	): Effect.Effect<ReadonlyArray<AutomationRunStep>> =>
		Effect.gen(function* () {
			const known = new Map(embedded)
			const pending = new Set(branchesOf(steps))
			const found: Array<AutomationRunStep> = []
			for (const id of pending) {
				let branchSteps = known.get(id)
				if (branchSteps === undefined) {
					const progress = parseRunProgress(
						(yield* automations.forRun(id).getDetails()).progress_json,
					)
					branchSteps = progress.steps
					for (const [nested, nestedSteps] of Object.entries(progress.branch_steps ?? {})) {
						if (!known.has(nested)) {
							known.set(nested, nestedSteps)
						}
					}
				}
				found.push(...branchSteps)
				for (const nested of branchesOf(branchSteps)) {
					pending.add(nested)
				}
			}
			return found
		})

	return Effect.fnUntraced(function* ({
		params,
		runStub,
		graph,
		outcome,
		budgeted,
		drive: {
			recordedSteps,
			recordedBranchSteps,
			hydrateSteps,
			hydratedInheritedSteps,
			patchPosition,
			progress,
		},
	}: {
		readonly params: ExecuteGraphRunParams
		readonly runStub: ReturnType<AutomationClientService["forRun"]>
		readonly graph: AutomationGraph
		readonly outcome: GraphOutcome
		readonly budgeted: boolean
		readonly drive: RunDrive
	}) {
		const joinedBranchSteps = yield* readInlineBranchSteps(recordedSteps, recordedBranchSteps)
		if (joinedBranchSteps.some((step) => step.stored_output !== undefined)) {
			progress.anyStoredOutputs = true
		}
		const meteredSteps = [...recordedSteps, ...joinedBranchSteps]
		const latestDetails = yield* runStub.getDetails()
		if (latestDetails.cancel_requested || outcome.kind === "cancelled") {
			yield* settleRunOutcome(
				params,
				"cancelled",
				"cancelled",
				{
					public_status: "cancelled",
					...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
				},
				null,
				{ steps: meteredSteps, details: latestDetails },
			)
			return
		}

		if (outcome.kind === "agent") {
			const lastNodeId = recordedSteps.at(-1)?.node ?? graph.start
			const rawNode = graph.nodes[lastNodeId]
			const agentNode = rawNode?.type === "agent" ? rawNode : undefined
			let cancelled = false
			const opened = yield* openAgentSession({
				workspaceId: params.workspaceId,
				automationId: params.automationId,
				runId: params.runId,
				rootRunId: params.rootRunId,
				...(params.isInlineBranch ? { branchId: params.runId } : {}),
				automationName: params.config.name,
				details: params.details,
				trigger: params.trigger,
				nodeId: lastNodeId,
				node: agentNode,
				steps: [...(hydratedInheritedSteps ?? []), ...(yield* hydrateSteps(recordedSteps))],
				candidateSessionId: SessionId.make(params.trigger.session_id),
				budgeted,
				endsRun: !params.isInlineBranch,
				keepTurn: (sent) =>
					Effect.gen(function* () {
						const since = yield* Clock.currentTimeMillis
						yield* patchPosition((cur) => ({ ...cur, active_session: { ...sent, since } }))
						cancelled = yield* stoppedByCancel(runStub, params.workspaceId, sent)
					}),
			})
			if (cancelled) {
				yield* settleRunOutcome(
					params,
					"cancelled",
					"cancelled",
					{
						public_status: "cancelled",
						...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					null,
					{ steps: meteredSteps },
				)
				return
			}
			if (!opened.opened) {
				yield* settleRunOutcome(
					params,
					"failed",
					"failed",
					{
						public_status: "failed",
						error: { type: opened.error_type, message: opened.message },
						...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					opened.message,
					{
						steps: meteredSteps,
						...(opened.unrecoverable ? { unrecoverableErrorType: opened.error_type } : {}),
					},
				)
				return
			}
			yield* settleRunOutcome(
				params,
				"completed",
				"started",
				{
					public_status: "started",
					session_id: opened.session_id,
					agent: opened.agent,
					...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
				},
				null,
				{ steps: meteredSteps },
			)
			return
		}

		if (outcome.kind === "completed") {
			yield* settleRunOutcome(
				params,
				"completed",
				"succeeded",
				{
					public_status: "succeeded",
					...(outcome.result === undefined ? {} : { result: outcome.result }),
					...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
				},
				null,
				{ steps: meteredSteps, details: latestDetails },
			)
			return
		}

		if (outcome.kind === "ended") {
			yield* settleRunOutcome(
				params,
				"completed",
				"skipped",
				{
					public_status: "skipped",
					...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
				},
				null,
				{ steps: meteredSteps },
			)
			return
		}

		const failureError =
			outcome.kind === "failed"
				? { type: outcome.error_type, message: outcome.message }
				: {
						type: "workflow_runtime_unavailable",
						message: "The workflow could not schedule its wait.",
					}
		yield* settleRunOutcome(
			params,
			"failed",
			"failed",
			{
				public_status: "failed",
				error: failureError,
				...(progress.anyStoredOutputs ? { stored_outputs: true } : {}),
			},
			failureError.message,
			{
				steps: meteredSteps,
				details: latestDetails,
				...(outcome.kind === "failed" && outcome.unrecoverable
					? { unrecoverableErrorType: outcome.error_type }
					: {}),
			},
		)
	})
}
