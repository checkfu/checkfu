import type { ConsistencyTimeout, WaitTimeout } from "@alchemy.run/domain"
import { AutomationPlatformTrigger, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { ListingStore } from "../Listing/ListingStore.ts"
import { Session } from "../Session/Session.aggregate.ts"
import { SessionId } from "../Session/Session.id.ts"
import { SessionView } from "../Session/SessionView.view.ts"
import type { WebhookEventPublication } from "../Webhook/WebhookEvents.external.ts"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationId, automationRunPosition } from "./Automation.id.ts"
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
const platformViewWait = { timeout: "5 seconds" } as const

class PlatformAutomationOriginUnavailable extends Data.TaggedError(
	"PlatformAutomationOriginUnavailable",
)<{ readonly message: string }> {}

type ListingPage = ListingStore["Service"]["page"]
interface PlatformSubscriptions {
	readonly capacityId: string
	readonly page: (request: Parameters<ListingPage>[1]) => ReturnType<ListingPage>
}

export const PlatformAutomationSubscriptions = Context.Reference<
	((event: WebhookEventPublication) => Effect.Effect<PlatformSubscriptions | null>) | null
>("Checkfu/PlatformAutomationSubscriptions", { defaultValue: () => null })

export const makePlatformAutomationDispatch = (listing: ListingStore["Service"]) =>
	Effect.gen(function* () {
		const automations = yield* Automation
		const views = yield* AutomationView
		const sessions = yield* SessionView
		const scopedSubscriptions = yield* PlatformAutomationSubscriptions
		const subscriptions =
			scopedSubscriptions ??
			((event) => {
				const workspaceId = event.workspace_id ?? DEFAULT_WORKSPACE_ID
				return Effect.succeed<PlatformSubscriptions>({
					capacityId: workspaceId === DEFAULT_WORKSPACE_ID ? AUTOMATION_CAPACITY : workspaceId,
					page: (page) =>
						listing.page(
							{
								kind: "automation",
								workspace_id: workspaceId,
								include_archived: false,
								agent_id: null,
								order: "asc",
								created_through: event.occurred_at,
							},
							page,
						),
				})
			})

		const identifyProducer = Effect.fn(function* (
			event: WebhookEventPublication,
			originSessionId?: string,
		) {
			const sessionId =
				originSessionId ?? (event.resource_type === "session" ? event.resource_id : undefined)
			if (sessionId !== undefined) {
				const ref = Session.ref(SessionId.make(sessionId))
				const session =
					Option.getOrNull(yield* sessions.get(ref)) ??
					(yield* sessions.waitFor(ref, { id: ref.id }, platformViewWait))
				if (session === null) {
					return yield* new PlatformAutomationOriginUnavailable({
						message: `Platform event is missing the source Session ${sessionId}.`,
					})
				}
				return session.automation_run
			}
			if (event.resource_type === "automation_run" && event.automation_id !== undefined) {
				return { automation_id: AutomationId.make(event.automation_id), run_id: event.resource_id }
			}
			return undefined
		})

		const sourceFiring = Effect.fn(function* (source: AutomationId, runId: string) {
			const position = automationRunPosition(runId)
			if (position?.id !== source) {
				return yield* new PlatformAutomationOriginUnavailable({
					message: `Platform event has an invalid source run ${runId}.`,
				})
			}
			const { run } = position
			const ref = Automation.ref(source)
			const read = () =>
				views
					.list(ref, { where: { _tag: "automation.fired", run }, take: 1 })
					.pipe(Effect.map(({ entries }) => entries[0]?.event))
			let firing = yield* read()
			if (firing === undefined) {
				yield* views.waitFor(ref, { runs: { gte: run } }, platformViewWait)
				firing = yield* read()
			}
			if (firing?._tag !== "automation.fired") {
				return yield* new PlatformAutomationOriginUnavailable({
					message: `Platform event is missing the source firing for ${runId}.`,
				})
			}
			return firing
		})

		const readSubscriber = Effect.fn(function* (id: AutomationId, revision: number) {
			const ref = Automation.ref(id)
			const projected = Option.getOrNull(yield* views.get(ref))
			return projected !== null && projected.revision >= revision
				? projected
				: yield* views.waitFor(ref, { id, revision: { gte: revision } }, platformViewWait)
		})

		return Effect.fn(function* (event: WebhookEventPublication, originSessionId?: string) {
			if (!isPlatformEvent(event.event_type)) {
				return
			}
			const scope = yield* subscriptions(event)
			if (scope === null) {
				return
			}
			// Resolve the source only when a subscription matches, and share the result across pages.
			const publication = yield* Effect.cached(
				Effect.gen(function* () {
					const producer = yield* identifyProducer(event, originSessionId)
					const firing =
						producer === undefined
							? undefined
							: yield* sourceFiring(producer.automation_id, producer.run_id)
					const body = {
						id: event.event_id,
						type: event.event_type,
						occurred_at: DateTime.formatIso(DateTime.makeUnsafe(event.occurred_at)),
						resource: { id: event.resource_id, type: event.resource_type },
						...(producer === undefined ? {} : { automation_id: producer.automation_id }),
					}
					return {
						source: producer?.automation_id,
						firing,
						body,
						delivery: { source: "platform", event: event.event_type, body: JSON.stringify(body) },
					}
				}),
			)
			let after: string | undefined
			let retry: AutomationRevisionConflict | ConsistencyTimeout | WaitTimeout | undefined
			do {
				const page = yield* scope.page({ after, take: MAX_LIVE_AUTOMATIONS })
				const retries = yield* Effect.forEach(
					page.entries,
					Effect.fn(function* ({ id: raw }) {
						const id = AutomationId.make(raw)
						const committed = yield* automations.get(id)
						if (
							committed.status !== "active" ||
							capacityOf(committed) !== scope.capacityId ||
							(event.workspace_id !== undefined && committed.workspace_id !== event.workspace_id)
						) {
							return
						}
						const subscriber = yield* Effect.result(readSubscriber(id, committed.revision))
						if (Result.isFailure(subscriber)) {
							return subscriber.failure
						}
						const target = subscriber.success
						if (target === null) {
							return
						}
						const trigger = decodePlatformAutomationConfig(target.platform_triggers).find(
							(candidate) => candidate.event === event.event_type,
						)
						if (trigger === undefined) {
							return
						}
						const { source, firing, body, delivery } = yield* publication
						const next = nextPlatformAutomationOrigin(
							id,
							source,
							firing?.platform_origin,
							firing?.parent?.ancestors,
						)
						if (next === null) {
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
									// This receipt coalesces distinct deliveries with the same dedupe key.
									CommandIdReused: () => Effect.undefined,
									AutomationPlatformTriggerInactive: () => Effect.undefined,
									AutomationFiringLimitReached: () => Effect.undefined,
									AutomationRevisionConflict: (error) => Effect.succeed(error),
								}),
							)
					}),
					{ concurrency: 4 },
				)
				retry ??= retries.find((failure) => failure !== undefined)
				after = page.cursor ?? undefined
			} while (after !== undefined)
			// A retry rechecks subscriber views. Already delivered runs keep their command IDs.
			if (retry !== undefined) {
				return yield* retry
			}
		})
	})
