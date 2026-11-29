import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as Option from "effect/Option"
import {
	readIfPresent,
	removeIfPresent,
	restrictToOwner,
	writePrivate,
} from "../src/PrivateFile.ts"
import { removeSavedConnectionIf } from "../src/SavedConnection.ts"

const RealFiles = Layer.merge(NodeFileSystem.layer, NodePath.layer)

describe("private files", () => {
	it.live("holds the saved connection lock until a cancelled unlink settles", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const directory = yield* fs.makeTempDirectoryScoped({ prefix: "checkfu-connection-" })
				const config = join(directory, "config.json")
				const lock = join(directory, ".connection.lock")
				const original = '{"url":"https://checkfu.test","api_key":"ck_first"}'
				yield* fs.writeFileString(config, original)
				const started = yield* Deferred.make<void>()
				const finish = Promise.withResolvers<void>()
				const fileSystem = {
					...fs,
					remove: (file: string, options?: Parameters<typeof fs.remove>[1]) =>
						file === config
							? Deferred.succeed(started, undefined).pipe(
									Effect.andThen(Effect.promise(() => finish.promise)),
									Effect.andThen(fs.remove(file, options)),
								)
							: fs.remove(file, options),
				}
				const environment = ConfigProvider.layer(
					ConfigProvider.fromUnknown({ CHECKFU_CONFIG_DIR: directory }),
				)
				const remove = removeSavedConnectionIf(() => true).pipe(Effect.provide(environment))
				const held = yield* Effect.forkChild(
					remove.pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
				)
				try {
					yield* Deferred.await(started)
					held.interruptUnsafe(yield* Effect.fiberId)
					yield* Effect.yieldNow
					const contention = yield* Effect.flip(remove)
					expect(contention.message).toContain(`Another Checkfu command holds ${lock}`)
					expect(contention.message).toContain("confirm the command is no longer running")
					expect(yield* fs.readFileString(config)).toBe(original)
				} finally {
					finish.resolve()
				}
				yield* Fiber.await(held)
				expect(yield* fs.exists(config)).toBe(false)
				expect(yield* fs.exists(lock)).toBe(false)
			}),
		).pipe(Effect.provide(RealFiles)),
	)

	it.live("replaces a world-readable file with an owner-only one and leaves nothing behind", () =>
		Effect.gen(function* () {
			const directory = mkdtempSync(join(tmpdir(), "checkfu-private-"))
			const file = join(directory, ".env")
			try {
				writeFileSync(file, "OLD=1\n")
				chmodSync(file, 0o644)

				yield* writePrivate(file, "SECRET=2\n")

				expect(readFileSync(file, "utf8")).toBe("SECRET=2\n")
				expect(readdirSync(directory)).toEqual([".env"])
				if (process.platform !== "win32") {
					expect(statSync(file).mode & 0o777).toBe(0o600)
				}

				chmodSync(file, 0o644)
				yield* restrictToOwner(file)
				if (process.platform !== "win32") {
					expect(statSync(file).mode & 0o777).toBe(0o600)
				}

				expect(yield* readIfPresent(file)).toEqual(Option.some("SECRET=2\n"))
				expect(yield* removeIfPresent(file)).toBe(true)
				expect(yield* removeIfPresent(file)).toBe(false)
				expect(yield* readIfPresent(file)).toEqual(Option.none())
			} finally {
				rmSync(directory, { recursive: true, force: true })
			}
		}).pipe(Effect.provide(RealFiles)),
	)

	it.live("replaces long destinations atomically and preserves unrelated staging directories", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const directory = yield* fs.makeTempDirectoryScoped()
				const foreign = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".checkfu-write-" })
				const sentinel = join(foreign, "value")
				yield* fs.writeFileString(sentinel, "another writer")
				const destinations = ["x".repeat(240), "x".repeat(230) + "é".repeat(10)]
				yield* Effect.forEach(
					destinations,
					(name) => {
						const file = join(directory, name)
						return fs.writeFileString(file, "old").pipe(Effect.andThen(writePrivate(file, name)))
					},
					{ concurrency: "unbounded" },
				)
				for (const name of destinations) {
					const file = join(directory, name)
					expect(yield* fs.readFileString(file)).toBe(name)
					if (process.platform !== "win32") {
						expect(statSync(file).mode & 0o777).toBe(0o600)
					}
				}
				expect(yield* fs.readFileString(sentinel)).toBe("another writer")
				expect((yield* fs.readDirectory(directory)).toSorted((a, b) => a.localeCompare(b))).toEqual(
					[...destinations, basename(foreign)].toSorted((a, b) => a.localeCompare(b)),
				)
			}),
		).pipe(Effect.provide(RealFiles)),
	)

	it.live.each(["reserve", "write", "rename"] as const)(
		"preserves the destination and other reservations when %s fails",
		(phase) =>
			Effect.scoped(
				Effect.gen(function* () {
					const fs = yield* FileSystem.FileSystem
					const parent = yield* fs.makeTempDirectoryScoped()
					const own = join(parent, "private")
					const other = join(parent, ".checkfu-write-foreign")
					const sentinel = join(other, "value")
					yield* fs.makeDirectory(other)
					yield* fs.writeFileString(sentinel, "foreign")
					yield* fs.writeFileString(own, "unchanged")
					const failure = Effect.fail(
						PlatformError.systemError({
							_tag: "AlreadyExists",
							module: "FileSystem",
							method: phase,
							description: "injected staging fault",
						}),
					)
					const faulty = {
						...fs,
						makeTempDirectoryScoped:
							phase === "reserve" ? () => failure : fs.makeTempDirectoryScoped,
						writeFileString:
							phase === "write"
								? (path: string) =>
										fs.writeFileString(path, "partial").pipe(Effect.andThen(failure))
								: fs.writeFileString,
						rename: phase === "rename" ? () => failure : fs.rename,
					}
					const error = yield* Effect.flip(
						writePrivate(own, "new").pipe(Effect.provideService(FileSystem.FileSystem, faulty)),
					)
					expect(error.message).toContain("injected staging fault")
					expect(yield* fs.readFileString(own)).toBe("unchanged")
					expect(yield* fs.readFileString(sentinel)).toBe("foreign")
					expect((yield* fs.readDirectory(parent)).toSorted((a, b) => a.localeCompare(b))).toEqual([
						".checkfu-write-foreign",
						"private",
					])
				}),
			).pipe(Effect.provide(RealFiles)),
	)

	it.live.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a file it cannot read instead of treating it as absent",
		() =>
			Effect.gen(function* () {
				const directory = mkdtempSync(join(tmpdir(), "checkfu-private-"))
				const file = join(directory, "config.json")
				try {
					writeFileSync(file, "{}")
					chmodSync(file, 0o000)
					const failure = yield* Effect.flip(readIfPresent(file))
					expect(failure.message).toContain(`Could not read ${file}`)
				} finally {
					rmSync(directory, { recursive: true, force: true })
				}
			}).pipe(Effect.provide(RealFiles)),
	)
})
