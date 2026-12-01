import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import {
	DeploymentRelease,
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
} from "../../apps/cli/src/Deployment/Release.ts"
import { integrityOf } from "./Build.ts"
import { writeDeploymentAssets } from "./DeploymentAssets.ts"
import { verifySource } from "./VerifySource.ts"

const published = {
	tag: "v1.2.2",
	revision: "c".repeat(40),
	sdk: { integrity: integrityOf("SDK candidate tested alongside the previous server") },
}

vi.mock("../../apps/cli/src/Deployment/Distribution.ts", () => ({
	makeGithubDistribution: () => ({ release: () => Promise.resolve(published) }),
}))

vi.mock("../../apps/cli/scripts/Image.ts", () => ({
	workspaceImageTag: () => Promise.resolve("workspace"),
	nativeImageTag: () => Promise.resolve("native"),
}))
vi.mock("../../apps/cli/scripts/Registry.ts", () => ({
	publishedSandboxDigest: async (tag: string) =>
		`sha256:${(tag === "workspace" ? "a" : "b").repeat(64)}`,
}))

const sha256 = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex")

it("writes only server assets and records the qualified client packages", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-deployment-assets-"))
	try {
		const root = join(scratch, "source")
		const directory = join(scratch, "reports")
		await mkdir(root)
		await mkdir(directory)
		const git = (...args: ReadonlyArray<string>) =>
			execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] })
		git("init", "--quiet")
		const path = "apps/api/test/persisted/Persisted.lock.json"
		const lock = Buffer.from('{"committed":true}\n')
		await mkdir(join(root, dirname(path)), { recursive: true })
		await writeFile(join(root, path), lock)
		git("add", "--", path)
		git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Fixture")
		const pack = (name: "checkfu" | "@checkfu/sdk", version: string, filename: string) => {
			const bytes = Buffer.from(`verified ${name} archive`)
			return {
				bytes,
				metadata: {
					name,
					version,
					filename,
					size: bytes.length,
					integrity: integrityOf(bytes),
				},
			}
		}
		const cli = pack("checkfu", "2.0.0", "checkfu-2.0.0.tgz")
		const sdk = pack("@checkfu/sdk", "3.0.0", "checkfu-sdk-3.0.0.tgz")
		const upgrade = {
			retainedTag: published.tag,
			retainedRevision: published.revision,
			retainedSdkVersion: "2.9.0",
			retainedSdkIntegrity: integrityOf("installed npm SDK published independently of the server"),
		}
		const input = {
			root,
			directory,
			tag: "v1.2.3",
			source: verifySource(root),
			packages: [cli, sdk] as const,
			upgrade,
			requireOwner: () => {},
		}
		await expect(writeDeploymentAssets({ ...input, tag: "v1.2.3-rc.1" })).rejects.toThrow(
			"Use a stable release tag",
		)
		for (const invalid of [
			undefined,
			{ ...upgrade, retainedRevision: "d".repeat(40) },
			{ ...upgrade, retainedTag: "v1.2.1" },
		]) {
			await expect(writeDeploymentAssets({ ...input, upgrade: invalid })).rejects.toThrow(
				"Upgrade verification must cover the current server release v1.2.2",
			)
		}
		expect(await readdir(directory)).toEqual([])
		await writeDeploymentAssets(input)
		const bundle = join(directory, "deployment")
		expect((await readdir(bundle)).sort()).toEqual([RELEASE_MANIFEST, RELEASE_SOURCE])
		const release = Schema.decodeSync(Schema.fromJsonString(DeploymentRelease))(
			await readFile(join(bundle, RELEASE_MANIFEST), "utf8"),
		)
		const archive = join(bundle, RELEASE_SOURCE)
		expect(execFileSync("tar", ["-xOzf", archive, `checkfu/${path}`])).toEqual(lock)
		expect(release).toMatchObject({
			tag: input.tag,
			revision: input.source.commit,
			source_digest: sha256(await readFile(archive)),
			storage_lock_digest: sha256(lock),
			workspace_image: "sha256:" + "a".repeat(64),
			native_image: "sha256:" + "b".repeat(64),
			cli: {
				version: cli.metadata.version,
				filename: cli.metadata.filename,
				integrity: cli.metadata.integrity,
			},
			sdk: {
				version: sdk.metadata.version,
				filename: sdk.metadata.filename,
				integrity: sdk.metadata.integrity,
			},
			upgrade_from: [published.revision],
			rollback_to: [],
		})
		await expect(writeDeploymentAssets(input)).rejects.toMatchObject({ code: "EEXIST" })
		await writeFile(join(root, path), '{"committed":false}\n')
		await expect(writeDeploymentAssets(input)).rejects.toThrow(
			"The checkout differs from the qualified release source.",
		)
		expect(sha256(await readFile(archive))).toBe(release.source_digest)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}, 20_000)
