import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import * as TestConsole from "effect/testing/TestConsole"
import { PersistedLockJson, PersistedServicesLive, makePersistedLock } from "../persisted/Lock.ts"
import type { PersistedLock, PersistedShapeLike } from "../persisted/Lock.ts"
import { makePersistedCli, runPersisted } from "../persisted/main.ts"

const OLD_FORMAT = JSON.stringify({ version: 1, retired: {}, reviewed: {}, baselines: [] })

const withFile = (initial: string) => {
	let content = initial
	let writes = 0
	return {
		content: () => content,
		set: (next: string) => {
			content = next
		},
		writes: () => writes,
		noop: FileSystem.layerNoop({
			readFileString: () => Effect.succeed(content),
			writeFileString: (_path, data) =>
				Effect.sync(() => {
					content = data
					writes += 1
				}),
		}),
	}
}

const makeLockFile = (initial = OLD_FORMAT) => {
	const file = withFile(initial)
	return {
		read: () => Schema.decodeSync(PersistedLockJson)(file.content()),
		write: (lock: PersistedLock) => file.set(Schema.encodeSync(PersistedLockJson)(lock)),
		writes: file.writes,
		run: (...args: ReadonlyArray<string>) =>
			runPersisted(args).pipe(Effect.provide([PersistedServicesLive, file.noop]), Effect.exit),
	}
}

const printed = (lines: ReadonlyArray<unknown>) => lines.map(String).join("\n")

describe("persisted command", () => {
	it.effect("cuts a baseline with no flags, then finds nothing more to cut", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()

			expect(Exit.isSuccess(yield* lock.run("cut", "first"))).toBe(true)
			const cut = lock.read()
			expect(cut.version).toBe(2)
			expect(cut.label).toBe("first")
			expect(Object.keys(cut.schemas).length).toBeGreaterThan(0)
			expect(Object.values(cut.schemas).every((digest) => /^[0-9a-f]{64}$/.test(digest))).toBe(true)

			expect(Exit.isSuccess(yield* lock.run("cut", "--replace", "second"))).toBe(true)
			expect(lock.writes()).toBe(1)
			expect(printed(yield* TestConsole.logLines)).toContain(
				'No persisted shape changed since "first"; nothing to cut.',
			)
		}),
	)

	it.effect("cut --check reports whether a cut is needed and never writes", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()

			expect(Exit.isFailure(yield* lock.run("cut", "--check"))).toBe(true)
			expect(printed(yield* TestConsole.errorLines)).toContain("No baseline has been cut yet.")
			expect(lock.writes()).toBe(0)

			yield* lock.run("cut", "first")
			expect(Exit.isSuccess(yield* lock.run("cut", "--check"))).toBe(true)
			expect(Exit.isSuccess(yield* lock.run("cut", "label-before-flag", "--check"))).toBe(true)

			const cut = lock.read()
			const shape = Object.keys(cut.schemas).find((id) => !id.startsWith("view:"))
			if (shape === undefined) {
				return expect.unreachable("the cut wrote no shapes")
			}
			lock.write({ ...cut, schemas: { ...cut.schemas, [shape]: "0".repeat(64) } })
			expect(Exit.isFailure(yield* lock.run("cut", "--check"))).toBe(true)
			const errors = printed(yield* TestConsole.errorLines)
			expect(errors).toContain('Persisted shapes changed since "first".')
			expect(errors).toContain(`Changes from "first"\nChanged (1)\n  - ${shape}`)
			expect(lock.writes()).toBe(1)
		}),
	)

	it.effect("check refuses a lock that is missing or in the old format", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()

			expect(Exit.isFailure(yield* lock.run("check"))).toBe(true)
			const errors = printed(yield* TestConsole.errorLines)
			expect(errors).toContain("Production deploy refused:")
			expect(errors).toContain("Persisted.lock.json is not a version 2 lock")
		}),
	)

	it.effect("refuses a view whose state changed without a version bump", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()
			yield* lock.run("cut", "first")
			const cut = lock.read()
			const view = Object.keys(cut.schemas).find((id) => id.startsWith("view:"))
			if (view === undefined) {
				return expect.unreachable("the cut wrote no view")
			}
			lock.write({ ...cut, schemas: { ...cut.schemas, [view]: "0".repeat(64) } })

			expect(Exit.isFailure(yield* lock.run("cut", "fresh"))).toBe(true)
			expect(printed(yield* TestConsole.errorLines)).toContain(
				`${view} changed without a new version`,
			)
			expect(lock.read().label).toBe("first")
			expect(lock.writes()).toBe(1)
		}),
	)

	it.effect(
		"prints a refusal once and leaves an unexpected failure for the runtime to report",
		() =>
			Effect.gen(function* () {
				const refusal = yield* makeLockFile().run("cut", "--check")
				expect(yield* TestConsole.errorLines).toHaveLength(1)
				expect(Exit.isFailure(refusal) && Cause.squash(refusal.cause)).toEqual({
					[Runtime.errorReported]: false,
				})

				const defect = yield* runPersisted(["cut"]).pipe(
					Effect.provide([
						PersistedServicesLive,
						FileSystem.layerNoop({ readFileString: () => Effect.die(new Error("disk on fire")) }),
					]),
					Effect.exit,
				)
				expect(Exit.isFailure(defect) && Cause.hasDies(defect.cause)).toBe(true)
				expect(Exit.isFailure(defect) && Cause.pretty(defect.cause)).toContain("disk on fire")
			}),
	)

	it.effect("runs an isolated lock and CLI instance over custom shapes", () =>
		Effect.gen(function* () {
			const shapes: Array<PersistedShapeLike> = [
				{ id: "event:Custom/created", schema: Schema.Struct({ id: Schema.String }) },
			]
			const runCustom = (args: ReadonlyArray<string>) =>
				makePersistedCli({
					...makePersistedLock({
						lockFileUrl: new URL("./custom.lock.json", import.meta.url),
						shapes,
					}),
					registryProblems: () => [],
				})(args)
			const file = withFile(OLD_FORMAT)
			const run = (...args: ReadonlyArray<string>) =>
				runCustom(args).pipe(Effect.provide([PersistedServicesLive, file.noop]), Effect.exit)

			expect(Exit.isSuccess(yield* run("cut", "v1"))).toBe(true)
			const saved = yield* Schema.decodeEffect(PersistedLockJson)(file.content())
			expect(Object.keys(saved.schemas)).toEqual(["event:Custom/created"])
			expect(Exit.isSuccess(yield* run("cut", "--check"))).toBe(true)
			expect(file.writes()).toBe(1)

			shapes[0] = { id: "event:Custom/created", schema: Schema.Struct({ id: Schema.Finite }) }
			expect(Exit.isFailure(yield* run("cut", "--check"))).toBe(true)
			expect(printed(yield* TestConsole.errorLines)).toContain(
				'Changes from "v1"\nChanged (1)\n  - event:Custom/created',
			)
			expect(file.writes()).toBe(1)
			expect(Exit.isSuccess(yield* run("cut", "v2"))).toBe(true)
			const updated = yield* Schema.decodeEffect(PersistedLockJson)(file.content())
			expect(updated.label).toBe("v2")
			expect(updated.schemas["event:Custom/created"]).not.toBe(
				saved.schemas["event:Custom/created"],
			)
			expect(file.writes()).toBe(2)
			expect(Exit.isSuccess(yield* run("cut", "--check"))).toBe(true)
		}),
	)
})
