import { randomBytes } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { REVISION } from "./Distribution.ts"
import { STAGE_PATTERN } from "./Stage.ts"

const revision = Schema.String.check(Schema.isPattern(REVISION))
export const SandboxImage = Schema.String.check(
	Schema.isPattern(
		/^registry\.cloudflare\.com\/[a-f0-9]{32}\/checkfu-sandbox@sha256:[a-f0-9]{64}$/,
	),
)
const Source = Schema.Struct({
	revision,
	image: SandboxImage,
	/** Deployed from a checkout, not a release: its revision may carry changes no release has. */
	patched: Schema.optionalKey(Schema.Literal(true)),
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
const LegacyRevision = Schema.Struct({ revision })
const isLegacyRevision = Schema.is(LegacyRevision)

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Revisions))
const decodeRevision = Schema.decodeSync(revision)
const decodeSource = Schema.decodeSync(Source)
const decodeVerified = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ current: Source, previous: Schema.optionalKey(Source) })),
)

export const legacyManagedStageError = (
	file: string,
	dataRoot: string,
	stage?: string,
	detail?: string,
): Error => {
	const stageLabel = stage === undefined ? "" : ` for stage "${stage}"`
	const stageName = stage === undefined ? "that stage name" : `"${stage}"`
	const reason =
		detail === undefined
			? "was written by an older Checkfu CLI using an incompatible local stage format"
			: `${detail} because it was written by an older Checkfu CLI using an incompatible local stage format`
	return new Error(
		`${file}${stageLabel} ${reason}. This CLI cannot upgrade or destroy it in place. Deploy a new stage with \`checkfu deploy --stage <name>\`, or remove ${dataRoot} once its Cloudflare resources have been deleted to reuse ${stageName}.`,
	)
}

export const decodeLocalJson = <A>(
	file: string,
	label: string,
	contents: string,
	parse: (contents: string) => A,
	options?: {
		readonly stage?: string | undefined
		readonly recovery?: string | undefined
	},
): A => {
	try {
		return parse(contents)
	} catch (error) {
		if (!Schema.isSchemaError(error) && !(error instanceof SyntaxError)) {
			throw error
		}
		const stageLabel = options?.stage === undefined ? "" : ` for stage "${options.stage}"`
		const recovery = options?.recovery === undefined ? "" : ` ${options.recovery}`
		throw new Error(`${file}${stageLabel} is not a valid ${label}.${recovery}`, { cause: error })
	}
}

const isLegacyRevisionContents = (contents: string): boolean => {
	try {
		const parsed: unknown = JSON.parse(contents)
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed) ||
			"applied" in parsed ||
			"candidate" in parsed
		) {
			return false
		}
		return isLegacyRevision(parsed)
	} catch {
		return false
	}
}

export const DEPLOY_SOURCE_REVISION = "CHECKFU_DEPLOY_SOURCE_REVISION"
export const DEPLOY_SANDBOX_IMAGE = "CHECKFU_SANDBOX_IMAGE"
/** The stage env file a deploy reads provider keys from; apps/api/src/Pi/PiCatalog.ts reads the same name. */
export const DEPLOY_ENV_FILE = "CHECKFU_DEPLOY_ENV_FILE"
export const MANAGED_DEPLOYMENT = "CHECKFU_MANAGED_DEPLOYMENT"
export const DEPLOY_PATCHED = "CHECKFU_DEPLOY_PATCHED"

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

const revisionPath = (dataRoot: string) => join(dataRoot, ".checkfu", "revision.json")
const verifiedPath = (dataRoot: string) => join(dataRoot, ".checkfu", "verified.json")

const readJournal = (path: string) =>
	readFile(path, "utf8").catch((error: unknown) => {
		if (Predicate.hasProperty(error, "code") && error.code === "ENOENT") {
			return undefined
		}
		throw error
	})

export const readRevisions = async (dataRoot: string, stage?: string): Promise<Revisions> => {
	const file = revisionPath(dataRoot)
	const contents = await readJournal(file)
	if (contents === undefined) {
		return { applied: null, candidate: null }
	}
	try {
		return decode(contents)
	} catch (error) {
		if (!Schema.isSchemaError(error) && !(error instanceof SyntaxError)) {
			throw error
		}
		if (isLegacyRevisionContents(contents)) {
			throw legacyManagedStageError(file, dataRoot, stage)
		}
		const stageLabel = stage === undefined ? "" : ` for stage "${stage}"`
		throw new Error(
			`${file}${stageLabel} is not a valid deployment revision journal. Confirm the stage state in Cloudflare before repairing or removing ${dataRoot}.`,
			{ cause: error },
		)
	}
}

const recoveryRequired = (candidate: string, stage?: string) => {
	const retry =
		stage !== undefined && STAGE_PATTERN.test(stage)
			? `\`checkfu deploy --stage ${stage}\``
			: "`checkfu deploy --stage <name>` with this deployment's stage name"
	return new Error(
		`An apply from source ${candidate} may have changed this stage. Run ${retry} to finish that attempt before changing or destroying the stage.`,
	)
}

export const checkDeploymentRevision = (
	record: Revisions,
	source: string,
	stage?: string,
): string => {
	const selected = decodeRevision(source)
	if (record.candidate !== null && record.candidate.revision !== selected) {
		throw recoveryRequired(record.candidate.revision, stage)
	}
	return selected
}

const sameImages = (left: Source, right: Source) => left.image === right.image

export const readVerified = async (dataRoot: string, stage?: string) => {
	const file = verifiedPath(dataRoot)
	const contents = await readJournal(file)
	if (contents === undefined) {
		return undefined
	}
	const retry =
		stage !== undefined && STAGE_PATTERN.test(stage)
			? `\`checkfu deploy --stage ${stage}\``
			: "`checkfu deploy`"
	return decodeLocalJson(file, "verified deployment record", contents, decodeVerified, {
		stage,
		recovery: `Remove ${file} and re-run ${retry} to re-verify readiness.`,
	})
}

export const isVerified = (verified: Source | undefined, applied: Source) =>
	verified?.revision === applied.revision && sameImages(verified, applied)

export const confirmReadiness = async (
	dataRoot: string,
	revision: string,
	stage?: string,
): Promise<void> => {
	const { applied, candidate } = await readRevisions(dataRoot, stage)
	if (candidate !== null || applied?.revision !== revision) {
		throw new Error("The ready deployment does not match the recorded applied revision.")
	}
	const verified = await readVerified(dataRoot, stage)
	if (!isVerified(verified?.current, applied)) {
		await writeJson(verifiedPath(dataRoot), {
			current: applied,
			...(verified === undefined ? {} : { previous: verified.current }),
		})
	}
}

export const destroySource = (record: Revisions, stage: string): Source => {
	if (
		record.applied !== null &&
		record.candidate !== null &&
		(record.applied.revision !== record.candidate.revision ||
			!sameImages(record.applied, record.candidate))
	) {
		throw recoveryRequired(record.candidate.revision, stage)
	}
	const source = record.applied ?? record.candidate
	if (source === null) {
		throw new Error(
			`This CLI has no record of applying a deployment for "${stage}". Nothing was deleted.`,
		)
	}
	return source
}

export const beginApply = async (
	dataRoot: string,
	source: Source,
	stage?: string,
): Promise<void> => {
	const record = await readRevisions(dataRoot, stage)
	if (record.destroy !== undefined && record.destroy.phase !== "prepared") {
		throw new Error(
			`Finish the previous destroy with \`checkfu destroy --stage ${record.destroy.stage}\` first.`,
		)
	}
	checkDeploymentRevision(record, source.revision, stage)
	const candidate = decodeSource(source)
	if (record.candidate !== null && !sameImages(record.candidate, candidate)) {
		throw new Error("Retry the pending apply with its recorded sandbox image.")
	}
	await writeJson(revisionPath(dataRoot), { applied: record.applied, candidate })
}

export const confirmApply = async (
	dataRoot: string,
	source: Source,
	stage?: string,
): Promise<void> => {
	const record = await readRevisions(dataRoot, stage)
	if (record.candidate?.revision !== source.revision || !sameImages(record.candidate, source)) {
		throw new Error("The completed apply does not match the recorded deployment attempt.")
	}
	await writeJson(revisionPath(dataRoot), { applied: record.candidate, candidate: null })
}

export const clearRevisions = async (dataRoot: string): Promise<void> => {
	await rm(join(dataRoot, ".checkfu", "releases"), { recursive: true, force: true })
	await rm(verifiedPath(dataRoot), { force: true })
	await rm(revisionPath(dataRoot), { force: true })
}

export const prepareDestroy = async (
	dataRoot: string,
	ownership: Pick<Destroy, "stage" | "owner" | "connection">,
): Promise<void> => {
	const record = await readRevisions(dataRoot, ownership.stage)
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
	const record = await readRevisions(dataRoot, stage)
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
