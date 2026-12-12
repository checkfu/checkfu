import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, SKILL_MOUNT_ROOT } from "@checkfu/domain/Session"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SandboxError } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import type { SessionArtifacts } from "./SessionArtifacts.ts"
import type { SessionMemory } from "./SessionMemory.ts"

const AGENT_UNIX_USER = "agent"
const READ_CHUNK_BYTES = 256 * 1024
const textDecoder = new TextDecoder()

export interface MaterializedSkill {
	readonly name: string
	readonly content: string
	readonly files?: ReadonlyArray<MaterializedFile>
}

const MOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const MAX_POSIX_SEGMENT_BYTES = 255
const textEncoder = new TextEncoder()
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

const fitsPosixPathSegments = (relativePath: string): boolean =>
	relativePath
		.split("/")
		.every((segment) => textEncoder.encode(segment).byteLength <= MAX_POSIX_SEGMENT_BYTES)

export interface MaterializedFile {
	readonly relativePath: string
	readonly content: string | Uint8Array
}

export interface MaterializedMountEntry {
	readonly name: string
	readonly files: ReadonlyArray<MaterializedFile>
}

export interface MaterializedMemoryStore {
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
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						if (file.path === "SKILL.md") {
							skillContent = textDecoder.decode(bytes)
						} else {
							extra.push({ relativePath: file.path, content: bytes })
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
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						uploads.push({ relativePath: file.path, content: bytes })
					}
					continue
				}
				if (mountPath.startsWith(`${ARTIFACT_MOUNT_ROOT}/`)) {
					const name = mountPath.slice(ARTIFACT_MOUNT_ROOT.length + 1)
					const files = await artifacts.files(mountPath, null)
					const materialized: Array<MaterializedFile> = []
					for (const file of files) {
						const bytes = await readAllArtifactBytes(artifacts, mountPath, file.path, file.size)
						materialized.push({ relativePath: file.path, content: bytes })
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

export const makeSessionMemoryWriteBack = (memory: SessionMemory): MemoryWriteBackPort => ({
	write: (storeName, relativePath, content, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				if (expectedSha256 === null) {
					const outcome = await memory.write(storeName, memoryPath, content, true)
					if (!outcome.ok) {
						throw new Error(outcome.message)
					}
					return
				}
				if (memory.replace === undefined) {
					throw new Error(
						`Baseline CAS replacement is unavailable for memory '${storeName}/${relativePath}'.`,
					)
				}
				const outcome = await memory.replace(storeName, memoryPath, content, expectedSha256)
				if (!outcome.ok) {
					throw new Error(outcome.message)
				}
			},
			catch: (cause) =>
				new SandboxError({
					message: `Failed to write memory '${storeName}/${relativePath}': ${String(cause)}`,
				}),
		}),
	remove: (storeName, relativePath, expectedSha256) =>
		Effect.tryPromise({
			try: async () => {
				const memoryPath = toCanonicalMemoryPath(relativePath)
				const outcome = await memory.remove(storeName, memoryPath, expectedSha256)
				if (!outcome.ok && outcome.code !== "ENOENT") {
					throw new Error(outcome.message)
				}
			},
			catch: (cause) =>
				new SandboxError({
					message: `Failed to remove memory '${storeName}/${relativePath}': ${String(cause)}`,
				}),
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
	readonly snapshot: SandboxMountSnapshot | undefined
}

const decodePersistedMountStateOption = Schema.decodeUnknownOption(PersistedMountStateSchema)

export const encodePersistedMountState = (
	materialized: boolean,
	snapshot: SandboxMountSnapshot | undefined,
): PersistedMountState => ({
	materialized,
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
	const decoded = decodePersistedMountStateOption(raw)
	if (Option.isNone(decoded)) {
		return { materialized: false, snapshot: undefined }
	}
	const { materialized, snapshot } = decoded.value
	if (snapshot === null || snapshot.memoryStores.length === 0) {
		return { materialized, snapshot: undefined }
	}
	return {
		materialized,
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
	) => Effect.Effect<void, SandboxError>
	readonly remove: (
		storeName: string,
		relativePath: string,
		expectedSha256: string,
	) => Effect.Effect<void, SandboxError>
}

export interface MemorySyncReport {
	readonly written: ReadonlyArray<string>
	readonly deleted: ReadonlyArray<string>
	readonly unchanged: number
	readonly skippedReadOnly: ReadonlyArray<string>
	readonly nextSnapshot: SandboxMountSnapshot
}

const isSafeMountName = (name: string): boolean => MOUNT_NAME_PATTERN.test(name)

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

const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
	const copy = new Uint8Array(bytes.byteLength)
	copy.set(bytes)
	const digest = await crypto.subtle.digest("SHA-256", copy)
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const parentDirectoryOf = (path: string): string => {
	const slash = path.lastIndexOf("/")
	return slash <= 0 ? "/" : path.slice(0, slash)
}

const ensureFileWritten = (
	sandbox: Sandbox,
	path: string,
	content: string | Uint8Array,
	mode: string,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		yield* sandbox.exec(["mkdir", "-p", "--", parentDirectoryOf(path)])
		yield* sandbox.writeFile(path, content)
		yield* sandbox.exec(["chmod", mode, "--", path])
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
		for (const dir of collectDirectoriesUnder(root, filePaths)) {
			yield* sandbox.exec(["chmod", "0555", "--", dir])
		}
		yield* sandbox.exec(["chown", "-R", "root:root", "--", root])
	})

const setWritableDirectoryModes = (
	sandbox: Sandbox,
	root: string,
	filePaths: ReadonlyArray<string>,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		for (const dir of collectDirectoriesUnder(root, filePaths)) {
			yield* sandbox.exec(["chmod", "0775", "--", dir])
		}
		yield* sandbox.exec([
			"sh",
			"-c",
			'if id -u "$1" >/dev/null 2>&1; then chown -R "$1:$1" -- "$2"; fi',
			"sh",
			AGENT_UNIX_USER,
			root,
		])
	})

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
			const skillFilePaths: Array<string> = []
			for (const skill of skills) {
				assertSafeMountName("skill", skill.name)
				const skillRoot = `${SKILL_MOUNT_ROOT}/${skill.name}`
				const skillMd = `${skillRoot}/SKILL.md`
				yield* ensureFileWritten(sandbox, skillMd, skill.content, "0444")
				skillFilePaths.push(skillMd)
				writtenFiles += 1
				for (const extra of skill.files ?? []) {
					assertSafeRelativePath(`skill '${skill.name}'`, extra.relativePath)
					if (!fitsPosixPathSegments(extra.relativePath)) {
						continue
					}
					const extraPath = `${skillRoot}/${extra.relativePath}`
					yield* ensureFileWritten(sandbox, extraPath, extra.content, "0444")
					skillFilePaths.push(extraPath)
					writtenFiles += 1
				}
			}
			yield* lockReadOnlyTree(sandbox, SKILL_MOUNT_ROOT, skillFilePaths)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", SKILL_MOUNT_ROOT])
		}

		const uploads = input.uploads ?? []
		if (uploads.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", FILE_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", FILE_MOUNT_ROOT])
			const uploadPaths: Array<string> = []
			for (const upload of uploads) {
				assertSafeRelativePath("session upload", upload.relativePath)
				if (!fitsPosixPathSegments(upload.relativePath)) {
					continue
				}
				const uploadPath = `${FILE_MOUNT_ROOT}/${upload.relativePath}`
				yield* ensureFileWritten(sandbox, uploadPath, upload.content, "0444")
				uploadPaths.push(uploadPath)
				writtenFiles += 1
			}
			yield* lockReadOnlyTree(sandbox, FILE_MOUNT_ROOT, uploadPaths)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", FILE_MOUNT_ROOT])
		}

		const artifacts = input.artifacts ?? []
		if (artifacts.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", ARTIFACT_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", ARTIFACT_MOUNT_ROOT])
			const artifactPaths: Array<string> = []
			for (const artifact of artifacts) {
				assertSafeMountName("artifact", artifact.name)
				const artifactRoot = `${ARTIFACT_MOUNT_ROOT}/${artifact.name}`
				yield* sandbox.exec(["mkdir", "-p", "--", artifactRoot])
				artifactPaths.push(`${artifactRoot}/.keep`)
				for (const file of artifact.files) {
					assertSafeRelativePath(`artifact '${artifact.name}'`, file.relativePath)
					if (!fitsPosixPathSegments(file.relativePath)) {
						continue
					}
					const artifactPath = `${artifactRoot}/${file.relativePath}`
					yield* ensureFileWritten(sandbox, artifactPath, file.content, "0444")
					artifactPaths.push(artifactPath)
					writtenFiles += 1
				}
			}
			yield* lockReadOnlyTree(sandbox, ARTIFACT_MOUNT_ROOT, artifactPaths)
		} else if (input.cleanMissing === true) {
			yield* sandbox.exec(["rm", "-rf", "--", ARTIFACT_MOUNT_ROOT])
		}

		const memoryStores = input.memoryStores ?? []
		const baselines: Array<MemoryStoreBaseline> = []
		if (memoryStores.length > 0) {
			yield* sandbox.exec(["rm", "-rf", "--", MEMORY_MOUNT_ROOT])
			yield* sandbox.exec(["mkdir", "-p", "--", MEMORY_MOUNT_ROOT])
			for (const store of memoryStores) {
				assertSafeMountName("memory", store.name)
				const storeRoot = `${MEMORY_MOUNT_ROOT}/${store.name}`
				yield* sandbox.exec(["mkdir", "-p", "--", storeRoot])
				const hashes = new Map<string, string>()
				const mode = store.access === "read_only" ? "0444" : "0664"
				const storePaths: Array<string> = []
				for (const file of store.files) {
					assertSafeRelativePath(`memory '${store.name}'`, file.relativePath)
					const bytes = toBytes(file.content)
					const hash = yield* Effect.promise(() => sha256Hex(bytes))
					hashes.set(file.relativePath, hash)
					const filePath = `${storeRoot}/${file.relativePath}`
					yield* ensureFileWritten(sandbox, filePath, bytes, mode)
					storePaths.push(filePath)
					writtenFiles += 1
				}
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

const decodeStrictMemoryUtf8 = (
	storeName: string,
	relativePath: string,
	bytes: Uint8Array,
): Effect.Effect<string, SandboxError> => {
	if (bytes.byteLength > MAX_MEMORY_CONTENT_BYTES) {
		return Effect.fail(
			new SandboxError({
				message: `Memory file '${storeName}/${relativePath}' exceeds ${MAX_MEMORY_CONTENT_BYTES} bytes.`,
			}),
		)
	}
	try {
		return Effect.succeed(strictUtf8Decoder.decode(bytes))
	} catch {
		return Effect.fail(
			new SandboxError({
				message: `Memory file '${storeName}/${relativePath}' is not valid UTF-8 text.`,
			}),
		)
	}
}

/**
 * Compares `/mnt/memory/<store>` regular files against the turn-start SHA-256 baseline and writes
 * changed or removed files back to persistent memory stores. Ignores symlinks and read-only stores.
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
		let unchanged = 0

		const scannedStores: Array<{
			readonly store: MemoryStoreBaseline
			readonly storeRoot: string
			readonly entries: ReadonlyArray<string>
		}> = []

		for (const store of snapshot.memoryStores) {
			if (store.access === "read_only") {
				skippedReadOnly.push(store.name)
				continue
			}
			const storeRoot = `${MEMORY_MOUNT_ROOT}/${store.name}`
			const listing = yield* sandbox.exec([
				"find",
				"-P",
				storeRoot,
				"-mindepth",
				"1",
				"-type",
				"f",
				"-print0",
			])
			if (listing.exitCode !== 0) {
				return yield* new SandboxError({
					message: `Failed to scan memory store '${store.name}' (exit ${listing.exitCode}): ${listing.stderr}`,
				})
			}
			if (listing.stdout !== "" && !listing.stdout.endsWith("\0")) {
				return yield* new SandboxError({
					message: `Incomplete memory store scan for '${store.name}': missing NUL terminator.`,
				})
			}
			const entries = listing.stdout === "" ? [] : listing.stdout.slice(0, -1).split("\0")
			scannedStores.push({ store, storeRoot, entries })
		}

		const nextBaselines: Array<MemoryStoreBaseline> = []
		for (const store of snapshot.memoryStores) {
			if (store.access === "read_only") {
				nextBaselines.push(store)
			}
		}
		for (const { store, storeRoot, entries } of scannedStores) {
			const currentPaths = new Set<string>()
			const nextHashes = new Map<string, string>()
			const prefix = `${storeRoot}/`
			for (const entry of entries) {
				if (entry === "" || !entry.startsWith(prefix)) {
					continue
				}
				const relativePath = entry.slice(prefix.length)
				if (!isSafeMountRelativePath(relativePath)) {
					continue
				}
				currentPaths.add(relativePath)
				const bytes = yield* sandbox.readFile(entry)
				const nextHash = yield* Effect.promise(() => sha256Hex(bytes))
				const baselineHash = store.hashes.get(relativePath) ?? null
				if (baselineHash === nextHash) {
					unchanged += 1
					nextHashes.set(relativePath, nextHash)
					continue
				}
				const text = yield* decodeStrictMemoryUtf8(store.name, relativePath, bytes)
				yield* writer.write(store.name, relativePath, text, baselineHash)
				nextHashes.set(relativePath, nextHash)
				written.push(`${store.name}/${relativePath}`)
			}

			for (const [previousPath, previousHash] of store.hashes.entries()) {
				if (!currentPaths.has(previousPath)) {
					yield* writer.remove(store.name, previousPath, previousHash)
					deleted.push(`${store.name}/${previousPath}`)
				}
			}
			nextBaselines.push({ name: store.name, access: store.access, hashes: nextHashes })
		}

		return {
			written,
			deleted,
			unchanged,
			skippedReadOnly,
			nextSnapshot: { memoryStores: nextBaselines, writtenFiles: snapshot.writtenFiles },
		}
	})
