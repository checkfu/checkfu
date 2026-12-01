import { execFileSync } from "node:child_process"
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { unpackTar } from "modern-tar"
import { expect, it, vi } from "vitest"
import {
	archiveReleaseSource,
	checkoutReleaseSource,
	ignoredSdkInputs,
	isDirtyCheckout,
} from "./ReleaseSource.ts"
import { verifySource } from "./VerifySource.ts"

it.each(["no", "normal", "all"])(
	"checks release and verification source with status.showUntrackedFiles=%s",
	async (config) => {
		const root = await mkdtemp(join(tmpdir(), "checkfu-source-"))
		const git = (...args: Array<string>) =>
			execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
		try {
			git("init", "--quiet")
			git("config", "status.showUntrackedFiles", config)
			await writeFile(join(root, ".gitignore"), "ignored.ts\n")
			await writeFile(join(root, "source.ts"), "export const source = 1\n")
			git("add", ".gitignore", "source.ts")
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--quiet",
				"-m",
				"Fixture",
			)
			expect(isDirtyCheckout(root)).toBe(false)
			expect(verifySource(root).dirty).toBe(false)
			await writeFile(join(root, "ignored.ts"), "ignored\n")
			expect(isDirtyCheckout(root)).toBe(false)
			expect(verifySource(root).dirty).toBe(false)
			await writeFile(join(root, "untracked.ts"), "export const untracked = 1\n")
			expect(isDirtyCheckout(root)).toBe(true)
			expect(verifySource(root).dirty).toBe(true)
			await rm(join(root, "untracked.ts"))
			await writeFile(join(root, "source.ts"), "export const source = 2\n")
			expect(isDirtyCheckout(root)).toBe(true)
			expect(verifySource(root).dirty).toBe(true)
			git("add", "source.ts")
			expect(isDirtyCheckout(root)).toBe(true)
			expect(verifySource(root).dirty).toBe(true)
			git("restore", "--source=HEAD", "--staged", "--worktree", "source.ts")
			for (const hint of ["assume-unchanged", "skip-worktree"]) {
				git("update-index", `--${hint}`, "source.ts")
				await writeFile(join(root, "source.ts"), "export const hidden = true\n")
				expect(git("status", "--porcelain", "--untracked-files=normal")).toBe("")
				expect(isDirtyCheckout(root)).toBe(true)
				expect(verifySource(root).dirty).toBe(true)
				git("update-index", `--no-${hint}`, "source.ts")
				git("restore", "--source=HEAD", "--worktree", "source.ts")
			}
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	},
	15_000,
)

it("confines released packages to the recorded source while reporting local compiler inputs", async () => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-sdk-source-"))
	const git = (...arguments_: ReadonlyArray<string>) =>
		execFileSync("git", arguments_, { cwd: root, encoding: "utf8" }).trim()
	const sdk = join(root, "packages/sdk")

	try {
		git("init", "--quiet")
		git("config", "status.showUntrackedFiles", "no")
		await writeFile(
			join(root, ".gitignore"),
			"node_modules\ndist/\npackages/sdk/src/tsconfig.json\n",
		)
		await symlink(
			fileURLToPath(new URL("../../node_modules", import.meta.url)),
			join(root, "node_modules"),
			"junction",
		)
		await mkdir(join(sdk, "src/dist"), { recursive: true })
		await mkdir(join(sdk, "dist"), { recursive: true })
		await writeFile(
			join(sdk, "tsconfig.build.json"),
			JSON.stringify({ compilerOptions: { noLib: true, types: [] }, include: ["src"] }),
		)
		await writeFile(join(sdk, "src/index.ts"), 'export { selected } from "input"\n')
		await writeFile(join(sdk, "src/first.ts"), 'export const selected = "tracked-first"\n')
		await writeFile(join(sdk, "src/second.ts"), 'export const selected = "tracked-second"\n')
		const compilerConfig = (path: string) =>
			JSON.stringify({ compilerOptions: { paths: { input: [path] } } })
		await writeFile(join(sdk, "tsconfig.json"), compilerConfig("./src/first.ts"))
		await writeFile(join(sdk, "dist/cache.ts"), "export const cache = 1\n")
		git("add", ".gitignore", "packages/sdk")
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"Fixture",
		)
		const clean = verifySource(root)
		expect(clean.dirty).toBe(false)
		const recorded = git("rev-parse", "HEAD")
		await writeFile(join(sdk, "src/first.ts"), 'export const selected = "replaced"\n')
		git("add", "packages/sdk/src/first.ts")
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"Replacement",
		)
		const alternate = git("rev-parse", "HEAD")
		git("checkout", "--quiet", "--detach", recorded)
		git("replace", recorded, alternate)
		expect(git("show", "HEAD:packages/sdk/src/first.ts")).toContain("replaced")
		await writeFile(join(root, ".git/info/attributes"), "packages/sdk/src/first.ts export-ignore\n")
		const nestedConfig = "packages/sdk/src/tsconfig.json"
		await writeFile(join(root, nestedConfig), compilerConfig("./second.ts"))
		expect(isDirtyCheckout(root)).toBe(false)
		expect(ignoredSdkInputs(root)).toEqual([nestedConfig])
		const withConfig = verifySource(root)
		expect(withConfig.dirty).toBe(true)
		expect(withConfig.fingerprint).not.toBe(clean.fingerprint)
		await writeFile(join(root, nestedConfig), compilerConfig("./first.ts"))
		expect(verifySource(root).fingerprint).not.toBe(withConfig.fingerprint)
		await writeFile(join(root, nestedConfig), compilerConfig("./second.ts"))
		const nested = "packages/sdk/src/dist/local.ts"
		const local = "packages/sdk/src/local.ts"
		await writeFile(join(root, nested), "export const nestedInput = 1\n")
		await appendFile(join(root, ".git/info/exclude"), `\n${local}\n`)
		await writeFile(join(root, local), "export const localInput = 1\n")
		expect(isDirtyCheckout(root)).toBe(false)
		expect(ignoredSdkInputs(root).toSorted()).toEqual([nested, local, nestedConfig].toSorted())
		const dirty = verifySource(root)
		expect(dirty.dirty).toBe(true)
		expect(dirty.fingerprint).not.toBe(clean.fingerprint)
		const bundle = (cwd: string) =>
			execFileSync("bun", ["build", "./packages/sdk/src/index.ts", "--target=node"], {
				cwd,
				encoding: "utf8",
				timeout: 10_000,
			})
		expect(bundle(root)).toContain("tracked-second")
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-sdk-snapshot-"))
		try {
			vi.stubEnv("GIT_INDEX_FILE", join(root, ".git/index"))
			const source = await checkoutReleaseSource(root, recorded, scratch)
			const built = bundle(source)
			expect(built).toContain("tracked-first")
			expect(built).not.toContain("tracked-second")
			await expect(readFile(join(source, nested), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
			await expect(readFile(join(source, local), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
		} finally {
			vi.unstubAllEnvs()
			await rm(scratch, { recursive: true, force: true })
		}
		await rm(join(root, nestedConfig))
		await rm(join(root, nested))
		await rm(join(root, local))
		expect(verifySource(root)).toEqual(clean)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}, 30_000)

it("builds and archives the same Git blobs when attributes request conversions", async () => {
	const scratch = await mkdtemp(join(tmpdir(), "checkfu-release-attributes-"))
	const root = join(scratch, "repository")
	const git = (...arguments_: ReadonlyArray<string>) =>
		execFileSync("git", arguments_, { cwd: root, encoding: "utf8" })
	try {
		await mkdir(root)
		git("init", "--quiet")
		await writeFile(
			join(root, ".gitattributes"),
			"line.txt text eol=crlf\nfiltered.txt filter=fixture export-ignore\n",
		)
		await writeFile(join(root, "line.txt"), "committed\n")
		await writeFile(join(root, "filtered.txt"), "committed\n")
		git("add", ".gitattributes", "line.txt", "filtered.txt")
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"-m",
			"Fixture",
		)
		const commit = git("rev-parse", "HEAD").trim()
		const config = join(scratch, "global-config")
		await writeFile(config, '[filter "fixture"]\n\tsmudge = sed s/committed/converted/\n')
		vi.stubEnv("GIT_CONFIG_GLOBAL", config)
		await rm(join(root, "line.txt"))
		await rm(join(root, "filtered.txt"))
		git("checkout-index", "--force", "--all")
		expect(await readFile(join(root, "line.txt"), "utf8")).toBe("committed\r\n")
		expect(await readFile(join(root, "filtered.txt"), "utf8")).toBe("converted\n")

		const source = await checkoutReleaseSource(root, commit, scratch)
		const archive = await archiveReleaseSource(source, commit, "checkfu/")
		const entries = await unpackTar(gunzipSync(archive))
		for (const file of ["line.txt", "filtered.txt"]) {
			const expected = git("show", `${commit}:${file}`)
			expect(await readFile(join(source, file), "utf8")).toBe(expected)
			const entry = entries.find(({ header }) => header.name === `checkfu/${file}`)
			expect(new TextDecoder().decode(entry?.data)).toBe(expected)
		}
	} finally {
		vi.unstubAllEnvs()
		await rm(scratch, { recursive: true, force: true })
	}
}, 25_000)
