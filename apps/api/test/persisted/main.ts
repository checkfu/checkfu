import * as BunRuntime from "@effect/platform-bun/BunRuntime"
import * as Cause from "effect/Cause"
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
	compareBaselines,
	cutBaseline,
	lockProblems,
	readLockFile,
	writeLockFile,
} from "./Lock.ts"
import type { Baseline, PersistedLock } from "./Lock.ts"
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
	readonly cutBaseline: (
		label: string,
		cutAt: string,
	) => Effect.Effect<Baseline, PersistedLockError, Digest.Digest>
	readonly lockProblems: (
		lock: PersistedLock,
	) => Effect.Effect<ReadonlyArray<string>, never, Digest.Digest>
	readonly checkShippedBaseline: Effect.Effect<
		void,
		PersistedLockError,
		FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest
	>
}

const describeChanges = (before: Baseline, after: Baseline): string | undefined => {
	const changes = compareBaselines(before, after)
	const headings = {
		added: "Added",
		removed: "Removed",
		schema: "Schema only",
		samples: "Samples only",
		both: "Schema and samples",
	}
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
				Flag.withDescription("Report whether a new baseline is needed without writing one"),
			),
			replace: Flag.Boolean("replace").pipe(
				Flag.withDefault(false),
				Flag.withDescription("Accepted for compatibility; every cut already replaces the lock."),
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

				const lock = yield* options.readLockFile
				const latest = lock.baselines.at(-1)
				if (!input.check) {
					const baseline = yield* options.cutBaseline(label, nowIso)
					const summary = latest === undefined ? undefined : describeChanges(latest, baseline)
					if (latest !== undefined && lock.baselines.length === 1 && summary === undefined) {
						yield* Console.log(
							`No persisted shape changed since "${latest.label}"; nothing to cut.`,
						)
						return
					}
					yield* options.writeLockFile({
						...lock,
						retired: {},
						reviewed: {},
						baselines: [baseline],
					})
					yield* Console.log(
						`Replaced ${lock.baselines.length} baseline(s) with "${label}": ${Object.keys(baseline.shapes).length} persisted shapes locked.`,
					)
					if (summary !== undefined) {
						yield* Console.log(summary)
					}
					return
				}
				const incompatible = yield* options.lockProblems(lock)
				const candidate =
					latest === undefined
						? undefined
						: yield* options.cutBaseline(label, nowIso).pipe(
								Effect.catchCauseIf(
									(cause) => incompatible.length > 0 && !Cause.hasInterrupts(cause),
									() => Effect.undefined,
								),
							)
				const summary =
					latest === undefined || candidate === undefined
						? undefined
						: describeChanges(latest, candidate)
				if (latest !== undefined && incompatible.length === 0 && summary === undefined) {
					yield* Console.log(`No persisted shape changed since "${latest.label}"; nothing to cut.`)
					return
				}

				const blockers =
					incompatible.length > 0
						? incompatible
						: [
								latest === undefined
									? "No baseline has been cut yet."
									: changedShapesSince(latest.label),
							]
				return yield* new PersistedLockError({
					message: [
						bullets(blockers),
						...(summary === undefined ? [] : [summary]),
						"Run `bun run persisted:cut`, commit Persisted.lock.json, then deploy.",
					].join("\n"),
				})
			}),
	).pipe(
		Command.withDescription("Replace the lock with one baseline of the current persisted shapes"),
	)

	const check = Command.make("check", {}, () => options.checkShippedBaseline).pipe(
		Command.withDescription("Fail unless the latest baseline is current and committed"),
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
	cutBaseline,
	lockProblems,
	checkShippedBaseline,
})

if (import.meta.main) {
	BunRuntime.runMain(runPersisted().pipe(Effect.provide(PersistedServicesLive)))
}
