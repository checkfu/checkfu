import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { text } from "node:stream/consumers"
import {
	lockProblems,
	PersistedLockError,
	PersistedLockJson,
	PersistedServicesLive,
	readLockFile,
} from "./Lock.ts"

const retainedCommit = "749a93fcda039dc6a239347f3f8a1984e858e551"
const retainedLock = `${retainedCommit}:apps/api/test/persisted/Persisted.lock.json`
const readPinnedArchive = Effect.try({
	try: () =>
		execFileSync("git", ["show", retainedLock], {
			cwd: resolve(import.meta.dirname, "../../../.."),
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		}),
	catch: () =>
		new PersistedLockError({
			message: `Could not read the retained storage baseline at ${retainedCommit}. Fetch the pinned commit and retry.`,
		}),
})

const verifyRetained = Effect.gen(function* () {
	const archiveText = yield* process.argv[2] === "--pinned"
		? readPinnedArchive
		: Effect.promise(() => text(process.stdin))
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
