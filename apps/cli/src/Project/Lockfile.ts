import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import {
	formatProjectLockfile,
	projectLockfileName,
	ProjectLockfile,
} from "@checkfu/authoring/lockfile"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import type { CheckfuClient } from "../Client.ts"
import { configError, formatClientError, usageError } from "../Errors.ts"
import { decodeUtf8Strict } from "../Input.ts"
import { COMMAND } from "../Invocation.ts"
import { writePrivate } from "../PrivateFile.ts"
import { readChannel } from "./Channels.ts"
import { readRemote } from "./Resources.ts"
import { fileType } from "./Source.ts"

export const projectTarget = ({ api, baseUrl }: CheckfuClient) =>
	Effect.mapBoth(api.auth.verify(), {
		onFailure: formatClientError,
		onSuccess: ({ workspace_id }) =>
			workspace_id === undefined
				? { version: 1 as const, base_url: baseUrl }
				: { version: 3 as const, base_url: baseUrl, workspace_id },
	})

export const lockConflict = (
	client: CheckfuClient,
	state: ProjectLockfile | undefined,
	target: Effect.Success<ReturnType<typeof projectTarget>>,
	lockFile: string,
	secondLock: string,
) =>
	Effect.gen(function* () {
		if (state === undefined) {
			return undefined
		}
		if (target.version !== 3) {
			return state.workspace_id === undefined
				? undefined
				: `This deployment did not identify its workspace. Upgrade the server before using ${lockFile}.`
		}
		if (state.workspace_id !== undefined) {
			return state.workspace_id === target.workspace_id
				? undefined
				: `This lock file belongs to another workspace, pass --lock-file ${JSON.stringify(secondLock)} to give this one its own.`
		}
		if (Object.keys(state.pending_creates ?? {}).length > 0) {
			return `${lockFile} has unconfirmed creates and no workspace ID. Confirm which workspace received them before setting version to 3 and workspace_id to that workspace's ID. Keep the pending creates and their keys.`
		}
		// Selected files cannot vouch for the other IDs that will be saved under the new binding.
		for (const [file, entry] of Object.entries(state.resources)) {
			const resource =
				entry.kind === "channel"
					? yield* readChannel(client.api, entry.id)
					: yield* readRemote(client.api, entry.kind, entry.id)
			if (resource === null) {
				return `Cannot verify ${file} from ${lockFile} in this workspace. Check the workspace and API key before upgrading this lock file.`
			}
		}
		return undefined
	})

const mutexDirectoryName = ".checkfu-apply-locks"

/** The note apply prints when the lockfile it uses sits in a folder above `cwd`. */
export const inheritedLockfileNote = (
	file: string,
	cwd: string,
	dirname: (path: string) => string,
) =>
	dirname(file) === cwd
		? undefined
		: `Using ${file}, the project lockfile of a folder above this one. Pass --lock-file to use another.`

/** The one directory argument that is a project of its own, or the current folder. */
export const projectFolder = (paths: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const cwd = path.resolve(".")
		const [only, ...others] = paths
		if (only === undefined || others.length > 0) {
			return cwd
		}
		const folder = path.resolve(only)
		return (yield* fileType(folder)) === "Directory" &&
			(yield* fileType(path.join(folder, projectLockfileName))) !== undefined
			? folder
			: cwd
	})

export const locateLockfile = (override: Option.Option<string>, from?: string) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		if (Option.isSome(override)) {
			const file = path.resolve(override.value)
			if (path.basename(file).toLowerCase() === mutexDirectoryName) {
				return yield* usageError(`${file}: this name is reserved for project apply locks.`)
			}
			return file
		}
		const cwd = path.resolve(from ?? ".")
		let directory = cwd
		for (;;) {
			const file = path.join(directory, projectLockfileName)
			if ((yield* fileType(file)) !== undefined) {
				return file
			}
			const parent = path.dirname(directory)
			if (parent === directory) {
				return path.join(cwd, projectLockfileName)
			}
			directory = parent
		}
	})

export const readLockfile = (file: string) =>
	Effect.gen(function* () {
		const type = yield* fileType(file)
		if (type === undefined) {
			return undefined
		}
		if (type !== "File") {
			return yield* usageError(`${file}: expected a regular project lockfile.`)
		}
		const fs = yield* FileSystem.FileSystem
		const bytes = yield* fs
			.readFile(file)
			.pipe(
				Effect.mapError((error) =>
					error.reason._tag === "NotFound"
						? usageError(`${file}: the project lockfile disappeared during the read.`)
						: configError(`Could not read ${file}: ${error.message}`),
				),
			)
		const contents = yield* decodeUtf8Strict(bytes, file)
		return yield* Schema.decodeEffect(ProjectLockfile)(contents, {
			onExcessProperty: "error",
		}).pipe(
			Effect.mapError((error) =>
				usageError(
					/^<{7} /mu.test(contents)
						? `${file}: git left conflict markers in the lockfile. Remove the marker lines and keep the entries of both sides, with a comma between them, or the next apply creates the lost ones again. For a file that both sides list, keep the entry of the last apply.`
						: `${file}: invalid lockfile for this version of Checkfu. ${requestSchemaMessage(error)}\nIf a newer CLI wrote it, update this one. If not, restore it from version control; without a copy, \`${COMMAND} export <new folder>\` writes the workspace's files with a new lockfile.`,
				),
			),
		)
	})

export const writeLockfile = (file: string, state: ProjectLockfile) =>
	writePrivate(file, formatProjectLockfile(state))

export const withProjectLock = <A, E, R>(
	file: string,
	run: (physicalFile: string) => Effect.Effect<A, E, R>,
) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const path = yield* Path.Path
		const parent = path.dirname(file)
		yield* fs
			.makeDirectory(parent, { recursive: true })
			.pipe(
				Effect.mapError((error) =>
					usageError(`Could not create the project lockfile directory: ${error.message}`),
				),
			)
		const directory = yield* fs
			.realPath(parent)
			.pipe(
				Effect.mapError((error) =>
					usageError(`Could not resolve the project lockfile directory: ${error.message}`),
				),
			)
		const basename = path.basename(file)
		const locks = path.join(directory, mutexDirectoryName)
		const mutex = path.join(locks, basename)
		yield* fs
			.makeDirectory(locks, { recursive: true, mode: 0o700 })
			.pipe(
				Effect.mapError((error) =>
					usageError(`Could not create the project apply lock directory: ${error.message}`),
				),
			)
		if ((yield* fileType(locks)) !== "Directory") {
			return yield* usageError(`${locks}: expected a regular directory for project apply locks.`)
		}
		return yield* Effect.acquireUseRelease(
			fs
				.writeFileString(mutex, "", { flag: "wx", mode: 0o600 })
				.pipe(
					Effect.mapError((error) =>
						error.reason._tag === "AlreadyExists"
							? usageError(
									`Another apply or export holds ${mutex}. If that process has exited, remove the empty lock file and retry.`,
								)
							: usageError(`Could not acquire ${mutex}: ${error.message}`),
					),
				),
			() => run(path.join(directory, basename)),
			() =>
				fs
					.remove(mutex, { force: true })
					.pipe(
						Effect.mapError((error) => usageError(`Could not release ${mutex}: ${error.message}`)),
					),
		)
	})
