import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import type * as Digest from "effect/crypto/Digest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as Path from "effect/Path"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Runtime from "effect/Runtime"
import {
	PersistedLockError,
	PersistedServicesLive,
	changedShapesSince,
	checkShippedBaseline,
	compareSchemas,
	cutLock,
	readLockFile,
	viewProblems,
	writeLockFile,
} from "./Lock.ts"
import type { PersistedLock } from "./Lock.ts"
import { registryProblems } from "./Shapes.ts"

const bullets = (problems: ReadonlyArray<string>) =>
	problems.map((problem) => `  - ${problem}`).join("\n")

export interface PersistedCliOptions {
	readonly registryProblems: () => ReadonlyArray<string>
	readonly readLockFile: Effect.Effect<
		PersistedLock,
		PersistedLockError,
		FileSystem.FileSystem | Path.Path
	>
	readonly writeLockFile: (
		lock: PersistedLock,
	) => Effect.Effect<void, PersistedLockError, FileSystem.FileSystem | Path.Path>
	readonly cutLock: (
		label: string,
		cutAt: string,
	) => Effect.Effect<PersistedLock, never, Digest.Digest>
	readonly checkShippedBaseline: Effect.Effect<
		void,
		PersistedLockError,
		FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest
	>
}

const describeChanges = (before: PersistedLock, after: PersistedLock): string | undefined => {
	const changes = compareSchemas(before.schemas, after.schemas)
	const headings = { added: "Added", removed: "Removed", changed: "Changed" }
	const groups = Object.entries(headings).flatMap(([key, heading]) => {
		const ids = changes[key as keyof typeof changes]
		return ids.length === 0 ? [] : [`${heading} (${ids.length})`, bullets(ids)]
	})
	return groups.length === 0 ? undefined : [`Changes from "${before.label}"`, ...groups].join("\n")
}

export const makePersistedCli = (options: PersistedCliOptions) => {
	const cut = Command.make(
		"cut",
		{
			check: Flag.Boolean("check").pipe(
				Flag.withDefault(false),
				Flag.withDescription("Report whether the lock needs a new cut without writing one"),
			),
			replace: Flag.Boolean("replace").pipe(
				Flag.withDefault(false),
				Flag.withDescription("Accepted for compatibility; every cut replaces the lock."),
			),
			label: Argument.String("label").pipe(
				Argument.withDescription("Name of the baseline (defaults to the current UTC time)"),
				Argument.optional,
			),
		},
		(input) =>
			Effect.gen(function* () {
				const nowIso = DateTime.formatIso(yield* DateTime.now)
				const label = Option.getOrElse(
					Option.filter(
						Option.map(input.label, (given) => given.trim()),
						(given) => given.length > 0,
					),
					() => `${nowIso.slice(0, 19).replaceAll(":", "-")}Z`,
				)

				const registry = options.registryProblems()
				if (registry.length > 0) {
					return yield* new PersistedLockError({
						message: `The persisted-shape registry is broken:\n${bullets(registry)}`,
					})
				}

				// A missing lock or one in an older format is simply replaced.
				const previous = Option.getOrUndefined(yield* Effect.option(options.readLockFile))
				const next = yield* options.cutLock(label, nowIso)
				const views = previous === undefined ? [] : viewProblems(previous.schemas, next.schemas)
				if (views.length > 0) {
					return yield* new PersistedLockError({
						message: `A view changed without a version bump, so no baseline was cut:\n${bullets(views)}`,
					})
				}
				const summary = previous === undefined ? undefined : describeChanges(previous, next)
				if (previous !== undefined && summary === undefined) {
					yield* Console.log(
						`No persisted shape changed since "${previous.label}"; nothing to cut.`,
					)
					return
				}
				if (input.check) {
					return yield* new PersistedLockError({
						message: [
							bullets([
								previous === undefined
									? "No baseline has been cut yet."
									: changedShapesSince(previous.label),
							]),
							...(summary === undefined ? [] : [summary]),
							"Run `bun run persisted:cut`, commit Persisted.lock.json, then deploy.",
						].join("\n"),
					})
				}
				yield* options.writeLockFile(next)
				yield* Console.log(
					`Cut baseline "${label}": ${Object.keys(next.schemas).length} persisted shapes locked.`,
				)
				if (summary !== undefined) {
					yield* Console.log(summary)
				}
			}),
	).pipe(Command.withDescription("Replace the lock with the current persisted shape digests"))

	const check = Command.make("check", {}, () => options.checkShippedBaseline).pipe(
		Command.withDescription("Fail unless the lock matches the current shapes and is committed"),
	)

	const persisted = Command.make("persisted").pipe(Command.withSubcommands([cut, check]))

	return (args?: ReadonlyArray<string>) =>
		(args === undefined
			? Command.run(persisted, { version: "0.0.0" })
			: Command.runWith(persisted, { version: "0.0.0" })(args)
		).pipe(
			Effect.catchTag("PersistedLockError", (error) =>
				Console.error(error.message).pipe(
					Effect.andThen(Effect.fail({ [Runtime.errorReported]: false })),
				),
			),
		)
}

export const runPersisted = makePersistedCli({
	registryProblems,
	readLockFile,
	writeLockFile,
	cutLock,
	checkShippedBaseline,
})

if (import.meta.main) {
	BunRuntime.runMain(runPersisted().pipe(Effect.provide(PersistedServicesLive)))
}
