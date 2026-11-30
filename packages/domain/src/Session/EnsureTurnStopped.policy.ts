import * as Domain from "@alchemy.run/domain"
import type * as Policy from "@alchemy.run/domain/Policy"
import * as Effect from "effect/Effect"
import { AbandonTurn, TurnAbandoned } from "./AbandonTurn.command.ts"
import { SessionStatusTerminated } from "./ArchiveSession.command.ts"
import { HARNESS_UNAVAILABLE, HARNESS_UNAVAILABLE_MESSAGE, Harness } from "./Harness.external.ts"
import { TurnId, turnKey } from "./RunTurn.saga.ts"
import { UserInterrupt } from "./SendUserInterrupt.command.ts"
import { Session } from "./Session.aggregate.ts"

export class EnsureTurnStopped extends Domain.Policy("EnsureTurnStopped", {
	from: Session,
	on: [UserInterrupt, TurnAbandoned, SessionStatusTerminated],
	key: TurnId,
	keyOf: {
		"user.interrupt": ({ source, event }) =>
			event.turn === null ? undefined : turnKey(source.id, event.turn),
		"turn.abandoned": ({ source, event }) => turnKey(source.id, event.turn),
		"session.status_terminated": ({ source, event }) =>
			event.running_turn === null ? undefined : turnKey(source.id, event.running_turn),
	},
}) {}

export const ensureTurnStopped = Effect.gen(function* () {
	const harness = yield* Harness
	const sessions = yield* Session
	return Effect.fn(function* ({ source, event }: Policy.TriggerOf<typeof EnsureTurnStopped>) {
		const turn = event._tag === "session.status_terminated" ? event.running_turn : event.turn
		if (turn === null) {
			return
		}
		const interrupt = harness.interrupt({
			session_id: source.id,
			turn,
			...(event.runtime === undefined ? {} : { runtime: event.runtime }),
		})
		if (event._tag === "user.interrupt") {
			yield* interrupt.pipe(
				Effect.catchTag("HarnessUnavailable", () =>
					Effect.gen(function* () {
						const receipt = yield* sessions.send(
							new AbandonTurn({
								session_id: source.id,
								turn,
								segment: event.segment,
								error_type: HARNESS_UNAVAILABLE,
								message: HARNESS_UNAVAILABLE_MESSAGE,
							}),
						)
						if (receipt.events.length === 0) {
							yield* Effect.orDie(interrupt)
						}
					}),
				),
			)
			return
		}
		yield* interrupt.pipe(Effect.orDie)
	})
})

export const EnsureTurnStoppedLive = EnsureTurnStopped.toLayer(ensureTurnStopped)
