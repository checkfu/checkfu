import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import * as Schema from "effect/Schema"
import { unpackTar } from "modern-tar"
import { publishedSandboxDigest } from "../../apps/cli/scripts/Registry.ts"
import { makeGithubDistribution } from "../../apps/cli/src/Deployment/Distribution.ts"
import {
	DeploymentRelease,
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
	RELEASE_TAG,
} from "../../apps/cli/src/Deployment/Release.ts"
import type { qualifiedPackages } from "./Build.ts"
import {
	archiveReleaseSource,
	checkoutReleaseSource,
	installReleaseDependencies,
} from "./ReleaseSource.ts"
import type { Source } from "./VerifySource.ts"
import { verifySource } from "./VerifySource.ts"

const lockPath = "checkfu.deployment.json"
const archivePrefix = "checkfu/"
const run = promisify(execFile)
const digest = (input: Uint8Array) => `sha256:${createHash("sha256").update(input).digest("hex")}`
const releaseMetadata = ({ version, filename, integrity }: typeof DeploymentRelease.Type.cli) => ({
	version,
	filename,
	integrity,
})

const prepareDeploymentTree = async (root: string, commit: string) => {
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-deployment-source-"))
	try {
		const source = await checkoutReleaseSource(root, commit, scratch)
		const archive = await archiveReleaseSource(source, commit, archivePrefix)
		const expanded = new Blob([new Uint8Array(archive)])
			.stream()
			.pipeThrough(new DecompressionStream("gzip"))
		const entries = await unpackTar(expanded, {
			filter: ({ name, type, size }) =>
				name === archivePrefix + lockPath && type === "file" && size <= 32 * 1024 * 1024,
		})
		const archivedLock = entries[0]?.data
		if (
			entries.length !== 1 ||
			archivedLock === undefined ||
			!(await readFile(join(source, lockPath))).equals(archivedLock)
		) {
			throw new Error("The deployment archive must contain the committed persisted schema lock.")
		}
		// Alchemy's preview registry sweeps tarballs after their tags expire.
		const dependencyLock = await readFile(join(source, "bun.lock"), "utf8")
		if (dependencyLock.includes("https://pkg.alchemy.run/")) {
			throw new Error(
				"Server releases require published Alchemy packages. Preview tarballs expire.",
			)
		}
		// Check that a fresh installation can still download the pinned packages.
		await installReleaseDependencies(source, join(scratch, "bun-cache"))
		const { stdout } = await run("bun", ["--no-env-file", "apps/cli/scripts/Image.ts"], {
			cwd: source,
			timeout: 60_000,
		})
		return { archive, archivedLock, sandboxTag: stdout.trim() }
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}

export const writeDeploymentAssets = async (input: {
	readonly root: string
	readonly directory: string
	readonly tag: string
	readonly upgradeFromTag?: string | undefined
	readonly source: Source
	readonly packages: Awaited<ReturnType<typeof qualifiedPackages>>
	readonly requireOwner: () => void
}) => {
	if (!RELEASE_TAG.test(input.tag)) {
		throw new Error("Use a stable release tag such as v1.2.3.")
	}
	if (
		input.upgradeFromTag !== undefined &&
		(!RELEASE_TAG.test(input.upgradeFromTag) || input.upgradeFromTag === input.tag)
	) {
		throw new Error("Use a distinct stable predecessor tag.")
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
	).release(input.upgradeFromTag, AbortSignal.timeout(60_000))
	const { archive, archivedLock, sandboxTag } = await prepareDeploymentTree(input.root, commit)
	const sandboxDigest = await publishedSandboxDigest(sandboxTag)
	assertSource()
	const [cli, sdk] = input.packages
	const release = Schema.decodeSync(DeploymentRelease)({
		version: 1,
		tag: input.tag,
		revision: commit,
		source_digest: digest(archive),
		storage_lock_digest: digest(archivedLock),
		workspace_image: sandboxDigest,
		native_image: sandboxDigest,
		cli: releaseMetadata(cli.metadata),
		sdk: releaseMetadata(sdk.metadata),
		upgrade_from: [previous.revision],
		rollback_to: [],
	})
	input.requireOwner()
	const directory = join(input.directory, "deployment")
	await mkdir(directory)
	try {
		await writeFile(join(directory, RELEASE_SOURCE), archive, { flag: "wx" })
		input.requireOwner()
		await writeFile(join(directory, RELEASE_MANIFEST), `${JSON.stringify(release, null, "\t")}\n`, {
			flag: "wx",
		})
	} catch (error) {
		await rm(directory, { recursive: true, force: true })
		throw error
	}
	return { revision: commit, previous: previous.revision }
}
