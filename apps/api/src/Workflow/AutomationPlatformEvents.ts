import {
	AutomationId,
	decodePlatformAutomationConfig,
	nextPlatformAutomationOrigin,
	triggerDedupeKey,
} from "@checkfu/domain/Automation"
import type { AutomationDelivery } from "@checkfu/domain/Automation"
import { AutomationPlatformTrigger } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type { SessionClient } from "../Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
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

	const pageSize = 8
	const dispatchPlatformPage: AutomationRunExecutorService["dispatchPlatformPage"] = (page) =>
		Effect.gen(function* () {
			const { event } = page
			if (!isPlatformEvent(event.eventType)) {
				return []
			}
			let producer: { readonly automation_id: AutomationId; readonly run_id: string } | undefined
			const sessionId =
				event.originSessionId ?? (event.resourceType === "session" ? event.resourceId : undefined)
			if (sessionId !== undefined) {
				const snapshot = yield* sessions
					.forSession(sessionId)
					.getSnapshot()
					.pipe(Effect.catchDefect(unavailableSource))
				// A missing Session has no recoverable context. Its default details would look producerless.
				if (!snapshot || snapshot.meta.tenantId !== event.workspaceId) {
					return []
				}
				const context = Option.liftThrowable(decodeSessionExtendedContext)(
					snapshot.details.system_context_json,
				)
				if (Option.isNone(context)) {
					return []
				}
				const run = context.value.automation_run
				if (run) {
					producer = { automation_id: AutomationId.make(run.automation_id), run_id: run.run_id }
				}
			} else if (event.resourceType === "automation_run") {
				if (event.automationId === undefined) {
					return []
				}
				producer = {
					automation_id: AutomationId.make(event.automationId),
					run_id: event.resourceId,
				}
			}

			let sourceTrigger: StoredRunTrigger | null = null
			if (producer !== undefined) {
				const sourceMeta = yield* automations
					.forRun(producer.run_id)
					.getRun()
					.pipe(Effect.catchDefect(unavailableSource))
				if (
					!sourceMeta ||
					sourceMeta.automationId !== producer.automation_id ||
					sourceMeta.tenantId !== event.workspaceId
				) {
					return []
				}
				sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
				if (
					!sourceTrigger ||
					(sourceTrigger.trigger_type === "platform" && !sourceTrigger.platform_origin)
				) {
					return []
				}
			}

			const body = {
				id: event.eventId,
				type: event.eventType,
				occurred_at: DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt)),
				resource: { id: event.resourceId, type: event.resourceType },
				...(producer === undefined ? {} : { automation_id: producer.automation_id }),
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
						producer?.automation_id,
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
			Effect.catchDefect((defect) => Effect.logError("dispatchPlatformEvent defect", defect)),
		)

	return { dispatchPlatformPage, sendPlatformEvent, dispatchPlatformEvent }
}
