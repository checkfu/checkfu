import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import { inheritedLockfileNote, locateLockfile } from "../src/Project/Lockfile.ts"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"

it.effect("says when apply uses the lockfile of a folder above the one it runs in", () =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const root = yield* fs.makeTempDirectoryScoped()
		const project = path.join(root, "new")
		yield* fs.makeDirectory(path.join(project, "agents"), { recursive: true })
		const parentLock = path.join(root, "checkfu-lock.json")
		yield* fs.writeFileString(parentLock, "{}")

		const found = yield* locateLockfile(Option.none(), project)
		expect(found).toBe(parentLock)
		expect(inheritedLockfileNote(found, project, path.dirname)).toBe(
			`Using ${parentLock}, the project lockfile of a folder above this one. Pass --lock-file to use another.`,
		)
		expect(inheritedLockfileNote(found, root, path.dirname)).toBeUndefined()
	}).pipe(
		Effect.scoped,
		Effect.provide([
			ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)),
			NodeFileSystem.layer,
			Path.layer,
		]),
	),
)
