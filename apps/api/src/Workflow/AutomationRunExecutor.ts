import { sha256Hex } from "../Sha256Hex.ts"
import { RuntimeContext } from "alchemy/RuntimeContext"
import {
	AutomationId,
	AutomationRunDeadline,
	workflowRunDeadlineSeconds,
	DEFAULT_DECIDE_MODEL,
	JUDGMENT_UNAVAILABLE,
	Judgment,
	WorkflowOutputs,
	decodeGraph,
	triggerContext,
	walkGraph,
	workflowForkBranchId,
	workflowForkId,
} from "@checkfu/domain/Automation"
import type { AutomationGraph } from "@checkfu/domain/Automation"
import { LISTED } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { SessionId } from "@checkfu/domain/Session"
import {
	MAX_AUTOMATION_BATCH_CONCURRENCY,
	MAX_AUTOMATION_RUN_STEPS,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { AutomationRunStep, AutomationQuestion } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { forkBackground } from "../CloudflareWaitUntil.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../Session/SessionState.ts"
import { RECOVERY_STRIKE_EXHAUSTED_MESSAGE } from "../Sqlite/RecoveryStrikes.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "./AutomationClient.ts"
import { makeActionSteps } from "./AutomationRunActions.ts"
import { isWaitResolution, makeOpenDrive } from "./AutomationRunDrive.ts"
import type { ExecuteGraphRunParams, WaitResolution } from "./AutomationRunDrive.ts"
import { makeLightweightRun } from "./AutomationRunLightweight.ts"
import { makeParkingSteps } from "./AutomationRunParking.ts"
import { makeRunResume } from "./AutomationRunResume.ts"
import { makeRunSettlement } from "./AutomationRunSettlement.ts"
import { makeRunStart } from "./AutomationRunStart.ts"
import { makeAgentSessions } from "./AutomationRunAgentSession.ts"
import { makeAgentSteps } from "./AutomationRunAgentSteps.ts"
import { makeRunUsage } from "./AutomationRunUsage.ts"
import { makePlatformEventDispatch } from "./AutomationPlatformEvents.ts"
import { makeAutomationPoll } from "./AutomationPolling.ts"
import { makeRunRecovery } from "./AutomationRunRecovery.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import { LocalAutomationRun } from "./AutomationRun.do.ts"
import { AutomationRunExecutor, startEventRun } from "./AutomationRunExecutorService.ts"
import type {
	AutomationRunExecutorService,
	StartAutomationRunInput,
	StartAutomationRunResult,
	StartRunInternalExtra,
} from "./AutomationRunExecutorService.ts"
import type { RunDetailsPatch } from "./AutomationStore.ts"
import {
	decodeLightweightGraphJson,
	nodeVisitKey,
	decodeResolveWaitPayload,
	toDomainTrigger,
	parseRunTrigger,
	parseRunOutcome,
	parseRunPosition,
	parseRunProgress,
	inlineWorkflowRunId,
} from "./AutomationRunRecords.ts"
import type {
	ChildRunOutcome,
	PublicRunStatus,
	DomainTriggerType,
	StoredRunTrigger,
	StoredRunPosition,
	StoredRunProgress,
} from "./AutomationRunRecords.ts"

/** The inline paths that recorded steps joined. */
const branchesOf = (steps: ReadonlyArray<AutomationRunStep>): ReadonlyArray<string> =>
	steps.flatMap(({ branch_runs }) =>
		Object.values(branch_runs ?? {}).filter((id) => id.startsWith("wfbranch_")),
	)

const makeDeploymentRunListingRow = (input: {
	readonly id: string
	readonly workspace_id: string
	readonly created_at: number
	readonly automation_id: string
	readonly trigger: DomainTriggerType
	readonly run_status: PublicRunStatus
	readonly has_error: boolean
}): TenantListingUpsertRow => ({
	kind: "deployment_run",
	id: input.id,
	workspace_id: input.workspace_id,
	created_at: input.created_at,
	agent_id: null,
	status: LISTED,
	resource_created_at: input.created_at,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: input.automation_id,
	run_trigger: input.trigger,
	run_has_error: input.has_error ? 1 : 0,
	run_status: input.run_status,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

const isRetryableRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", {
		cause: Schema.Struct({ retryable: Schema.Literal(true) }),
	}),
)

export const makeAutomationRunExecutor = Effect.gen(function* () {
	const remoteAutomations = yield* AutomationClient
	// A drive inside a run's own object calls the object directly, never through its stub.
	const automations: AutomationClientService = {
		forAutomation: (automationId) => remoteAutomations.forAutomation(automationId),
		forRun: (runId) => {
			const remote = remoteAutomations.forRun(runId)
			return new Proxy(remote, {
				get:
					(target, key: keyof typeof remote) =>
					(...args: ReadonlyArray<never>) =>
						Effect.gen(function* () {
							const local = yield* LocalAutomationRun
							const run = local?.runId === runId ? local.run : target
							const method: (...a: ReadonlyArray<never>) => Effect.Effect<unknown> = run[key]
							return yield* method(...args)
						}),
			})
		},
	}
	const makePoll = yield* makeAutomationPoll
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const scope = yield* Effect.scope

	const runtimeOpt = yield* Effect.serviceOption(RuntimeContext)
	const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom)
	const withRuntime = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
		Option.match(runtimeOpt, {
			onNone: () => effect.pipe(Effect.provide(RuntimeContext.phantom)),
			onSome: (ctx) => effect.pipe(Effect.provideService(RuntimeContext, ctx)),
		})
	const nextUuid = (): Effect.Effect<string> =>
		Option.match(randomOpt, {
			onNone: () =>
				Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()).pipe(
					Effect.provide(SecureRandom.layerWebCrypto),
				),
			onSome: (random) => random.uuidV4(),
		})

	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	// Webhook endpoints hear about the automations and runs they subscribe to; a failed
	// publication never changes the run.
	const publishWebhook = (event: {
		readonly event_id: string
		readonly event_type: WebhookPublicationEventType
		readonly resource_type: "automation" | "automation_run"
		readonly resource_id: string
		readonly workspace_id: WorkspaceId
		readonly automation_id: string
	}) =>
		webhookEvents === undefined
			? Effect.void
			: Effect.flatMap(Clock.currentTimeMillis, (occurred_at) =>
					// A delivery ID cannot contain a dot, and node IDs may.
					webhookEvents.publish({
						...event,
						event_id: event.event_id.replaceAll(".", "_"),
						occurred_at,
					}),
				)
	const publishWebhookEvent = (event: Parameters<typeof publishWebhook>[0]) =>
		publishWebhook(event).pipe(
			Effect.catchCause((cause) => Effect.logWarning("Webhook event not published", cause)),
		)
	const judgmentOpt = yield* Effect.serviceOption(Judgment)
	const outputsOpt = yield* Effect.serviceOption(WorkflowOutputs)

	const activeRunFibers = new Map<string, Fiber.Fiber<void, never>>()

	const readChildRunOutcome = (runId: string): Effect.Effect<ChildRunOutcome> =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			if (meta === null) {
				return { status: "failed" as const, error: `Child run ${runId} not found.` }
			}
			const parsed = parseRunOutcome(meta.outputsJson)
			const errorMessage = parsed?.error?.message ?? meta.error ?? undefined
			return {
				status:
					parsed?.public_status === "started" ||
					parsed?.public_status === "skipped" ||
					parsed?.public_status === "succeeded" ||
					parsed?.public_status === "failed" ||
					parsed?.public_status === "cancelled"
						? parsed.public_status
						: meta.status === "completed"
							? "succeeded"
							: meta.status === "cancelled"
								? "cancelled"
								: "failed",
				...(parsed?.result === undefined ? {} : { result: parsed.result }),
				...(errorMessage === undefined ? {} : { error: errorMessage }),
				...(runId.startsWith("wfbranch_") && parsed?.error?.type !== undefined
					? { error_type: parsed.error.type }
					: {}),
			}
		})

	// Every step recorded by the inline paths a run joined, including paths nested inside them.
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

	const notifyParentOfSettlement = (
		runId: string,
		trigger: StoredRunTrigger,
		outcome: ChildRunOutcome,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (trigger.parent_run_id === undefined || trigger.parent_wait_id === undefined) {
				return
			}
			const parentRunId = trigger.parent_run_id
			const parentStub = automations.forRun(parentRunId)
			const joinKind = trigger.parent_join_kind ?? "child"
			if (joinKind === "parallel") {
				const forkNodeId = trigger.parent_fork_node ?? trigger.parent_wait_id
				const failed = outcome.status === "failed" || outcome.status === "cancelled"
				const settled = yield* parentStub.settleForkBranch(
					runId,
					failed ? "failed" : "completed",
					JSON.stringify(outcome),
				)
				if (!settled.allSettled) {
					return
				}
				const parentDetails = yield* parentStub.getDetails()
				const parentPos = parseRunPosition(parentDetails.position_json)
				const activeWaitId =
					parentPos.pending_join?.kind === "parallel" &&
					parentPos.pending_join.fork_node_id === forkNodeId
						? parentPos.pending_join.wait_id
						: trigger.parent_wait_id
				const won = yield* parentStub.resolveWait(
					activeWaitId,
					JSON.stringify({ resolution: "settled" }),
				)
				if (won) {
					yield* resumeAfterWait({
						runId: parentRunId,
						waitId: activeWaitId,
						resolution: "settled",
						timedOut: false,
					})
				}
				return
			}
			const won = yield* parentStub.resolveWait(
				trigger.parent_wait_id,
				JSON.stringify({ resolution: "settled" }),
			)
			if (won) {
				yield* resumeAfterWait({
					runId: parentRunId,
					waitId: trigger.parent_wait_id,
					resolution: "settled",
					timedOut: false,
				})
			}
		})

	const recordRunListing = (
		workspaceId: string,
		runId: string,
		automationId: string,
		createdAt: number,
		triggerType: StartAutomationRunInput["trigger_type"],
		runStatus: PublicRunStatus,
		hasError: boolean,
	) =>
		tenants.forTenant(workspaceId).recordListingRows(
			[
				makeDeploymentRunListingRow({
					id: runId,
					workspace_id: workspaceId,
					created_at: createdAt,
					automation_id: automationId,
					trigger: toDomainTrigger(triggerType),
					run_status: runStatus,
					has_error: hasError,
				}),
			],
			[],
		)
	const syncRunListing = (...row: Parameters<typeof recordRunListing>) =>
		recordRunListing(...row).pipe(Effect.ignoreCause)

	const actionStepsOf = yield* makeActionSteps({ automations, withRuntime, nextUuid })
	const openDrive = makeOpenDrive({ withRuntime, outputsOpt })
	const { refusedByRunBudget, usageOfRun } = makeRunUsage({
		automations,
		tenants,
		nextUuid,
		judgmentOpt,
	})

	const { openAgentSession, readSettledAgentTurn } = yield* makeAgentSessions({
		automations,
		withRuntime,
		refusedByRunBudget,
	})
	const agentStepsOf = yield* makeAgentSteps({
		withRuntime,
		openAgentSession,
		readSettledAgentTurn,
	})

	// The run's recovery alarm strikes a run that is silent for a whole interval. A third of that
	// interval lets two reports be lost before a working run is struck.
	const RUN_KEEP_ALIVE_MS = 10_000
	// When each run driven in this isolate last kept itself alive, and by which drive. A drive whose
	// Worker request ran out of time stops without ending, so a run is driven here only while its
	// drive keeps beating: one silent for a recovery interval no longer holds recovery off.
	const runBeats = new Map<string, { readonly drive: object; readonly at: number }>()
	const keepRunAlive = (runId: string) =>
		Effect.suspend(() => {
			const drive = {}
			// whatever starts a drive has just moved the run's recovery alarm on, so the drive beats
			// at once and first reports to the run object an interval in
			return Clock.currentTimeMillis.pipe(
				Effect.tap((at) => Effect.sync(() => runBeats.set(runId, { drive, at }))),
				Effect.andThen(Effect.sleep(RUN_KEEP_ALIVE_MS)),
				Effect.andThen(
					automations
						.forRun(runId)
						.keepRunAlive()
						.pipe(Effect.catchDefect(() => Effect.void)),
				),
				Effect.forever,
				Effect.ensuring(
					Effect.sync(() => {
						if (runBeats.get(runId)?.drive === drive) {
							runBeats.delete(runId)
						}
					}),
				),
			)
		})

	const executeGraphRun = (params: ExecuteGraphRunParams): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const autoStub = automations.forAutomation(params.automationId)
			const normalDeadline = yield* AutomationRunDeadline
			const deadlineSeconds = workflowRunDeadlineSeconds(
				params.graphJson || undefined,
				normalDeadline,
			)
			const startNowMs = yield* Clock.currentTimeMillis
			const existingDetails = params.runDetails ?? (yield* runStub.getDetails())
			const existingPos = parseRunPosition(existingDetails.position_json)
			const resumedFrom =
				params.resumedWait ??
				params.resumedChild ??
				params.resumedEachChild ??
				params.resumedParallel
			// Another drive has taken this wait's result already.
			if (
				resumedFrom !== undefined &&
				(existingPos.active_wait ?? existingPos.pending_join)?.wait_id !== resumedFrom.waitId
			) {
				return
			}
			const executionDeadline =
				existingPos.execution_deadline ?? startNowMs + deadlineSeconds * 1000

			if (existingDetails.cancel_requested) {
				yield* settleRunOutcome(
					params,
					"cancelled",
					"cancelled",
					{ public_status: "cancelled" },
					null,
				)
				return
			}

			yield* runStub.patchDetails({
				position_json: JSON.stringify({
					...existingPos,
					public_status: "running",
					execution_deadline: executionDeadline,
				} satisfies StoredRunPosition),
			})
			if (!params.isInlineBranch) {
				yield* syncRunListing(
					params.workspaceId,
					params.runId,
					params.automationId,
					params.createdAt,
					params.trigger.trigger_type,
					"running",
					false,
				)
				yield* publishWebhookEvent({
					event_id: `evt_${params.runId}_started`,
					event_type: "automation_run.started",
					resource_type: "automation_run",
					resource_id: params.runId,
					workspace_id: params.workspaceId,
					automation_id: params.automationId,
				})
			}

			const drive = yield* openDrive({ params, runStub, existingDetails, executionDeadline })
			const {
				recordedSteps,
				persistedInheritedSteps,
				recordedBranchSteps,
				outputStorage,
				hydrateSteps,
				hydratedInheritedSteps,
				effectivePriorSteps,
				stepPositionOffset,
				progress,
				checkStopStatus,
			} = drive

			const decodedGraph = decodeGraph(params.graphJson || undefined)
			const nearestBudget = Option.exists(
				decodedGraph,
				({ run_budget_micro_usd }) => run_budget_micro_usd !== undefined,
			)
				? params.rootRunId
				: params.trigger.parent_budget_run_id
			const budgeted = nearestBudget !== undefined
			const childBudget = budgeted ? { parent_budget_run_id: nearestBudget } : {}
			const usage = usageOfRun(params, runStub, budgeted)
			const { judgment } = usage

			if (Option.isNone(decodedGraph)) {
				// Fallback for lightweight custom graphs containing set_state / fork / wait / end
				const rawGraph = Option.getOrUndefined(decodeLightweightGraphJson(params.graphJson))
				if (rawGraph !== undefined) {
					yield* executeLightweightGraph(params, rawGraph, executionDeadline)
					return
				}
				yield* settleRunOutcome(
					params,
					"failed",
					"failed",
					{
						public_status: "failed",
						error: {
							type: "graph_unusable",
							message: "The automation's nodes cannot be followed.",
						},
					},
					"The automation's nodes cannot be followed.",
				)
				return
			}

			const baseGraph: AutomationGraph = decodedGraph.value
			const effectiveStart =
				params.branchStart ??
				params.trigger.start_node ??
				params.trigger.recovery?.node ??
				baseGraph.start
			const graph: AutomationGraph = { ...baseGraph, start: effectiveStart }

			const triggerCtx = () =>
				triggerContext({
					trigger: toDomainTrigger(params.trigger.trigger_type),
					scheduled_at: params.trigger.scheduled_at,
					...(params.trigger.delivery === undefined ? {} : { delivery: params.trigger.delivery }),
				})

			const judge = (
				node: string,
				request: {
					readonly question: AutomationQuestion
					readonly model?: string
					readonly provider_credential_id?: string
				},
				state: string,
			) => {
				if (judgment === undefined) {
					return Effect.fail({
						error_type: JUDGMENT_UNAVAILABLE,
						message: "This deployment has no decision model.",
						unrecoverable: true,
					})
				}
				return withRuntime(
					judgment.ask({
						automation_id: params.automationId,
						run: params.trigger.run,
						node,
						model: request.model ?? DEFAULT_DECIDE_MODEL,
						state,
						question: request.question,
						...(request.provider_credential_id === undefined
							? {}
							: { provider_credential_id: request.provider_credential_id }),
					}),
				).pipe(
					Effect.mapError((err) => ({
						error_type: err.error_type,
						message: err.message,
						unrecoverable: err.unrecoverable,
					})),
				)
			}

			const settledBranchesByNode = new Map<string, Record<string, Schema.Json>>()
			if (
				params.resumedParallel?.reusedBranches !== undefined &&
				Object.keys(params.resumedParallel.reusedBranches).length > 0
			) {
				settledBranchesByNode.set(
					nodeVisitKey(params.resumedParallel.node, params.resumedParallel.visit),
					{
						...params.resumedParallel.reusedBranches,
					},
				)
			}
			if (params.recoverySourceRunId !== undefined) {
				const sourceStub = automations.forRun(params.recoverySourceRunId)
				const sourceDetails = yield* sourceStub.getDetails()
				const sourceProgress = parseRunProgress(sourceDetails.progress_json)
				const failedParallel = sourceProgress.steps.at(-1)
				if (
					failedParallel !== undefined &&
					failedParallel.type === "parallel" &&
					failedParallel.exit === "error"
				) {
					const parallelNode = graph.nodes[failedParallel.node]
					if (parallelNode !== undefined && parallelNode.type === "parallel") {
						const sourceForkId = workflowForkId(
							params.recoverySourceRunId,
							sourceProgress.steps.length,
						)
						const settledMap: Record<string, Schema.Json> = {}
						for (const [idx, [branchName, spec]] of Object.entries(
							parallelNode.branches,
						).entries()) {
							if (spec === undefined || !("type" in spec) || spec.type !== "inline") {
								continue
							}
							const sourceBranchRunId =
								failedParallel.branch_runs?.[branchName] ??
								inlineWorkflowRunId(
									yield* Effect.promise(() =>
										sha256Hex(workflowForkBranchId(sourceForkId, idx + 1)),
									),
								)
							const sourceBranchStub = automations.forRun(sourceBranchRunId)
							const sourceBranchMeta = yield* sourceBranchStub.getRun()
							if (sourceBranchMeta !== null && sourceBranchMeta.status === "completed") {
								const sourceOutcome = parseRunOutcome(sourceBranchMeta.outputsJson)
								const sourceBranchDetails = yield* sourceBranchStub.getDetails()
								const sourceBranchProgress = parseRunProgress(sourceBranchDetails.progress_json)
								recordedBranchSteps.set(sourceBranchRunId, sourceBranchProgress.steps)
								settledMap[branchName] =
									sourceOutcome?.public_status === "succeeded"
										? { status: "succeeded", result: sourceOutcome.result ?? null }
										: { status: sourceOutcome?.public_status ?? "succeeded" }
							}
						}
						if (Object.keys(settledMap).length > 0) {
							settledBranchesByNode.set(failedParallel.node, settledMap)
						}
					}
				}
			}

			const outcome = yield* walkGraph(
				graph,
				triggerCtx,
				judge,
				{
					recordToolCalls: true,
					...(settledBranchesByNode.size === 0
						? {}
						: {
								settledParallelBranches: (nodeId) => settledBranchesByNode.get(nodeId),
							}),
					...(effectivePriorSteps === undefined ? {} : { priorSteps: effectivePriorSteps }),
					...(params.ended === true ? { ended: true } : {}),
					...(stepPositionOffset === 0 ? {} : { stepPositionOffset }),
					resumeStepStartedAt: (id, visit) => {
						progress.currentStep = { node: id, visit }
						if (
							!progress.consumedResumedWait &&
							params.resumedWait !== undefined &&
							params.resumedWait.node === id &&
							params.resumedWait.visit === visit
						) {
							return params.resumedWait.startedAt
						}
						if (
							!progress.consumedResumedChild &&
							params.resumedChild !== undefined &&
							params.resumedChild.node === id &&
							params.resumedChild.visit === visit
						) {
							return params.resumedChild.startedAt
						}
						if (
							!progress.consumedResumedEach &&
							params.resumedEachChild !== undefined &&
							params.resumedEachChild.node === id &&
							params.resumedEachChild.visit === visit
						) {
							return params.resumedEachChild.startedAt
						}
						if (
							!progress.consumedResumedParallel &&
							params.resumedParallel !== undefined &&
							params.resumedParallel.node === id &&
							params.resumedParallel.visit === visit
						) {
							return params.resumedParallel.startedAt
						}
						// a drive that takes up a step an earlier drive began and did not record, as after
						// a drive cut mid-step: the step began when its node was first marked
						const begun = existingPos.in_flight
						if (begun?.node === id && begun.visit === visit && begun.since !== undefined) {
							return begun.since
						}
						// a node marked before marks kept their time has none: an agent step then began
						// when its turn was sent, not when this drive came back to ask after it
						const sent = existingPos.active_session
						if (
							sent !== undefined &&
							sent !== null &&
							sent.node === id &&
							sent.visit === visit &&
							sent.since !== undefined
						) {
							return sent.since
						}
						return undefined
					},
					resumeGuard: (id, visit) => {
						if (
							!progress.consumedResumedWait &&
							params.resumedWait !== undefined &&
							params.resumedWait.node === id &&
							params.resumedWait.visit === visit &&
							params.resumedWait.guard !== undefined
						) {
							progress.consumedResumedWait = true
							return {
								guard: params.resumedWait.guard,
								resolution: params.resumedWait.resolution,
							}
						}
						return undefined
					},
					resumedEachChild: (nodeId, visit) => {
						if (
							!progress.consumedResumedEach &&
							params.resumedEachChild !== undefined &&
							params.resumedEachChild.node === nodeId &&
							params.resumedEachChild.visit === visit
						) {
							progress.consumedResumedEach = true
							return {
								itemIndex: params.resumedEachChild.itemIndex,
								priorItems: params.resumedEachChild.priorItems,
								...(params.resumedEachChild.currentResult === undefined
									? {}
									: { currentResult: params.resumedEachChild.currentResult }),
							}
						}
						return undefined
					},
					reserveSteps: (_activity, count) =>
						Effect.sync(() => {
							if (progress.totalStepsBudget + count > MAX_AUTOMATION_RUN_STEPS) {
								return false
							}
							progress.totalStepsBudget += count
							return true
						}),
					...(outputStorage === undefined
						? {}
						: {
								storeOutput: (id, output) =>
									outputStorage.compact(id, output).pipe(
										Effect.map((val) => {
											if ("stored_output" in val) {
												progress.anyStoredOutputs = true
												return val.stored_output
											}
											return undefined
										}),
									),
							}),
					startStep: () => checkStopStatus(),
					finishStep: (position, startedAt, step, next) =>
						Effect.gen(function* () {
							const nowMs = yield* Clock.currentTimeMillis
							const completed: AutomationRunStep = {
								...step,
								started_at: startedAt,
								finished_at: Math.max(startedAt, nowMs),
							}
							if (completed.stored_output !== undefined) {
								progress.anyStoredOutputs = true
							}
							recordedSteps.push(completed)
							const row = {
								nodeId: completed.node,
								status: completed.exit === "error" ? "failed" : "completed",
								inputJson: JSON.stringify({
									position,
									type: completed.type,
									visit: completed.visit ?? 1,
								}),
								outputJson: JSON.stringify(completed),
								error: completed.error?.message ?? null,
							} as const
							// what the run parked on stays in its position until the step it became is recorded
							const consuming =
								resumedFrom !== undefined &&
								resumedFrom.node === completed.node &&
								resumedFrom.visit === (completed.visit ?? 1)
							let checkpoint: RunDetailsPatch | undefined
							if (consuming) {
								const current = yield* runStub.getDetails()
								const pos = parseRunPosition(current.position_json)
								if (
									(pos.active_wait ?? pos.pending_join)?.wait_id !== resumedFrom.waitId ||
									current.cancel_requested
								) {
									return yield* Effect.interrupt
								}
								checkpoint = {
									completedWait: { expectedPosition: current.position_json, step: row },
									position_json: JSON.stringify({
										...pos,
										active_wait: null,
										pending_join: null,
									}),
								}
							} else {
								yield* runStub.recordStep(row)
							}
							const saved = yield* runStub.patchDetails({
								...checkpoint,
								progress_json: JSON.stringify({
									steps: recordedSteps,
									...(recordedBranchSteps.size === 0
										? {}
										: { branch_steps: Object.fromEntries(recordedBranchSteps) }),
									...(persistedInheritedSteps === undefined
										? {}
										: { inherited_steps: persistedInheritedSteps }),
									...(next === undefined ? {} : { next }),
								} satisfies StoredRunProgress),
							})
							if (checkpoint !== undefined && saved.position_json !== checkpoint.position_json) {
								return yield* Effect.interrupt
							}
							return completed
						}),
					...agentStepsOf({ params, runStub, drive, judgment, budgeted }),
					...actionStepsOf({ params, runStub, autoStub, existingPos, drive, usage }),
					...parkingStepsOf({
						params,
						runStub,
						existingDetails,
						executionDeadline,
						childBudget,
						drive,
					}),
				},
				params.isInlineBranch || params.trigger.parent_run_id !== undefined,
				undefined,
				hydratedInheritedSteps === undefined ? undefined : { inputs: hydratedInheritedSteps },
			)

			if (progress.parkedForWait && outcome.kind === "waiting") {
				return
			}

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
					{ details: latestDetails },
				)
				return
			}

			if (outcome.kind === "agent") {
				const lastNodeId = recordedSteps.at(-1)?.node ?? graph.start
				const rawNode = graph.nodes[lastNodeId]
				const agentNode = rawNode?.type === "agent" ? rawNode : undefined
				const opened = yield* openAgentSession({
					workspaceId: params.workspaceId,
					automationId: params.automationId,
					runId: params.runId,
					rootRunId: params.rootRunId,
					...(params.isInlineBranch ? { branchId: params.runId } : {}),
					automationName: params.config.name,
					config: params.config,
					details: params.details,
					trigger: params.trigger,
					nodeId: lastNodeId,
					node: agentNode,
					steps: [...(hydratedInheritedSteps ?? []), ...(yield* hydrateSteps(recordedSteps))],
					candidateSessionId: SessionId.make(params.trigger.session_id),
					budgeted,
				})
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
		}).pipe(
			Effect.catchDefect((defect) =>
				Effect.gen(function* () {
					// The run object's recovery alarm resumes from the last recorded step with bounded retries.
					if (
						isRetryableRpcFailure(defect) &&
						(yield* LocalAutomationRun)?.runId === params.runId
					) {
						yield* Effect.logWarning(
							"Automation run interrupted by a retryable RPC failure",
							params.runId,
						)
						return
					}
					const message = defect instanceof Error ? defect.message : String(defect)
					yield* Effect.logError("AutomationRunExecutor defect", params.runId, defect)
					yield* settleRunOutcome(
						params,
						"failed",
						"failed",
						{
							public_status: "failed",
							error: { type: "workflow_internal_error", message },
						},
						message,
					)
				}),
			),
			Effect.raceFirst(keepRunAlive(params.runId)),
		)

	const driveInBackground = (params: ExecuteGraphRunParams) =>
		forkBackground(
			executeGraphRun(params).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						activeRunFibers.delete(params.runId)
					}),
				),
			),
			scope,
		).pipe(
			Effect.tap((fiber) =>
				Effect.sync(() => {
					activeRunFibers.set(params.runId, fiber)
				}),
			),
		)

	const prepareAndStartRun = makeRunStart({
		automations,
		tenants,
		nextUuid,
		syncRunListing,
		driveInBackground,
	})

	/** Starts a child run, or finds the one a parent started before it was cut and runs its step again. */
	const startChildRun = (input: StartAutomationRunInput, extra: StartRunInternalExtra) =>
		Effect.map(prepareAndStartRun(input, extra), (prepared) => {
			if (prepared.status !== "duplicate") {
				return prepared
			}
			const { run_id } = prepared
			const child = automations.forRun(run_id)
			const forkWork = () =>
				Effect.gen(function* () {
					const run = yield* child.getRun()
					const trigger = parseRunTrigger(run?.triggerJson ?? "")
					if (trigger === null || run?.status === "running" || run?.status === "waiting") {
						yield* child.armDrive(0)
						return
					}
					// it ended before its parent waited for it
					const outcome = yield* readChildRunOutcome(run_id)
					yield* forkBackground(notifyParentOfSettlement(run_id, trigger, outcome), scope)
				})
			return { status: "started" as const, run_id, forkWork }
		})

	const announceWaiting = (params: ExecuteGraphRunParams, waitId: string) =>
		Effect.gen(function* () {
			yield* syncRunListing(
				params.workspaceId,
				params.runId,
				params.automationId,
				params.createdAt,
				params.trigger.trigger_type,
				"waiting",
				false,
			)
			yield* publishWebhookEvent({
				event_id: `evt_${params.runId}_waiting_${waitId}`,
				event_type: "automation_run.waiting",
				resource_type: "automation_run",
				resource_id: params.runId,
				workspace_id: params.workspaceId,
				automation_id: params.automationId,
			})
		})

	const parkingStepsOf = makeParkingSteps({
		automations,
		nextUuid,
		announceWaiting,
		startChildRun,
		startInlineBranch: (branch) => Effect.asVoid(driveInBackground(branch)),
	})

	const startRunInternal = (
		input: StartAutomationRunInput,
		extra?: StartRunInternalExtra,
	): Effect.Effect<StartAutomationRunResult> =>
		Effect.gen(function* () {
			const prepared = yield* prepareAndStartRun(input, extra)
			if (prepared.status !== "started") {
				return prepared
			}
			yield* prepared.forkWork()
			return {
				status: "started" as const,
				run_id: prepared.run_id,
				run_number: prepared.run_number,
			}
		})

	const startRun: AutomationRunExecutorService["startRun"] = (input) => startRunInternal(input)

	const fireMcpEvent: AutomationRunExecutorService["fireMcpEvent"] = (input) =>
		Effect.gen(function* () {
			const autoStub = automations.forAutomation(input.automation_id)
			// The firing outlives the slot, which is kept for 30 days.
			const run_id = (yield* autoStub.getMcpEventFiring(input.receipt_id))?.run_id ?? null
			if (run_id !== null) {
				return { status: "fired" as const, run_id }
			}
			const started = yield* startEventRun(
				startRunInternal({
					automation_id: input.automation_id,
					workspace_id: input.workspace_id,
					trigger_type: "mcp",
					delivery: input.delivery,
					slot_id: input.receipt_id,
				}),
				Effect.map(
					tenants.forTenant(input.workspace_id).getMcpEventSubscription(input.subscription_id),
					(current) =>
						current !== null && current.status !== "revoked" && current.status !== "erased",
				),
			)
			if (started.status === "not_found" || started.status === "archived") {
				return { status: "not_found" as const }
			}
			if (started.status === "paused" || started.status === "workspace_paused") {
				return { status: "conflict" as const }
			}
			if (started.status === "at_capacity" || started.status === "starting") {
				return started
			}
			yield* autoStub.recordMcpEventFiring({
				firing_id: input.receipt_id,
				subscription_id: input.subscription_id,
				event_id: input.delivery_digest,
				run_id: started.run_id,
				payload_json: JSON.stringify(input.delivery),
				status: "fired",
			})
			return { status: "fired" as const, run_id: started.run_id }
		})

	// The run's recovery alarm calls this when the executor fell silent while an action was in
	// flight, as after a Worker crash. The run resumes at that node with its recorded steps.
	const resumeInterruptedRun: AutomationRunExecutorService["resumeInterruptedRun"] = ({ runId }) =>
		Effect.gen(function* () {
			// driven here only while its drive keeps beating; a silent one (its request's time ran
			// out) is left as it is, and the run is driven again
			const beat = runBeats.get(runId)
			if (
				beat !== undefined &&
				(yield* Clock.currentTimeMillis) - beat.at < RECOVERY_TICK_INTERVAL_MS
			) {
				return
			}
			const resume = yield* continueRun(runId, { fresh: false, recovering: true })
			if (resume !== undefined) {
				yield* driveInBackground(resume.params)
			}
		})

	// The run's recovery alarm calls this once its strikes have failed the run, which no drive is
	// left to settle.
	const settleExhaustedRun: AutomationRunExecutorService["settleExhaustedRun"] = ({ runId }) =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			if (
				meta === null ||
				meta.status !== "failed" ||
				meta.error !== RECOVERY_STRIKE_EXHAUSTED_MESSAGE
			) {
				return
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			if (trigger === null) {
				return
			}
			yield* settleRunOutcome(
				{
					runId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					trigger,
					createdAt: meta.createdAt,
					isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
				},
				"failed",
				"failed",
				{
					public_status: "failed",
					error: { type: "recovery_exhausted", message: RECOVERY_STRIKE_EXHAUSTED_MESSAGE },
				},
				RECOVERY_STRIKE_EXHAUSTED_MESSAGE,
			)
		})

	// One piece of a run, driven inside its run object's alarm: the run goes on until it ends, parks
	// on a wait, or parks on an agent's turn, which rings the alarm again.
	const drivePiece: AutomationRunExecutorService["drivePiece"] = ({ runId, meta, recovering }) =>
		Effect.flatMap(continueRun(runId, { fresh: true, recovering, meta }), (resume) =>
			resume === undefined
				? Effect.void
				: executeGraphRun({ ...resume.params, runDetails: resume.details }),
		)

	const resolveWait: AutomationRunExecutorService["resolveWait"] = (input) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(input.run_id)
			const meta = yield* runStub.getRun()
			if (meta === null) {
				return { resolved: false }
			}
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const activeWait = position.active_wait
			const waitId = input.wait_id ?? activeWait?.wait_id
			if (waitId === undefined) {
				return { resolved: false }
			}
			const payloadObj = Option.getOrUndefined(decodeResolveWaitPayload(input.payload))
			const rawResolution = payloadObj?.resolution
			const resolution: WaitResolution = isWaitResolution(rawResolution)
				? rawResolution
				: "received"
			if (
				resolution === "received" &&
				activeWait?.token !== undefined &&
				payloadObj?.token !== undefined &&
				payloadObj.token !== activeWait.token
			) {
				return { resolved: false }
			}
			const resolvedInStore = yield* runStub.resolveWait(
				waitId,
				JSON.stringify({ ...(payloadObj ?? {}), resolution }),
			)
			if (!resolvedInStore) {
				return { resolved: false }
			}
			yield* resumeAfterWait({
				runId: input.run_id,
				waitId,
				resolution,
				timedOut: false,
				awaitCancellation: resolution === "cancelled",
			})
			return { resolved: true }
		})

	const eraseAutomation: AutomationRunExecutorService["eraseAutomation"] = Effect.fnUntraced(
		function* (automationId, workspaceId) {
			const outputs = Option.getOrUndefined(outputsOpt)
			if (outputs !== undefined) {
				yield* Effect.orDie(
					withRuntime(
						outputs.eraseAutomation({
							workspace_id: workspaceId,
							automation_id: AutomationId.make(automationId),
						}),
					),
				)
			}
			yield* automations.forAutomation(automationId).erase()
		},
	)

	const eraseRun: AutomationRunExecutorService["eraseRun"] = Effect.fnUntraced(function* (runId) {
		yield* Effect.forEach(yield* automations.forRun(runId).eraseWithBranches(), eraseRun, {
			discard: true,
		})
	})

	const requestCancel: AutomationRunExecutorService["requestCancel"] = (runId) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(runId)
			const meta = yield* runStub.getRun()
			if (
				meta === null ||
				meta.status === "completed" ||
				meta.status === "failed" ||
				meta.status === "cancelled"
			) {
				return { cancelled: false }
			}
			yield* runStub.patchDetails({ cancel_requested: true })
			const details = yield* runStub.getDetails()
			const pos = parseRunPosition(details.position_json)
			if (pos.active_wait !== undefined && pos.active_wait !== null) {
				yield* runStub.resolveWait(
					pos.active_wait.wait_id,
					JSON.stringify({ resolution: "cancelled" }),
				)
			}
			if (pos.pending_join !== undefined && pos.pending_join !== null) {
				yield* runStub.resolveWait(
					pos.pending_join.wait_id,
					JSON.stringify({ resolution: "cancelled" }),
				)
			}
			if (pos.active_session !== undefined && pos.active_session !== null) {
				yield* sessionRunner
					.sendUserInterrupt({
						session_id: SessionId.make(pos.active_session.session_id),
						workspace_id: WorkspaceId.make(meta.tenantId),
					})
					.pipe(Effect.ignore)
			}
			if (pos.active_batch !== undefined && pos.active_batch !== null) {
				const items = yield* runStub.listBatchItems({
					node: pos.active_batch.node,
					visit: pos.active_batch.visit,
					status: "running",
					limit: MAX_AUTOMATION_BATCH_CONCURRENCY,
				})
				yield* Effect.forEach(
					items,
					({ state }) =>
						state.type === "running"
							? sessionRunner
									.sendUserInterrupt({
										session_id: SessionId.make(state.sessionId),
										workspace_id: WorkspaceId.make(meta.tenantId),
									})
									.pipe(Effect.ignore)
							: Effect.void,
					{ discard: true },
				)
			}
			const fiber = activeRunFibers.get(runId)
			if (fiber !== undefined) {
				activeRunFibers.delete(runId)
				yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			if (trigger === null) {
				return { cancelled: false }
			}
			return {
				cancelled: yield* settleRunOutcome(
					{
						runId,
						automationId: AutomationId.make(meta.automationId),
						workspaceId: WorkspaceId.make(meta.tenantId),
						trigger,
						createdAt: meta.createdAt,
						isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
					},
					"cancelled",
					"cancelled",
					{ public_status: "cancelled" },
					null,
				),
			}
		})

	const { findRecoverableStep, recoverRun } = makeRunRecovery({ automations, startRunInternal })
	const { dispatchPlatformPage, sendPlatformEvent, dispatchPlatformEvent } =
		makePlatformEventDispatch({
			automations,
			remoteAutomations,
			tenants,
			sessions,
			scope,
			nextUuid,
			startRun,
		})
	const { settleRunOutcome, settleRun } = makeRunSettlement({
		automations,
		recordRunListing,
		publishWebhook,
		notifyParentOfSettlement,
		sendPlatformEvent,
		requestCancel,
	})

	const executeLightweightGraph = makeLightweightRun({
		automations,
		announceWaiting,
		settleRunOutcome,
	})

	const { resumeAfterWait, continueRun } = makeRunResume({
		automations,
		driveInBackground,
		readChildRunOutcome,
		requestCancel,
		eraseRun,
	})

	return {
		startRun,
		fireMcpEvent,
		resolveWait,
		resumeAfterWait,
		resumeInterruptedRun,
		settleExhaustedRun,
		settleRun,
		drivePiece,
		requestCancel,
		eraseAutomation,
		eraseRun,
		recoverRun,
		findRecoverableStep,
		dispatchPlatformPage,
		dispatchPlatformEvent,
		pollAutomation: makePoll(automations, startRun),
	} satisfies AutomationRunExecutorService
})

export const AutomationRunExecutorLive = Layer.effect(
	AutomationRunExecutor,
	makeAutomationRunExecutor,
)
