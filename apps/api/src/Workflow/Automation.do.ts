import {
	REVISION_JOB,
	createAutomation,
	publishRevision,
	releaseUnsavedClaim,
	repairRevision,
	PlatformDriver,
	PlatformPage,
	patchAutomationDetails,
} from "./PlatformDispatch.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { SCHEDULE_EXHAUSTED } from "@checkfu/domain/Automation"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { BackgroundWaitUntil } from "../CloudflareWaitUntil.ts"
import { makeAlarmJobs } from "../Sqlite/AlarmJobs.ts"
import { makeObjectAlarms } from "../Sqlite/ObjectAlarms.ts"
import type { AlarmJobRecord } from "../Sqlite/AlarmJobs.ts"
import { wrapDurableObjectSql } from "../Sqlite/SqlStorage.ts"
import { instrumentDurableObjectSql, readTurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { reconcileArchive } from "./AutomationArchive.ts"
import type { ReplaceStateInput, ReplacedState } from "./AutomationRuntimeStore.ts"
import type { RunAnswers } from "./DecisionAnswers.ts"
import { previousReleaseCalls } from "./PreviousRelease.ts"
import {
	ARCHIVE_JOB,
	POLL_JOB,
	SCHEDULE_JOB,
	makeAutomationStore,
	pollJob,
	scheduleJob,
} from "./AutomationStore.ts"
import type {
	AdmitRunResult,
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationDraftRecord,
	AdmissionEnd,
	AutomationStore,
	AutomationVersionRecord,
	McpEventFiringRecord,
} from "./AutomationStore.ts"
import type { PollRearm, PollTickInput } from "./AutomationPolling.ts"
import type { ScheduleRearm, ScheduleTickInput } from "./AutomationScheduleFiring.ts"
import { withObjectLogs } from "../ObjectLogs.ts"

/** Payload of the schedule alarm job: the slot it fires, which a retried job's due time no longer shows. */
const ScheduleTickPayload = Schema.Struct({ scheduledAt: Schema.Finite })

const decodeScheduleTickPayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(ScheduleTickPayload),
)

const MCP_EVENT_RECOVERY_JOB_KIND = "automation_mcp_event_recovery"
const mcpEventRecoveryJobId = (subscriptionId: string) => `mcp-event:${subscriptionId}`

/** Payload of an MCP event subscription recovery alarm job. */
const McpEventRecoveryPayload = Schema.Struct({
	workspaceId: Schema.String,
	subscriptionId: Schema.String,
})

const decodeMcpEventRecoveryPayload = Schema.decodeUnknownOption(
	Schema.fromJsonString(McpEventRecoveryPayload),
)

/** Starts the run an `AutomationDO` schedule alarm came due for and says where the alarm goes next. */
export interface AutomationScheduleDriverService {
	readonly fire: (input: ScheduleTickInput) => Effect.Effect<ScheduleRearm>
}

/** Gives `AutomationDO` a way to start scheduled runs. */
export class AutomationScheduleDriver extends Context.Service<
	AutomationScheduleDriver,
	AutomationScheduleDriverService
>()("@checkfu/api/Workflow/AutomationScheduleDriver") {}

/** Resumes an MCP event subscription's lease work when its `AutomationDO` recovery alarm comes due. */
export interface McpEventRecoveryDriverService {
	readonly recover: (workspaceId: string, subscriptionId: string) => Effect.Effect<void>
}

/** Gives `AutomationDO` a way to resume MCP event subscriptions. */
export class McpEventRecoveryDriver extends Context.Service<
	McpEventRecoveryDriver,
	McpEventRecoveryDriverService
>()("@checkfu/api/Workflow/McpEventRecoveryDriver") {}
/** Polls the source an `AutomationDO` poll alarm came due for and says when to poll again. */
export interface AutomationPollDriverService {
	readonly poll: (input: PollTickInput) => Effect.Effect<PollRearm>
}

/** Gives `AutomationDO` a way to poll. */
export class AutomationPollDriver extends Context.Service<
	AutomationPollDriver,
	AutomationPollDriverService
>()("@checkfu/api/Workflow/AutomationPollDriver") {}

const decodePlatformPage = Schema.decodeUnknownSync(Schema.fromJsonString(PlatformPage))
const platformJob = (payload: PlatformPage, dueAt: number) => ({
	jobId:
		"platform:" +
		payload.attempt +
		":" +
		(payload.retry === undefined ? "scan:" + payload.after : "retry:" + payload.retry),
	kind: "platform",
	payload,
	dueAt,
	policy: "retry" as const,
})
export type AutomationObjectShape = {
	readonly dispatchPlatform: (page: PlatformPage) => Effect.Effect<void>
	/** `dispatchPlatform` for an event that names the turn or run that made it. */
	readonly dispatchProduced: (page: PlatformPage) => Effect.Effect<void>
	readonly upsertConfig: (input: {
		readonly automationId: string
		readonly tenantId: string
		readonly name: string
		readonly status: AutomationConfigRecord["status"]
		readonly graphJson: string
		readonly maxConcurrency?: number
		readonly scheduleCron?: string | null
	}) => Effect.Effect<AutomationConfigRecord>
	readonly changeDraft: (
		input: Parameters<AutomationStore["changeDraft"]>[0],
	) => Effect.Effect<boolean>
	readonly create: (
		input: Parameters<AutomationStore["create"]>[0],
	) => ReturnType<typeof createAutomation>
	readonly publishRevision: (
		input: Parameters<AutomationStore["publishRevision"]>[0],
	) => ReturnType<typeof publishRevision>
	readonly releaseUnsavedClaim: (
		input: Parameters<typeof releaseUnsavedClaim>[2],
	) => ReturnType<typeof releaseUnsavedClaim>
	readonly archive: (
		input: Parameters<AutomationStore["archive"]>[0],
	) => Effect.Effect<ReturnType<AutomationStore["archive"]>>
	readonly setPauseReason: (
		...args: Parameters<AutomationStore["setPauseReason"]>
	) => Effect.Effect<ReturnType<AutomationStore["setPauseReason"]>>
	readonly getConfig: () => Effect.Effect<AutomationConfigRecord | null>
	readonly getRecord: (
		cursorKeys: ReadonlyArray<string>,
	) => Effect.Effect<ReturnType<AutomationStore["getRecord"]>>
	readonly armMcpEventRecovery: (input: {
		readonly workspaceId: string
		readonly subscriptionId: string
		readonly dueAtMs: number
	}) => Effect.Effect<void>
	readonly getPollingCursor: (cursorKey: string) => Effect.Effect<string | null>
	readonly setPollingCursor: (
		cursorKey: string,
		cursorValue: string,
		expectedRevision?: number,
	) => Effect.Effect<void>
	readonly admitRun: (input: {
		readonly runId?: string
		readonly slotId?: string | null
		readonly platformAttempt?: string
		readonly allowPaused?: boolean
		readonly expectedRevision?: number
		readonly cutAdmittedAt?: number
	}) => Effect.Effect<AdmitRunResult>
	readonly forgetRunInput: (runId: string) => Effect.Effect<void>
	readonly runOfSlot: (slotId: string) => Effect.Effect<string | null>
	readonly releaseRun: (runId: string, status: AdmissionEnd) => Effect.Effect<boolean>
	readonly countRun: (
		runId: string,
		settlement: Parameters<AutomationStore["countRun"]>[1],
	) => Effect.Effect<void>
	readonly pauseAfterRun: (runId: string, reason: string) => Effect.Effect<boolean>
	readonly recordRunEnd: (
		...input: Parameters<AutomationStore["recordRunEnd"]>
	) => Effect.Effect<void>
	readonly getDetails: () => Effect.Effect<ReturnType<AutomationStore["getDetails"]>>
	readonly patchDetails: (
		patch: Partial<AutomationDetailsRecord>,
	) => Effect.Effect<AutomationDetailsRecord>
	readonly recordVersion: (
		input: Omit<AutomationVersionRecord, "created_at">,
	) => Effect.Effect<AutomationVersionRecord>
	readonly getVersion: (version: number) => Effect.Effect<AutomationVersionRecord | null>
	readonly listVersions: (limit?: number) => Effect.Effect<ReadonlyArray<AutomationVersionRecord>>
	readonly getDraft: () => Effect.Effect<AutomationDraftRecord | null>
	readonly getStateValues: () => Effect.Effect<Readonly<Record<string, string>>>
	readonly setStateValue: (key: string, valueJson: string) => Effect.Effect<void>
	readonly resetStateValues: () => Effect.Effect<void>
	readonly replaceState: (input: ReplaceStateInput) => Effect.Effect<ReplacedState>
	readonly getSamplePin: () => Effect.Effect<string | null>
	readonly setSamplePin: (sampleJson: string | null) => Effect.Effect<void>
	readonly getDecisionFeedback: (decisionKey: string) => Effect.Effect<string | null>
	readonly setDecisionFeedback: (decisionKey: string, labelsJson: string) => Effect.Effect<void>
	readonly recordDecisionAnswers: (
		decisionKey: string,
		question: string,
		answers: RunAnswers,
	) => Effect.Effect<void>
	readonly eraseDecisionFeedback: () => Effect.Effect<void>
	readonly getSessionCursor: (cursorKey: string) => Effect.Effect<string | null>
	readonly commitSessionCursor: (
		key: string,
		expected: string | null,
		next: string,
	) => Effect.Effect<void>
	readonly setSessionCursor: (cursorKey: string, cursorJson: string) => Effect.Effect<void>
	readonly recordMcpEventFiring: (input: {
		readonly firing_id: string
		readonly subscription_id: string
		readonly event_id: string
		readonly run_id: string | null
		readonly payload_json: string
		readonly status: string
	}) => Effect.Effect<McpEventFiringRecord>
	readonly getMcpEventFiring: (firingId: string) => Effect.Effect<McpEventFiringRecord | null>
	readonly redactMcpEventFiring: (firingId: string) => Effect.Effect<boolean>
	readonly eraseMcpEventFiring: (firingId: string) => Effect.Effect<boolean>
	readonly listMcpEventFirings: (
		subscriptionId?: string,
		limit?: number,
	) => Effect.Effect<ReadonlyArray<McpEventFiringRecord>>
	readonly erase: () => Effect.Effect<void>
}

export class AutomationDO extends Cloudflare.DurableObject<AutomationDO, AutomationObjectShape>()(
	"AutomationDO",
) {}

const automationObjectInit = Effect.gen(function* () {
	const state = yield* Cloudflare.DurableObjectState
	const driver = yield* AutomationScheduleDriver
	const mcpEvents = yield* McpEventRecoveryDriver
	const poller = yield* AutomationPollDriver
	const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
	const telemetry = yield* readTurnTelemetryReporter
	const platform = yield* PlatformDriver
	const alarmPlatform = yield* makeObjectAlarms("AutomationDO")
	return { state, driver, mcpEvents, poller, telemetry, tenants, platform, alarmPlatform }
})

// An Automation whose schedule has no upcoming firing and nothing else to fire it pauses.
const exhaustSchedule = (current: AutomationStore) => {
	const config = current.getConfig()
	const details = current.getDetails()
	if (
		config === null ||
		config.status !== "active" ||
		details.polling_json !== null ||
		details.platform_config_json !== null
	) {
		return
	}
	current.setPauseReason(SCHEDULE_EXHAUSTED)
}

export const AutomationDOLive = AutomationDO.make(
	Effect.map(automationObjectInit, (services) => {
		const { state, driver, mcpEvents, poller, telemetry, tenants, platform, alarmPlatform } =
			services
		const { storage } = state.raw
		const sql = wrapDurableObjectSql(
			instrumentDurableObjectSql("AutomationDO", storage, telemetry, (p) => state.raw.waitUntil(p)),
		)
		let storeInstance: AutomationStore | undefined
		let alarmsInstance: ReturnType<typeof makeAlarmJobs> | undefined

		const store = () => (storeInstance ??= makeAutomationStore(sql))
		const alarms = () => (alarmsInstance ??= makeAlarmJobs(sql, alarmPlatform))

		const fireSchedule = async (
			job: AlarmJobRecord,
			run: (effect: Effect.Effect<ScheduleRearm>) => Promise<ScheduleRearm>,
		): Promise<void> => {
			const current = store()
			const config = current.getConfig()
			if (config === null) {
				return
			}
			const scheduledAt = Option.match(decodeScheduleTickPayload(job.payloadJson), {
				onNone: () => job.dueAt,
				onSome: (payload) => payload.scheduledAt,
			})
			const { schedule_json: scheduleJson, revision } = current.getDetails()
			const rearm = await run(
				driver
					.fire({
						automationId: config.automationId,
						workspaceId: config.tenantId,
						status: config.status,
						scheduleJson,
						revision,
						scheduledAt,
					})
					.pipe(
						Effect.provideService(BackgroundWaitUntil, (promise) => state.raw.waitUntil(promise)),
					),
			)
			// A pause, archive or schedule change while the run started has settled the alarm itself.
			const latest = alarms()
				.list()
				.find((other) => other.jobId === job.jobId)
			if (
				current.getConfig()?.status !== "active" ||
				current.getDetails().schedule_json !== scheduleJson ||
				(latest !== undefined &&
					(latest.dueAt !== job.dueAt || latest.payloadJson !== job.payloadJson))
			) {
				return
			}
			if (rearm.type === "retry") {
				throw new Error("The scheduled run did not start.")
			}
			const retrying = rearm.type === "arm" && rearm.dueAt !== rearm.scheduledAt
			current.patchDetails({ schedule_retry_at: retrying ? rearm.dueAt : null })
			if (rearm.type === "arm") {
				await alarms().schedule(scheduleJob(rearm.dueAt, rearm.scheduledAt))
			}
			if (rearm.type === "exhausted") {
				exhaustSchedule(current)
			}
		}

		const recoverMcpEvent = async (
			job: AlarmJobRecord,
			run: (effect: Effect.Effect<void>) => Promise<void>,
		): Promise<void> => {
			const payload = Option.getOrUndefined(decodeMcpEventRecoveryPayload(job.payloadJson))
			if (payload === undefined) {
				return
			}
			await run(
				mcpEvents
					.recover(payload.workspaceId, payload.subscriptionId)
					.pipe(
						Effect.provideService(BackgroundWaitUntil, (promise) => state.raw.waitUntil(promise)),
					),
			)
		}

		const firePoll = async (
			job: AlarmJobRecord,
			run: (effect: Effect.Effect<PollRearm>) => Promise<PollRearm>,
		): Promise<void> => {
			const current = store()
			const config = current.getConfig()
			if (config === null) {
				return
			}
			const { polling_json: pollingJson, revision } = current.getDetails()
			const rearm = await run(
				poller
					.poll({
						automationId: config.automationId,
						workspaceId: config.tenantId,
						status: config.status,
						pollingJson,
						revision,
						scheduledAt: job.dueAt,
					})
					.pipe(
						Effect.provideService(BackgroundWaitUntil, (promise) => state.raw.waitUntil(promise)),
					),
			)
			// A pause, archive or polling change while the poll ran has settled the alarm itself.
			const latest = alarms()
				.list()
				.find((other) => other.jobId === job.jobId)
			if (
				rearm.type === "stop" ||
				current.getConfig()?.status !== "active" ||
				current.getDetails().polling_json !== pollingJson ||
				(latest !== undefined && latest.dueAt !== job.dueAt)
			) {
				return
			}
			await alarms().schedule(pollJob(rearm.dueAt))
		}

		const reconcile = () =>
			tenants === undefined
				? Effect.die(new Error("Missing TenantClient"))
				: reconcileArchive(store(), tenants)
		const deliverPage = Effect.fnUntraced(function* (payload: PlatformPage) {
			const work = yield* platform(payload).pipe(
				Effect.provideService(BackgroundWaitUntil, (promise) => state.raw.waitUntil(promise)),
			)
			if (payload.retry !== undefined && work.length > 0) {
				return yield* Effect.die(new Error("Platform target pending"))
			}
			const now = yield* Clock.currentTimeMillis
			for (const page of work) {
				yield* Effect.promise(() =>
					alarms().schedule(platformJob(page, now + (page.retry === undefined ? 1000 : 5000))),
				)
			}
		})
		const dispatchPlatform = Effect.fnUntraced(function* (page: PlatformPage) {
			store()
			const pending = platformJob(page, (yield* Clock.currentTimeMillis) + 60_000)
			yield* Effect.promise(() => alarms().schedule(pending))
			yield* deliverPage(page)
			yield* Effect.promise(() => alarms().cancel(pending.jobId))
		})
		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			Effect.flatMap(
				Effect.all([Clock.currentTimeMillis, Effect.context<never>()]),
				([nowMs, context]) =>
					Effect.promise(async () => {
						store()
						await alarms().runDue(
							nowMs,
							{
								platform: (job) =>
									Effect.runPromiseWith(context)(deliverPage(decodePlatformPage(job.payloadJson))),
								[REVISION_JOB]: (job) =>
									Effect.runPromiseWith(context)(repairRevision(store(), tenants, job)),
								[ARCHIVE_JOB]: () => Effect.runPromiseWith(context)(reconcile()),
								[SCHEDULE_JOB]: (job) => fireSchedule(job, Effect.runPromiseWith(context)),
								[MCP_EVENT_RECOVERY_JOB_KIND]: (job) =>
									recoverMcpEvent(job, Effect.runPromiseWith(context)),
								[POLL_JOB]: (job) => firePoll(job, Effect.runPromiseWith(context)),
							},
							store().getConfig() === null ? { batchSize: 1 } : undefined,
						)
					}),
			)

		return Effect.succeed<AutomationObjectShape & Cloudflare.DurableObjectShape>({
			alarm,
			dispatchPlatform,
			dispatchProduced: dispatchPlatform,
			changeDraft: (input) => Effect.sync(() => store().changeDraft(input)),
			create: (input) => Effect.suspend(() => createAutomation(store(), tenants, input, alarms())),
			publishRevision: (input) =>
				Effect.suspend(() => publishRevision(store(), tenants, input, alarms())),
			releaseUnsavedClaim: (input) =>
				Effect.suspend(() => releaseUnsavedClaim(store(), tenants, input)),
			archive: (input) =>
				store().serializeRevision(
					Effect.gen(function* () {
						const result = store().archive(input)
						if (result.kind === "archived") {
							yield* Effect.promise(() => alarms().syncPlatformAlarm())
							yield* reconcile().pipe(
								Effect.andThen(() => Effect.promise(() => alarms().cancel(ARCHIVE_JOB))),
								Effect.catchCause((cause) =>
									Effect.logWarning("Archive projection pending", cause),
								),
							)
						}
						return result
					}),
				),
			upsertConfig: (input) => Effect.sync(() => store().upsertConfig(input)),
			setPauseReason: (...args) =>
				Effect.promise(async () => {
					const changed = store().setPauseReason(...args)
					await alarms().syncPlatformAlarm()
					return changed
				}),
			getConfig: () => Effect.sync(() => store().getConfig()),
			getRecord: (cursorKeys) => Effect.sync(() => store().getRecord(cursorKeys)),
			armMcpEventRecovery: (input) =>
				Effect.promise(async () => {
					store()
					await alarms().schedule({
						jobId: mcpEventRecoveryJobId(input.subscriptionId),
						kind: MCP_EVENT_RECOVERY_JOB_KIND,
						dueAt: input.dueAtMs,
						payload: { workspaceId: input.workspaceId, subscriptionId: input.subscriptionId },
						policy: "retry",
					})
				}),
			getPollingCursor: (cursorKey) => Effect.sync(() => store().getPollingCursor(cursorKey)),
			setPollingCursor: (...args) => Effect.sync(() => store().setPollingCursor(...args)),
			admitRun: (input) => Effect.sync(() => store().admitRun(input)),
			forgetRunInput: (runId) => Effect.promise(() => store().forgetRunInput(runId)),
			runOfSlot: (slotId) => Effect.sync(() => store().runOfSlot(slotId)),
			releaseRun: (runId, status) => Effect.sync(() => store().releaseRun(runId, status)),
			countRun: (runId, settlement) => Effect.sync(() => store().countRun(runId, settlement)),
			pauseAfterRun: (runId, reason) => Effect.sync(() => store().pauseAfterRun(runId, reason)),
			recordRunEnd: (runId, outcome) => Effect.sync(() => store().recordRunEnd(runId, outcome)),
			getDetails: () => Effect.sync(() => store().getDetails()),
			patchDetails: (patch) =>
				Effect.suspend(() => patchAutomationDetails(store(), tenants, patch)),
			recordVersion: (input) => Effect.sync(() => store().recordVersion(input)),
			getVersion: (version) => Effect.sync(() => store().getVersion(version)),
			listVersions: (limit) => Effect.sync(() => store().listVersions(limit)),
			getDraft: () => Effect.sync(() => store().getDraft()),
			getStateValues: () => Effect.sync(() => store().getStateValues()),
			setStateValue: (key, valueJson) => Effect.sync(() => store().setStateValue(key, valueJson)),
			resetStateValues: () => Effect.sync(() => store().resetStateValues()),
			replaceState: (input) => Effect.sync(() => store().replaceState(input)),
			getSamplePin: () => Effect.sync(() => store().getSamplePin()),
			setSamplePin: (sampleJson) => Effect.sync(() => store().setSamplePin(sampleJson)),
			getDecisionFeedback: (decisionKey) =>
				Effect.sync(() => store().getDecisionFeedback(decisionKey)),
			setDecisionFeedback: (decisionKey, labelsJson) =>
				Effect.sync(() => store().setDecisionFeedback(decisionKey, labelsJson)),
			recordDecisionAnswers: (decisionKey, question, answers) =>
				Effect.sync(() => store().recordDecisionAnswers(decisionKey, question, answers)),
			eraseDecisionFeedback: () => Effect.sync(() => store().eraseDecisionFeedback()),
			getSessionCursor: (cursorKey) => Effect.sync(() => store().getSessionCursor(cursorKey)),
			commitSessionCursor: (key, expected, next) =>
				Effect.sync(() => store().commitSessionCursor(key, expected, next)),
			setSessionCursor: (cursorKey, cursorJson) =>
				Effect.sync(() => store().setSessionCursor(cursorKey, cursorJson)),
			recordMcpEventFiring: (input) => Effect.sync(() => store().recordMcpEventFiring(input)),
			getMcpEventFiring: (firingId) => Effect.sync(() => store().getMcpEventFiring(firingId)),
			redactMcpEventFiring: (firingId) => Effect.sync(() => store().redactMcpEventFiring(firingId)),
			eraseMcpEventFiring: (firingId) => Effect.sync(() => store().eraseMcpEventFiring(firingId)),
			listMcpEventFirings: (subscriptionId, limit) =>
				Effect.sync(() => store().listMcpEventFirings(subscriptionId, limit)),
			erase: () =>
				Effect.promise(async () => {
					store().eraseAll()
					await storage.deleteAlarm()
				}),
			...previousReleaseCalls(() => {
				store()
				return alarms()
			}),
		}).pipe(withObjectLogs(() => ({ automation_id: state.raw.id.name })))
	}),
)
