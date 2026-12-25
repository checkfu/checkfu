import { MAX_AUTOMATION_RUN_STEPS } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type { makeRunSettlement } from "./AutomationRunSettlement.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import { parseRunPosition } from "./AutomationRunRecords.ts"
import type {
	LightweightNode,
	LightweightGraph,
	StoredActiveWait,
	StoredRunPosition,
} from "./AutomationRunRecords.ts"
import type { ExecuteGraphRunParams } from "./AutomationRunDrive.ts"

/** Runs a graph stored in the lightweight form, which has only state, fork, wait and end nodes. */
export const makeLightweightRun = ({
	automations,
	tellWait,
	settleRunOutcome,
}: {
	readonly automations: AutomationClientService
	readonly tellWait: (run: ExecuteGraphRunParams, waitId: string) => Effect.Effect<void>
	readonly settleRunOutcome: ReturnType<typeof makeRunSettlement>["settleRunOutcome"]
}) => {
	return (
		params: ExecuteGraphRunParams,
		rawGraph: LightweightGraph,
		executionDeadline: number,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const autoStub = automations.forAutomation(params.automationId)
			let current: string | null = params.trigger.start_node ?? rawGraph.start
			let stepsCount = 0
			let consumedLightweightWait = false
			while (current !== null && stepsCount < MAX_AUTOMATION_RUN_STEPS) {
				stepsCount += 1
				const details = yield* runStub.getDetails()
				if (details.cancel_requested) {
					yield* settleRunOutcome(
						params,
						"cancelled",
						"cancelled",
						{ public_status: "cancelled" },
						null,
					)
					return
				}
				const node: LightweightNode | undefined = rawGraph.nodes[current]
				if (node === undefined) {
					break
				}
				if (node.type === "end") {
					const result = node.result
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: "{}",
						outputJson: JSON.stringify({ node: current, type: "end", exit: null }),
					})
					yield* settleRunOutcome(
						params,
						"completed",
						"succeeded",
						{ public_status: "succeeded", ...(result === undefined ? {} : { result }) },
						null,
					)
					return
				}
				if (node.type === "set_state") {
					const key = node.key ?? ""
					const value = node.value ?? null
					if (key !== "" && !key.startsWith("$checkfu:")) {
						yield* autoStub.setStateValue(key, JSON.stringify(value))
					}
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: JSON.stringify({ key, value }),
						outputJson: JSON.stringify({ ok: true }),
					})
					current = node.then?.out ?? null
					continue
				}
				if (node.type === "fork" && node.branches !== undefined) {
					const entries = Object.entries(node.branches)
					for (const [name, branchVal] of entries) {
						const branchId = `${params.runId}:fork:${current}:${name}`
						yield* runStub.openForkBranch(branchId, current)
						yield* runStub.settleForkBranch(branchId, "completed", JSON.stringify(branchVal))
					}
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: "{}",
						outputJson: JSON.stringify({ branches: entries.map(([n]) => n) }),
					})
					current = node.then?.out ?? null
					continue
				}
				if (node.type === "wait") {
					if (
						!consumedLightweightWait &&
						params.resumedWait !== undefined &&
						params.resumedWait.node === current
					) {
						consumedLightweightWait = true
						if (params.resumedWait.resolution === "cancelled") {
							yield* settleRunOutcome(
								params,
								"cancelled",
								"cancelled",
								{ public_status: "cancelled" },
								null,
							)
							return
						}
						yield* runStub.recordStep({
							nodeId: current,
							status: "completed",
							inputJson: "{}",
							outputJson: JSON.stringify({ node: current, type: "wait", exit: "out" }),
						})
						current = node.then?.out ?? null
						continue
					}
					const waitId = current
					const seconds = node.for ?? 60
					const nowMs = yield* Clock.currentTimeMillis
					const deadlineAt = Math.min(nowMs + seconds * 1000, executionDeadline)
					const kind: StoredActiveWait["kind"] = node.for !== undefined ? "delay" : "signal"
					const curPos = parseRunPosition(details.position_json)
					yield* runStub.patchDetails({
						position_json: JSON.stringify({
							...curPos,
							public_status: "waiting",
							active_wait: {
								wait_id: waitId,
								node: current,
								kind,
								message: null,
								deadline_at: deadlineAt,
								started_at: nowMs,
							},
						} satisfies StoredRunPosition),
					})
					yield* runStub.openWait({
						waitId,
						nodeId: current,
						kind,
						deadlineAt,
						announce: !params.isInlineBranch,
					})
					if (!params.isInlineBranch) {
						yield* tellWait(params, waitId)
					}
					return
				}
				break
			}
			yield* settleRunOutcome(
				params,
				"completed",
				"succeeded",
				{ public_status: "succeeded" },
				null,
			)
		})
}
