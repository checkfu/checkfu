import {
	nodeVisitKey,
	openWaitOf,
	decodeResolveWaitPayload,
	toDomainTrigger,
	storedTriggerContext,
	parseRunTrigger,
	parseRunOutcome,
	parseRunProgress,
	parseRunPosition,
} from "./AutomationRunRecords.ts"
import {
	outputErased,
	outputUnread,
	isWaitResolution,
	makeOpenDrive,
} from "./AutomationRunDrive.ts"
import { providedRuntime } from "../ProvidedRuntime.ts"
import {
	AutomationId,
	AutomationRunDeadline,
	workflowRunDeadlineSeconds,
	DEFAULT_DECIDE_MODEL,
	JUDGMENT_UNAVAILABLE,
	Judgment,
	WorkflowOutputs,
	decodeGraph,
	walkGraph,
} from "@checkfu/domain/Automation"
import type { AutomationGraph } from "@checkfu/domain/Automation"
import { LISTED } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { SessionId } from "@checkfu/domain/Session"
import { MAX_AUTOMATION_BATCH_CONCURRENCY, WorkspaceId } from "@checkfu/sdk/Schemas"
import type { AutomationQuestion } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { forkBackground } from "../CloudflareWaitUntil.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../Session/SessionState.ts"
import { RECOVERY_STRIKE_EXHAUSTED_MESSAGE } from "../Sqlite/RecoveryStrikes.ts"
import { isObjectUpdating, isRetryableRpcFailure } from "../Placement.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "./AutomationClient.ts"
import { makeActionSteps } from "./AutomationRunActions.ts"
import type { ExecuteGraphRunParams, WaitResolution } from "./AutomationRunDrive.ts"
import { makeParkingSteps } from "./AutomationRunParking.ts"
import { makeRunResume } from "./AutomationRunResume.ts"
import { makeRunSettlement } from "./AutomationRunSettlement.ts"
import { makeRunStart } from "./AutomationRunStart.ts"
import { makeAgentSessions } from "./AutomationRunAgentSession.ts"
import { makeAgentSteps } from "./AutomationRunAgentSteps.ts"
import { makeStepRecording } from "./AutomationRunRecording.ts"
import { makeGraphOutcome } from "./AutomationRunOutcome.ts"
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
import type {
	ChildRunOutcome,
	PublicRunStatus,
	DomainTriggerType,
	StoredRunTrigger,
	StoredRunPosition,
} from "./AutomationRunRecords.ts"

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

const INTERNAL_ERROR_MESSAGE =
	"The run stopped because of an error inside Checkfu. Check what its last step did, then rerun it."
const INTERRUPTED_MESSAGE =
	"The run was interrupted three times within 15 minutes, so it was stopped. Check what its last step did, then rerun it."

/** How soon a run asks again to stop work that a session's object could not stop yet. */
const CANCEL_RETRY_MS = 15_000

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

	const withRuntime = yield* providedRuntime
	const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom)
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

	interface WaitingRun {
		readonly runId: string
		readonly workspaceId: WorkspaceId
		readonly automationId: AutomationId
		readonly createdAt: number
		readonly trigger: Pick<StoredRunTrigger, "trigger_type">
	}

	const announceOpenWait = (run: WaitingRun, waitId: string) =>
		Effect.gen(function* () {
			const listed = yield* Effect.exit(
				recordRunListing(
					run.workspaceId,
					run.runId,
					run.automationId,
					run.createdAt,
					run.trigger.trigger_type,
					"waiting",
					false,
				),
			)
			yield* publishWebhook({
				event_id: `evt_${run.runId}_waiting_${waitId}`,
				event_type: "automation_run.waiting",
				resource_type: "automation_run",
				resource_id: run.runId,
				workspace_id: run.workspaceId,
				automation_id: run.automationId,
			})
			yield* listed
			yield* automations.forRun(run.runId).announced(waitId)
		})

	/** Announces a wait just opened. What fails here, the run object's alarm does again. */
	const tellWait = (run: WaitingRun, waitId: string) =>
		announceOpenWait(run, waitId).pipe(
			Effect.catchCause((cause) => Effect.logWarning("Waiting run not announced", cause)),
		)

	const announceWait: AutomationRunExecutorService["announceWait"] = ({ runId }) =>
		Effect.gen(function* () {
			const stub = automations.forRun(runId)
			const meta = yield* stub.getRun()
			const trigger = meta === null ? null : parseRunTrigger(meta.triggerJson)
			if (meta === null || trigger === null) {
				return
			}
			const wait = openWaitOf(meta, parseRunPosition((yield* stub.getDetails()).position_json))
			if (wait === null) {
				return
			}
			yield* announceOpenWait(
				{
					runId,
					workspaceId: WorkspaceId.make(meta.tenantId),
					automationId: AutomationId.make(meta.automationId),
					createdAt: meta.createdAt,
					trigger,
				},
				wait.wait_id,
			)
		})

	const actionStepsOf = yield* makeActionSteps({ automations, withRuntime })
	const recordStepsOf = makeStepRecording({ automations })
	const openDrive = makeOpenDrive({ automations, withRuntime, outputsOpt })
	const { refusedByRunBudget, usageOfRun } = makeRunUsage({
		automations,
		tenants,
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

			const { unread_output: _retried, ...position } = existingPos
			yield* runStub.patchDetails({
				position_json: JSON.stringify({
					...position,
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
			const { hydratedInheritedSteps, progress } = drive

			const decodedGraph = decodeGraph(params.graphJson || undefined)
			const nearestBudget = Option.exists(
				decodedGraph,
				({ run_budget_micro_usd }) => run_budget_micro_usd !== undefined,
			)
				? params.rootRunId
				: params.trigger.parent_budget_run_id
			const budgeted = nearestBudget !== undefined
			const childBudget = budgeted ? { parent_budget_run_id: nearestBudget } : {}
			const usage = usageOfRun(params, runStub, budgeted, existingPos, drive.patchPosition)
			const { judgment } = usage

			if (Option.isNone(decodedGraph)) {
				const message =
					"This version of Checkfu cannot read the steps of this workflow, so the run stopped. A newer version may have saved the workflow."
				yield* settleGraphOutcome({
					params,
					runStub,
					graph: { start: "", nodes: {} },
					outcome: {
						kind: "failed",
						error_type: "graph_unusable",
						message,
						unrecoverable: false,
						steps: [],
					},
					budgeted,
					drive,
				})
				return
			}

			const baseGraph: AutomationGraph = decodedGraph.value
			const effectiveStart =
				params.branchStart ??
				params.trigger.start_node ??
				params.trigger.recovery?.node ??
				baseGraph.start
			const graph: AutomationGraph = { ...baseGraph, start: effectiveStart }

			const triggerCtx = () => storedTriggerContext(params.trigger)

			const judge = (
				node: string,
				request: {
					readonly question: AutomationQuestion
					readonly model?: string
					readonly provider_credential_id?: string
				},
				state: string,
				visit: number,
			) => {
				if (judgment === undefined) {
					return Effect.fail({
						error_type: JUDGMENT_UNAVAILABLE,
						message: "This deployment has no decision model.",
						unrecoverable: true,
					})
				}
				return withRuntime(
					judgment.ask(`${nodeVisitKey(node, visit)}/decision`, {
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

			const recording = yield* recordStepsOf({
				params,
				runStub,
				graph,
				existingPos,
				resumedFrom,
				drive,
			})

			const outcome = yield* walkGraph(
				graph,
				triggerCtx,
				judge,
				{
					...recording,
					...agentStepsOf({ params, runStub, drive, judgment, budgeted }),
					...actionStepsOf({ params, runStub, autoStub, graph, existingPos, drive, usage }),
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
				params.isInlineBranch && hydratedInheritedSteps !== undefined
					? { inputs: hydratedInheritedSteps }
					: undefined,
			)

			if (progress.parkedForWait && outcome.kind === "waiting") {
				return
			}

			yield* settleGraphOutcome({ params, runStub, graph, outcome, budgeted, drive })
		}).pipe(
			Effect.catchTag("StepOutputMissing", ({ node, erased }) =>
				Effect.gen(function* () {
					if (erased) {
						const error = outputErased(node)
						yield* settleRunOutcome(
							params,
							"failed",
							"failed",
							{ public_status: "failed", error },
							error.message,
						)
						return
					}
					// left as a cut drive leaves it: the recovery alarm drives it again, a bounded number of times
					const runStub = automations.forRun(params.runId)
					const position = parseRunPosition((yield* runStub.getDetails()).position_json)
					yield* runStub.patchDetails({
						position_json: JSON.stringify({
							...position,
							unread_output: node,
						} satisfies StoredRunPosition),
					})
				}),
			),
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
					const last = yield* automations
						.forRun(params.runId)
						.getDetails()
						.pipe(
							Effect.map(({ progress_json }) => parseRunProgress(progress_json).steps.at(-1)),
							Effect.catchDefect(() => Effect.undefined),
						)
					yield* Effect.logError(
						"AutomationRunExecutor defect",
						params.runId,
						`after step ${last?.node ?? "none"}`,
						defect,
					)
					yield* settleRunOutcome(
						params,
						"failed",
						"failed",
						{
							public_status: "failed",
							error: { type: "workflow_internal_error", message: INTERNAL_ERROR_MESSAGE },
						},
						INTERNAL_ERROR_MESSAGE,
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

	const parkingStepsOf = makeParkingSteps({
		automations,
		nextUuid,
		tellWait,
		startChildRun,
		startInlineBranch: (branch) => Effect.asVoid(driveInBackground(branch)),
		resumeAfterWait: (input) => resumeAfterWait(input),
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
				payload_json: "{}",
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
			const { position_json } = yield* automations.forRun(runId).getDetails()
			const { unread_output } = parseRunPosition(position_json)
			const error =
				unread_output === undefined
					? { type: "recovery_exhausted", message: INTERRUPTED_MESSAGE }
					: outputUnread(unread_output)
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
				{ public_status: "failed", error },
				error.message,
			)
		})

	// One piece of a run, driven inside its run object's alarm: the run goes on until it ends, parks
	// on a wait, or parks on an agent's turn, which rings the alarm again.
	const drivePiece: AutomationRunExecutorService["drivePiece"] = ({ runId, meta, recovering }) =>
		Effect.flatMap(continueRun(runId, { fresh: true, recovering, meta }), (resume) =>
			resume === undefined
				? finishCancel(runId)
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

	// A cancel that was cut before the run ended, or that a session's object could not take yet, is
	// finished by the run's next ring.
	const finishCancel = Effect.fnUntraced(function* (runId: string) {
		if ((yield* automations.forRun(runId).getDetails()).cancel_requested) {
			yield* requestCancel(runId).pipe(
				Effect.asVoid,
				Effect.catchDefect((defect) =>
					isObjectUpdating(defect) ? Effect.void : Effect.die(defect),
				),
			)
		}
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
			const stops: Array<Effect.Effect<void>> = []
			if (pos.active_session !== undefined && pos.active_session !== null) {
				const { session_id, turn, message_id } = pos.active_session
				stops.push(
					sessionRunner.stopMessage({
						session_id: SessionId.make(session_id),
						workspace_id: WorkspaceId.make(meta.tenantId),
						turn,
						...(message_id === undefined ? {} : { message_id }),
					}),
				)
			}
			if (pos.active_batch !== undefined && pos.active_batch !== null) {
				const items = yield* runStub.listBatchItems({
					node: pos.active_batch.node,
					visit: pos.active_batch.visit,
					status: "running",
					limit: MAX_AUTOMATION_BATCH_CONCURRENCY,
				})
				for (const { state } of items) {
					if (state.type === "running") {
						stops.push(
							sessionRunner.stopMessage({
								session_id: SessionId.make(state.sessionId),
								workspace_id: WorkspaceId.make(meta.tenantId),
								turn: state.turn,
							}),
						)
					}
				}
			}
			const stopped = Exit.asVoidAll(yield* Effect.forEach(stops, Effect.exit))
			if (Exit.isFailure(stopped)) {
				// The run stays open, so that its next ring or another cancel can stop what still works.
				yield* runStub.armDrive(CANCEL_RETRY_MS)
				return yield* Effect.failCause(stopped.cause)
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

	const settleGraphOutcome = makeGraphOutcome({
		automations,
		openAgentSession,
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
		announceWait,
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
