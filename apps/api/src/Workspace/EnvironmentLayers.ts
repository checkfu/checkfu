import { SETUP_PACKAGE_MANAGERS } from "@checkfu/authoring/environment-setup"
import { EnvironmentBuild } from "@checkfu/sdk/Schemas"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { sha256Hex } from "../Sha256Hex.ts"
import { ENVIRONMENT_LAYER_ROOT } from "../Artifacts/ArtifactBucket.ts"
import type { Sandbox, MachineBoot } from "../Sandbox/Sandboxes.ts"
import { SETUP_STATE, runSetup } from "./MachineSetup.ts"
import type { MachineSetupPlan, SetupOutcome, SetupStepName } from "./MachineSetup.ts"
import { inPieces } from "./RepoWorkspaceDisk.ts"

const LAYER_FORMAT = 1
const TAIL_LENGTH = 4096
const PART_BYTES = 2 * 1024 * 1024
const LAYER_MS = 15 * 60 * 1000
const BUILD_SUFFIX = "/layer-build"
const MARKER = "/var/lib/checkfu-layer-start"
/** Where a machine keeps its base image's fingerprint, read once before its first setup. */
const BASE_IMAGE_RECORD = "/var/lib/checkfu-base-image"
const STAGING = "/tmp/checkfu-layer-"
const PRUNED = [
	"/proc",
	"/sys",
	"/dev",
	"/run",
	`${STAGING}*`,
	"/workspace",
	"/mnt",
	"/var/log",
	"/var/cache/apt",
	"/var/lib/apt/lists",
	SETUP_STATE,
	`${SETUP_STATE}.lock`,
	MARKER,
	BASE_IMAGE_RECORD,
]

const run = <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> =>
	Effect.runPromise(effect, signal === undefined ? undefined : { signal })

// Setup changes packages and /usr/local, so the fingerprint is read once, before the first setup,
// and kept: a later setup is then matched to the base the machine started from.
const FINGERPRINT = `record=$1
if [ -s "$record" ]; then cat -- "$record"; exit; fi
fingerprint=$({ cat /etc/os-release; uname -m; dpkg-query -W -f='\${Package}=\${Version}\\n'; ls -ln --time-style=+%s /usr/local/bin /usr/local/lib; } 2>/dev/null | sha256sum | cut -c1-64)
mkdir -p -- "\${record%/*}" && printf '%s\\n' "$fingerprint" > "$record"
printf '%s\\n' "$fingerprint"`

// Package managers keep the modification times recorded in their archives, so a layer takes the
// files whose status changed after the marker: every file setup created, replaced or modified.
const CAPTURE = `marker=$1; staging=$2; bytes=$3
mkdir -p -- "$staging" || exit 1
find / -mindepth 1 -xdev \\( ${PRUNED.map((path) => `-path '${path}'`).join(" -o ")} \\) -prune -o -cnewer "$marker" -printf '%P\\0' |
	tar -c --numeric-owner -C / --null --no-recursion -T - | zstd -q -3 | split -b "$bytes" -a 6 -d - "$staging/"
codes=("\${PIPESTATUS[@]}")
for code in "\${codes[@]}"; do [ "$code" -eq 0 ] || exit 1; done
ls "$staging" | wc -l`

const RESTORE = `cat "$1"/* | zstd -dc | tar -x -C / --numeric-owner -p
for code in "\${PIPESTATUS[@]}"; do [ "$code" -eq 0 ] || exit 1; done
[ ! -e /etc/ld.so.preload ] && [ ! -L /etc/ld.so.preload ] || exit 1
ldconfig 2>/dev/null || true`

// Reads the archive without writing it, so a full disk cannot make a good one look damaged. Fewer
// bytes than were sent are the machine's fault, not the layer's.
const TEST_ARCHIVE = `[ "$(cat "$1"/* | wc -c)" -eq "$2" ] || exit 0
cat "$1"/* | LC_ALL=C zstd -tq`
const DAMAGED_ARCHIVE =
	/premature end|unexpected end of file|doesn't match checksum|unsupported format|corrupt/iu

/** Stored description of a finished environment layer, written after all of its parts. */
export const LayerManifest = Schema.Struct({
	format: Schema.Literal(LAYER_FORMAT),
	generation: Schema.optionalKey(Schema.String),
	parts: Schema.Int,
	bytes: Schema.Int,
	seconds: Schema.Finite,
})
/** Stored description of a finished environment layer. */
export type LayerManifest = typeof LayerManifest.Type

/** Stored record of a layer whose build failed, and when it may be built again. */
const LayerFailure = Schema.Struct({
	step: Schema.Literals(["start", ...SETUP_PACKAGE_MANAGERS, "script"]),
	tail: Schema.String,
	failures: Schema.Int,
	retry_at: Schema.Int,
})
/** Stored record of a layer whose build failed. */
type LayerFailure = typeof LayerFailure.Type

const StoredSnapshot = Schema.Struct({
	id: Schema.NonEmptyString,
	image: Schema.NonEmptyString,
	fingerprint: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
	generation: Schema.NonEmptyString,
})
type StoredSnapshot = typeof StoredSnapshot.Type
const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(StoredSnapshot))

/** Object storage holding environment layers. */
export interface LayerStore {
	readonly snapshot: (key: string) => Promise<StoredSnapshot | null>
	readonly writeSnapshot: (key: string, snapshot: StoredSnapshot) => Promise<void>
	readonly forgetSnapshot: (key: string) => Promise<void>
	readonly status: (key: string) => Promise<EnvironmentBuild | null>
	readonly setStatus: (key: string, build: EnvironmentBuild) => Promise<void>
	readonly manifest: (prefix: string) => Promise<LayerManifest | null>
	readonly failure: (prefix: string) => Promise<LayerFailure | null>
	readonly writeFailure: (prefix: string, failure: LayerFailure) => Promise<void>
	readonly clearFailure: (prefix: string) => Promise<void>
	/** Takes the one right to build a layer again, or returns null while another session holds it. */
	readonly claimRepair: (prefix: string) => Promise<string | null>
	/** Gives a claim back, unless another session took it over. */
	readonly releaseRepair: (prefix: string, claim: string) => Promise<void>
	readonly readPart: (prefix: string, part: number) => Promise<Uint8Array>
	readonly writePart: (prefix: string, part: number, bytes: Uint8Array) => Promise<void>
	readonly writeManifest: (prefix: string, manifest: LayerManifest) => Promise<void>
}

/** A stored layer lost a part, as when its objects expire one by one, or cannot be read. */
class LayerDamaged extends Data.TaggedError("LayerDamaged")<{
	readonly message: string
}> {}

interface StoredObject {
	readonly etag: string
	readonly size: number
	readonly uploaded: Date
}

/** The object operations a layer store is made of. */
export interface LayerObjects {
	readonly read: (key: string) => Promise<Uint8Array | null>
	readonly write: (key: string, bytes: Uint8Array) => Promise<void>
	readonly remove: (key: string) => Promise<void>
	readonly head: (key: string) => Promise<StoredObject | null>
	/** Writes only while the object still has this etag, or none is there. Returns the new etag. */
	readonly writeIf: (key: string, body: string, etag: string | null) => Promise<string | null>
}

const decodeBuild = Schema.decodeUnknownSync(Schema.fromJsonString(EnvironmentBuild))
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(LayerManifest))
const decodeFailure = Schema.decodeUnknownSync(Schema.fromJsonString(LayerFailure))
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

/** A layer store over plain object storage. */
export const layerStoreOf = (objects: LayerObjects): LayerStore => {
	const decoded = async <A>(key: string, decode: (text: string) => A): Promise<A | null> => {
		const bytes = await objects.read(key)
		return bytes === null ? null : decode(new TextDecoder().decode(bytes))
	}
	return {
		status: (key) => decoded(key, decodeBuild),
		setStatus: (key, build) => objects.write(key, json(build)),
		snapshot: (key) => decoded(key, decodeSnapshot),
		writeSnapshot: (key, snapshot) => objects.write(key, json(snapshot)),
		forgetSnapshot: (key) => objects.remove(key),
		manifest: (prefix) => decoded(layerManifestKey(prefix), decodeManifest),
		failure: (prefix) => decoded(layerFailureKey(prefix), decodeFailure),
		writeFailure: (prefix, failure) => objects.write(layerFailureKey(prefix), json(failure)),
		clearFailure: (prefix) => objects.remove(layerFailureKey(prefix)),
		claimRepair: async (prefix) => {
			const key = layerRepairKey(prefix)
			const held = await objects.head(key)
			const free =
				held === null || held.size === 0 || Date.now() - held.uploaded.getTime() >= REPAIR_LOST_MS
			return free ? objects.writeIf(key, crypto.randomUUID(), held?.etag ?? null) : null
		},
		// R2 deletes without a condition, so a claim given back stays as an empty object.
		releaseRepair: async (prefix, claim) => {
			await objects.writeIf(layerRepairKey(prefix), "", claim)
		},
		readPart: async (prefix, part) => {
			const bytes = await objects.read(layerPartKey(prefix, part))
			if (bytes === null) {
				throw new LayerDamaged({
					message: `Part ${part} of the environment layer at ${prefix} is missing.`,
				})
			}
			return bytes
		},
		writePart: (prefix, part, bytes) => objects.write(layerPartKey(prefix, part), bytes),
		writeManifest: (prefix, manifest) => objects.write(layerManifestKey(prefix), json(manifest)),
	}
}

/** Where the parts and manifest of one environment layer live. */
export const layerPrefix = (environmentId: string, plan: string, fingerprint: string): string =>
	`${ENVIRONMENT_LAYER_ROOT}${environmentId}/${plan}/${fingerprint}/`

/** Name of the stored object holding one part of a layer. */
const layerPartKey = (prefix: string, part: number): string =>
	`${prefix}part-${String(part).padStart(6, "0")}`

/** Name of the stored object holding a layer's manifest. */
const layerManifestKey = (prefix: string): string => `${prefix}manifest.json`

/** Name of the stored object recording a layer's failed build. */
const layerFailureKey = (prefix: string): string => `${prefix}failure.json`

/** Name of the stored object that says a layer is being built again. */
const layerRepairKey = (prefix: string): string => `${prefix}repair`

/** Content digest of what setup installs; equal plans share one layer. */
export const planDigest = async (plan: MachineSetupPlan): Promise<string> => {
	const canonical = JSON.stringify({
		format: LAYER_FORMAT,
		setupUser: "agent",
		apt: plan.packages?.apt ?? [],
		npm: plan.packages?.npm ?? [],
		pip: plan.packages?.pip ?? [],
		...((plan.packages?.cargo ?? []).length === 0 ? {} : { cargo: plan.packages?.cargo }),
		...((plan.packages?.go ?? []).length === 0 ? {} : { go: plan.packages?.go }),
		script: plan.script ?? null,
		...(plan.env === undefined
			? {}
			: { env: Object.entries(plan.env).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) }),
	})
	return sha256Hex(canonical)
}

// Setup stops after five minutes and packing after LAYER_MS, so a build this old lost its builder.
const BUILD_LOST_MS = 2 * LAYER_MS
// Others wait for a repair, so one whose session was lost is given up sooner. A repair that takes
// longer than this costs a second build, not a wrong layer: each build writes parts of its own.
const REPAIR_LOST_MS = 10 * 60 * 1000
const INTERRUPTED_BUILD = {
	state: "failed",
	error_code: "start",
	log_tail: "The build was interrupted or the machine was unavailable.",
} as const

const buildKey = async (id: string, plan: MachineSetupPlan) =>
	`${ENVIRONMENT_LAYER_ROOT}${id}/${await planDigest(plan)}/build.json`

/** The last build of exactly this setup, independent of any session. */
export const layerStatus = async (
	store: LayerStore,
	id: string,
	plan: MachineSetupPlan,
): Promise<EnvironmentBuild> => {
	const build = await store.status(await buildKey(id, plan))
	if (build?.state === "pending") {
		const lost = Date.parse(build.started_at) + BUILD_LOST_MS
		if (Date.now() >= lost) {
			return {
				...INTERRUPTED_BUILD,
				started_at: build.started_at,
				finished_at: new Date(lost).toISOString(),
			}
		}
	}
	return build ?? { state: "never_built", started_at: null, finished_at: null }
}

// A shorter value, like 1 or true, is no secret, and hiding it makes the log unreadable.
const SHORTEST_HIDDEN_VALUE = 6

const logTail = (text: string, env: Readonly<Record<string, string>>) => {
	let clean = text
	// The longest first, so that a value inside another one does not leave the rest of it readable.
	const hidden = Object.values(env)
		.filter((value) => value.length >= SHORTEST_HIDDEN_VALUE)
		.toSorted((a, b) => b.length - a.length)
	for (const value of hidden) {
		clean = clean.replaceAll(value, "[redacted]")
	}
	const bytes = new TextEncoder().encode(clean)
	let start = Math.max(0, bytes.length - TAIL_LENGTH)
	while (((bytes[start] ?? 0) & 0xc0) === 0x80) {
		start += 1
	}
	return new TextDecoder().decode(bytes.subarray(start))
}

/** Record startup failures as well as failures inside setup, without exposing host errors. */
export const trackLayerBuild = async (
	store: LayerStore,
	id: string,
	plan: MachineSetupPlan,
	env: Readonly<Record<string, string>>,
	build: () => Promise<LayerBuildOutcome | undefined>,
) => {
	const key = await buildKey(id, plan)
	const started_at = new Date().toISOString()
	await store.setStatus(key, { state: "pending", started_at, finished_at: null })
	let result: LayerBuildOutcome | undefined
	try {
		result = await build()
		return result
	} finally {
		const times = { started_at, finished_at: new Date().toISOString() }
		await store.setStatus(
			key,
			result?.ok === true
				? { state: "ready", ...times }
				: result === undefined
					? { ...INTERRUPTED_BUILD, ...times }
					: {
							state: "failed",
							...times,
							error_code: result.step,
							log_tail: logTail(result.tail, env),
						},
		)
	}
}

/** Digest of a machine's base image as it is before setup; a layer only restores onto the same base. */
export const baseFingerprint = async (
	sandbox: Sandbox,
	signal?: AbortSignal,
	record: string = BASE_IMAGE_RECORD,
): Promise<string> => {
	const ran = await run(
		sandbox.exec(["bash", "-c", FINGERPRINT, "bash", record], { timeout: 30_000 }),
		signal,
	)
	const fingerprint = ran.stdout.trim()
	if (ran.exitCode !== 0 || !/^[0-9a-f]{64}$/u.test(fingerprint)) {
		throw new Error(`Could not read the machine's base image: ${ran.stderr.trim()}`)
	}
	return fingerprint
}

/** Outcome of building a layer in a machine of its own. */
export type LayerBuildOutcome =
	| { readonly ok: true; readonly fingerprint: string; readonly manifest: LayerManifest }
	| { readonly ok: false; readonly step: SetupStepName; readonly tail: string }

/**
 * Runs setup in a fresh machine and stores every file it changed as the layer for that machine's
 * base image. The manifest is written last, so a layer either exists whole or not at all.
 */
export const buildLayer = async (
	sandbox: Sandbox,
	plan: MachineSetupPlan,
	options: {
		readonly environmentId: string
		readonly rebuild?: boolean
		readonly store: LayerStore
		readonly now: () => number
		readonly env?: Readonly<Record<string, string>>
		readonly signal?: AbortSignal
	},
): Promise<LayerBuildOutcome | undefined> => {
	const started = options.now()
	const fingerprint = await baseFingerprint(sandbox, options.signal)
	const prefix = layerPrefix(options.environmentId, await planDigest(plan), fingerprint)
	if (options.rebuild === true) {
		await options.store.clearFailure(prefix)
	}
	const marked = await run(
		sandbox.exec(["bash", "-c", `: > ${MARKER} && sleep 0.01`]),
		options.signal,
	)
	if (marked.exitCode !== 0) {
		throw new Error(`Could not mark the machine before setup: ${marked.stderr.trim()}`)
	}
	const outcome = await run(
		runSetup(sandbox, plan, {
			tailCharacters: TAIL_LENGTH,
			now: options.now,
			...(options.env === undefined ? {} : { env: options.env }),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		}),
	)
	if (outcome === undefined) {
		return undefined
	}
	if (!outcome.ok) {
		const failures = ((await options.store.failure(prefix))?.failures ?? 0) + 1
		await options.store.writeFailure(prefix, {
			step: outcome.step,
			tail: outcome.tail,
			failures,
			retry_at: layerRetryAt(failures, options.now()),
		})
		return outcome
	}
	const generation = crypto.randomUUID()
	let parts = 0
	let bytes = 0
	for await (const part of captureLayer(sandbox, options.signal)) {
		await options.store.writePart(`${prefix}${generation}/`, parts, part)
		parts += 1
		bytes += part.byteLength
	}
	const manifest: LayerManifest = {
		format: LAYER_FORMAT,
		generation,
		parts,
		bytes,
		seconds: Math.round((options.now() - started) / 1000),
	}
	await options.store.writeManifest(prefix, manifest)
	await options.store.clearFailure(prefix)
	return { ok: true, fingerprint, manifest }
}

/** Packs every file changed since the layer marker, in parts small enough for one machine call. */
async function* captureLayer(sandbox: Sandbox, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
	const staging = `${STAGING}${crypto.randomUUID()}`
	try {
		const packed = await run(
			sandbox.exec(["bash", "-c", CAPTURE, "bash", MARKER, staging, String(PART_BYTES)], {
				timeout: LAYER_MS,
			}),
			signal,
		)
		const parts = Number.parseInt(packed.stdout, 10)
		if (packed.exitCode !== 0 || Number.isNaN(parts)) {
			throw new Error(`Could not pack the environment layer: ${packed.stderr.trim()}`)
		}
		for (let part = 0; part < parts; part += 1) {
			signal?.throwIfAborted()
			yield await run(sandbox.readFile(`${staging}/${String(part).padStart(6, "0")}`), signal)
		}
	} finally {
		await run(sandbox.exec(["rm", "-rf", "--", staging])).catch(() => undefined)
	}
}

/** Unpacks a stored layer over a machine of the same base image. */
const restoreLayer = async (
	sandbox: Sandbox,
	parts: AsyncIterable<Uint8Array>,
	signal?: AbortSignal,
): Promise<void> => {
	const staging = `${STAGING}${crypto.randomUUID()}`
	try {
		let part = 0
		let sent = 0
		for await (const bytes of inPieces(parts, PART_BYTES)) {
			await run(sandbox.writeFile(`${staging}/${String(part).padStart(8, "0")}`, bytes), signal)
			part += 1
			sent += bytes.byteLength
		}
		const restored = await run(
			sandbox.exec(["bash", "-c", RESTORE, "bash", staging], { timeout: LAYER_MS }),
			signal,
		)
		if (restored.exitCode !== 0) {
			const message = `Could not unpack the environment layer: ${restored.stderr.trim()}`
			const tested = await run(
				sandbox.exec(["bash", "-c", TEST_ARCHIVE, "bash", staging, String(sent)], {
					timeout: LAYER_MS,
				}),
				signal,
			)
			throw tested.exitCode === 1 && DAMAGED_ARCHIVE.test(tested.stderr)
				? new LayerDamaged({ message })
				: new Error(message)
		}
	} finally {
		await run(sandbox.exec(["rm", "-rf", "--", staging])).catch(() => undefined)
	}
}

/** Reads a stored layer's parts in order. */
export async function* layerParts(
	store: LayerStore,
	prefix: string,
	manifest: LayerManifest,
): AsyncGenerator<Uint8Array> {
	for (let part = 0; part < manifest.parts; part += 1) {
		yield await store.readPart(
			manifest.generation === undefined ? prefix : `${prefix}${manifest.generation}/`,
			part,
		)
	}
}

const snapshotKey = (id: string, digest: string): string =>
	`${ENVIRONMENT_LAYER_ROOT}${id}/${digest}/snapshot.json`

/** Publish only a clean replay of a layer. A builder may have credentials and untracked files. */
export const saveLayerSnapshot = async (
	sandbox: Sandbox,
	store: LayerStore,
	id: string,
	plan: MachineSetupPlan,
	built: Extract<LayerBuildOutcome, { ok: true }>,
) => {
	const { generation } = built.manifest
	if (
		sandbox.snapshot === undefined ||
		generation === undefined ||
		(await baseFingerprint(sandbox)) !== built.fingerprint
	) {
		return undefined
	}
	const digest = await planDigest(plan)
	const prefix = layerPrefix(id, digest, built.fingerprint)
	await restoreLayer(sandbox, layerParts(store, prefix, built.manifest))
	const snapshot = await run(sandbox.snapshot())
	if ((await store.manifest(prefix))?.generation === generation) {
		await store.writeSnapshot(snapshotKey(id, digest), {
			...snapshot,
			generation,
			fingerprint: built.fingerprint,
		})
		return snapshot
	}
	return undefined
}

/** Drops the record of a snapshot no machine starts from; a newer one saved meanwhile stays. */
export const forgetLayerSnapshot = async (
	store: LayerStore,
	id: string,
	plan: MachineSetupPlan,
	failed: string,
): Promise<void> => {
	const key = snapshotKey(id, await planDigest(plan))
	if ((await store.snapshot(key))?.id === failed) {
		await store.forgetSnapshot(key)
	}
}

/** Reject obsolete pointers even when a rebuild races an earlier snapshot. */
export const layerSnapshot = async (
	store: LayerStore,
	id: string,
	plan: MachineSetupPlan,
): Promise<Extract<MachineBoot, { type: "restore" }> | undefined> => {
	const digest = await planDigest(plan)
	const layer = `${id}/${digest}`
	const ref = await store.snapshot(snapshotKey(id, digest))
	if (
		ref === null ||
		(await store.manifest(layerPrefix(id, digest, ref.fingerprint)))?.generation !== ref.generation
	) {
		return undefined
	}
	return { type: "restore", id: ref.id, image: ref.image, layer }
}

const REPAIR_POLL_MS = 5000
const RETRY_FIRST_MS = 60_000
const RETRY_LAST_MS = 60 * 60_000

/** When a layer whose build failed `failures` times in a row is built again. */
export const layerRetryAt = (failures: number, now: number): number =>
	now + Math.min(RETRY_FIRST_MS * 2 ** Math.max(0, failures - 1), RETRY_LAST_MS)

/** Sandbox key of the machine that builds layers for a session, apart from the session's own. */
export const layerBuildKey = (sessionId: string): string => `${sessionId}${BUILD_SUFFIX}`

/** The session a sandbox key belongs to, for a session's own machine and for its layer builds. */
export const sandboxSession = (key: string): string =>
	key.endsWith(BUILD_SUFFIX) ? key.slice(0, -BUILD_SUFFIX.length) : key

/** What a machine needs to be set up from layers. */
export interface LayerProvisioner {
	readonly environmentId: string
	readonly store: LayerStore
	/** Builds the layer in a machine of its own, which never runs a model's commands. */
	readonly build: (plan: MachineSetupPlan) => Promise<LayerBuildOutcome | undefined>
	readonly now: () => number
}

/**
 * Sets a machine up from the layer built for its environment and base image. A missing layer is
 * built first, in another machine; a failed build is not tried again before its recorded retry.
 * A layer that lost a part or cannot be read is built again by one session at a time. The others
 * wait for it, since a machine keeps the outcome of its setup for as long as it runs.
 */
export const provisionFromLayer = async (
	sandbox: Sandbox,
	plan: MachineSetupPlan,
	provisioner: LayerProvisioner,
	signal?: AbortSignal,
): Promise<SetupOutcome | undefined> => {
	const { store } = provisioner
	const started = provisioner.now()
	const digest = await planDigest(plan)
	if (sandbox.restoredLayer === `${provisioner.environmentId}/${digest}`) {
		return { ok: true, seconds: 0 }
	}
	const fingerprint = await baseFingerprint(sandbox, signal)
	const prefix = layerPrefix(provisioner.environmentId, digest, fingerprint)
	const restore = async (manifest: LayerManifest): Promise<SetupOutcome> => {
		await restoreLayer(sandbox, layerParts(store, prefix, manifest), signal)
		return { ok: true, seconds: Math.round((provisioner.now() - started) / 1000) }
	}
	const recentFailure = async (): Promise<SetupOutcome | undefined> => {
		const failure = await store.failure(prefix)
		return failure !== null && provisioner.now() < failure.retry_at
			? {
					ok: false,
					step: failure.step,
					tail: `${failure.tail}\n[Setup is tried again after ${new Date(failure.retry_at).toISOString()}, or at once when the environment changes.]`,
				}
			: undefined
	}
	const build = async (): Promise<LayerManifest | SetupOutcome | undefined> => {
		const built = await provisioner.build(plan)
		if (built === undefined || signal?.aborted === true) {
			return undefined
		}
		if (!built.ok) {
			return built
		}
		if (built.fingerprint !== fingerprint) {
			return {
				ok: false,
				step: "start",
				tail: "The machine's image changed while its setup was built. The next start of the machine builds it again.",
			}
		}
		return built.manifest
	}
	const stored = await store.manifest(prefix)
	if (stored === null) {
		const built = (await recentFailure()) ?? (await build())
		return built !== undefined && "parts" in built ? restore(built) : built
	}
	try {
		return await restore(stored)
	} catch (error) {
		if (!Predicate.isTagged(error, "LayerDamaged")) {
			throw error
		}
	}
	const replaced = async (): Promise<LayerManifest | SetupOutcome | undefined> => {
		const current = await store.manifest(prefix)
		return current !== null && current.generation !== stored.generation ? current : recentFailure()
	}
	const waitUntil = provisioner.now() + REPAIR_LOST_MS
	const whileWaiting = (error: unknown) => {
		if (provisioner.now() >= waitUntil) {
			throw error
		}
		return "refused" as const
	}
	const readReplaced = () => replaced().catch(whileWaiting)
	// Only reads repeat while a session waits: R2 refuses more than one write a second to a key.
	for (;;) {
		const found = await readReplaced()
		if (found !== undefined && found !== "refused") {
			return "parts" in found ? restore(found) : found
		}
		const claim = found === "refused" ? found : await store.claimRepair(prefix).catch(whileWaiting)
		if (claim !== null && claim !== "refused") {
			let repaired: LayerManifest | SetupOutcome | "refused" | undefined
			try {
				// Another session may have ended its repair between the read and the claim.
				repaired = (await readReplaced()) ?? (await build())
			} finally {
				// A claim that could not be given back runs out by itself.
				await store.releaseRepair(prefix, claim).catch(() => undefined)
			}
			if (repaired !== "refused") {
				return repaired !== undefined && "parts" in repaired ? restore(repaired) : repaired
			}
		}
		await run(Effect.sleep(REPAIR_POLL_MS), signal)
	}
}
