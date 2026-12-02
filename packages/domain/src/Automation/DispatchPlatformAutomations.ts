import { AutomationPlatformTrigger } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { ListingStore } from "../Listing/ListingStore.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { SessionId } from "../Session/Session.id.ts"
import { SessionView } from "../Session/SessionView.view.ts"
import type { WebhookEventPublication } from "../Webhook/WebhookEvents.external.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId, automationRunId } from "./Automation.id.ts"
import { AUTOMATION_CAPACITY, capacityOf } from "./AutomationCapacity.id.ts"
import { MAX_LIVE_AUTOMATIONS } from "./AutomationCapacity.aggregate.ts"
import { AutomationView } from "./AutomationView.view.ts"
import {
	decodePlatformAutomationConfig,
	nextPlatformAutomationOrigin,
	triggerDedupeKey,
} from "./PlatformAutomationTrigger.ts"
import { FirePlatformAutomation } from "./RunAutomation.command.ts"
import type { AutomationRevisionConflict } from "./UpdateAutomation.command.ts"

const isPlatformEvent = Schema.is(AutomationPlatformTrigger.fields.event)

export const makePlatformAutomationDispatch = (listing: ListingStore["Service"]) =>
	Effect.gen(function* () {
		const automations = yield* Automation
		const views = yield* AutomationView
		const sessions = yield* SessionView

		const identifyProducer = Effect.fn(function* (
			event: WebhookEventPublication,
			originSessionId?: string,
		) {
			const sessionId =
				originSessionId ?? (event.resource_type === "session" ? event.resource_id : undefined)
			if (sessionId !== undefined) {
				const session = Option.getOrNull(
					yield* sessions.get(Session.ref(SessionId.make(sessionId))),
				)
				return session?.automation_run
			}
			if (event.resource_type === "automation_run" && event.automation_id !== undefined) {
				return { automation_id: event.automation_id, run_id: event.resource_id }
			}
			return undefined
		})

		return Effect.fn(function* (event: WebhookEventPublication, originSessionId?: string) {
			if (!isPlatformEvent(event.event_type)) {
				return
			}
			const producer = yield* identifyProducer(event, originSessionId)
			const source = producer === undefined ? undefined : AutomationId.make(producer.automation_id)
			const prefix = source === undefined ? undefined : automationRunId(source, 0).slice(0, -1)
			const position =
				prefix !== undefined && producer?.run_id.startsWith(prefix)
					? Number(producer.run_id.slice(prefix.length))
					: undefined
			const prior =
				source === undefined ||
				position === undefined ||
				!Number.isSafeInteger(position) ||
				position < 1
					? undefined
					: (yield* views.list(Automation.ref(source), {
							where: { _tag: "automation.fired", run: position },
							take: 1,
						})).entries[0]?.event
			const firing = prior?._tag === "automation.fired" ? prior : undefined
			const body = {
				id: event.event_id,
				type: event.event_type,
				occurred_at: DateTime.formatIso(DateTime.makeUnsafe(event.occurred_at)),
				resource: { id: event.resource_id, type: event.resource_type },
				...(producer === undefined ? {} : { automation_id: producer.automation_id }),
			}
			const delivery = { source: "platform", event: event.event_type, body: JSON.stringify(body) }
			let after: string | undefined
			let revisionConflict: AutomationRevisionConflict | undefined
			do {
				const page = yield* listing.page(
					{
						kind: "automation",
						include_archived: false,
						agent_id: null,
						order: "asc",
						created_through: event.occurred_at,
					},
					{ after, take: MAX_LIVE_AUTOMATIONS },
				)
				const conflicts = yield* Effect.forEach(
					page.entries,
					Effect.fn(function* ({ id: raw }) {
						const id = AutomationId.make(raw)
						const next = nextPlatformAutomationOrigin(
							id,
							source,
							firing?.platform_origin,
							firing?.parent?.ancestors,
						)
						if (next === null) {
							return
						}
						const target = Option.getOrNull(yield* views.get(Automation.ref(id)))
						if (target?.status !== "active") {
							return
						}
						const trigger = decodePlatformAutomationConfig(target.platform_triggers).find(
							(candidate) => candidate.event === event.event_type,
						)
						if (
							trigger === undefined ||
							capacityOf(yield* automations.get(id)) !== AUTOMATION_CAPACITY
						) {
							return
						}
						const key = triggerDedupeKey(trigger.dedupe, body)
						const receipt =
							key === undefined
								? [event.event_type, "delivery", event.event_id]
								: [event.event_type, "dedupe", key]
						return yield* automations
							.send(
								new FirePlatformAutomation({
									automation_id: id,
									expected_revision: target.revision,
									delivery,
									platform_origin: next,
								}),
								{ commandId: `platform-event/${JSON.stringify(receipt)}` },
							)
							.pipe(
								Effect.as(undefined),
								Effect.catchTags({
									AutomationPlatformTriggerInactive: () => Effect.undefined,
									AutomationFiringLimitReached: () => Effect.undefined,
									AutomationRevisionConflict: (error) => Effect.succeed(error),
								}),
							)
					}),
					{ concurrency: 4 },
				)
				revisionConflict ??= conflicts.find((conflict) => conflict !== undefined)
				after = page.cursor ?? undefined
			} while (after !== undefined)
			// A retry rechecks the edited subscriber. Already delivered runs keep their command IDs.
			if (revisionConflict !== undefined) {
				return yield* revisionConflict
			}
		})
	})
