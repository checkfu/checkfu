import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Runtime from "effect/Runtime"
import * as Schema from "effect/Schema"
import * as TestConsole from "effect/testing/TestConsole"
import { PersistedLockJson, PersistedServicesLive, makePersistedLock } from "./persisted/Lock.ts"
import type { PersistedLock } from "./persisted/Lock.ts"
import { makePersistedCli, runPersisted } from "./persisted/main.ts"

const EMPTY: PersistedLock = { version: 1, retired: {}, reviewed: {}, baselines: [] }

const makeLockFile = (initial: PersistedLock = EMPTY) => {
	let content = Schema.encodeSync(PersistedLockJson)(initial)
	let writes = 0
	return {
		read: () => Schema.decodeSync(PersistedLockJson)(content),
		write: (lock: PersistedLock) => {
			content = Schema.encodeSync(PersistedLockJson)(lock)
		},
		writes: () => writes,
		run: (...args: ReadonlyArray<string>) =>
			runPersisted(args).pipe(
				Effect.provide([
					PersistedServicesLive,
					FileSystem.layerNoop({
						readFileString: () => Effect.succeed(content),
						writeFileString: (_path, data) =>
							Effect.sync(() => {
								content = data
								writes += 1
							}),
					}),
				]),
				Effect.exit,
			),
	}
}

const printed = (lines: ReadonlyArray<unknown>) => lines.map(String).join("\n")

describe("persisted command", () => {
	it.effect("cuts a baseline with no flags, then finds nothing more to cut", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()

			expect(Exit.isSuccess(yield* lock.run("cut", "first"))).toBe(true)
			expect(lock.read().baselines.map((baseline) => baseline.label)).toEqual(["first"])
			expect(Object.keys(lock.read().baselines[0]?.shapes ?? {}).length).toBeGreaterThan(0)

			expect(Exit.isSuccess(yield* lock.run("cut"))).toBe(true)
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
			const [shape] = Object.keys(cut.baselines[0]?.schemas ?? {})
			if (cut.baselines[0] === undefined || shape === undefined) {
				return expect.unreachable("the cut wrote no shapes")
			}
			lock.write({
				...cut,
				baselines: [
					{
						...cut.baselines[0],
						schemas: { ...cut.baselines[0].schemas, [shape]: "0".repeat(64) },
					},
				],
			})
			expect(Exit.isFailure(yield* lock.run("cut", "--check"))).toBe(true)
			const errors = printed(yield* TestConsole.errorLines)
			expect(errors).toContain(`${shape} changed since baseline "first"`)
			expect(errors).toContain(`Changes from "first"\nSchema only (1)\n  - ${shape}`)
			expect(errors).not.toContain("Samples only")
			expect(lock.writes()).toBe(1)
		}),
	)

	it.effect("check refuses a lock with no baseline", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()

			expect(Exit.isFailure(yield* lock.run("check"))).toBe(true)
			const errors = printed(yield* TestConsole.errorLines)
			expect(errors).toContain("Persisted storage check failed:")
			expect(errors).toContain("No baseline has been cut yet.")
		}),
	)

	it.effect("keeps an incompatible baseline's refusal when preview sampling defects", () =>
		Effect.gen(function* () {
			const baseline = {
				label: "first",
				cut_at: "2026-11-28T00:00:00.000Z",
				schemas: {},
				shapes: {},
			}
			const refusal = "event:Removed was stored and nothing reads it now."
			const run = (problems: ReadonlyArray<string>, sampling: Effect.Effect<never>) =>
				makePersistedCli({
					registryProblems: () => [],
					readLockFile: Effect.succeed({ ...EMPTY, baselines: [baseline] }),
					writeLockFile: () => Effect.die(new Error("a preview wrote the lock")),
					cutBaseline: () => sampling,
					lockProblems: () => Effect.succeed(problems),
					checkShippedBaseline: Effect.void,
				})(["cut", "--check"]).pipe(Effect.provide(PersistedServicesLive), Effect.exit)
			const defect = Effect.die(new Error("cannot sample new shape"))
			const blocked = yield* run([refusal], defect)
			expect(Exit.isFailure(blocked) && Cause.hasDies(blocked.cause)).toBe(false)
			expect(printed(yield* TestConsole.errorLines)).toContain(refusal)
			const unexpected = yield* run([], defect)
			expect(Exit.isFailure(unexpected) && Cause.hasDies(unexpected.cause)).toBe(true)
			const interrupted = yield* run([refusal], Effect.interrupt)
			expect(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause)).toBe(true)
		}),
	)

	it.effect("refuses to replace retained baselines", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()
			expect(Exit.isSuccess(yield* lock.run("cut", "first"))).toBe(true)
			const previous = lock.read()
			const [baseline] = previous.baselines
			const [shape] = Object.keys(baseline?.schemas ?? {})
			if (baseline === undefined || shape === undefined) {
				return expect.unreachable("the cut wrote no shapes")
			}
			lock.write({
				...previous,
				baselines: [
					{ ...baseline, schemas: { ...baseline.schemas, [shape]: "0".repeat(64) } },
					{ ...baseline, label: "second" },
				],
			})
			expect(Exit.isFailure(yield* lock.run("cut", "fresh"))).toBe(true)
			expect(lock.writes()).toBe(1)

			const retained = lock.read()
			expect(Exit.isFailure(yield* lock.run("cut", "--replace", "fresh"))).toBe(true)
			expect(printed(yield* TestConsole.errorLines)).toContain(
				"--replace would discard retained baselines.",
			)
			expect(lock.read()).toEqual(retained)
			expect(lock.writes()).toBe(1)
		}),
	)

	it.effect("preserves retired and reviewed entries after a refused replacement", () =>
		Effect.gen(function* () {
			const lock = makeLockFile({
				...EMPTY,
				retired: { "event:retired": "This shape was removed." },
				reviewed: { "event:reviewed": { schema: "0".repeat(64), reason: "Checked in a test." } },
			})
			const retained = lock.read()
			expect(Exit.isFailure(yield* lock.run("cut", "--replace", "only"))).toBe(true)
			expect(lock.read()).toEqual(retained)
			expect(lock.writes()).toBe(0)
		}),
	)

	it.effect("refuses --replace together with --check and writes nothing", () =>
		Effect.gen(function* () {
			const lock = makeLockFile()
			expect(Exit.isFailure(yield* lock.run("cut", "--replace", "--check"))).toBe(true)
			expect(printed(yield* TestConsole.errorLines)).toContain(
				"--replace would discard retained baselines.",
			)
			expect(lock.writes()).toBe(0)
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
			const customLock = makePersistedLock({
				lockFileUrl: new URL("./custom.lock.json", import.meta.url),
				shapes: [
					{
						id: "event:Custom/created",
						kind: "event",
						schema: Schema.Struct({ id: Schema.String }),
					},
				],
				rules: { event: "Custom event rule." },
				samplesPerShape: 2,
			})
			const runCustom = makePersistedCli({
				...customLock,
				registryProblems: () => [],
			})

			let content = yield* Schema.encodeEffect(PersistedLockJson)(EMPTY)
			let writes = 0
			const run = (...args: ReadonlyArray<string>) =>
				runCustom(args).pipe(
					Effect.provide([
						PersistedServicesLive,
						FileSystem.layerNoop({
							readFileString: () => Effect.succeed(content),
							writeFileString: (_path, data) =>
								Effect.sync(() => {
									content = data
									writes += 1
								}),
						}),
					]),
					Effect.exit,
				)

			expect(Exit.isSuccess(yield* run("cut", "v1"))).toBe(true)
			const saved = yield* Schema.decodeEffect(PersistedLockJson)(content)
			expect(Object.keys(saved.baselines[0]?.shapes ?? {})).toEqual(["event:Custom/created"])
			expect(saved.baselines[0]?.shapes["event:Custom/created"]).toHaveLength(2)
			expect(Exit.isSuccess(yield* run("cut", "--check"))).toBe(true)
			expect(writes).toBe(1)
			const [baseline] = saved.baselines
			if (baseline === undefined) {
				return expect.unreachable("Expected the custom baseline.")
			}
			const marker = "synthetic sample must stay private"
			content = yield* Schema.encodeEffect(PersistedLockJson)({
				...saved,
				baselines: [{ ...baseline, shapes: { "event:Custom/created": [{ id: marker }] } }],
			})
			expect(Exit.isFailure(yield* run("cut", "--check"))).toBe(true)
			const errors = printed(yield* TestConsole.errorLines)
			expect(errors).toContain('Persisted shapes changed since "v1".')
			expect(errors).toContain('Changes from "v1"\nSamples only (1)\n  - event:Custom/created')
			expect(errors).not.toContain(marker)
			expect(writes).toBe(1)
			expect(Exit.isSuccess(yield* run("cut", "v2"))).toBe(true)
			expect(printed(yield* TestConsole.logLines)).toContain(
				'Changes from "v1"\nSamples only (1)\n  - event:Custom/created',
			)
			expect(printed(yield* TestConsole.logLines)).not.toContain(marker)
			const updated = yield* Schema.decodeEffect(PersistedLockJson)(content)
			expect(updated.baselines.map(({ label }) => label)).toEqual(["v1", "v2"])
			expect(writes).toBe(2)
			expect(Exit.isSuccess(yield* run("cut", "--check"))).toBe(true)
			expect(writes).toBe(2)
		}),
	)
})
