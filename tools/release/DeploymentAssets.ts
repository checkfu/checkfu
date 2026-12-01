import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import * as Schema from "effect/Schema"
import { nativeImageTag, workspaceImageTag } from "../../apps/cli/scripts/Image.ts"
import { publishedSandboxDigest } from "../../apps/cli/scripts/Registry.ts"
import { makeGithubDistribution } from "../../apps/cli/src/Deployment/Distribution.ts"
import {
	DeploymentRelease,
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
	RELEASE_TAG,
	REVISION,
} from "../../apps/cli/src/Deployment/Release.ts"
import type { qualifiedPackages } from "./Build.ts"
import type { Source } from "./Verification.ts"
import { verifySource } from "./VerifySource.ts"

const run = promisify(execFile)
const lockPath = "apps/api/test/persisted/Persisted.lock.json"
const digest = (input: Uint8Array) => `sha256:${createHash("sha256").update(input).digest("hex")}`
const releaseMetadata = ({ version, filename, integrity }: typeof DeploymentRelease.Type.cli) => ({
	version,
	filename,
	integrity,
})

export const UpgradeEvidence = Schema.Struct({
	retainedTag: Schema.String.check(Schema.isPattern(RELEASE_TAG)),
	retainedRevision: Schema.String.check(Schema.isPattern(REVISION)),
	retainedSdkVersion: DeploymentRelease.fields.sdk.fields.version,
	retainedSdkIntegrity: DeploymentRelease.fields.sdk.fields.integrity,
})

export const writeDeploymentAssets = async (input: {
	readonly root: string
	readonly directory: string
	readonly tag: string
	readonly source: Source
	readonly packages: Awaited<ReturnType<typeof qualifiedPackages>>
	readonly upgrade: typeof UpgradeEvidence.Type | undefined
	readonly requireOwner: () => void
}) => {
	if (!RELEASE_TAG.test(input.tag)) {
		throw new Error("Use a stable release tag such as v1.2.3.")
	}
	const { commit, fingerprint } = input.source
	const assertSource = () => {
		const current = verifySource(input.root)
		if (current.dirty || current.commit !== commit || current.fingerprint !== fingerprint) {
			throw new Error("The checkout differs from the qualified release source.")
		}
	}
	assertSource()
	const previous = await makeGithubDistribution(
		fetch,
		process.env["CHECKFU_RELEASE_READ_TOKEN"],
	).release(undefined, AbortSignal.timeout(60_000))
	if (
		input.upgrade?.retainedTag !== previous.tag ||
		input.upgrade.retainedRevision !== previous.revision
	) {
		throw new Error(`Upgrade verification must cover the current server release ${previous.tag}.`)
	}
	const git = (args: ReadonlyArray<string>, maxBuffer: number) =>
		run("git", args, { cwd: input.root, encoding: "buffer", maxBuffer, timeout: 60_000 })
	const [archive, lock, workspace, native] = await Promise.all([
		git(["archive", "--format=tar.gz", "--prefix=checkfu/", commit], 150 * 1024 * 1024),
		git(["show", `${commit}:${lockPath}`], 32 * 1024 * 1024),
		workspaceImageTag().then(publishedSandboxDigest),
		nativeImageTag(input.root).then(publishedSandboxDigest),
	])
	assertSource()
	const [cli, sdk] = input.packages
	const release = Schema.decodeSync(DeploymentRelease)({
		version: 1,
		tag: input.tag,
		revision: commit,
		source_digest: digest(archive.stdout),
		storage_lock_digest: digest(lock.stdout),
		workspace_image: workspace,
		native_image: native,
		cli: releaseMetadata(cli.metadata),
		sdk: releaseMetadata(sdk.metadata),
		upgrade_from: [previous.revision],
		rollback_to: [],
	})
	input.requireOwner()
	const directory = join(input.directory, "deployment")
	await mkdir(directory)
	try {
		await writeFile(join(directory, RELEASE_SOURCE), archive.stdout, { flag: "wx" })
		input.requireOwner()
		await writeFile(join(directory, RELEASE_MANIFEST), `${JSON.stringify(release, null, "\t")}\n`, {
			flag: "wx",
		})
	} catch (error) {
		await rm(directory, { recursive: true, force: true })
		throw error
	}
}
