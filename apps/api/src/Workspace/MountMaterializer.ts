import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import { MAX_MEMORIES_PER_STORE, MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import * as Arr from "effect/Array"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { sha256Hex } from "../Sha256Hex.ts"
import { AGENT_UNIX_USER, SandboxError } from "../Sandbox/Sandboxes.ts"
import type { ExecResult, Sandbox } from "../Sandbox/Sandboxes.ts"
import { decodeStoredOrThrow } from "../Sqlite/StoredValue.ts"
import type { SessionArtifacts } from "./SessionArtifacts.ts"
import type { MemoryOutcome, SessionMemory } from "./SessionMemory.ts"
import type { WorkspaceToolResult } from "@checkfu/pi/workspace"

const READ_CHUNK_BYTES = 256 * 1024
/** Bytes of a stored file read and written at once; a larger file is staged in parts and joined. */
export const MOUNT_PART_BYTES = 4 * 1024 * 1024
const MOUNT_STAGING = "/tmp/checkfu-mount-"
const JOIN_PARTS = `cat "$1"/* > "$2"`
/** Most paths one command names. */
const MOUNT_BATCH_FILES = 100
/** Splits stdin into files, given each one's path and size. `head -c` may read past its count. */
const WRITE_FILES = `while [ "$#" -gt 0 ]; do { [ "$2" = 0 ] || dd bs="$2" count=1 iflag=fullblock status=none; } > "$1" || exit 1; shift 2; done`
const MAX_MEMORY_SCAN_FILES = MAX_MEMORIES_PER_STORE
const MAX_MEMORY_SCAN_VISITED_ENTRIES = 10_000
const MAX_MEMORY_SCAN_DEPTH = 64
const MAX_MEMORY_SCAN_STDOUT_BYTES = 2 * 1024 * 1024
const MAX_MEMORY_INLINE_BATCH_BYTES = 512 * 1024
const MAX_MEMORY_READ_BATCH_BYTES = 512 * 1024
const MAX_MEMORY_READ_BATCH_FILES = 32
const textDecoder = new TextDecoder()

interface MaterializedSkill {
	readonly name: string
	readonly content: string
	readonly files?: ReadonlyArray<MaterializedFile>
}

const MAX_POSIX_SEGMENT_BYTES = 255
const MAX_LEFT_OUT_NAMED = 10
const textEncoder = new TextEncoder()
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const fitsPosixPathSegments = (relativePath: string): boolean =>
	relativePath
		.split("/")
		.every((segment) => textEncoder.encode(segment).byteLength <= MAX_POSIX_SEGMENT_BYTES)

/** A mounted file's bytes left in storage, read in bounded parts while it is written. */
interface StoredContent {
	readonly _tag: "Stored"
	readonly size: number
	readonly read: (offset: number, length: number) => Effect.Effect<Uint8Array | null, SandboxError>
}

type MountContent = string | Uint8Array | StoredContent

interface MaterializedFile {
	readonly relativePath: string
	readonly content: MountContent
}

interface MaterializedMountEntry {
	readonly name: string
	readonly files: ReadonlyArray<MaterializedFile>
}

interface MaterializedMemoryStore {
	readonly name: string
	readonly access: "read_write" | "read_only"
	readonly files: ReadonlyArray<{
		readonly relativePath: string
		readonly content: string
	}>
}

export interface SandboxMountPlanInput {
	readonly skills?: ReadonlyArray<MaterializedSkill>
	readonly uploads?: ReadonlyArray<MaterializedFile>
	readonly artifacts?: ReadonlyArray<MaterializedMountEntry>
	readonly memoryStores?: ReadonlyArray<MaterializedMemoryStore>
	readonly cleanMissing?: boolean
}

export const hasMaterializedMounts = (plan: SandboxMountPlanInput): boolean =>
	(plan.skills?.length ?? 0) > 0 ||
	(plan.uploads?.length ?? 0) > 0 ||
	(plan.artifacts?.length ?? 0) > 0 ||
	(plan.memoryStores?.length ?? 0) > 0

const toMountRelativePath = (memoryPath: string): string =>
	memoryPath.startsWith("/") ? memoryPath.slice(1) : memoryPath

const toCanonicalMemoryPath = (relativePath: string): string =>
	relativePath.startsWith("/") ? relativePath : `/${relativePath}`

const readAllArtifactBytes = async (
	artifacts: SessionArtifacts,
	mountPath: string,
	filePath: string,
	size: number,
): Promise<Uint8Array> => {
	const result = new Uint8Array(size)
	let offset = 0
	while (offset < size) {
		const length = Math.min(READ_CHUNK_BYTES, size - offset)
		const chunk = await artifacts.read(mountPath, filePath, offset, length)
		if (chunk === null) {
			throw new Error(`Mounted file ${mountPath}/${filePath} is no longer available.`)
		}
		result.set(chunk, offset)
		offset += chunk.byteLength
		if (chunk.byteLength === 0) {
			break
		}
	}
	return result.subarray(0, offset)
}

const storedArtifact = (
	artifacts: SessionArtifacts,
	mountPath: string,
	file: { readonly path: string; readonly size: number },
): StoredContent => ({
	_tag: "Stored",
	size: file.size,
	read: (offset, length) =>
		Effect.tryPromise({
			try: () => artifacts.read(mountPath, file.path, offset, length),
			catch: (cause) =>
				new SandboxError({
					message: `Could not read mounted file ${mountPath}/${file.path}: ${String(cause)}`,
				}),
		}),
})

export const loadSessionMountPlan = (
	artifacts: SessionArtifacts,
	memory: SessionMemory,
): Effect.Effect<SandboxMountPlanInput, SandboxError> =>
	Effect.tryPromise({
		try: async () => {
			const [artifactMounts, memoryMounts] = await Promise.all([
				artifacts.mounts(),
				memory.mounts(),
			])
			const skills: Array<MaterializedSkill> = []
			const uploads: Array<MaterializedFile> = []
			const artifactEntries: Array<MaterializedMountEntry> = []

			for (const mountPath of artifactMounts) {
				if (mountPath.startsWith(`${SKILL_MOUNT_ROOT}/`)) {
					const name = mountPath.slice(SKILL_MOUNT_ROOT.length + 1)
					const files = await artifacts.files(mountPath, null)
					let skillContent = ""
					const extra: Array<MaterializedFile> = []
					for (const file of files) {
						if (file.path === "SKILL.md") {
							const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
							skillContent = textDecoder.decode(bytes)
						} else {
							extra.push({
								relativePath: file.path,
								content: storedArtifact(artifacts, mountPath, file),
							})
						}
					}
					if (skillContent !== "" || extra.length > 0) {
						skills.push({
							name,
							content: skillContent,
							...(extra.length > 0 ? { files: extra } : {}),
						})
					}
					continue
				}
				if (mountPath === FILE_MOUNT_ROOT) {
					const files = await artifacts.files(mountPath, null)
					for (const file of files) {
						uploads.push({
							relativePath: file.path,
							content: storedArtifact(artifacts, mountPath, file),
						})
					}
					continue
				}
				if (mountPath.startsWith(`${ARTIFACT_MOUNT_ROOT}/`)) {
					const name = mountPath.slice(ARTIFACT_MOUNT_ROOT.length + 1)
					const files = await artifacts.files(mountPath, null)
					const materialized: Array<MaterializedFile> = []
					for (const file of files) {
						materialized.push({
							relativePath: file.path,
							content: storedArtifact(artifacts, mountPath, file),
						})
					}
					artifactEntries.push({ name, files: materialized })
				}
			}

			const memoryStores: Array<MaterializedMemoryStore> = []
			for (const store of memoryMounts) {
				const listed = await memory.list(store.name)
				const materialized: Array<{ readonly relativePath: string; readonly content: string }> = []
				for (const file of listed) {
					const entry = await memory.read(store.name, file.path)
					if (entry !== null) {
						materialized.push({
							relativePath: toMountRelativePath(file.path),
							content: entry.content,
						})
					}
				}
				memoryStores.push({
					name: store.name,
					access: store.access,
					files: materialized,
				})
			}

			return {
				skills,
				uploads,
				artifacts: artifactEntries,
				memoryStores,
			} satisfies SandboxMountPlanInput
		},
		catch: (cause) =>
			new SandboxError({
				message: `Failed to load session mounts for sandbox materialization: ${String(cause)}`,
			}),
	})

const reasonOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/**
 * Why a store the scan stopped on, for a limit the agent can stay under, saved none of a
 * command's changes; undefined for any other exit. Each command mounts the stores afresh, so the
 * next one finds the folder as the store holds it.
 */
const overLimitReason = (storeName: string, scanExit: number): string | undefined => {
	const over = (what: string, keep: string) =>
		`Memory store '${storeName}' ${what}, so none of this command's changes to it were saved, and the next command finds the folder as the store holds it. ${keep}.`
	switch (scanExit) {
		case 42:
			return over(
				`holds more than ${MAX_MEMORY_SCAN_VISITED_ENTRIES} files and folders`,
				`Keep it to at most ${MAX_MEMORY_SCAN_VISITED_ENTRIES}`,
			)
		case 43:
			return over(
				`nests folders more than ${MAX_MEMORY_SCAN_DEPTH} deep`,
				`Keep its folders at most ${MAX_MEMORY_SCAN_DEPTH} deep`,
			)
		case 44:
			return over(
				`holds more than ${MAX_MEMORY_SCAN_FILES} files`,
				`Keep it to at most ${MAX_MEMORY_SCAN_FILES} files`,
			)
		default:
			return undefined
	}
}

/** The store does not take this change, so trying it again would not help. */
class MemoryRefused extends Data.TaggedError("MemoryRefused")<{ readonly message: string }> {}

const requireAccepted = (outcome: MemoryOutcome): void => {
	if (outcome.ok) {
		return
	}
	throw outcome.code === "EIO"
		? new Error(outcome.message)
		: new MemoryRefused({ message: outcome.message })
}

const notWritten = (what: string, cause: unknown): SandboxError | MemoryRefused => {
	const message = `Failed to ${what}: ${reasonOf(cause)}`
	return Predicate.isTagged(cause, "MemoryRefused")
		? new MemoryRefused({ message })
		: new SandboxError({ message })
}

export const makeSessionMemoryWriteBack = (memory: SessionMemory): MemoryWriteBackPort => ({
	write: (storeName, relativePath, content, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				if (expectedSha256 === null) {
					requireAccepted(await memory.write(storeName, memoryPath, content, true))
					return
				}
				if (memory.replace === undefined) {
					throw new Error(
						`Baseline CAS replacement is unavailable for memory '${storeName}/${relativePath}'.`,
					)
				}
				requireAccepted(await memory.replace(storeName, memoryPath, content, expectedSha256))
			},
			catch: (cause) => notWritten(`write memory '${storeName}/${relativePath}'`, cause),
		}),
	remove: (storeName, relativePath, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				const outcome = await memory.remove(storeName, memoryPath, expectedSha256)
				if (outcome.ok || outcome.code !== "ENOENT") {
					requireAccepted(outcome)
				}
			},
			catch: (cause) => notWritten(`remove memory '${storeName}/${relativePath}'`, cause),
		}),
})

interface MemoryStoreBaseline {
	readonly name: string
	readonly access: "read_write" | "read_only"
	readonly hashes: ReadonlyMap<string, string>
}

export interface SandboxMountSnapshot {
	readonly memoryStores: ReadonlyArray<MemoryStoreBaseline>
	readonly writtenFiles: number
}

const PersistedMemoryStoreSchema = Schema.Struct({
	name: Schema.String,
	access: Schema.Literals(["read_write", "read_only"]),
	hashes: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
})

const PersistedMountStateSchema = Schema.Struct({
	materialized: Schema.Boolean,
	/** The incarnation of the machine that has the files; a record of v0.0.9 names none. */
	machine: Schema.optionalKey(Schema.String),
	snapshot: Schema.NullOr(
		Schema.Struct({
			writtenFiles: Schema.Finite,
			memoryStores: Schema.Array(PersistedMemoryStoreSchema),
		}),
	),
})

export type PersistedMountState = typeof PersistedMountStateSchema.Type

export interface DecodedMountState {
	readonly materialized: boolean
	readonly machine?: string
	readonly snapshot: SandboxMountSnapshot | undefined
}

const decodePersistedMountStateOrThrow = decodeStoredOrThrow(
	PersistedMountStateSchema,
	"mount_state",
)

export const encodePersistedMountState = (
	materialized: boolean,
	snapshot: SandboxMountSnapshot | undefined,
	machine?: string,
): PersistedMountState => ({
	materialized,
	...(machine === undefined ? {} : { machine }),
	snapshot:
		snapshot === undefined || snapshot.memoryStores.length === 0
			? null
			: {
					writtenFiles: snapshot.writtenFiles,
					memoryStores: snapshot.memoryStores.map((store) => ({
						name: store.name,
						access: store.access,
						hashes: store.access === "read_write" ? [...store.hashes.entries()] : [],
					})),
				},
})

export const decodePersistedMountState = (raw: unknown): DecodedMountState => {
	if (raw === undefined) {
		return { materialized: false, snapshot: undefined }
	}
	const { snapshot, ...placed } = decodePersistedMountStateOrThrow(raw)
	if (snapshot === null || snapshot.memoryStores.length === 0) {
		return { ...placed, snapshot: undefined }
	}
	return {
		...placed,
		snapshot: {
			writtenFiles: snapshot.writtenFiles,
			memoryStores: snapshot.memoryStores.map((store) => ({
				name: store.name,
				access: store.access,
				hashes: new Map(store.hashes),
			})),
		},
	}
}

export interface MemoryWriteBackPort {
	readonly write: (
		storeName: string,
		relativePath: string,
		content: string,
		expectedSha256: string | null,
	) => Effect.Effect<void, SandboxError | MemoryRefused>
	readonly remove: (
		storeName: string,
		relativePath: string,
		expectedSha256: string,
	) => Effect.Effect<void, SandboxError | MemoryRefused>
}

export interface MemorySyncReport {
	readonly written: ReadonlyArray<string>
	readonly deleted: ReadonlyArray<string>
	readonly unchanged: number
	readonly skippedReadOnly: ReadonlyArray<string>
	/** Why each memory file that could not be saved was left out; the store keeps what it had. */
	readonly notSaved: ReadonlyArray<string>
	/** Whether the store did not answer for some of them, so that saving them again may work. */
	readonly unanswered: boolean
	readonly nextSnapshot: SandboxMountSnapshot
}

const isSafeMountName = (name: string): boolean =>
	isSafeMountRelativePath(name) && !name.includes("/")

export const isSafeMountRelativePath = (relativePath: string): boolean => {
	if (relativePath === "" || relativePath.startsWith("/") || relativePath.includes("\0")) {
		return false
	}
	return !relativePath
		.split("/")
		.some((segment) => segment === "" || segment === "." || segment === "..")
}

const assertSafeMountName = (label: string, name: string): void => {
	if (!isSafeMountName(name)) {
		throw new RangeError(`Invalid ${label} mount name: ${name}`)
	}
}

const assertSafeRelativePath = (label: string, relativePath: string): void => {
	if (!isSafeMountRelativePath(relativePath)) {
		throw new RangeError(`Invalid relative path '${relativePath}' in ${label} mount.`)
	}
}

const toBytes = (content: string | Uint8Array): Uint8Array =>
	typeof content === "string" ? textEncoder.encode(content) : content

const parentDirectoryOf = (path: string): string => {
	const slash = path.lastIndexOf("/")
	return slash <= 0 ? "/" : path.slice(0, slash)
}

const readPart = (path: string, content: StoredContent, offset: number, length: number) =>
	content.read(offset, length).pipe(
		Effect.filterOrFail(
			(bytes): bytes is Uint8Array => bytes !== null && bytes.byteLength === length,
			() => new SandboxError({ message: `Mounted file ${path} is no longer available.` }),
		),
	)

const writeStored = (
	sandbox: Sandbox,
	path: string,
	content: StoredContent,
): Effect.Effect<void, SandboxError> => {
	const staging = `${MOUNT_STAGING}${crypto.randomUUID()}`
	return Effect.gen(function* () {
		yield* sandbox.exec(["mkdir", "-p", "--", staging])
		const parts = Math.ceil(content.size / MOUNT_PART_BYTES)
		for (let part = 0; part < parts; part += 1) {
			const offset = part * MOUNT_PART_BYTES
			const bytes = yield* readPart(
				path,
				content,
				offset,
				Math.min(MOUNT_PART_BYTES, content.size - offset),
			)
			yield* sandbox.writeFile(`${staging}/${String(part).padStart(8, "0")}`, bytes)
		}
		const joined = yield* sandbox.exec(["sh", "-c", JOIN_PARTS, "sh", staging, path])
		if (joined.exitCode !== 0) {
			return yield* new SandboxError({
				message: `Could not write mounted file ${path}: ${joined.stderr.trim()}`,
			})
		}
	}).pipe(Effect.ensuring(Effect.ignore(sandbox.exec(["rm", "-rf", "--", staging]))))
}

interface FileToWrite {
	readonly path: string
	readonly content: MountContent
}

const runOnPaths = (
	sandbox: Sandbox,
	command: ReadonlyArray<string>,
	paths: ReadonlyArray<string>,
): Effect.Effect<void, SandboxError> =>
	Effect.forEach(
		Arr.chunksOf(paths, MOUNT_BATCH_FILES),
		(some) => sandbox.exec([...command, "--", ...some]),
		{ discard: true },
	)

/** Writes a mount's files, many to a command: each command is a round trip to the machine. */
const writeFiles = (
	sandbox: Sandbox,
	files: ReadonlyArray<FileToWrite>,
	mode: string,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		const paths = files.map(({ path }) => path)
		yield* runOnPaths(sandbox, ["mkdir", "-p"], [...new Set(paths.map(parentDirectoryOf))])
		let batch: Array<{ readonly path: string; readonly bytes: Uint8Array }> = []
		let batchBytes = 0
		const flush = Effect.gen(function* () {
			if (batch.length === 0) {
				return
			}
			const stdin = new Uint8Array(batchBytes)
			let offset = 0
			for (const { bytes } of batch) {
				stdin.set(bytes, offset)
				offset += bytes.byteLength
			}
			const written = yield* sandbox.exec(
				[
					"sh",
					"-c",
					WRITE_FILES,
					"sh",
					...batch.flatMap(({ path, bytes }) => [path, String(bytes.byteLength)]),
				],
				{ stdin },
			)
			if (written.exitCode !== 0) {
				return yield* new SandboxError({
					message: `Could not write mounted files: ${written.stderr.trim()}`,
				})
			}
			batch = []
			batchBytes = 0
		})
		for (const { path, content } of files) {
			const stored = typeof content !== "string" && "_tag" in content
			if (stored && content.size > MOUNT_PART_BYTES) {
				yield* writeStored(sandbox, path, content)
				continue
			}
			const bytes = stored ? yield* readPart(path, content, 0, content.size) : toBytes(content)
			if (batch.length === MOUNT_BATCH_FILES || batchBytes + bytes.byteLength > MOUNT_PART_BYTES) {
				yield* flush
			}
			batch.push({ path, bytes })
			batchBytes += bytes.byteLength
		}
		yield* flush
		yield* runOnPaths(sandbox, ["chmod", mode], paths)
	})

const collectDirectoriesUnder = (
	root: string,
	filePaths: ReadonlyArray<string>,
): ReadonlyArray<string> => {
	const dirs = new Set<string>([root])
	for (const path of filePaths) {
		let current = parentDirectoryOf(path)
		while (current.length > root.length && current.startsWith(`${root}/`)) {
			dirs.add(current)
			current = parentDirectoryOf(current)
		}
	}
	return [...dirs].sort((a, b) => b.length - a.length)
}

const lockReadOnlyTree = (
	sandbox: Sandbox,
	root: string,
	filePaths: ReadonlyArray<string>,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		yield* runOnPaths(sandbox, ["chmod", "0555"], collectDirectoriesUnder(root, filePaths))
		yield* sandbox.exec(["chown", "-R", "root:root", "--", root])
	})

const setWritableDirectoryModes = (
	sandbox: Sandbox,
	root: string,
	filePaths: ReadonlyArray<string>,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		yield* runOnPaths(sandbox, ["chmod", "0775"], collectDirectoriesUnder(root, filePaths))
		yield* sandbox.exec([
			"sh",
			"-c",
			'if id -u "$1" >/dev/null 2>&1; then chown -RP "$1:$1" -- "$2"; fi',
			"sh",
			AGENT_UNIX_USER,
			root,
		])
	})

type NamedFiles = ReadonlyArray<{ readonly relativePath: string }>

const filesLeftOut = (root: string, files: NamedFiles) =>
	files.flatMap(({ relativePath }) =>
		fitsPosixPathSegments(relativePath) ? [] : [`${root}/${relativePath}`],
	)

const folderLeftOut = (
	root: string,
	{ name, files }: { readonly name: string; readonly files: NamedFiles },
) => (fitsPosixPathSegments(name) ? filesLeftOut(`${root}/${name}`, files) : [`${root}/${name}`])

/** The folders and files that `materializeSandboxMounts` leaves out for their names. */
export const mountsLeftOut = ({
	skills = [],
	uploads = [],
	artifacts = [],
	memoryStores = [],
}: SandboxMountPlanInput): Array<string> => [
	...filesLeftOut(FILE_MOUNT_ROOT, uploads),
	...artifacts.flatMap((artifact) => folderLeftOut(ARTIFACT_MOUNT_ROOT, artifact)),
	...skills.flatMap(({ name, files = [] }) => filesLeftOut(`${SKILL_MOUNT_ROOT}/${name}`, files)),
	...memoryStores.flatMap((store) => folderLeftOut(MEMORY_MOUNT_ROOT, store)),
]

/**
 * Materializes skills, session uploads, artifacts, and memory stores as real files inside a
 * SandboxMachine container before a turn starts. Read-only mounts are owned by `root:root` with
 * `0555`/`0444` modes so non-root harness processes receive kernel `EACCES` on mutation; writable
 * memory stores are owned by `harness:agent` with `0775`/`0664` modes.
 */
export const materializeSandboxMounts = (
	sandbox: Sandbox,
	input: SandboxMountPlanInput,
): Effect.Effect<SandboxMountSnapshot, SandboxError> =>
	Effect.gen(function* () {
		let writtenFiles = 0

		const skills = input.skills ?? []
		if (skills.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", SKILL_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", SKILL_MOUNT_ROOT])
			const files: Array<FileToWrite> = []
			for (const skill of skills) {
				assertSafeMountName("skill", skill.name)
				const skillRoot = `${SKILL_MOUNT_ROOT}/${skill.name}`
				const skillMd = `${skillRoot}/SKILL.md`
				files.push({ path: skillMd, content: skill.content })
				for (const extra of skill.files ?? []) {
					assertSafeRelativePath(`skill '${skill.name}'`, extra.relativePath)
					if (!fitsPosixPathSegments(extra.relativePath)) {
						continue
					}
					const extraPath = `${skillRoot}/${extra.relativePath}`
					files.push({ path: extraPath, content: extra.content })
				}
			}
			yield* writeFiles(sandbox, files, "0444")
			writtenFiles += files.length
			yield* lockReadOnlyTree(
				sandbox,
				SKILL_MOUNT_ROOT,
				files.map(({ path }) => path),
			)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", SKILL_MOUNT_ROOT])
		}

		const uploads = input.uploads ?? []
		if (uploads.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", FILE_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", FILE_MOUNT_ROOT])
			const files: Array<FileToWrite> = []
			for (const upload of uploads) {
				assertSafeRelativePath("session upload", upload.relativePath)
				if (!fitsPosixPathSegments(upload.relativePath)) {
					continue
				}
				const uploadPath = `${FILE_MOUNT_ROOT}/${upload.relativePath}`
				files.push({ path: uploadPath, content: upload.content })
			}
			yield* writeFiles(sandbox, files, "0444")
			writtenFiles += files.length
			yield* lockReadOnlyTree(
				sandbox,
				FILE_MOUNT_ROOT,
				files.map(({ path }) => path),
			)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", FILE_MOUNT_ROOT])
		}

		const artifacts = input.artifacts ?? []
		if (artifacts.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", ARTIFACT_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", ARTIFACT_MOUNT_ROOT])
			const files: Array<FileToWrite> = []
			const artifactPaths: Array<string> = []
			for (const artifact of artifacts) {
				assertSafeMountName("artifact", artifact.name)
				if (!fitsPosixPathSegments(artifact.name)) {
					continue
				}
				const artifactRoot = `${ARTIFACT_MOUNT_ROOT}/${artifact.name}`
				yield* sandbox.exec(["mkdir", "-p", "--", artifactRoot])
				artifactPaths.push(`${artifactRoot}/.keep`)
				for (const file of artifact.files) {
					assertSafeRelativePath(`artifact '${artifact.name}'`, file.relativePath)
					if (!fitsPosixPathSegments(file.relativePath)) {
						continue
					}
					const artifactPath = `${artifactRoot}/${file.relativePath}`
					files.push({ path: artifactPath, content: file.content })
					artifactPaths.push(artifactPath)
				}
			}
			yield* writeFiles(sandbox, files, "0444")
			writtenFiles += files.length
			yield* lockReadOnlyTree(sandbox, ARTIFACT_MOUNT_ROOT, artifactPaths)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", ARTIFACT_MOUNT_ROOT])
		}

		const memoryStores = input.memoryStores ?? []
		const baselines: Array<MemoryStoreBaseline> = []
		if (memoryStores.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", MEMORY_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", MEMORY_MOUNT_ROOT])
			yield* sandbox.exec(["chmod", "0755", "--", MEMORY_MOUNT_ROOT])
			yield* sandbox.exec(["chown", "root:root", "--", MEMORY_MOUNT_ROOT])
			for (const store of memoryStores) {
				assertSafeMountName("memory", store.name)
				if (!fitsPosixPathSegments(store.name)) {
					continue
				}
				const storeRoot = `${MEMORY_MOUNT_ROOT}/${store.name}`
				yield* sandbox.exec(["mkdir", "-p", "--", storeRoot])
				const hashes = new Map<string, string>()
				const mode = store.access === "read_only" ? "0444" : "0664"
				const files: Array<FileToWrite> = []
				for (const file of store.files) {
					assertSafeRelativePath(`memory '${store.name}'`, file.relativePath)
					// Left out of the hashes too, so the next save does not take it for one the agent removed.
					if (!fitsPosixPathSegments(file.relativePath)) {
						continue
					}
					const bytes = toBytes(file.content)
					const hash = yield* Effect.promise(() => sha256Hex(new Uint8Array(bytes)))
					hashes.set(file.relativePath, hash)
					files.push({ path: `${storeRoot}/${file.relativePath}`, content: bytes })
				}
				yield* writeFiles(sandbox, files, mode)
				writtenFiles += files.length
				const storePaths = files.map(({ path }) => path)
				if (store.access === "read_only") {
					yield* lockReadOnlyTree(sandbox, storeRoot, storePaths)
				} else {
					yield* setWritableDirectoryModes(sandbox, storeRoot, storePaths)
				}
				baselines.push({ name: store.name, access: store.access, hashes })
			}
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", MEMORY_MOUNT_ROOT])
		}

		return { memoryStores: baselines, writtenFiles }
	})

/** A memory file's text, or why it cannot be saved as a memory. */
type MemoryText =
	| { readonly _tag: "Text"; readonly text: string }
	| { readonly _tag: "NotSaved"; readonly reason: string }

const memoryTextOf = (storeName: string, relativePath: string, bytes: Uint8Array): MemoryText => {
	if (bytes.byteLength > MAX_MEMORY_CONTENT_BYTES) {
		return { _tag: "NotSaved", reason: tooLargeReason(storeName, relativePath) }
	}
	try {
		return { _tag: "Text", text: strictUtf8Decoder.decode(bytes) }
	} catch {
		return {
			_tag: "NotSaved",
			reason: `Memory file '${storeName}/${relativePath}' is not valid UTF-8 text.`,
		}
	}
}

/** The scan's exit when the store has no folder, as in a machine that has not had its mounts yet. */
const MEMORY_FOLDER_MISSING = 46

const MEMORY_SYNC_SCRIPT = `import base64, errno, hashlib, json, os, stat, sys

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
SKIP_ERRNOS = {
    errno.ELOOP,
    errno.ENOTDIR,
    errno.ENOENT,
    errno.EISDIR,
    errno.ENXIO,
    errno.EOPNOTSUPP,
}

def read_bounded(fd, max_bytes, root_dev):
    fst = os.fstat(fd)
    if not stat.S_ISREG(fst.st_mode) or fst.st_dev != root_dev:
        return ("skip", None)
    if fst.st_size > max_bytes:
        return ("too_large", fst.st_size)
    buf = bytearray()
    while len(buf) <= max_bytes:
        chunk = os.read(fd, min(65536, max_bytes + 1 - len(buf)))
        if not chunk:
            break
        buf.extend(chunk)
    if len(buf) > max_bytes:
        return ("too_large", len(buf))
    return ("ok", bytes(buf))

def is_safe_segment(seg):
    if seg in ("", ".", "..") or "/" in seg or "\\x00" in seg:
        return False
    try:
        seg.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True

mode = sys.argv[1]
store_root = sys.argv[2].rstrip("/") or "/"
try:
    root_fd = os.open(store_root, DIR_FLAGS)
except FileNotFoundError:
    sys.exit(${MEMORY_FOLDER_MISSING})
try:
    root_dev = os.fstat(root_fd).st_dev
    if mode == "scan":
        max_bytes = int(sys.argv[3])
        max_files = int(sys.argv[4])
        max_visited = int(sys.argv[5])
        max_depth = int(sys.argv[6])
        max_inline_bytes = int(sys.argv[7])
        max_stdout_bytes = int(sys.argv[8])
        baseline = json.loads(sys.stdin.read() or "{}")
        if not isinstance(baseline, dict):
            raise ValueError("baseline must be a JSON object")
        stdout_bytes = 0
        inline_bytes = 0
        file_count = 0
        visited = 0

        def emit(record):
            global stdout_bytes
            line = json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\\n"
            encoded = line.encode("ascii")
            stdout_bytes += len(encoded)
            if stdout_bytes > max_stdout_bytes:
                sys.stderr.write("Memory store scan output exceeds limit.\\n")
                sys.exit(45)
            sys.stdout.buffer.write(encoded)

        stack = [(root_fd, "", 0, iter(sorted(os.listdir(root_fd))))]
        root_fd = -1
        try:
            while stack:
                dir_fd, prefix, depth, names_iter = stack[-1]
                try:
                    name = next(names_iter)
                except StopIteration:
                    os.close(dir_fd)
                    stack.pop()
                    continue
                visited += 1
                if visited > max_visited:
                    sys.stderr.write(f"Memory store exceeds {max_visited} directory entries.\\n")
                    sys.exit(42)
                rel = name if not prefix else prefix + "/" + name
                try:
                    lst = os.lstat(name, dir_fd=dir_fd)
                except OSError as e:
                    if e.errno in (errno.ENOENT, errno.ENOTDIR):
                        continue
                    raise
                if not (stat.S_ISREG(lst.st_mode) or stat.S_ISDIR(lst.st_mode)):
                    continue
                if not is_safe_segment(name):
                    emit({"status": "bad_name", "path": os.fsencode(rel).decode("utf-8", "replace")})
                    continue
                if stat.S_ISDIR(lst.st_mode):
                    if depth + 1 > max_depth:
                        sys.stderr.write(f"Memory store directory depth exceeds {max_depth}.\\n")
                        sys.exit(43)
                    try:
                        sub_fd = os.open(name, DIR_FLAGS, dir_fd=dir_fd)
                    except OSError as e:
                        if e.errno in SKIP_ERRNOS:
                            continue
                        raise
                    if os.fstat(sub_fd).st_dev != root_dev:
                        os.close(sub_fd)
                        continue
                    try:
                        children = iter(sorted(os.listdir(sub_fd)))
                    except OSError:
                        os.close(sub_fd)
                        raise
                    stack.append((sub_fd, rel, depth + 1, children))
                    continue
                file_count += 1
                if file_count > max_files:
                    sys.stderr.write(f"Memory store exceeds {max_files} files.\\n")
                    sys.exit(44)
                try:
                    file_fd = os.open(name, FILE_FLAGS, dir_fd=dir_fd)
                except OSError as e:
                    if e.errno in SKIP_ERRNOS:
                        continue
                    raise
                try:
                    kind, payload = read_bounded(file_fd, max_bytes, root_dev)
                finally:
                    os.close(file_fd)
                if kind == "skip":
                    continue
                if kind == "too_large":
                    emit({"status": "too_large", "path": rel, "size": payload})
                    continue
                digest = hashlib.sha256(payload).hexdigest()
                if baseline.get(rel) == digest:
                    emit({"status": "unchanged", "path": rel, "sha256": digest})
                elif inline_bytes + len(payload) <= max_inline_bytes:
                    inline_bytes += len(payload)
                    emit({
                        "status": "inline",
                        "path": rel,
                        "sha256": digest,
                        "b64": base64.b64encode(payload).decode("ascii"),
                    })
                else:
                    emit({"status": "changed", "path": rel, "sha256": digest, "size": len(payload)})
        finally:
            while stack:
                os.close(stack.pop()[0])
        emit({"status": "done"})
    elif mode == "read":
        max_bytes = int(sys.argv[3])
        max_batch_bytes = int(sys.argv[4])
        paths = json.loads(sys.stdin.read() or "[]")
        if not isinstance(paths, list):
            raise ValueError("paths must be a JSON array")
        batch_bytes = 0
        emitted_any = False

        def emit_read(record):
            line = json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\\n"
            sys.stdout.buffer.write(line.encode("ascii"))

        for rel in paths:
            if not isinstance(rel, str):
                continue
            segs = rel.split("/")
            if not segs or not all(is_safe_segment(s) for s in segs):
                emit_read({"status": "skipped", "path": rel})
                continue
            cur_fd = root_fd
            skipped = False
            try:
                for seg in segs[:-1]:
                    try:
                        next_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)
                    except OSError as e:
                        if e.errno in SKIP_ERRNOS:
                            skipped = True
                            break
                        raise
                    if os.fstat(next_fd).st_dev != root_dev:
                        os.close(next_fd)
                        skipped = True
                        break
                    if cur_fd != root_fd:
                        os.close(cur_fd)
                    cur_fd = next_fd
                if skipped:
                    emit_read({"status": "skipped", "path": rel})
                    continue
                try:
                    file_fd = os.open(segs[-1], FILE_FLAGS, dir_fd=cur_fd)
                except OSError as e:
                    if e.errno in SKIP_ERRNOS:
                        emit_read({"status": "skipped", "path": rel})
                        continue
                    raise
                try:
                    kind, payload = read_bounded(file_fd, max_bytes, root_dev)
                finally:
                    os.close(file_fd)
            finally:
                if cur_fd != root_fd:
                    os.close(cur_fd)
            if kind == "skip":
                emit_read({"status": "skipped", "path": rel})
                continue
            if kind == "too_large":
                emit_read({"status": "too_large", "path": rel, "size": payload})
                continue
            if emitted_any and batch_bytes + len(payload) > max_batch_bytes:
                emit_read({"status": "deferred", "path": rel})
                continue
            batch_bytes += len(payload)
            emitted_any = True
            digest = hashlib.sha256(payload).hexdigest()
            emit_read({
                "status": "ok",
                "path": rel,
                "sha256": digest,
                "b64": base64.b64encode(payload).decode("ascii"),
            })
        emit_read({"status": "done"})
    else:
        sys.stderr.write(f"Unknown mode: {mode}\\n")
        sys.exit(2)
finally:
    if root_fd >= 0:
        os.close(root_fd)
`

const ScanRecordSchema = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("unchanged"),
		path: Schema.String,
		sha256: Schema.String,
	}),
	Schema.Struct({
		status: Schema.Literal("inline"),
		path: Schema.String,
		sha256: Schema.String,
		b64: Schema.String,
	}),
	Schema.Struct({
		status: Schema.Literal("changed"),
		path: Schema.String,
		sha256: Schema.String,
		size: Schema.Finite,
	}),
	Schema.Struct({
		status: Schema.Literal("too_large"),
		path: Schema.String,
		size: Schema.Finite,
	}),
	Schema.Struct({ status: Schema.Literal("bad_name"), path: Schema.String }),
	Schema.Struct({ status: Schema.Literal("done") }),
])

type ScanRecord = typeof ScanRecordSchema.Type

const ReadRecordSchema = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("ok"),
		path: Schema.String,
		sha256: Schema.String,
		b64: Schema.String,
	}),
	Schema.Struct({
		status: Schema.Literal("too_large"),
		path: Schema.String,
		size: Schema.Finite,
	}),
	Schema.Struct({ status: Schema.Literal("skipped"), path: Schema.String }),
	Schema.Struct({ status: Schema.Literal("deferred"), path: Schema.String }),
	Schema.Struct({ status: Schema.Literal("done") }),
])

const decodeScanRecordOption = Schema.decodeUnknownOption(ScanRecordSchema)
const decodeReadRecordOption = Schema.decodeUnknownOption(ReadRecordSchema)

const runMemorySyncScript = (
	sandbox: Sandbox,
	args: ReadonlyArray<string>,
	stdin: string,
): Effect.Effect<ExecResult, SandboxError> =>
	sandbox.exec(["/usr/bin/python3", "-I", "-X", "utf8", "-c", MEMORY_SYNC_SCRIPT, ...args], {
		user: AGENT_UNIX_USER,
		stdin,
	})

const parseJsonlRecords = <A extends { readonly status: string }>(
	stdout: string,
	decode: (value: unknown) => Option.Option<A>,
	storeName: string,
	phase: "scan" | "read",
): Effect.Effect<ReadonlyArray<A>, SandboxError> => {
	if (stdout === "" || !stdout.endsWith("\n")) {
		return Effect.fail(
			new SandboxError({
				message: `Incomplete memory store ${phase} for '${storeName}': missing completion terminator.`,
			}),
		)
	}
	const lines = stdout.slice(0, -1).split("\n")
	const records: Array<A> = []
	for (const line of lines) {
		let parsed: unknown
		try {
			parsed = JSON.parse(line)
		} catch {
			return Effect.fail(
				new SandboxError({
					message: `Incomplete memory store ${phase} for '${storeName}': malformed JSON record.`,
				}),
			)
		}
		const decoded = decode(parsed)
		if (Option.isNone(decoded)) {
			return Effect.fail(
				new SandboxError({
					message: `Incomplete memory store ${phase} for '${storeName}': unexpected record shape.`,
				}),
			)
		}
		records.push(decoded.value)
	}
	if (records.at(-1)?.status !== "done") {
		return Effect.fail(
			new SandboxError({
				message: `Incomplete memory store ${phase} for '${storeName}': missing completion marker.`,
			}),
		)
	}
	return Effect.succeed(records.slice(0, -1))
}

const decodeMemoryBase64 = (
	storeName: string,
	relativePath: string,
	encoded: string,
): Effect.Effect<Uint8Array, SandboxError> => {
	const decoded = Base64.decode(encoded)
	if (Result.isFailure(decoded)) {
		return Effect.fail(
			new SandboxError({
				message: `Memory file '${storeName}/${relativePath}' returned invalid base64 payload.`,
			}),
		)
	}
	return Effect.succeed(new Uint8Array(decoded.success))
}

function tooLargeReason(storeName: string, relativePath: string): string {
	return `Memory file '${storeName}/${relativePath}' exceeds ${MAX_MEMORY_CONTENT_BYTES} bytes.`
}

const namedUpTo = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
	names.length > MAX_LEFT_OUT_NAMED
		? [...names.slice(0, MAX_LEFT_OUT_NAMED), `and ${names.length - MAX_LEFT_OUT_NAMED} more`]
		: names

const withNote = (
	result: WorkspaceToolResult,
	heading: string,
	lines: ReadonlyArray<string>,
): WorkspaceToolResult =>
	lines.length === 0
		? result
		: {
				...result,
				content: [...result.content, { type: "text", text: `${heading}\n${lines.join("\n")}` }],
			}

/** A command's result with a note after its output naming the memory files that were not saved. */
export const withNotSavedMemory = (
	result: WorkspaceToolResult,
	notSaved: ReadonlyArray<string>,
): WorkspaceToolResult =>
	withNote(result, "Not saved to memory; the store keeps what it had:", notSaved)

/** A command's result with a note after its output naming the mounted files that commands cannot see. */
export const withLeftOutMounts = (
	result: WorkspaceToolResult,
	leftOut: ReadonlyArray<string>,
): WorkspaceToolResult =>
	withNote(
		result,
		`Commands do not see these paths, because a file or folder name in each is longer than ${MAX_POSIX_SEGMENT_BYTES} bytes. The read tool still reaches them, and the edit tool those in memory:`,
		namedUpTo(leftOut),
	)

/**
 * Compares `/mnt/memory/<store>` regular files against the turn-start SHA-256 baseline and writes
 * changed or removed files back to persistent memory stores. A removed file may be the source of one
 * that could not be saved, in any store, so nothing is removed until everything is saved. Runs
 * unprivileged as `agent` using `O_NOFOLLOW` directory-descriptor traversal and bounded reads so
 * symlinks and oversized files cannot escape the mount or exhaust Durable Object memory.
 */
export const syncMemoryMountsBack = (
	sandbox: Sandbox,
	snapshot: SandboxMountSnapshot,
	writer: MemoryWriteBackPort,
): Effect.Effect<MemorySyncReport, SandboxError> =>
	Effect.gen(function* () {
		const written: Array<string> = []
		const deleted: Array<string> = []
		const skippedReadOnly: Array<string> = []
		const notSaved: Array<string> = []
		const keptAsWas: Array<MemoryStoreBaseline> = []
		let unchanged = 0
		let unanswered = false

		const scannedStores: Array<{
			readonly store: MemoryStoreBaseline
			readonly storeRoot: string
			readonly records: ReadonlyArray<Exclude<ScanRecord, { readonly status: "done" }>>
			readonly unsaved: ReadonlyArray<{ readonly path: string; readonly reason: string }>
		}> = []

		for (const store of snapshot.memoryStores) {
			if (store.access === "read_only") {
				skippedReadOnly.push(store.name)
				continue
			}
			if (!isSafeMountName(store.name)) {
				return yield* new SandboxError({
					message: `Invalid memory mount name: ${store.name}`,
				})
			}
			const storeRoot = `${MEMORY_MOUNT_ROOT}/${store.name}`
			const baselineJson = JSON.stringify(Object.fromEntries(store.hashes))
			const listing = yield* runMemorySyncScript(
				sandbox,
				[
					"scan",
					storeRoot,
					String(MAX_MEMORY_CONTENT_BYTES),
					String(MAX_MEMORY_SCAN_FILES),
					String(MAX_MEMORY_SCAN_VISITED_ENTRIES),
					String(MAX_MEMORY_SCAN_DEPTH),
					String(MAX_MEMORY_INLINE_BATCH_BYTES),
					String(MAX_MEMORY_SCAN_STDOUT_BYTES),
				],
				baselineJson,
			)
			const overLimit = overLimitReason(store.name, listing.exitCode)
			if (overLimit !== undefined) {
				notSaved.push(overLimit)
				keptAsWas.push(store)
				continue
			}
			if (listing.exitCode === MEMORY_FOLDER_MISSING) {
				keptAsWas.push(store)
				continue
			}
			if (listing.exitCode !== 0) {
				return yield* new SandboxError({
					message: `Failed to scan memory store '${store.name}' (exit ${listing.exitCode}): ${listing.stderr}`,
				})
			}
			const parsed = yield* parseJsonlRecords(
				listing.stdout,
				decodeScanRecordOption,
				store.name,
				"scan",
			)
			const records: Array<Exclude<ScanRecord, { readonly status: "done" }>> = []
			const unsaved: Array<{ readonly path: string; readonly reason: string }> = []
			const seen = new Set<string>()
			for (const record of parsed) {
				if (record.status === "done") {
					continue
				}
				if (record.status === "bad_name" || !isSafeMountRelativePath(record.path)) {
					unsaved.push({
						path: record.path,
						reason: `Memory path '${store.name}/${record.path}' has a name that is not valid UTF-8 text.`,
					})
					continue
				}
				if (record.status === "too_large") {
					unsaved.push({ path: record.path, reason: tooLargeReason(store.name, record.path) })
					continue
				}
				if (seen.has(record.path)) {
					return yield* new SandboxError({
						message: `Incomplete memory store scan for '${store.name}': duplicate path '${record.path}'.`,
					})
				}
				seen.add(record.path)
				records.push(record)
			}
			scannedStores.push({ store, storeRoot, records, unsaved })
		}

		const nextBaselines: Array<MemoryStoreBaseline> = [...keptAsWas]
		for (const store of snapshot.memoryStores) {
			if (store.access === "read_only") {
				nextBaselines.push(store)
			}
		}

		const missing: Array<{
			readonly store: string
			readonly path: string
			readonly hash: string
			readonly nextHashes: Map<string, string>
		}> = []
		const reasonUnwritten = (error: SandboxError | MemoryRefused) => {
			unanswered ||= error._tag === "SandboxError"
			return error.message
		}

		for (const { store, storeRoot, records, unsaved } of scannedStores) {
			const currentPaths = new Set<string>()
			const nextHashes = new Map<string, string>()
			const pendingReads: Array<{ readonly path: string; readonly size: number }> = []
			// A file that cannot be saved leaves the store's copy, if any, as it was.
			const keepStored = (relativePath: string, reason: string) => {
				notSaved.push(reason)
				currentPaths.add(relativePath)
				const stored = store.hashes.get(relativePath)
				if (stored !== undefined) {
					nextHashes.set(relativePath, stored)
				}
			}
			for (const { path, reason } of unsaved) {
				keepStored(path, reason)
			}

			const writeDecoded = (relativePath: string, bytes: Uint8Array) =>
				Effect.gen(function* () {
					currentPaths.add(relativePath)
					const nextHash = yield* Effect.promise(() => sha256Hex(new Uint8Array(bytes)))
					const baselineHash = store.hashes.get(relativePath) ?? null
					if (baselineHash === nextHash) {
						unchanged += 1
						nextHashes.set(relativePath, nextHash)
						return
					}
					const memory = memoryTextOf(store.name, relativePath, bytes)
					if (memory._tag === "NotSaved") {
						keepStored(relativePath, memory.reason)
						return
					}
					yield* writer.write(store.name, relativePath, memory.text, baselineHash).pipe(
						Effect.match({
							onSuccess: () => {
								nextHashes.set(relativePath, nextHash)
								written.push(`${store.name}/${relativePath}`)
							},
							onFailure: (error) => keepStored(relativePath, reasonUnwritten(error)),
						}),
					)
				})

			for (const record of records) {
				if (record.status === "unchanged") {
					const baselineHash = store.hashes.get(record.path) ?? null
					if (baselineHash !== null && baselineHash === record.sha256) {
						currentPaths.add(record.path)
						unchanged += 1
						nextHashes.set(record.path, baselineHash)
					} else {
						pendingReads.push({ path: record.path, size: MAX_MEMORY_CONTENT_BYTES })
					}
					continue
				}
				if (record.status === "inline") {
					const bytes = yield* decodeMemoryBase64(store.name, record.path, record.b64)
					yield* writeDecoded(record.path, bytes)
					continue
				}
				if (record.status === "changed") {
					pendingReads.push({
						path: record.path,
						size: Math.min(Math.max(0, record.size), MAX_MEMORY_CONTENT_BYTES),
					})
				}
			}

			while (pendingReads.length > 0) {
				const batch: Array<{ readonly path: string; readonly size: number }> = []
				let batchBytes = 0
				while (pendingReads.length > 0 && batch.length < MAX_MEMORY_READ_BATCH_FILES) {
					const next = pendingReads[0]
					if (
						next === undefined ||
						(batch.length > 0 && batchBytes + next.size > MAX_MEMORY_READ_BATCH_BYTES)
					) {
						break
					}
					pendingReads.shift()
					batch.push(next)
					batchBytes += next.size
				}
				const requestedPaths = batch.map((entry) => entry.path)
				const requestedSet = new Set(requestedPaths)
				const readResult = yield* runMemorySyncScript(
					sandbox,
					[
						"read",
						storeRoot,
						String(MAX_MEMORY_CONTENT_BYTES),
						String(MAX_MEMORY_READ_BATCH_BYTES),
					],
					JSON.stringify(requestedPaths),
				)
				if (readResult.exitCode !== 0) {
					return yield* new SandboxError({
						message: `Failed to read memory store '${store.name}' (exit ${readResult.exitCode}): ${readResult.stderr}`,
					})
				}
				const batchRecords = yield* parseJsonlRecords(
					readResult.stdout,
					decodeReadRecordOption,
					store.name,
					"read",
				)
				const handled = new Set<string>()
				const deferred: Array<{ readonly path: string; readonly size: number }> = []
				let madeProgress = false

				for (const item of batchRecords) {
					if (item.status === "done") {
						continue
					}
					if (!requestedSet.has(item.path) || handled.has(item.path)) {
						return yield* new SandboxError({
							message: `Incomplete memory store read for '${store.name}': unexpected entry '${item.path}'.`,
						})
					}
					handled.add(item.path)
					if (item.status === "deferred") {
						deferred.push({ path: item.path, size: MAX_MEMORY_CONTENT_BYTES })
						continue
					}
					madeProgress = true
					if (item.status === "too_large") {
						keepStored(item.path, tooLargeReason(store.name, item.path))
						continue
					}
					if (item.status === "skipped") {
						keepStored(
							item.path,
							`Memory file '${store.name}/${item.path}' changed while it was being saved.`,
						)
						continue
					}
					const bytes = yield* decodeMemoryBase64(store.name, item.path, item.b64)
					yield* writeDecoded(item.path, bytes)
				}

				if (handled.size !== requestedSet.size) {
					return yield* new SandboxError({
						message: `Incomplete memory store read for '${store.name}': missing expected entry.`,
					})
				}
				if (deferred.length > 0) {
					if (!madeProgress) {
						return yield* new SandboxError({
							message: `Failed to make progress reading memory store '${store.name}'.`,
						})
					}
					pendingReads.unshift(...deferred)
				}
			}

			for (const [path, hash] of store.hashes) {
				if (!currentPaths.has(path)) {
					missing.push({ store: store.name, path, hash, nextHashes })
				}
			}
			nextBaselines.push({ name: store.name, access: store.access, hashes: nextHashes })
		}

		if (notSaved.length > 0 && missing.length > 0) {
			for (const { path, hash, nextHashes } of missing) {
				nextHashes.set(path, hash)
			}
			const names = namedUpTo(missing.map(({ store, path }) => `'${store}/${path}'`))
			notSaved.push(
				`No memory was removed, because a command removes memories only when all its other changes are saved. Still in the store: ${names.join(", ")}.`,
			)
		} else {
			for (const { store, path, hash, nextHashes } of missing) {
				yield* writer.remove(store, path, hash).pipe(
					Effect.match({
						onSuccess: () => {
							deleted.push(`${store}/${path}`)
						},
						onFailure: (error) => {
							notSaved.push(reasonUnwritten(error))
							nextHashes.set(path, hash)
						},
					}),
				)
			}
		}

		return {
			written,
			deleted,
			unchanged,
			skippedReadOnly,
			notSaved,
			unanswered,
			nextSnapshot: { memoryStores: nextBaselines, writtenFiles: snapshot.writtenFiles },
		}
	})
