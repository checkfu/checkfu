import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ArchiveAutomation, AutomationArchived } from "./ArchiveAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import { RequestAutomationPoll } from "./AutomationPoll.command.ts"
import { SCHEDULE_EXHAUSTED } from "./AutomationTypes.ts"
import { AutomationView } from "./AutomationView.view.ts"
import { AutomationCreated } from "./CreateAutomation.command.ts"
import {
	ConfirmSessionAutomation,
	ConfirmSessionAutomationDecision,
} from "./ConfirmSessionAutomation.decision.ts"
import { AutomationScheduleFiringOmitted, FireAutomation } from "./FireAutomation.command.ts"
import { AutomationPaused } from "./PauseAutomation.command.ts"
import { automationPollKey, decodeAutomationPolling } from "./Polling.ts"
import { AutomationFired } from "./RunAutomation.command.ts"
import { SuspendAutomation } from "./SuspendAutomation.command.ts"
import { SessionAutomationCustody } from "./SessionAutomationCustody.ts"
import { AutomationUnpaused } from "./ResumeAutomation.command.ts"
import { AutomationUpdated } from "./UpdateAutomation.command.ts"

export const NEXT_FIRING = "next-firing"

export const nextFiringKey = (activation: number, scheduledAt: number): string =>
	`${NEXT_FIRING}:${activation}:${scheduledAt}`

const armEvents = [
	AutomationCreated,
	AutomationUnpaused,
	AutomationUpdated,
	AutomationFired,
	AutomationScheduleFiringOmitted,
	AutomationPaused,
	AutomationArchived,
] as const

export class ArmAutomation extends Domain.Policy("ArmAutomation", {
	from: AutomationView,
	on: armEvents,
}) {}

type ArmTrigger = Pick<Policy.TriggerOf<typeof ArmAutomation>, "source" | "state" | "event">

const reconcileAutomationAlarm = Effect.gen(function* () {
	const automations = yield* Automation
	const custody = yield* SessionAutomationCustody
	const receipts = Option.getOrNull(yield* Effect.serviceOption(ConfirmSessionAutomationDecision))
	return Effect.fn(function* ({ source, state, event }: ArmTrigger) {
		if (state === null) {
			return
		}
		if (state.creator_session_id !== undefined) {
			const child = yield* automations.get(source.id)
			if (child.awaiting_session_receipt === true && child.creator_session_id !== undefined) {
				if (custody === null || receipts === null) {
					return yield* Effect.die(new Error("Session Automation ownership is unavailable."))
				}
				const keys = {
					automationId: source.id,
					sessionId: child.creator_session_id,
					workspaceId: child.workspace_id,
				}
				if (child.status === "archived") {
					yield* custody.close(keys)
				} else if (event._tag === "automation.created") {
					const owner = yield* custody.confirm({ ...keys, name: event.name })
					if (owner === "unavailable") {
						return yield* Effect.die(
							new Error("Session Automation ownership could not be confirmed."),
						)
					}
					const archive = automations
						.send(new ArchiveAutomation({ automation_id: source.id }))
						.pipe(
							Effect.catchTag("AutomationNotFound", () => Effect.void),
							Effect.andThen(custody.close(keys)),
						)
					if (owner === "ended") {
						return yield* archive
					}
					const confirmed = yield* receipts
						.send(
							new ConfirmSessionAutomation({
								automation_id: source.id,
								session_id: keys.sessionId,
								name: event.name,
							}),
						)
						.pipe(
							Effect.as(true),
							Effect.catchTag("SessionAutomationUnavailable", () => archive.pipe(Effect.as(false))),
						)
					if (!confirmed) {
						return
					}
				} else {
					return
				}
			}
		}
		if (
			state.status === "active" &&
			(event._tag === "automation.created" ||
				event._tag === "automation.updated" ||
				event._tag === "automation.unpaused")
		) {
			const polling = decodeAutomationPolling(state.polling)
			if (polling !== undefined && state.polling_started_at !== undefined) {
				const { revision, activation } = state
				const scheduled_at =
					DateTime.toEpochMillis(state.polling_started_at) + polling.every_seconds * 1000
				yield* automations.schedule(
					new RequestAutomationPoll({
						automation_id: source.id,
						revision,
						activation,
						scheduled_at,
					}),
					{
						at: DateTime.makeUnsafe(scheduled_at),
						commandId: automationPollKey(revision, activation, scheduled_at),
					},
				)
			}
		}
		const next = state.upcoming[0]
		const unschedule = (key: string) =>
			automations
				.unschedule(source.id, key)
				.pipe(
					Effect.catchTag(
						["AlreadyExecuted", "AlreadyCancelled", "NotScheduled"],
						() => Effect.void,
					),
				)
		if (
			event._tag === "automation.updated" &&
			event.rescheduled &&
			event.activation === state.activation &&
			state.replaced_firing !== undefined
		) {
			const { activation, scheduled_at } = state.replaced_firing
			yield* unschedule(nextFiringKey(activation, scheduled_at))
		}
		if (state.status !== "active" || state.schedule === null) {
			yield* unschedule(NEXT_FIRING)
			if (next !== undefined) {
				yield* unschedule(nextFiringKey(state.activation, next))
			}
			return
		}
		if (event._tag === "automation.fired" && event.trigger !== "schedule") {
			return
		}
		if (event._tag === "automation.updated" && !event.rescheduled) {
			return
		}
		const current = yield* automations.get(source.id)
		if (
			current.status !== "active" ||
			(current.schedule_expression === "" && current.schedule_once_at === 0) ||
			current.activation !== state.activation
		) {
			return
		}
		if (next === undefined) {
			if (state.polling !== undefined || state.platform_triggers !== undefined) {
				return
			}
			yield* automations.send(
				new SuspendAutomation({
					automation_id: source.id,
					reason: SCHEDULE_EXHAUSTED,
					expected_activation: state.activation,
				}),
			)
			return
		}
		const scheduled_at = state.schedule.type === "once" ? current.schedule_once_at : next
		const retry_at = current.schedule_retry_at === 0 ? undefined : current.schedule_retry_at
		if (scheduled_at <= current.last_scheduled_at || next !== (retry_at ?? scheduled_at)) {
			return
		}
		yield* automations.schedule(
			new FireAutomation({
				automation_id: source.id,
				activation: state.activation,
				scheduled_at,
				...(retry_at === undefined ? {} : { retry_at }),
			}),
			{ at: DateTime.makeUnsafe(next), commandId: nextFiringKey(state.activation, next) },
		)
	})
})

export const ArmAutomationLive = ArmAutomation.toLayer(reconcileAutomationAlarm)

export class EnsureAutomationAlarm extends Domain.Policy("EnsureAutomationAlarm", {
	from: Automation,
	on: armEvents,
}) {}

export const EnsureAutomationAlarmLive = EnsureAutomationAlarm.toLayer(
	Effect.gen(function* () {
		const views = yield* AutomationView
		const reconcile = yield* reconcileAutomationAlarm
		return Effect.fn(function* ({ source, envelope, event }) {
			const state = Option.getOrNull(
				yield* views
					.get(source, {
						atLeast: { stream: envelope.stream, version: envelope.seq },
					})
					.pipe(Effect.orDie),
			)
			yield* reconcile({ source, state, event })
		})
	}),
)
