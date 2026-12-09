import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Story } from "@alchemy.run/domain/Story"
import { AutomationId, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as TestClock from "effect/testing/TestClock"
import { DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import {
	finishRunStep,
	interruptWorkflowAgent,
	readInlineWorkflowPrefix,
	recordRunResult,
	stopWorkflowDelegation,
} from "../src/Automation/AutomationRunActivities.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import {
	PrepareFailedBranchRecovery,
	PrepareFailedBranchRecoveryDecision,
} from "../src/Automation/PrepareFailedBranchRecovery.decision.ts"
import {
	RecoverFailedAutomationBranch,
	RecoverFailedAutomationBranchDecision,
} from "../src/Automation/RecoverFailedAutomationBranch.decision.ts"
import {
	RecoverFailedAutomationRun,
	RecoverFailedAutomationRunDecision,
} from "../src/Automation/RecoverFailedAutomationRun.decision.ts"
import { RouteAutomationRun } from "../src/Automation/RouteAutomationRun.command.ts"
import { RouteAutomationRunDecision } from "../src/Automation/RouteAutomationRun.decision.ts"
import {
	encodeAutomationBranchRecovery,
	RunAutomation,
} from "../src/Automation/RunAutomation.command.ts"
import {
	SettleWorkflowForkBranch,
	SettleWorkflowForkBranchDecision,
	workflowForkBranchId,
	workflowForkId,
} from "../src/Automation/SettleWorkflowForkBranch.decision.ts"
import {
	JoinWorkflowFork,
	OpenWorkflowFork,
	WorkflowFork,
} from "../src/Automation/WorkflowFork.aggregate.ts"
import { WorkflowForkBranch } from "../src/Automation/WorkflowForkBranch.aggregate.ts"
import { WorkspaceId } from "../src/Workspaces/WorkspaceTypes.ts"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import {
	AutomationRunDelivery,
	SealAutomationRunDelivery,
} from "../src/Automation/AutomationRunDelivery.aggregate.ts"
import {
	AutomationRunProgress,
	makeAutomationRunProgressReader,
} from "../src/Automation/AutomationRunProgress.view.ts"
import {
	AutomationRunCancellationRequested,
	AutomationRunExecutionClosed,
	AutomationRunExecutionOpened,
	AutomationRunStepRecorded,
	CloseAutomationRunExecution,
	encodeRecordedStep,
	OpenAutomationRunExecution,
	RecordAutomationRunStep,
	RequestAutomationRunCancellation,
} from "../src/Automation/AutomationRunLifecycle.command.ts"
import {
	AutomationRunWaitOpened,
	AutomationRunWaitResolved,
	OpenAutomationRunWait,
	ResolveAutomationRunWait,
} from "../src/Automation/AutomationRunWait.command.ts"

class WorkflowRunControls extends Domain.Model("WorkflowRunControls", {
	aggregates: [AutomationRunControl],
	views: [AutomationRunProgress],
}) {}

const story = Story.make(WorkflowRunControls, { layer: Layer.empty })
const run = AutomationRunControl.ref("arun_auto_controls_1")
const firing = { automation_id: AutomationId.make("auto_controls"), trigger: "manual" } as const
const step = encodeRecordedStep({
	node: "policy",
	type: "if",
	exit: "case_1",
	started_at: 1,
	finished_at: 2,
})
const wait = {
	node: "approve",
	kind: "approval",
	message: "Confirm the result",
	deadline: 100,
} as const

class WorkflowRecoveries extends Domain.Model("WorkflowRecoveries", {
	aggregates: [
		Automation,
		AutomationRunControl,
		AutomationRunDelivery,
		WorkflowFork,
		WorkflowForkBranch,
	],
	decisions: [
		RouteAutomationRunDecision,
		PrepareFailedBranchRecoveryDecision,
		RecoverFailedAutomationBranchDecision,
		RecoverFailedAutomationRunDecision,
		SettleWorkflowForkBranchDecision,
	],
}) {}

it.effect.each([
	"recovery",
	"erasure",
	"failed branch recovery",
	"prepared branch erasure",
] as const)("allows only the first claim to acquire a settled delivery when %s wins", (winner) => {
	const platform = InMemory.make({ manual: true, now: () => 1 })
	return Effect.gen(function* () {
		const automations = yield* Automation
		const runs = yield* AutomationRunControl
		const deliveries = yield* AutomationRunDelivery
		const route = yield* RouteAutomationRunDecision
		const recover = yield* RecoverFailedAutomationRunDecision
		const recoverBranch = yield* RecoverFailedAutomationBranchDecision
		const { automation_id } = firing
		const workspace_id = WorkspaceId.make("workspace_recovery_owner")
		const command = {
			automation_id,
			workspace_id,
			expected_delivery_erasure_revision: 0,
			recovery: { from: 1, revision: 1, node: "fetch", position: 1 },
		}
		yield* automations.send(
			new CreateAutomation({
				automation_id,
				workspace_id,
				name: "Fetch a publishing result",
				description: null,
				agent_id: "agent_recovery",
				agent_version: 1,
				environment_id: "env_recovery",
				text: "Check publishing status.",
				schedule: null,
				graph: JSON.stringify({
					start: "fetch",
					nodes: {
						fetch: {
							type: "http",
							method: "GET",
							url: "https://example.com/status",
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				}),
			}),
		)
		yield* automations.send(new RunAutomation({ automation_id }))
		expect(
			yield* Effect.result(recover.send(new RecoverFailedAutomationRun(command))),
		).toMatchObject({ _tag: "Failure", failure: { _tag: "AutomationRecoveryUnavailable" } })
		yield* runs.send(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 }))
		yield* runs.send(
			new RecordAutomationRunStep({
				run_id: run.id,
				position: 1,
				step: encodeRecordedStep({ node: "fetch", type: "http", exit: "error" }),
			}),
		)
		const branchRecovery = Effect.gen(function* () {
			const forks = yield* WorkflowFork
			const branches = yield* SettleWorkflowForkBranchDecision
			const prepare = yield* PrepareFailedBranchRecoveryDecision
			const fork_id = workflowForkId(run.id, command.recovery.position)
			const receipt = encodeAutomationBranchRecovery({
				branch_id: "wfbranch_controls_path",
				node: "fetch",
				position: 1,
			})
			const preparation = (index: number, branch_id = workflowForkBranchId(fork_id, index)) => ({
				automation_id,
				workspace_id,
				run_id: run.id,
				branch_id,
				recovery: { ...command.recovery, branch: receipt, fork_branch_index: index },
				expected_delivery_erasure_revision: 0,
			})
			const sendPreparation = (input: ReturnType<typeof preparation>) =>
				prepare.send(new PrepareFailedBranchRecovery(input))
			const selectedInput = {
				automation_id,
				workspace_id,
				run_id: run.id,
				expected_delivery_erasure_revision: 0,
			}
			const selected = new RecoverFailedAutomationBranch(selectedInput)
			const unavailable = {
				_tag: "Failure",
				failure: { _tag: "AutomationRecoveryUnavailable" },
			}
			yield* forks.send(new OpenWorkflowFork({ fork_id, expected: 2 }))
			expect(yield* Effect.result(sendPreparation(preparation(2)))).toMatchObject(unavailable)
			yield* branches.send(
				new SettleWorkflowForkBranch({
					fork_id,
					branch: 1,
					branch_id: workflowForkBranchId(fork_id, 1),
					exit: "out",
				}),
			)
			yield* branches.send(
				new SettleWorkflowForkBranch({
					fork_id,
					branch: 2,
					branch_id: workflowForkBranchId(fork_id, 2),
					exit: "error",
				}),
			)
			yield* forks.send(new JoinWorkflowFork({ fork_id }))
			expect(yield* Effect.result(sendPreparation(preparation(2)))).toMatchObject(unavailable)
			const prepareAfterSettlement = Effect.fnUntraced(function* () {
				expect(yield* Effect.result(sendPreparation(preparation(1)))).toMatchObject(unavailable)
				expect(
					yield* Effect.result(sendPreparation(preparation(1, workflowForkBranchId(fork_id, 2)))),
				).toMatchObject(unavailable)
				expect(yield* Effect.result(recoverBranch.send(selected))).toMatchObject(unavailable)
				const chosen = preparation(2)
				expect(
					yield* Effect.result(
						sendPreparation({ ...chosen, workspace_id: WorkspaceId.make("workspace_other") }),
					),
				).toMatchObject({ _tag: "Failure", failure: { _tag: "AutomationNotFound" } })
				expect(
					yield* Effect.result(
						sendPreparation({ ...chosen, expected_delivery_erasure_revision: 1 }),
					),
				).toMatchObject(unavailable)
				const prepared = yield* sendPreparation(chosen)
				expect(prepared.events).toMatchObject([
					{ _tag: "automation_run.branch_recovery_prepared", ...chosen.recovery },
				])
				expect(yield* deliveries.get(run.id)).toMatchObject({
					prepared_branch: chosen.recovery,
					recovery_run: null,
				})
				expect((yield* sendPreparation(chosen)).events).toHaveLength(0)
				expect(
					yield* Effect.result(
						sendPreparation({ ...chosen, recovery: { ...chosen.recovery, node: "other" } }),
					),
				).toMatchObject(unavailable)
				expect(
					yield* Effect.result(
						recoverBranch.send(
							new RecoverFailedAutomationBranch({
								...selectedInput,
								workspace_id: WorkspaceId.make("workspace_other"),
							}),
						),
					),
				).toMatchObject({ _tag: "Failure", failure: { _tag: "AutomationNotFound" } })
				return { selected, chosen, sendPreparation }
			})
			return { prepareAfterSettlement }
		})
		const prepareBranch =
			winner === "failed branch recovery" || winner === "prepared branch erasure"
				? yield* branchRecovery
				: undefined
		yield* runs.send(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" }))
		yield* route.send(
			new RouteAutomationRun({
				...firing,
				run_id: run.id,
				run: 1,
				revision: 1,
				scheduled_at: null,
				agent_id: null,
				agent_version: null,
				steps: "[]",
				verdict: {
					_tag: "Failed",
					error_type: "http_status_refused",
					message: "Retry later.",
					unrecoverable: false,
				},
			}),
		)
		const foreign = new RecoverFailedAutomationRun({
			...command,
			workspace_id: WorkspaceId.make("workspace_other"),
		})
		expect(yield* Effect.result(recover.send(foreign))).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "AutomationNotFound" },
		})
		const stale = new RecoverFailedAutomationRun({
			...command,
			expected_delivery_erasure_revision: 1,
		})
		expect(yield* Effect.result(recover.send(stale))).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "AutomationReplayDeliveryChanged" },
		})
		const branch =
			prepareBranch === undefined ? undefined : yield* prepareBranch.prepareAfterSettlement()
		const root = new RecoverFailedAutomationRun(command)
		const queue = (commandId?: string) => {
			const options = commandId === undefined ? undefined : { commandId }
			return branch === undefined
				? recover.send(root, options)
				: recoverBranch.send(branch.selected, options)
		}
		const seal = new SealAutomationRunDelivery({ run_id: run.id, expected_recovery: null })
		if (winner === "erasure" || winner === "prepared branch erasure") {
			yield* deliveries.send(seal)
			if (branch !== undefined) {
				expect(yield* Effect.result(branch.sendPreparation(branch.chosen))).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "AutomationRecoveryUnavailable" },
				})
			}
			expect(yield* Effect.result(queue())).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "AutomationReplayDeliveryChanged" },
			})
			expect(yield* deliveries.get(run.id)).toMatchObject({ sealed: true, recovery_run: null })
			expect(yield* automations.get(automation_id)).toMatchObject({ runs: 1 })
			return
		}
		const claims = yield* Effect.forEach(
			["recover-left", "recover-right"],
			(commandId) => Effect.result(queue(commandId)),
			{ concurrency: 2 },
		)
		expect(claims.filter(Result.isSuccess)).toHaveLength(1)
		expect(claims.find(Result.isFailure)?.failure).toMatchObject({
			_tag: "AutomationRecoveryAlreadyQueued",
		})
		expect(yield* deliveries.get(run.id)).toMatchObject({ sealed: false, recovery_run: 2 })
		expect(yield* runs.get(run.id)).toMatchObject({ report: "settled" })
		expect(yield* automations.get(automation_id)).toMatchObject({ runs: 2, reported: 1 })
		expect(yield* Effect.result(deliveries.send(seal))).toMatchObject({
			_tag: "Failure",
			failure: { _tag: "AutomationRunRecoveryChanged" },
		})
	}).pipe(
		Effect.scoped,
		Effect.provide(WorkflowRecoveries.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect("keeps the recorded path and gives an accepted stop precedence over a late result", () =>
	story(
		Story.clock(DateTime.makeUnsafe(1)),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 2, step })),
		Story.then(run),
		Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
		Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 1, step })),
		Story.then(run, new AutomationRunStepRecorded({ position: 1, step })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 1, step })),
		Story.then(run),
		Story.when(
			new OpenAutomationRunWait({
				run_id: run.id,
				automation_id: AutomationId.make("auto_controls"),
				trigger: "manual",
				wait,
			}),
		),
		Story.then(
			run,
			new AutomationRunWaitOpened({
				automation_id: AutomationId.make("auto_controls"),
				trigger: "manual",
				wait,
			}),
		),
		Story.when(new RequestAutomationRunCancellation({ run_id: run.id })),
		Story.then(run, new AutomationRunCancellationRequested({})),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "approved",
				at: 2,
			}),
		),
		Story.then(run),
		Story.clock(DateTime.makeUnsafe(200)),
		Story.when(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" })),
		Story.then(run, new AutomationRunExecutionClosed({ stop: "cancelled" })),
		Story.when(new RecordAutomationRunStep({ run_id: run.id, position: 2, step })),
		Story.then(run),
		Story.state(run, { step_count: 1, wait: null, resolution: null, stop: "cancelled" }),
	),
)

it.effect("uses the committed clock when a wait reply reaches its step deadline", () =>
	story(
		Story.clock(DateTime.makeUnsafe(1)),
		Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
		Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
		Story.when(new OpenAutomationRunWait({ run_id: run.id, ...firing, wait })),
		Story.then(run, new AutomationRunWaitOpened({ ...firing, wait })),
		Story.clock(DateTime.makeUnsafe(wait.deadline)),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "cancelled",
				at: wait.deadline - 1,
			}),
		),
		Story.then(run),
		Story.when(
			new ResolveAutomationRunWait({
				run_id: run.id,
				node: wait.node,
				resolution: "approved",
				at: wait.deadline - 1,
			}),
		),
		Story.then(run, new AutomationRunWaitResolved({ node: wait.node, resolution: "timed_out" })),
	),
)

it.effect("reads only the steps visible at the captured run revision", () => {
	const platform = InMemory.make({ manual: true })
	return Effect.gen(function* () {
		const controls = yield* AutomationRunControl
		const progress = yield* makeAutomationRunProgressReader
		yield* controls.send(
			new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 }),
		)
		yield* controls.send(new RecordAutomationRunStep({ run_id: run.id, position: 1, step }))
		const captured = yield* controls.get(run.id)
		const later = encodeRecordedStep({
			node: "after",
			type: "end",
			exit: null,
			started_at: 3,
			finished_at: 4,
		})
		yield* controls.send(new RecordAutomationRunStep({ run_id: run.id, position: 2, step: later }))
		yield* platform.control.drain
		expect((yield* progress(run.id, captured.step_count ?? 0)).map(({ node }) => node)).toEqual([
			"policy",
		])
		expect((yield* progress(run.id, 2)).map(({ node }) => node)).toEqual(["policy", "after"])
	}).pipe(
		Effect.scoped,
		Effect.provide(WorkflowRunControls.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
	)
})

it.effect("publishes the terminal result once after the run progress projection catches up", () =>
	Effect.gen(function* () {
		const firstRead = yield* Deferred.make<void>()
		const progressReady = yield* Deferred.make<void>()
		let reads = 0
		let reports = 0
		const workflow = Workflow.make("ReportCommittedAutomationRun", {
			payload: {},
			idempotencyKey: () => run.id,
		})
		const report = recordRunResult(
			Effect.gen(function* () {
				reads++
				if (!(yield* Deferred.isDone(progressReady))) {
					yield* Deferred.succeed(firstRead, undefined)
					return yield* new Domain.WaitTimeout({ view: "AutomationRunProgress", key: run.id })
				}
				reports++
			}),
		)
		const result = yield* workflow
			.execute({})
			.pipe(
				Effect.provide(
					workflow.toLayer(() => report).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
				),
				Effect.forkScoped,
			)
		yield* Deferred.await(firstRead)
		expect(reports).toBe(0)
		yield* Deferred.succeed(progressReady, undefined)
		yield* TestClock.adjust("1 minute")
		yield* Fiber.join(result)
		expect(reads).toBe(2)
		expect(reports).toBe(1)
	}).pipe(Effect.scoped),
)

it.effect("reuses a committed step after its progress view catches up on replay", () =>
	Effect.gen(function* () {
		const committed = {
			node: "policy",
			type: "if",
			exit: "case_1",
			started_at: 1,
			finished_at: 2,
		} as const
		const firstRead = yield* Deferred.make<void>()
		let reads = 0
		const workflow = Workflow.make("RecoverCommittedAutomationStep", {
			payload: {},
			success: AutomationRunStep,
			idempotencyKey: () => run.id,
		})
		const finish = finishRunStep(
			1,
			Effect.gen(function* () {
				reads++
				if (reads === 1) {
					yield* Deferred.succeed(firstRead, undefined)
					return yield* new Domain.WaitTimeout({ view: "AutomationRunProgress", key: run.id })
				}
				return committed
			}),
		)
		const result = yield* workflow
			.execute({})
			.pipe(
				Effect.provide(
					workflow.toLayer(() => finish).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
				),
				Effect.forkScoped,
			)
		yield* Deferred.await(firstRead)
		yield* TestClock.adjust("1 minute")
		expect(yield* Fiber.join(result)).toEqual(committed)
		expect(reads).toBe(2)
	}).pipe(Effect.scoped),
)

it.effect.each(["cancel", "agent timeout"] as const)(
	"waits for the Session ownership record during a %s",
	(reason) =>
		Effect.gen(function* () {
			const firstRead = yield* Deferred.make<void>()
			let reads = 0
			let interruptions = 0
			const workflow = Workflow.make("StopWorkflowAgentWithDelayedOwnership", {
				payload: {},
				idempotencyKey: () => run.id,
			})
			const stop = Effect.gen(function* () {
				reads++
				if (reads === 1) {
					yield* Deferred.succeed(firstRead, undefined)
					return yield* new Domain.ConsistencyTimeout({
						view: "SessionView",
						key: "session",
						stream: "Session/session",
						version: 1,
					})
				}
				interruptions++
			})
			const execute =
				reason === "cancel" ? stopWorkflowDelegation(stop) : interruptWorkflowAgent("review", stop)
			const result = yield* workflow
				.execute({})
				.pipe(
					Effect.provide(
						workflow.toLayer(() => execute).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
					),
					Effect.forkScoped,
				)
			yield* Deferred.await(firstRead)
			expect(interruptions).toBe(0)
			yield* TestClock.adjust("1 minute")
			yield* Fiber.join(result)
			expect(reads).toBe(2)
			expect(interruptions).toBe(1)
		}).pipe(Effect.scoped),
)

it.effect("retries the inherited step read before starting an inline branch", () =>
	Effect.gen(function* () {
		const firstRead = yield* Deferred.make<void>()
		let reads = 0
		const workflow = Workflow.make("ReadInlineWorkflowHistory", {
			payload: {},
			success: Schema.String,
			idempotencyKey: () => run.id,
		})
		const read = readInlineWorkflowPrefix(
			Effect.gen(function* () {
				reads++
				if (reads === 1) {
					yield* Deferred.succeed(firstRead, undefined)
					return yield* new Domain.WaitTimeout({ view: "AutomationRunProgress", key: run.id })
				}
				return "parent output"
			}),
		)
		const result = yield* workflow
			.execute({})
			.pipe(
				Effect.provide(
					workflow.toLayer(() => read).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
				),
				Effect.forkScoped,
			)
		yield* Deferred.await(firstRead)
		yield* TestClock.adjust("1 minute")
		expect(yield* Fiber.join(result)).toBe("parent output")
		expect(reads).toBe(2)
	}).pipe(Effect.scoped),
)

it.effect("cancels an inline branch before its next progress read", () =>
	Effect.gen(function* () {
		const firstRead = yield* Deferred.make<void>()
		const cancelled = DurableDeferred.make("cancel-inline-branch", { success: Schema.Void })
		const workflow = Workflow.make("CancelInlineWorkflowHistoryRead", {
			payload: {},
			success: Schema.String,
			idempotencyKey: () => run.id,
		})
		const branch = DurableDeferred.raceAll({
			name: "inline-branch-outcome",
			success: Schema.String,
			error: Schema.Never,
			effects: [
				readInlineWorkflowPrefix(
					Deferred.succeed(firstRead, undefined).pipe(
						Effect.andThen(new Domain.WaitTimeout({ view: "AutomationRunProgress", key: run.id })),
					),
				),
				DurableDeferred.await(cancelled).pipe(Effect.as("cancelled")),
			],
		})
		yield* Effect.gen(function* () {
			const executionId = yield* workflow.execute({}, { discard: true })
			yield* Deferred.await(firstRead)
			const token = DurableDeferred.tokenFromExecutionId(cancelled, { workflow, executionId })
			yield* DurableDeferred.succeed(cancelled, { token, value: undefined })
			expect(yield* workflow.execute({})).toBe("cancelled")
		}).pipe(
			Effect.provide(
				workflow.toLayer(() => branch).pipe(Layer.provideMerge(WorkflowEngine.layerMemory)),
			),
		)
	}).pipe(Effect.scoped),
)

it.effect(
	"uses the committed workflow deadline when a wait reply or completion arrives late",
	() => {
		const approval = { ...wait, deadline: 400 }
		return story(
			Story.clock(DateTime.makeUnsafe(1)),
			Story.when(new OpenAutomationRunExecution({ run_id: run.id, ...firing, deadline: 200 })),
			Story.then(run, new AutomationRunExecutionOpened({ ...firing, deadline: 200 })),
			Story.when(new OpenAutomationRunWait({ run_id: run.id, ...firing, wait: approval })),
			Story.then(run, new AutomationRunWaitOpened({ ...firing, wait: approval })),
			Story.clock(DateTime.makeUnsafe(200)),
			Story.when(
				new ResolveAutomationRunWait({
					run_id: run.id,
					node: approval.node,
					resolution: "approved",
					at: 199,
				}),
			),
			Story.then(run),
			Story.when(new RequestAutomationRunCancellation({ run_id: run.id })),
			Story.then(run),
			Story.when(new CloseAutomationRunExecution({ run_id: run.id, stop: "finished" })),
			Story.then(run, new AutomationRunExecutionClosed({ stop: "timed_out" })),
			Story.state(run, { wait: null, resolution: null, stop: "timed_out" }),
		)
	},
)
