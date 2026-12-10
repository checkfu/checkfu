import * as BunServices from "@effect/platform-bun/BunServices"
import * as Config from "effect/Config"
import * as Option from "effect/Option"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import { parseViewShapeId, persistedShapes } from "./Shapes.ts"
import type { PersistedSchema, PersistedShape } from "./Shapes.ts"

export const PersistedLock = Schema.Struct({
	version: Schema.Literal(2),
	label: Schema.String.check(Schema.isMinLength(1)),
	cut_at: Schema.String,
	schemas: Schema.Record(Schema.String, Schema.String),
})
export type PersistedLock = typeof PersistedLock.Type

export const PersistedLockJson = Schema.fromJsonString(PersistedLock, { space: "\t" })

export const compareSchemas = (
	before: Readonly<Record<string, string>>,
	after: Readonly<Record<string, string>>,
) => {
	const changes = {
		added: new Array<string>(),
		removed: new Array<string>(),
		changed: new Array<string>(),
	}
	for (const id of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
		if (!Object.hasOwn(before, id)) {
			changes.added.push(id)
		} else if (!Object.hasOwn(after, id)) {
			changes.removed.push(id)
		} else if (before[id] !== after[id]) {
			changes.changed.push(id)
		}
	}
	return changes
}

const VIEW_RULE =
	"View rows are rebuilt from events. Bump the view's `version` when its state changes."

// A running view keeps rows written by the last deploy, so its state can change only with a higher version.
export const viewProblems = (
	locked: Readonly<Record<string, string>>,
	current: Readonly<Record<string, string>>,
): ReadonlyArray<string> => {
	const running = new Map(
		Object.keys(current).flatMap((id) => {
			const view = parseViewShapeId(id)
			return view === null ? [] : [[view.name, view.version] as const]
		}),
	)
	return Object.keys(locked).flatMap((id) => {
		const view = parseViewShapeId(id)
		if (view === null) {
			return []
		}
		if (Object.hasOwn(current, id)) {
			return current[id] === locked[id]
				? []
				: [
						`${id} changed without a new version, so existing rows keep the old state.\n  ${VIEW_RULE}`,
					]
		}
		const version = running.get(view.name)
		return version === undefined || version > view.version
			? []
			: [
					`${id} is locked and the view now runs at v${version}. A view's version only ever increases: rows written at v${view.version} are not rebuilt for an older version.`,
				]
	})
}

export const changedShapesSince = (label: string) => `Persisted shapes changed since "${label}".`

export class PersistedLockError extends Schema.TaggedError<
	PersistedLockError,
	{ readonly brand: unique symbol }
>()("PersistedLockError", {
	message: Schema.String,
}) {}

export const PersistedServicesLive = Layer.merge(BunServices.layer, Digest.layerWebCrypto)

export const LOCK_FILE_URL = new URL("../test/persisted/Persisted.lock.json", import.meta.url)

const textEncoder = new TextEncoder()

export interface PersistedShapeLike {
	readonly id: string
	readonly schema: PersistedSchema
}

export interface PersistedLockConfig {
	readonly lockFileUrl: URL
	readonly shapes: ReadonlyArray<PersistedShapeLike>
	readonly allowManagedDeploymentEnv?: boolean
}

export const schemaFingerprint = (
	shape: PersistedShapeLike,
): Effect.Effect<string, never, Digest.Digest> =>
	Effect.flatMap(Digest.Digest, (digest) =>
		digest.digestHex(
			Digest.sha256,
			textEncoder.encode(
				JSON.stringify(Schema.toJsonSchemaDocument(Schema.toCodecJson(shape.schema))),
			),
		),
	)

const currentSchemas = (shapes: ReadonlyArray<PersistedShapeLike>) =>
	Effect.forEach(shapes, (shape) =>
		Effect.map(schemaFingerprint(shape), (fingerprint) => [shape.id, fingerprint] as const),
	).pipe(
		Effect.map((entries) =>
			Object.fromEntries(entries.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
		),
	)

const ManagedSource = Schema.Struct({
	revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/)),
	baseline_sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
})

export const matchesManagedBaseline = (
	source: unknown,
	bytes: Uint8Array,
): Effect.Effect<boolean, never, Digest.Digest> =>
	Effect.gen(function* () {
		const metadata = Schema.decodeUnknownOption(ManagedSource)(source)
		if (Option.isNone(metadata)) {
			return false
		}
		const digest = yield* Digest.Digest
		return (yield* digest.digestHex(Digest.sha256, bytes)) === metadata.value.baseline_sha256
	})

export const makePersistedLock = (config: PersistedLockConfig) => {
	const allowManagedDeploymentEnv = config.allowManagedDeploymentEnv ?? false

	const lockFilePath: Effect.Effect<string, PersistedLockError, Path.Path> = Effect.flatMap(
		Path.Path,
		(path) =>
			path.fromFileUrl(config.lockFileUrl).pipe(
				Effect.mapError(
					(error) =>
						new PersistedLockError({
							message: `Cannot resolve Persisted.lock.json path: ${error.message}`,
						}),
				),
			),
	)

	const cutLock = (
		label: string,
		cutAt: string,
		shapes: ReadonlyArray<PersistedShapeLike> = config.shapes,
	): Effect.Effect<PersistedLock, never, Digest.Digest> =>
		Effect.map(currentSchemas(shapes), (schemas) => ({
			version: 2 as const,
			label,
			cut_at: cutAt,
			schemas,
		}))

	const readLockFile: Effect.Effect<
		PersistedLock,
		PersistedLockError,
		FileSystem.FileSystem | Path.Path
	> = Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem
		const file = yield* lockFilePath
		const content = yield* fs.readFileString(file).pipe(
			Effect.mapError(
				(error) =>
					new PersistedLockError({
						message: `Failed to read Persisted.lock.json: ${error.message}`,
					}),
			),
		)
		return yield* Schema.decodeEffect(PersistedLockJson)(content).pipe(
			Effect.mapError(
				(error) =>
					new PersistedLockError({
						message: `Persisted.lock.json is not a version 2 lock: ${error.message}`,
					}),
			),
		)
	})

	const writeLockFile = (
		lock: PersistedLock,
	): Effect.Effect<void, PersistedLockError, FileSystem.FileSystem | Path.Path> =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem
			const file = yield* lockFilePath
			const encoded = yield* Schema.encodeEffect(PersistedLockJson)(lock).pipe(
				Effect.mapError(
					(error) =>
						new PersistedLockError({
							message: `Failed to encode Persisted.lock.json: ${error.message}`,
						}),
				),
			)
			yield* fs.writeFileString(file, `${encoded}\n`).pipe(
				Effect.mapError(
					(error) =>
						new PersistedLockError({
							message: `Failed to write Persisted.lock.json: ${error.message}`,
						}),
				),
			)
		})

	const shipBlockers = (
		lock: PersistedLock,
		shapes: ReadonlyArray<PersistedShapeLike> = config.shapes,
	): Effect.Effect<ReadonlyArray<string>, never, Digest.Digest> =>
		Effect.gen(function* () {
			const current = yield* currentSchemas(shapes)
			const changes = compareSchemas(lock.schemas, current)
			return [
				...viewProblems(lock.schemas, current),
				...(Object.values(changes).every((ids) => ids.length === 0)
					? []
					: [changedShapesSince(lock.label)]),
			]
		})

	const lockIsCommitted: Effect.Effect<
		boolean,
		never,
		ChildProcessSpawner.ChildProcessSpawner | Path.Path | FileSystem.FileSystem | Digest.Digest
	> = Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
		const file = yield* lockFilePath.pipe(Effect.orElseSucceed(() => null))
		if (file === null) {
			return false
		}
		if (
			allowManagedDeploymentEnv &&
			(yield* Config.Boolean("CHECKFU_MANAGED_DEPLOYMENT").pipe(
				Config.withDefault(false),
				Effect.orElseSucceed(() => false),
			))
		) {
			const fs = yield* FileSystem.FileSystem
			const path = yield* Path.Path
			return yield* Effect.gen(function* () {
				const source = yield* fs.readFileString(
					path.resolve(path.dirname(file), "../../../../.checkfu/source.json"),
				)
				const metadata = yield* Schema.decodeEffect(Schema.fromJsonString(ManagedSource))(source)
				return yield* matchesManagedBaseline(metadata, yield* fs.readFile(file))
			}).pipe(Effect.orElseSucceed(() => false))
		}
		const git = (...args: ReadonlyArray<string>) =>
			spawner
				.exitCode(
					ChildProcess.make("git", [...args, "--", file], {
						stdin: "ignore",
						stdout: "ignore",
						stderr: "ignore",
					}),
				)
				.pipe(
					Effect.map((code) => code === 0),
					Effect.orElseSucceed(() => false),
				)
		return (yield* git("ls-files", "--error-unmatch")) && (yield* git("diff", "--quiet", "HEAD"))
	})

	const checkShippedBaseline: Effect.Effect<
		void,
		PersistedLockError,
		FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest
	> = Effect.gen(function* () {
		const blockers = yield* readLockFile.pipe(
			Effect.flatMap(shipBlockers),
			Effect.catchTag("PersistedLockError", (error) => Effect.succeed([error.message])),
		)
		const uncommitted = (yield* lockIsCommitted)
			? []
			: ["Persisted.lock.json has uncommitted changes."]
		if (blockers.length + uncommitted.length > 0) {
			return yield* new PersistedLockError({
				message: `Production deploy refused:\n${[...blockers, ...uncommitted].map((blocker) => `  - ${blocker}`).join("\n")}\nRun \`bun run persisted:cut\`, commit Persisted.lock.json, then deploy.`,
			})
		}
	})

	const requireShippedBaseline: Effect.Effect<void> = checkShippedBaseline.pipe(
		Effect.provide(PersistedServicesLive),
		Effect.orDie,
	)

	return {
		LOCK_FILE_URL: config.lockFileUrl,
		cutLock,
		readLockFile,
		writeLockFile,
		shipBlockers,
		checkShippedBaseline,
		requireShippedBaseline,
	} as const
}

const defaultLock = makePersistedLock({
	lockFileUrl: LOCK_FILE_URL,
	shapes: persistedShapes,
	allowManagedDeploymentEnv: true,
})

export const cutLock = (
	label: string,
	cutAt: string,
	shapes: ReadonlyArray<PersistedShape> = persistedShapes,
): Effect.Effect<PersistedLock, never, Digest.Digest> => defaultLock.cutLock(label, cutAt, shapes)

export const readLockFile = defaultLock.readLockFile
export const writeLockFile = defaultLock.writeLockFile

export const shipBlockers = (
	lock: PersistedLock,
	shapes: ReadonlyArray<PersistedShape> = persistedShapes,
): Effect.Effect<ReadonlyArray<string>, never, Digest.Digest> =>
	defaultLock.shipBlockers(lock, shapes)

export const checkShippedBaseline = defaultLock.checkShippedBaseline
export const requireShippedBaseline = defaultLock.requireShippedBaseline
