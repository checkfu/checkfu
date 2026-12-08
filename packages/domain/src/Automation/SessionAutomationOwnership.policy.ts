import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import { SessionArchived, SessionDeleted } from "../Session/ArchiveSession.command.ts"
import { Session } from "../Session/Session.aggregate.ts"
import type { SessionId } from "../Session/Session.id.ts"
import { ArchiveAutomation, AutomationArchived } from "./ArchiveAutomation.command.ts"
import { Automation } from "./Automation.aggregate.ts"
import {
	CloseSessionAutomationSlots,
	ReleaseSessionAutomationSlot,
	sessionAutomationIds,
	SessionAutomationSlots,
} from "./SessionAutomationSlots.aggregate.ts"

export const makeCloseAndArchiveSessionAutomations = Effect.gen(function* () {
	const slots = yield* SessionAutomationSlots
	const automations = yield* Automation
	return Effect.fn(function* (sessionId: SessionId) {
		yield* slots.send(new CloseSessionAutomationSlots({ session_id: sessionId }))
		const ownership = yield* slots.get(sessionId)
		yield* Effect.forEach(
			sessionAutomationIds(ownership),
			(automation_id) =>
				Effect.gen(function* () {
					const automation = yield* automations.get(automation_id)
					if (automation.creator_session_id === sessionId) {
						yield* automations
							.send(new ArchiveAutomation({ automation_id }))
							.pipe(Effect.catchTag("AutomationNotFound", () => Effect.void))
					}
				}),
			{ discard: true },
		)
	})
})

export class ArchiveSessionAutomations extends Domain.Policy("ArchiveSessionAutomations", {
	from: Session,
	on: [SessionArchived, SessionDeleted],
}) {}

export const ArchiveSessionAutomationsLive = ArchiveSessionAutomations.toLayer(
	Effect.map(
		makeCloseAndArchiveSessionAutomations,
		(close) =>
			({ source }) =>
				close(source.id),
	),
)

export class FreeSessionAutomationSlot extends Domain.Policy("FreeSessionAutomationSlot", {
	from: Automation,
	on: [AutomationArchived],
}) {}

export const FreeSessionAutomationSlotLive = FreeSessionAutomationSlot.toLayer(
	Effect.gen(function* () {
		const slots = yield* SessionAutomationSlots
		return Effect.fn(function* ({ source, event }) {
			if (event.creator_session_id !== undefined) {
				yield* slots.send(
					new ReleaseSessionAutomationSlot({
						session_id: event.creator_session_id,
						automation_id: source.id,
					}),
				)
			}
		})
	}),
)
