import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import { expect, it, vi } from "vitest"
import {
	DeploymentRelease,
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
} from "../../apps/cli/src/Deployment/Release.ts"
import { integrityOf } from "./Build.ts"
import { writeDeploymentAssets } from "./DeploymentAssets.ts"
import { verifySource } from "./VerifySource.ts"

const defaultRelease = { tag: "v1.2.1", revision: "b".repeat(40) }
const published = {
	tag: "v1.2.2",
	revision: "c".repeat(40),
	sdk: { integrity: integrityOf("SDK candidate tested alongside the previous server") },
}

vi.mock("../../apps/cli/src/Deployment/Distribution.ts", () => ({
	makeGithubDistribution: () => ({
		release: (tag?: string) => Promise.resolve(tag === published.tag ? published : defaultRelease),
	}),
}))

vi.mock("../../apps/cli/scripts/Registry.ts", () => ({
	publishedSandboxDigest: async (tag: string) => {
		if (tag !== "sandbox-from-committed-package") {
			throw new Error(`Expected the committed package's image tag, got ${tag}.`)
		}
		return `sha256:${"a".repeat(64)}`
	},
}))

const sha256 = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex")

const verifyServerAssets = async (
	preview: boolean,
	unavailableDependency?: { readonly url: string; readonly remove: () => void },
) => {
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
		const server = "alchemy.run.ts"
		const lock = Buffer.from('{"committed":true}\n')
		await mkdir(join(root, dirname(path)), { recursive: true })
		await writeFile(join(root, path), lock)
		await writeFile(join(root, server), "export default {}\n")
		await writeFile(join(root, ".gitattributes"), `${server} export-ignore\n`)
		await writeFile(join(root, ".gitignore"), "node_modules/\n")
		await writeFile(
			join(root, "package.json"),
			JSON.stringify({
				private: true,
				type: "module",
				dependencies: {
					"@checkfu/harnesses": "file:harness",
					...(unavailableDependency === undefined
						? {}
						: { "release-dependency": unavailableDependency.url }),
				},
			}),
		)
		await mkdir(join(root, "harness"))
		await writeFile(
			join(root, "harness/package.json"),
			JSON.stringify({
				name: "@checkfu/harnesses",
				version: "0.0.1",
				type: "module",
				exports: "./image.js",
			}),
		)
		await writeFile(
			join(root, "harness/image.js"),
			'export default "sandbox-from-committed-package"\n',
		)
		await mkdir(join(root, "apps/cli/scripts"), { recursive: true })
		await writeFile(
			join(root, "apps/cli/scripts/Image.ts"),
			`import imageTag from "@checkfu/harnesses"
if (process.argv[2] !== undefined) throw new Error("Unexpected image argument")
console.log(imageTag)
`,
		)
		if (preview) {
			const url = "https://pkg.alchemy.run/@alchemy.run/domain/-/" + "a".repeat(64) + ".tgz"
			await writeFile(
				join(root, "bun.lock"),
				JSON.stringify({
					lockfileVersion: 1,
					packages: { "@alchemy.run/domain": [`@alchemy.run/domain@${url}`, "", {}] },
				}),
			)
		} else if (unavailableDependency !== undefined) {
			vi.stubEnv("BUN_INSTALL_CACHE_DIR", join(scratch, "warm-cache"))
			await promisify(execFile)("bun", ["install", "--ignore-scripts"], {
				cwd: root,
				timeout: 15_000,
			})
			unavailableDependency.remove()
		} else {
			execFileSync("bun", ["install", "--lockfile-only", "--ignore-scripts"], {
				cwd: root,
				stdio: "pipe",
				timeout: 15_000,
			})
		}
		git("add", "--all")
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"Fixture",
		)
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
		const input = {
			root,
			directory,
			tag: "v1.2.3",
			upgradeFromTag: published.tag,
			source: verifySource(root),
			packages: [cli, sdk] as const,
			requireOwner: () => {},
		}
		if (preview) {
			await expect(writeDeploymentAssets(input)).rejects.toThrow(
				"Server releases require published Alchemy packages.",
			)
			expect(await readdir(directory)).toEqual([])
			return
		}
		if (unavailableDependency !== undefined) {
			await expect(writeDeploymentAssets(input)).rejects.toThrow(/404/u)
			expect(await readdir(directory)).toEqual([])
			return
		}
		await expect(writeDeploymentAssets({ ...input, tag: "v1.2.3-rc.1" })).rejects.toThrow(
			"Use a stable release tag",
		)
		await expect(writeDeploymentAssets({ ...input, upgradeFromTag: input.tag })).rejects.toThrow(
			"Use a distinct stable predecessor tag.",
		)
		expect(await readdir(directory)).toEqual([])
		await writeDeploymentAssets(input)
		const bundle = join(directory, "deployment")
		expect((await readdir(bundle)).sort()).toEqual([RELEASE_MANIFEST, RELEASE_SOURCE])
		const release = Schema.decodeSync(Schema.fromJsonString(DeploymentRelease))(
			await readFile(join(bundle, RELEASE_MANIFEST), "utf8"),
		)
		const archive = join(bundle, RELEASE_SOURCE)
		expect(execFileSync("tar", ["-xOzf", archive, `checkfu/${path}`])).toEqual(lock)
		expect(execFileSync("tar", ["-xOzf", archive, `checkfu/${server}`], { encoding: "utf8" })).toBe(
			"export default {}\n",
		)
		expect(release).toMatchObject({
			tag: input.tag,
			revision: input.source.commit,
			source_digest: sha256(await readFile(archive)),
			storage_lock_digest: sha256(lock),
			workspace_image: "sha256:" + "a".repeat(64),
			native_image: "sha256:" + "a".repeat(64),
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

		const alternate = join(scratch, "alternate")
		const alternateReports = join(scratch, "alternate-reports")
		await mkdir(alternateReports)
		git("clone", "--quiet", "--no-hardlinks", root, alternate)
		await writeFile(
			join(alternate, ".git/info/attributes"),
			`${server} export-ignore\n${path} export-ignore\n`,
		)
		expect(verifySource(alternate)).toEqual(input.source)
		await writeDeploymentAssets({ ...input, root: alternate, directory: alternateReports })
		const alternateBundle = join(alternateReports, "deployment")
		expect(sha256(await readFile(join(alternateBundle, RELEASE_SOURCE)))).toBe(
			release.source_digest,
		)
		expect(await readFile(join(alternateBundle, RELEASE_MANIFEST))).toEqual(
			await readFile(join(bundle, RELEASE_MANIFEST)),
		)

		await expect(writeDeploymentAssets(input)).rejects.toMatchObject({ code: "EEXIST" })
		const interruptedReports = join(scratch, "interrupted-reports")
		await mkdir(interruptedReports)
		let ownershipChecks = 0
		await expect(
			writeDeploymentAssets({
				...input,
				directory: interruptedReports,
				requireOwner: () => {
					if (++ownershipChecks === 2) {
						throw new Error("Owner changed before writing the manifest.")
					}
				},
			}),
		).rejects.toThrow("Owner changed before writing the manifest.")
		expect(await readdir(interruptedReports)).toEqual([])

		await writeFile(join(root, path), '{"committed":false}\n')
		await expect(writeDeploymentAssets(input)).rejects.toThrow(
			"The checkout differs from the qualified release source.",
		)
		expect(sha256(await readFile(archive))).toBe(release.source_digest)

		git("rm", "--force", "--", path)
		git(
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"Remove persisted lock",
		)
		await expect(
			writeDeploymentAssets({
				...input,
				directory: interruptedReports,
				source: verifySource(root),
			}),
		).rejects.toThrow("The deployment archive must contain the committed persisted schema lock.")
		expect(await readdir(interruptedReports)).toEqual([])
	} finally {
		await rm(scratch, { recursive: true, force: true })
	}
}

it(
	"writes only server assets and records the qualified client packages",
	() => verifyServerAssets(false),
	45_000,
)
it("rejects expiring Alchemy tarballs in the release lock", () => verifyServerAssets(true), 20_000)

it("refuses to generate server assets when a cached dependency can no longer be downloaded", async () => {
	const body = JSON.stringify({ name: "release-dependency", version: "1.0.0" })
	const archive = gzipSync(
		await packTar([
			{ header: { name: "package/package.json", type: "file", size: body.length }, body },
		]),
	)
	let removed = false
	let missingRequests = 0
	const server = createServer((_request, response) => {
		if (removed) {
			missingRequests++
			response.writeHead(404).end()
		} else {
			response.writeHead(200, { "content-type": "application/octet-stream" }).end(archive)
		}
	})
	server.listen(0, "127.0.0.1")
	try {
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("Expected a local TCP port for the package registry.")
		}
		await verifyServerAssets(false, {
			url: `http://127.0.0.1:${address.port}/release-dependency.tgz`,
			remove: () => {
				removed = true
			},
		})
		expect(missingRequests).toBeGreaterThan(0)
	} finally {
		vi.unstubAllEnvs()
		server.close()
	}
}, 20_000)

it("keeps the persisted lock where released CLIs read it", () => {
	expect(
		existsSync(new URL("../../apps/api/test/persisted/Persisted.lock.json", import.meta.url)),
	).toBe(true)
})
