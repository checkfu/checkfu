import { Harness, SessionId } from "@checkfu/domain/Session"
import { conversationName } from "@checkfu/pi/session-protocol"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { checkfuWithHarness } from "./helpers/ApiHarness.ts"
import { makeTurnExecutorLayer } from "./helpers/TurnExecutorLayer.ts"

describe("Harness interrupt", () => {
	it.effect(
		"stops the turn in the conversation of the session's current runtime when the caller names none",
		() => {
			const aborted: Array<string> = []
			const executor = makeTurnExecutorLayer({
				runTurn: () => Effect.die(new Error("No turn runs in this test")),
				recoverTurn: () => Effect.succeed(null),
				steerTurn: () => Effect.succeed("idle" as const),
				abortTurn: (conversation) =>
					Effect.sync(() => {
						aborted.push(conversation)
					}),
			})
			const sessionId = SessionId.make("sesn_interrupt_generation")
			return Effect.gen(function* () {
				const session = (yield* SessionClient).forSession(sessionId)
				yield* session.init({
					sessionId,
					tenantId: "wksp_interrupt",
					agentId: "agnt_interrupt",
					agentVersion: 1,
					environmentId: "env_interrupt",
					harness: "pi",
					model: "gpt-4o-mini",
				})
				yield* session.patchDetails({
					runtime_json: JSON.stringify({
						harness: "pi",
						model: { id: "gpt-4o-mini" },
						generation: 2,
					}),
				})
				yield* (yield* Harness).interrupt({ session_id: sessionId, turn: 1 })
				expect(aborted).toEqual([conversationName(sessionId, 2)])
			}).pipe(Effect.provide(checkfuWithHarness(executor)))
		},
	)
})
