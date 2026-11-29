import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import { text } from "node:stream/consumers"
import { lockProblems, PersistedLockJson, PersistedServicesLive, readLockFile } from "./Lock.ts"

const verifyRetained = Effect.gen(function* () {
	const archiveText = yield* Effect.promise(() => text(process.stdin))
	const archived = yield* Schema.decodeEffect(PersistedLockJson)(archiveText)
	const current = yield* readLockFile
	const problems = yield* lockProblems({
		...archived,
		retired: { ...archived.retired, ...current.retired },
		reviewed: { ...archived.reviewed, ...current.reviewed },
	})
	if (problems.length > 0) {
		yield* Console.error(`Historical persisted compatibility failed:\n${problems.join("\n")}`)
		return yield* Effect.fail({ [Runtime.errorReported]: false })
	}
	yield* Console.log(`Verified ${archived.baselines.length} historical persisted baselines.`)
})

BunRuntime.runMain(verifyRetained.pipe(Effect.provide(PersistedServicesLive)))
