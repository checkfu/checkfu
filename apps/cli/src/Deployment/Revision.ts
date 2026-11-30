import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { REVISION } from "./Distribution.ts"

const revision = Schema.String.check(Schema.isPattern(REVISION))
export const SandboxImage = Schema.String.check(
	Schema.isPattern(
		/^registry\.cloudflare\.com\/[a-f0-9]{32}\/checkfu-sandbox@sha256:[a-f0-9]{64}$/,
	),
)
const Source = Schema.Struct({
	revision,
	image: SandboxImage,
	nativeImage: Schema.optionalKey(SandboxImage),
})
type Source = typeof Source.Type
const Destroy = Schema.Struct({
	stage: Schema.String,
	owner: Schema.String,
	connection: Schema.optionalKey(Schema.String),
	phase: Schema.Literals(["prepared", "applying", "confirmed"]),
})
export type Destroy = typeof Destroy.Type
const Revisions = Schema.Struct({
	applied: Schema.NullOr(Source),
	candidate: Schema.NullOr(Source),
	destroy: Schema.optionalKey(Destroy),
})
type Revisions = typeof Revisions.Type

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Revisions))
const decodeRevision = Schema.decodeSync(revision)
const decodeSource = Schema.decodeSync(Source)

export const DEPLOY_SOURCE_REVISION = "CHECKFU_DEPLOY_SOURCE_REVISION"
export const DEPLOY_SANDBOX_IMAGE = "CHECKFU_SANDBOX_IMAGE"
export const DEPLOY_NATIVE_IMAGE = "CHECKFU_NATIVE_HARNESS_IMAGE"
export const MANAGED_DEPLOYMENT = "CHECKFU_MANAGED_DEPLOYMENT"

export const writeJson = async (file: string, value: unknown): Promise<void> => {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 })
	const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, "\t")}\n`, {
			mode: 0o600,
			flag: "wx",
		})
		await rename(temporary, file)
	} finally {
		await rm(temporary, { force: true })
	}
}

const revisionPath = (stage: string) => join(stage, ".checkfu", "revision.json")

export const readRevisions = async (stage: string): Promise<Revisions> => {
	const path = revisionPath(stage)
	const contents = await readFile(path, "utf8").catch((error: unknown) => {
		if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
			return undefined
		}
		throw error
	})
	return contents === undefined ? { applied: null, candidate: null } : decode(contents)
}

const recoveryRequired = (candidate: string) =>
	new Error(
		`An apply from source ${candidate} may have changed this stage. Run checkfu deploy to finish that attempt before changing or destroying the stage.`,
	)

export const checkDeploymentRevision = (record: Revisions, source: string): string => {
	const selected = decodeRevision(source)
	if (record.candidate !== null && record.candidate.revision !== selected) {
		throw recoveryRequired(record.candidate.revision)
	}
	return selected
}

const sameImages = (left: Source, right: Source) =>
	left.image === right.image && left.nativeImage === right.nativeImage

export const destroySource = (record: Revisions, stage: string): Source => {
	if (
		record.applied !== null &&
		record.candidate !== null &&
		(record.applied.revision !== record.candidate.revision ||
			!sameImages(record.applied, record.candidate))
	) {
		throw recoveryRequired(record.candidate.revision)
	}
	const source = record.applied ?? record.candidate
	if (source === null) {
		throw new Error(
			`This CLI has no record of applying a deployment for "${stage}". Nothing was deleted.`,
		)
	}
	return source
}

export const beginApply = async (stage: string, source: Source): Promise<void> => {
	const record = await readRevisions(stage)
	if (record.destroy !== undefined && record.destroy.phase !== "prepared") {
		throw new Error(
			`Finish the previous destroy with \`checkfu destroy --stage ${record.destroy.stage}\` first.`,
		)
	}
	checkDeploymentRevision(record, source.revision)
	const candidate = decodeSource(source)
	if (record.candidate !== null && !sameImages(record.candidate, candidate)) {
		throw new Error("Retry the pending apply with its recorded sandbox image.")
	}
	await writeJson(revisionPath(stage), { applied: record.applied, candidate })
}

export const confirmApply = async (stage: string, source: Source): Promise<void> => {
	const record = await readRevisions(stage)
	if (record.candidate?.revision !== source.revision || !sameImages(record.candidate, source)) {
		throw new Error("The completed apply does not match the recorded deployment attempt.")
	}
	await writeJson(revisionPath(stage), { applied: record.candidate, candidate: null })
}

export const clearRevisions = (stage: string): Promise<void> =>
	rm(revisionPath(stage), { force: true })

export const prepareDestroy = async (
	dataRoot: string,
	ownership: Pick<Destroy, "stage" | "owner" | "connection">,
): Promise<void> => {
	const record = await readRevisions(dataRoot)
	destroySource(record, ownership.stage)
	if (record.destroy !== undefined && record.destroy.phase !== "prepared") {
		if (
			record.destroy.stage !== ownership.stage ||
			record.destroy.owner !== ownership.owner ||
			record.destroy.phase === "confirmed"
		) {
			throw new Error(
				"The recorded destroy belongs to a different deployment or has already completed.",
			)
		}
		return
	}
	await writeJson(revisionPath(dataRoot), {
		...record,
		destroy: { ...ownership, phase: "prepared" },
	})
}

export const markDestroy = async (
	dataRoot: string,
	stage: string,
	source: Source,
	phase: "applying" | "confirmed",
): Promise<void> => {
	const record = await readRevisions(dataRoot)
	const selected = destroySource(record, stage)
	if (
		record.destroy?.stage !== stage ||
		selected.revision !== source.revision ||
		!sameImages(selected, source) ||
		(phase === "confirmed" && record.destroy.phase !== "applying") ||
		record.destroy.phase === "confirmed"
	) {
		throw new Error("The destroy does not match the recorded deployment attempt.")
	}
	await writeJson(revisionPath(dataRoot), { ...record, destroy: { ...record.destroy, phase } })
}
