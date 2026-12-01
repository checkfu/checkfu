import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { AlternateHarnessWorker } from "../../src/Harness/AlternateHarness.ts"

const unavailable = () =>
	Effect.die(new Error("The inbound fixture runs automations on the default harness."))

export default AlternateHarnessWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		workersDev: false,
	},
	Effect.succeed(
		AlternateHarnessWorker.of({
			runTurn: unavailable,
			recoverTurn: unavailable,
			abortTurn: unavailable,
			closeUnsubmittedTurn: unavailable,
			pauseUsage: unavailable,
			answerCall: unavailable,
			watchPreviews: () => Stream.die(new Error("Unexpected alternate harness preview.")),
		}),
	),
)
