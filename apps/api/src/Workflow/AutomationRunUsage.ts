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
import type { StoredRunTrigger } from "./AutomationRunRecords.ts"

const MODEL_BUDGET_REACHED = {
	error_type: "budget_reached",
	message: "A budget that applies to the run is spent, so the model call was refused.",
}
const MODEL_BUDGETS_UNREADABLE = {
	error_type: "budget_unavailable",
	message: "The workspace's budgets could not be read, so the model call was refused.",
}
const RUN_BUDGET_UNREADABLE = {
	error_type: "budget_unavailable",
	message: "The run's budget could not be read, so the model call was refused.",
}
const RUN_BUDGET_REACHED = {
	error_type: "budget_reached",
	message: "The run has spent its budget, so the model call was refused.",
}
const MODEL_PRICE_UNKNOWN = {
	error_type: "budget_unavailable",
	message:
		"An earlier model call of this run has no known price, so under a budget the model call was refused.",
}

/** Admits a run's model calls under its budgets, and records what they spent. */
export const makeRunUsage = ({
	automations,
	tenants,
	nextUuid,
	judgmentOpt,
}: {
	readonly automations: AutomationClientService
	readonly tenants: TenantClientService
	readonly nextUuid: () => Effect.Effect<string>
	readonly judgmentOpt: Option.Option<Judgment["Service"]>
}) => {
	const refusedByRunBudget = (rootRunId: string) =>
		runBudgetStanding(automations, rootRunId).pipe(
			Effect.map((standing) =>
				standing === "budget_reached"
					? RUN_BUDGET_REACHED
					: standing === "budget_unavailable"
						? MODEL_PRICE_UNKNOWN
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
	) => {
		const rootStub = automations.forRun(params.rootRunId)
		const budgetAbove = params.trigger.parent_budget_run_id
		const workspaceBudgets = { workspace_id: params.workspaceId, agent_id: "", session_id: "" }
		const admitModelCall = Effect.gen(function* () {
			const admission = yield* tenants
				.forTenant(params.workspaceId)
				.workspaceBudgetAdmission({
					...workspaceBudgets,
					now_ms: yield* Clock.currentTimeMillis,
				})
				.pipe(Effect.catchDefect(() => Effect.succeed("unavailable" as const)))
			if (admission === "blocked") {
				return yield* Effect.fail(MODEL_BUDGET_REACHED)
			}
			if (admission === "unavailable") {
				return yield* Effect.fail(MODEL_BUDGETS_UNREADABLE)
			}
			if (
				admission === "unpriced" ||
				(admission === "guarded" && (yield* rootStub.getModelSpend()).unpriced_requests > 0)
			) {
				return yield* Effect.fail(MODEL_PRICE_UNKNOWN)
			}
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
				yield* rootStub.recordModelUsage(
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
				if (admission === "open") {
					return
				}
				if (!priced) {
					yield* tenants
						.forTenant(params.workspaceId)
						.settleWorkspaceBudgets({
							...workspaceBudgets,
							request_id: id,
							now_ms,
							priced: false,
							record_spend: false,
							check_runaway: false,
							total_tokens: input_tokens + output_tokens,
							cost_micro_usd: 0,
							max_count: MAX_SETTLEMENT_BUDGETS,
						})
						.pipe(Effect.catchDefect(() => Effect.void))
				}
				const runaway = yield* tenants
					.forTenant(params.workspaceId)
					.isRunawayOverWorkspaceBudget({
						...workspaceBudgets,
						now_ms: yield* Clock.currentTimeMillis,
					})
					.pipe(Effect.catchDefect(() => Effect.succeed(false)))
				if (runaway) {
					// Calls already sent finish; the run and the branch that spent stop at their next step.
					yield* rootStub.patchDetails({ spend_stopped: true })
					if (params.rootRunId !== params.runId) {
						yield* runStub.patchDetails({ spend_stopped: true })
					}
				}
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
		const judgmentService = Option.getOrUndefined(judgmentOpt)
		// A decision service reports the tokens it read and no price. Its calls are counted in
		// tokens and are held to the budgets, and are not what makes a later call's price unknown.
		const judged = <A extends { readonly input_tokens?: number }>(
			model: string,
			ask: Effect.Effect<A, JudgmentRefused>,
		): Effect.Effect<A, JudgmentRefused> =>
			Effect.gen(function* () {
				const admission = yield* Effect.mapError(admitModelCall, (refused) =>
					JudgmentRefused.make({ ...refused, unrecoverable: false }),
				)
				const answer = yield* ask
				yield* recordModelRequest(
					`${params.runId}/${yield* nextUuid()}`,
					model,
					answer.input_tokens === undefined ? {} : { input_tokens: answer.input_tokens },
					true,
					admission,
				)
				return answer
			})
		const judgment: Judgment["Service"] | undefined =
			judgmentService === undefined
				? undefined
				: {
						ask: (args) => judged(args.model, judgmentService.ask(args)),
						askMany: (args) => judged(args.model, judgmentService.askMany(args)),
					}

		return { admitModelCall, recordModelCall, judgment }
	}

	return { refusedByRunBudget, usageOfRun }
}

/** What one drive admits and records its model calls with. */
export type RunUsage = ReturnType<ReturnType<typeof makeRunUsage>["usageOfRun"]>
