import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { expect, it } from "vitest"
import { channelIn, inWorld, openWorkspace } from "./helpers/ChannelWorld.ts"

it("answers a channel object's failure as data, which a call between objects delivers whole", () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { workspace, target } = yield* openWorkspace(world, "Failing")
			const made = yield* world.call(
				"POST",
				"/v1/inbound_channels",
				{ ...target, signing_secret: "signing-secret-of-a-failing-channel" },
				workspace,
			)
			const answers = yield* world.host.answersWithoutStorage(
				channelIn(made.body).id,
				[[], [], []],
				new Error("The storage is gone."),
			)
			expect(answers.filter(([, answer]) => Exit.isFailure(answer))).toEqual([])
			const unreported = answers.filter(
				([, answer]) => !JSON.stringify(answer).includes("The storage is gone."),
			)
			// These two refuse such arguments before they use the storage.
			expect(unreported.map(([method]) => method)).toEqual(["create", "createPending"])
		}),
	))
