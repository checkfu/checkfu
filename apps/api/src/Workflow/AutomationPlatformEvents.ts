import {
	AutomationId,
	WORKFLOW_MESSAGE_PREFIX,
	decodePlatformAutomationConfig,
	nextPlatformAutomationOrigin,
	runOfWorkflowMessage,
	triggerDedupeKey,
} from "@checkfu/domain/Automation"
import type { AutomationDelivery } from "@checkfu/domain/Automation"
import { decodeSavedOutputs } from "@checkfu/domain/Outputs"
import { AutomationPlatformTrigger, MAX_AUTOMATION_EACH_ITEMS } from "@checkfu/sdk/Schemas"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import { RepeatsPlatformEvent } from "../ResourceEvents.ts"
import type { SessionClient } from "../Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import { SUBAGENT_PARENT_KEY, parentTurnOfSubagentMessage } from "../Session/SubagentIds.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { AutomationClientService } from "./AutomationClient.ts"
import type {
	AutomationRunExecutorService,
	PlatformEventInput,
} from "./AutomationRunExecutorService.ts"
import { parseRunTrigger } from "./AutomationRunRecords.ts"
import type { StoredRunTrigger } from "./AutomationRunRecords.ts"
import type { PlatformPage } from "./PlatformDispatch.ts"

const sourceUnavailable = new Error("Platform source unavailable")
const unavailableSource = () => Effect.die(sourceUnavailable)

// An `each` step takes this many items.
const MAX_LISTED_FILES = MAX_AUTOMATION_EACH_ITEMS
// Paths can be long, and a delivery holds 64 KiB.
const MAX_LISTED_FILES_BYTES = 32 * 1024
const utf8 = new TextEncoder()

/** The files a turn saved, as the run it starts reads them: as many as fit, and how many there are. */
export const savedFilesOfTurn = (turn: number, savedJson: string) => {
	const saved = decodeSavedOutputs(savedJson).filter((file) => file.turn === turn)
	const files: Array<{ readonly id: string; readonly path: string }> = []
	let bytes = 0
	for (const { file_id: id, path } of saved.slice(0, MAX_LISTED_FILES)) {
		bytes += utf8.encode(JSON.stringify({ id, path })).byteLength
		if (bytes > MAX_LISTED_FILES_BYTES) {
			break
		}
		files.push({ id, path })
	}
	return {
		turn,
		files,
		file_count: saved.length,
		files_truncated: files.length < saved.length,
	}
}

/** Starts a run of every Automation in the workspace that a platform event triggers, page by page. */
export const makePlatformEventDispatch = ({
	automations,
	remoteAutomations,
	tenants,
	sessions,
	scope,
	nextUuid,
	startRun,
}: {
	readonly automations: AutomationClientService
	readonly remoteAutomations: Pick<AutomationClientService, "dispatchPlatform">
	readonly tenants: TenantClientService
	readonly sessions: SessionClient["Service"]
	readonly scope: Scope.Scope
	readonly nextUuid: () => Effect.Effect<string>
	readonly startRun: AutomationRunExecutorService["startRun"]
}) => {
	const isPlatformEvent = Schema.is(AutomationPlatformTrigger.fields.event)

	/**
	 * The run that a Session worked for in a turn, null when none, and undefined when it cannot be told.
	 * A step's message makes the turn its run's, in a Session of anyone. A subagent works for its parent.
	 */
	const runOfSession = (
		workspaceId: string,
		sessionId: string,
		turn: number | undefined,
	): Effect.Effect<string | null | undefined> =>
		Effect.gen(function* () {
			const session = sessions.forSession(sessionId)
			const snapshot = yield* session.getSnapshot().pipe(Effect.catchDefect(unavailableSource))
			// A missing Session has no recoverable context. Its default details would look producerless.
			if (!snapshot || snapshot.meta.tenantId !== workspaceId) {
				return undefined
			}
			const { details, meta } = snapshot
			const context = Option.liftThrowable(decodeSessionExtendedContext)(
				details.system_context_json,
			)
			if (Option.isNone(context)) {
				return undefined
			}
			const sent =
				turn === undefined
					? []
					: (yield* session
							.readTurnEvents(turn, [])
							.pipe(Effect.catchDefect(unavailableSource))).map(({ eventId }) => eventId)
			const step = sent.findLast((eventId) => eventId.startsWith(WORKFLOW_MESSAGE_PREFIX))
			// An id this code cannot read starts nothing: counted as nobody's, it could loop.
			if (step !== undefined) {
				return runOfWorkflowMessage(step)
			}
			const opener = context.value.automation_run
			if (opener !== undefined) {
				return opener.run_id
			}
			const parent = resourceMetadataFields(details.metadata_json).metadata[SUBAGENT_PARENT_KEY]
			if (parent === undefined || parent !== meta.parentSessionId) {
				return null
			}
			const parentTurn =
				sent.map(parentTurnOfSubagentMessage).findLast((found) => found !== undefined) ??
				(yield* sessions
					.forSession(parent)
					.listSubagentSessions()
					.pipe(Effect.catchDefect(unavailableSource))).find(
					(child) => child.sessionId === sessionId,
				)?.turn
			return parentTurn === undefined
				? undefined
				: yield* runOfSession(workspaceId, parent, parentTurn)
		})

	const pageSize = 8
	const dispatchPlatformPage: AutomationRunExecutorService["dispatchPlatformPage"] = (page) =>
		Effect.gen(function* () {
			const { event } = page
			if (!isPlatformEvent(event.eventType)) {
				return []
			}
			const sessionId =
				event.originSessionId ?? (event.resourceType === "session" ? event.resourceId : undefined)
			const runId =
				sessionId === undefined
					? (event.originRunId ??
						(event.resourceType === "automation_run" ? event.resourceId : null))
					: yield* runOfSession(event.workspaceId, sessionId, event.originTurn)
			if (runId === undefined) {
				return []
			}

			let producer: AutomationId | undefined
			let sourceTrigger: StoredRunTrigger | null = null
			if (runId !== null) {
				const sourceMeta = yield* automations
					.forRun(runId)
					.getRun()
					.pipe(Effect.catchDefect(unavailableSource))
				if (
					!sourceMeta ||
					(sessionId === undefined && sourceMeta.automationId !== event.automationId) ||
					sourceMeta.tenantId !== event.workspaceId
				) {
					return []
				}
				producer = AutomationId.make(sourceMeta.automationId)
				sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
				if (
					!sourceTrigger ||
					(sourceTrigger.trigger_type === "platform" && !sourceTrigger.platform_origin)
				) {
					return []
				}
			}

			const outputs =
				event.eventType === "session.outputs_recorded" && event.originTurn !== undefined
					? savedFilesOfTurn(
							event.originTurn,
							(yield* sessions
								.forSession(event.resourceId)
								.getSessionOutputs(event.originTurn)
								.pipe(Effect.catchDefect(unavailableSource)))?.saved_json ?? "[]",
						)
					: undefined
			if (outputs?.file_count === 0) {
				return []
			}
			const body = {
				id: event.eventId,
				type: event.eventType,
				occurred_at: DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt)),
				resource: { id: event.resourceId, type: event.resourceType },
				...(producer === undefined ? {} : { automation_id: producer }),
				...(event.originSessionId === undefined || event.originTurn === undefined
					? {}
					: { session_id: event.originSessionId, turn: event.originTurn }),
				...outputs,
			}
			const delivery: AutomationDelivery = {
				source: "platform",
				event: event.eventType,
				body: JSON.stringify(body),
			}

			const tenant = tenants.forTenant(event.workspaceId)
			const rows =
				page.retry === undefined
					? (page.first ??
						(yield* tenant.platformPage(event.workspaceId, event.eventType, page.after, pageSize)))
					: [{ id: page.retry, epoch: null }]
			const work: Array<PlatformPage> = []
			for (const row of rows) {
				const retry = yield* Effect.gen(function* () {
					const targetId = AutomationId.make(row.id)
					const autoStub = automations.forAutomation(targetId)
					const config = yield* autoStub.getConfig()
					if (
						config === null ||
						config.status === "archived" ||
						config.tenantId !== event.workspaceId
					) {
						return false
					}
					const details = yield* autoStub.getDetails()
					const triggers = decodePlatformAutomationConfig(details.platform_config_json ?? undefined)
					if (row.epoch !== null && !details.platformEditing) {
						yield* tenant.indexPlatform({
							id: row.id,
							workspace: event.workspaceId,
							epoch: row.epoch,
							events: triggers.map((trigger) => trigger.event),
						})
					}
					const matched = triggers.find((candidate) => candidate.event === event.eventType)
					if (matched === undefined || config.status !== "active") {
						return false
					}
					const nextOrigin = nextPlatformAutomationOrigin(
						targetId,
						producer,
						sourceTrigger?.platform_origin,
						sourceTrigger?.ancestors?.map((a) => AutomationId.make(a)),
					)
					if (nextOrigin === null) {
						return false
					}
					const dedupe = triggerDedupeKey(matched.dedupe, body)
					const receiptKey =
						dedupe === undefined
							? `$internal:platform_event:${event.eventType}:delivery:${event.eventId}`
							: `$internal:platform_event:${event.eventType}:dedupe:${dedupe}`
					const already = yield* autoStub.getPollingCursor(receiptKey)
					if (already !== null && already !== page.attempt) {
						return false
					}
					const started = yield* startRun({
						slot_id: receiptKey,
						platformAttempt: page.attempt,
						expectedRevision: details.revision,
						automation_id: targetId,
						workspace_id: event.workspaceId,
						trigger_type: "platform",
						delivery,
						platform_origin: nextOrigin,
					})
					return started.status === "at_capacity" || started.status === "starting"
				}).pipe(Effect.catchDefect(() => Effect.succeed(true)))
				if (retry) {
					work.push({ event, attempt: page.attempt, after: page.after, retry: row.id })
				}
			}
			const last = rows.at(-1)
			if (last && rows.length === pageSize) {
				work.push({ event, attempt: page.attempt, after: last.id })
			}
			return work
		})

	const inlinePage = (page: PlatformPage): Effect.Effect<void> =>
		Effect.gen(function* () {
			const work = yield* dispatchPlatformPage(page).pipe(
				Effect.catchDefect((defect) =>
					defect === sourceUnavailable
						? Effect.as(
								Effect.forkIn(Effect.andThen(Effect.sleep(5000), inlinePage(page)), scope),
								[],
							)
						: Effect.die(defect),
				),
			)
			for (const next of work) {
				yield* Effect.forkIn(
					next.retry === undefined
						? inlinePage(next)
						: Effect.andThen(Effect.sleep(5000), inlinePage(next)),
					scope,
				)
			}
		})
	const sendPlatformEvent = (event: PlatformEventInput): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (!isPlatformEvent(event.eventType)) {
				return
			}
			const first = yield* tenants
				.forTenant(event.workspaceId)
				.platformPage(event.workspaceId, event.eventType, "", pageSize)
			if (first.length === 0) {
				return
			}
			const page = { event, attempt: yield* nextUuid(), after: "", first }
			yield* (remoteAutomations.dispatchPlatform ?? inlinePage)(page)
		})
	const dispatchPlatformEvent: AutomationRunExecutorService["dispatchPlatformEvent"] = (event) =>
		sendPlatformEvent(event).pipe(
			Effect.catchDefect((defect) =>
				Effect.flatMap(RepeatsPlatformEvent, (repeats) =>
					repeats ? Effect.die(defect) : Effect.logError("dispatchPlatformEvent defect", defect),
				),
			),
		)

	return { dispatchPlatformPage, sendPlatformEvent, dispatchPlatformEvent }
}
