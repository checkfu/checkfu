import type { StoredRunPosition, StoredDecision, StoredRunTrigger } from "./AutomationRunRecords.ts"
import type { RunDrive } from "./AutomationRunDrive.ts"
import { JudgmentRefused, WORKFLOW_MODEL_OUTCOME_UNCONFIRMED } from "@checkfu/domain/Automation"
import type {
	AutomationId,
	Judgment,
	WorkflowModelRefused,
	WorkflowModelUsage,
} from "@checkfu/domain/Automation"
import { MAX_SETTLEMENT_BUDGETS } from "@checkfu/domain/Usage"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { runBudgetStanding } from "./AutomationClient.ts"
import type { AutomationClientService } from "./AutomationClient.ts"

/** Workspace members cannot change a budget. */
export const FREE_WORKSPACE_BUDGET =
	"A workspace admin can raise its `hard_limit` or pause it; or wait for its window to end, then rerun."
export const RAISE_RUN_BUDGET =
	"Raise `run_budget_micro_usd` on the Automation whose run is spent, then rerun. A run keeps the limit it started with."
export const PRICE_RUN_MODELS =
	"Use a model with a known price, or remove `run_budget_micro_usd` from the Automation, then rerun."

const MODEL_BUDGET_REACHED = {
	error_type: "budget_reached",
	message: `A budget of the workspace that covers the run is spent, so the model call was refused. ${FREE_WORKSPACE_BUDGET}`,
}
const MODEL_BUDGETS_UNREADABLE = {
	error_type: "budget_unavailable",
	message: "The workspace's budgets could not be read, so the model call was refused. Rerun later.",
}
const RUN_BUDGET_UNREADABLE = {
	error_type: "budget_unavailable",
	message: "The run's budget could not be read, so the model call was refused. Rerun later.",
}
const RUN_BUDGET_REACHED = {
	error_type: "budget_reached",
	message: `The run, or a run above it, has reached its budget, so the model call was refused. A request of unknown cost counts at the most it was expected to cost. ${RAISE_RUN_BUDGET}`,
}
const BUDGET_PRICE_UNKNOWN = {
	error_type: "budget_unavailable",
	message: `A model call that a budget of the workspace covers has no known price, so the budget refused this one. The earlier call may be from another run or a Session. ${FREE_WORKSPACE_BUDGET}`,
}
const RUN_PRICE_UNKNOWN = {
	error_type: "budget_unavailable",
	message: `An earlier model call that the run's budget covers has no known cost and no known maximum, so the model call was refused. ${PRICE_RUN_MODELS}`,
}

/** Admits a run's model calls under its budgets, and records what they spent. */
export const makeRunUsage = ({
	automations,
	tenants,
	judgmentOpt,
}: {
	readonly automations: AutomationClientService
	readonly tenants: TenantClientService
	readonly judgmentOpt: Option.Option<Judgment["Service"]>
}) => {
	const refusedByRunBudget = (rootRunId: string) =>
		runBudgetStanding(automations, rootRunId).pipe(
			Effect.map((standing) =>
				standing === "budget_reached"
					? RUN_BUDGET_REACHED
					: standing === "budget_unavailable"
						? RUN_PRICE_UNKNOWN
						: undefined,
			),
			// A run that cannot be reached refuses the call as an unread budget, not as a failed step.
			Effect.catchDefect((defect) =>
				Effect.as(
					Effect.logWarning("Run budget not read", rootRunId, defect),
					RUN_BUDGET_UNREADABLE,
				),
			),
		)

	// The run's own model and decision calls are held to the workspace's budgets as a session's
	// are. Their spend is kept on the run they belong to and debited from the budgets.
	const usageOfRun = (
		params: {
			readonly runId: string
			readonly rootRunId: string
			readonly automationId: AutomationId
			readonly workspaceId: WorkspaceId
			readonly trigger: StoredRunTrigger
		},
		runStub: ReturnType<AutomationClientService["forRun"]>,
		budgeted: boolean,
		existingPos: StoredRunPosition,
		patchPosition: RunDrive["patchPosition"],
	) => {
		const rootStub = automations.forRun(params.rootRunId)
		const budgetAbove = params.trigger.parent_budget_run_id
		const workspaceBudgets = { workspace_id: params.workspaceId, agent_id: "", session_id: "" }
		const flagUnknown = (id: string, now_ms: number) =>
			tenants.forTenant(params.workspaceId).settleWorkspaceBudgets({
				...workspaceBudgets,
				request_id: id,
				now_ms,
				priced: false,
				record_spend: false,
				check_runaway: false,
				total_tokens: 0,
				cost_micro_usd: 0,
				max_count: MAX_SETTLEMENT_BUDGETS,
			})
		const workspaceAdmission = Effect.gen(function* () {
			const admission = yield* tenants
				.forTenant(params.workspaceId)
				.workspaceBudgetAdmission({ ...workspaceBudgets, now_ms: yield* Clock.currentTimeMillis })
			if (admission === "blocked") {
				return yield* Effect.fail(MODEL_BUDGET_REACHED)
			}
			if (admission === "unpriced") {
				return yield* Effect.fail(BUDGET_PRICE_UNKNOWN)
			}
			return admission
		})
		const workspaceStanding = Effect.gen(function* () {
			const admission = yield* workspaceAdmission
			if (admission === "open") {
				return admission
			}
			const { unpriced_requests, pending_unpriced: pending } = yield* rootStub.getModelSpend()
			if (unpriced_requests === 0) {
				return admission
			}
			if (
				pending === undefined ||
				(pending !== null && pending.occurred_at_ms > (yield* Clock.currentTimeMillis))
			) {
				return yield* Effect.fail(BUDGET_PRICE_UNKNOWN)
			}
			if (pending !== null) {
				yield* flagUnknown(pending.id, pending.occurred_at_ms)
			}
			// Delivery can finish between the first budget read and the run's outbox read.
			return yield* workspaceAdmission
		})
		const admitModelCall = Effect.gen(function* () {
			const admission = yield* workspaceStanding.pipe(
				Effect.catchDefect(() => Effect.fail(MODEL_BUDGETS_UNREADABLE)),
			)
			const refused = budgeted ? yield* refusedByRunBudget(params.rootRunId) : undefined
			return refused === undefined ? admission : yield* Effect.fail(refused)
		})
		// Usage the provider did not report at all is a request of unknown price. Only a blocking
		// budget can stop a run that spends past it.
		const recordModelRequest = (
			id: string,
			model: string,
			usage: WorkflowModelUsage | undefined,
			priced: boolean,
			admission: "open" | "guarded",
		) =>
			Effect.gen(function* () {
				const input_tokens = usage?.input_tokens ?? 0
				const output_tokens = usage?.output_tokens ?? 0
				const now_ms = yield* Clock.currentTimeMillis
				const receipt = yield* rootStub.recordModelUsage(
					{
						id,
						workspace_id: params.workspaceId,
						session_id: "",
						agent_id: "",
						automation_id: params.automationId,
						automation_run_id: params.rootRunId,
						model,
						input_tokens,
						output_tokens,
						total_tokens: input_tokens + output_tokens,
						cost_micro_usd: usage?.cost_micro_usd ?? 0,
						occurred_at_ms: now_ms,
					},
					priced,
				)
				if (budgetAbove !== undefined) {
					// The next report carries the whole spend, so one that fails does not fail a paid step.
					yield* runBudgetStanding(automations, params.rootRunId).pipe(
						Effect.catchDefect((defect) =>
							Effect.logWarning("Run spend not reported", params.rootRunId, defect),
						),
					)
				}
				// "open" rules out a blocking dollar budget, but not a token limit.
				const pending = receipt.pending_delivery
				if (
					admission === "open" &&
					pending === undefined &&
					input_tokens + output_tokens === 0 &&
					receipt.stored === true
				) {
					return receipt
				}
				if (
					pending === undefined &&
					admission === "guarded" &&
					!priced &&
					receipt.stored !== false
				) {
					yield* flagUnknown(id, now_ms).pipe(Effect.catchDefect(() => Effect.void))
				}
				const tenant = tenants.forTenant(params.workspaceId)
				// A delayed usage row still owns alert delivery. Its replay deduplicates this debit by request ID.
				const runaway =
					pending === undefined
						? yield* tenant.isRunawayOverWorkspaceBudget({
								...workspaceBudgets,
								now_ms: yield* Clock.currentTimeMillis,
							})
						: (yield* tenant.settleWorkspaceBudgets({
								...workspaceBudgets,
								request_id: id,
								now_ms: pending.occurred_at_ms,
								total_tokens: pending.total_tokens,
								cost_micro_usd: pending.cost_micro_usd,
								priced: !pending.unpriced,
								record_spend: true,
								check_runaway: true,
								max_count: MAX_SETTLEMENT_BUDGETS,
							})).runaway
				if (runaway) {
					// Calls already sent finish; the run and the branch that spent stop at their next step.
					yield* rootStub.patchDetails({ spend_stopped: true })
					if (params.rootRunId !== params.runId) {
						yield* runStub.patchDetails({ spend_stopped: true })
					}
				}
				return receipt
			})
		const recordModelCall = (
			step: string,
			model: string,
			admission: "open" | "guarded",
			outcome: Exit.Exit<WorkflowModelUsage, WorkflowModelRefused>,
		) => {
			const id = `${params.runId}/${step}`
			if (Exit.isSuccess(outcome)) {
				const priced = outcome.value.cost_micro_usd !== undefined
				return recordModelRequest(id, model, outcome.value, priced, admission)
			}
			const refused = Cause.findErrorOption(outcome.cause)
			if (Option.isNone(refused)) {
				return Effect.void
			}
			if (refused.value.error_type === WORKFLOW_MODEL_OUTCOME_UNCONFIRMED.error_type) {
				return recordModelRequest(id, model, undefined, false, admission)
			}
			const billed = refused.value.usage
			return billed === undefined
				? Effect.void
				: recordModelRequest(id, model, billed, billed.cost_micro_usd !== undefined, admission)
		}
		// A request claimed before was sent by a cut drive. Its usage may never have been stored, so
		// it counts at an unknown price, before the budgets are asked about another one.
		const countLostRequest = (step: string, model: string) =>
			Effect.gen(function* () {
				const id = `${params.runId}/${step}`
				const lost = yield* runStub.isDispatchClaimed(id)
				return lost ? yield* recordModelRequest(id, model, undefined, false, "guarded") : undefined
			})
		const judgmentService = Option.getOrUndefined(judgmentOpt)
		// A decision service reports the tokens it read and no price. Its calls are counted in
		// tokens and are held to the budgets, and are not what makes a later call's price unknown.
		// An answer is kept under its key before anything rests on it, so a step taken up again
		// finds it, asks nothing and counts the same request.
		const judged = (
			key: string,
			model: string,
			ask: Effect.Effect<Omit<StoredDecision, "key">, JudgmentRefused>,
		) =>
			Effect.gen(function* () {
				const kept = existingPos.decision?.key === key ? existingPos.decision : undefined
				const admission =
					kept === undefined
						? yield* Effect.mapError(admitModelCall, (refused) =>
								JudgmentRefused.make({ ...refused, unrecoverable: false }),
							)
						: "guarded"
				const record = (input_tokens: number | undefined) =>
					recordModelRequest(
						`${params.runId}/${key}`,
						model,
						input_tokens === undefined ? {} : { input_tokens },
						true,
						admission,
					)
				const answer =
					kept ??
					(yield* ask.pipe(
						Effect.tapError(({ usage }) =>
							usage === undefined ? Effect.void : record(usage.input_tokens),
						),
						Effect.mapError(({ usage: _billed, ...refused }) => refused),
					))
				if (kept === undefined) {
					yield* patchPosition((cur) => ({ ...cur, decision: { ...answer, key } }))
				}
				yield* record(answer.input_tokens)
				return answer
			})
		const judgment =
			judgmentService === undefined
				? undefined
				: {
						ask: (key: string, args: Parameters<typeof judgmentService.ask>[0]) =>
							judged(
								key,
								args.model,
								Effect.map(judgmentService.ask(args), ({ probabilities, ...answer }) => ({
									...answer,
									probabilities: { [args.node]: probabilities },
								})),
							).pipe(
								Effect.map(({ probabilities, input_tokens }) => ({
									probabilities: probabilities[args.node] ?? [],
									...(input_tokens === undefined ? {} : { input_tokens }),
								})),
							),
						askMany: (key: string, args: Parameters<typeof judgmentService.askMany>[0]) =>
							judged(key, args.model, judgmentService.askMany(args)),
					}

		return { admitModelCall, recordModelCall, countLostRequest, judgment }
	}

	return { refusedByRunBudget, usageOfRun }
}

/** What one drive admits and records its model calls with. */
export type RunUsage = ReturnType<ReturnType<typeof makeRunUsage>["usageOfRun"]>
