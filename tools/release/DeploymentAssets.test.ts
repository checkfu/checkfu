import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { upgradeFrom } from "../../apps/api/test/persisted/RetainedRelease.ts"
import {
	DeploymentRelease,
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
} from "../../apps/cli/src/Deployment/Release.ts"
import { integrityOf } from "./Build.ts"
import { writeDeploymentAssets } from "./DeploymentAssets.ts"
import { verifySource } from "./VerifySource.ts"

vi.mock("../../apps/cli/scripts/Image.ts", () => ({
	workspaceImageTag: () => Promise.resolve("workspace"),
	nativeImageTag: () => Promise.resolve("native"),
}))
vi.mock("../../apps/cli/scripts/Registry.ts", () => ({
	publishedSandboxDigest: async (tag: string) =>
		`sha256:${(tag === "workspace" ? "a" : "b").repeat(64)}`,
}))

const sha256 = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex")

it("bundles the verified archives and the exact committed source once", async () => {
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
		const pack = (name: "checkfu" | "@checkfu/sdk", filename: string) => {
			const bytes = Buffer.from(`verified ${name} archive`)
			return {
				bytes,
				metadata: {
					name,
					version: "1.2.3",
					filename,
					size: bytes.length,
					integrity: integrityOf(bytes),
				},
			}
		}
		const cli = pack("checkfu", "checkfu-1.2.3.tgz")
		const sdk = pack("@checkfu/sdk", "checkfu-sdk-1.2.3.tgz")
		const input = {
			root,
			directory,
			tag: "v1.2.3",
			source: verifySource(root),
			packages: [cli, sdk] as const,
			requireOwner: () => {},
		}
		await expect(writeDeploymentAssets({ ...input, tag: "v1.2.3-rc.1" })).rejects.toThrow(
			"Use a stable release tag",
		)
		expect(await readdir(directory)).toEqual([])
		await writeDeploymentAssets(input)
		const bundle = join(directory, "deployment")
		expect((await readdir(bundle)).sort()).toEqual(
			[RELEASE_MANIFEST, RELEASE_SOURCE, cli.metadata.filename, sdk.metadata.filename].sort(),
		)
		const release = Schema.decodeSync(Schema.fromJsonString(DeploymentRelease))(
			await readFile(join(bundle, RELEASE_MANIFEST), "utf8"),
		)
		const archive = join(bundle, RELEASE_SOURCE)
		expect(execFileSync("tar", ["-xOzf", archive, `checkfu/${path}`])).toEqual(lock)
		expect(release).toMatchObject({
			revision: input.source.commit,
			source_digest: sha256(await readFile(archive)),
			storage_lock_digest: sha256(lock),
			workspace_image: "sha256:" + "a".repeat(64),
			native_image: "sha256:" + "b".repeat(64),
			cli: { integrity: cli.metadata.integrity },
			sdk: { integrity: sdk.metadata.integrity },
			upgrade_from: [upgradeFrom],
			rollback_to: [],
		})
		expect(await readFile(join(bundle, cli.metadata.filename))).toEqual(cli.bytes)
		expect(await readFile(join(bundle, sdk.metadata.filename))).toEqual(sdk.bytes)
		await expect(writeDeploymentAssets(input)).rejects.toMatchObject({ code: "EEXIST" })
		await writeFile(join(root, path), '{"committed":false}\n')
		await expect(writeDeploymentAssets(input)).rejects.toThrow(
			"The checkout differs from the qualified release source.",
		)
		expect(sha256(await readFile(archive))).toBe(release.source_digest)
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
})
