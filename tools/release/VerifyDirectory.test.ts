import { execFileSync, spawnSync } from "node:child_process"
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import { expect, it } from "vitest"
import { integrityOf, QUALIFIED_RECORD, repoRoot } from "./Build.ts"
import { prepareEvidenceDirectory } from "./VerifyDirectory.ts"
import type { Evidence } from "./Verification.ts"

it("validates each evidence file before creating or writing any output", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "checkfu-evidence-paths-")))
	try {
		const checkout = join(scratch, "checkout")
		mkdirSync(checkout)
		const git = (...args: Array<string>) => execFileSync("git", args, { cwd: checkout })
		git("init", "--quiet")
		writeFileSync(join(checkout, ".gitignore"), ".checkfu/\n")
		const ignored = join(checkout, ".checkfu", "verification")
		mkdirSync(ignored, { recursive: true })
		const report = ["matrix.json", "summary.md"]
		const group = [...report, "ui.json", "ui.vitest.json"]
		const visible = join(checkout, "visible", "nested")
		expect(() => prepareEvidenceDirectory(checkout, visible, group)).toThrow(
			"Unsafe verification output path",
		)
		expect(existsSync(visible)).toBe(false)

		const external = join(scratch, "external", "nested")
		expect(prepareEvidenceDirectory(checkout, external, group)).toMatchObject({
			directory: external,
		})
		expect(prepareEvidenceDirectory(checkout, ignored, group)).toMatchObject({ directory: ignored })
		const nested = join(ignored, "not-created")
		expect(prepareEvidenceDirectory(checkout, nested, group)).toMatchObject({ directory: nested })
		expect(existsSync(nested)).toBe(false)

		const trackedReceipt = join(ignored, "ui.json")
		writeFileSync(trackedReceipt, "tracked original\n")
		git("add", "--force", "--", trackedReceipt)
		expect(prepareEvidenceDirectory(checkout, ignored, report)).toMatchObject({
			directory: ignored,
		})
		expect(() => prepareEvidenceDirectory(checkout, ignored, group)).toThrow(trackedReceipt)
		expect(readFileSync(trackedReceipt, "utf8")).toBe("tracked original\n")
		expect(() => prepareEvidenceDirectory(checkout, external, group, trackedReceipt)).toThrow(
			trackedReceipt,
		)

		const mixedCase = join(ignored, "Summary.md")
		writeFileSync(mixedCase, "tracked case original\n")
		git("add", "--force", "--", mixedCase)
		if (existsSync(join(ignored, "summary.md"))) {
			expect(() => prepareEvidenceDirectory(checkout, ignored, report)).toThrow(
				"Unsafe verification output path",
			)
		} else {
			expect(prepareEvidenceDirectory(checkout, ignored, report)).toMatchObject({
				directory: ignored,
			})
		}
		expect(readFileSync(mixedCase, "utf8")).toBe("tracked case original\n")

		const alias = join(scratch, "ignored-alias")
		symlinkSync(ignored, alias, "junction")
		expect(prepareEvidenceDirectory(checkout, join(alias, "elsewhere"), group)).toMatchObject({
			directory: join(ignored, "elsewhere"),
		})
		const backInside = join(scratch, "source-alias")
		symlinkSync(checkout, backInside, "junction")
		expect(() => prepareEvidenceDirectory(checkout, join(backInside, "exposed"), report)).toThrow(
			"Unsafe verification output path",
		)
		const overwritten = join(ignored, "matrix.json")
		symlinkSync(trackedReceipt, overwritten, "file")
		expect(() => prepareEvidenceDirectory(checkout, ignored, report)).toThrow(overwritten)
		expect(readFileSync(trackedReceipt, "utf8")).toBe("tracked original\n")
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}, 45_000)

it("keeps imported evidence and existing output bytes when report paths overlap", async () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "checkfu-import-paths-")))
	const importer = fileURLToPath(new URL("./Verify.ts", import.meta.url))
	const source = { commit: "fixture", fingerprint: "fixture-source", dirty: false }
	const evidence: Evidence = {
		group: "mcp",
		source,
		finishedSource: source,
		startedAt: "2026-11-28T00:00:00Z",
		finishedAt: "2026-11-28T00:00:01Z",
		node: "v24",
		platform: "linux/x64",
		command: ["bun", "test"],
		exitCode: 1,
		runner: null,
	}
	const original = JSON.stringify(evidence)
	const qualified = join(scratch, "qualified")
	try {
		mkdirSync(qualified)
		const decodeVersion = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
		)
		const packages = await Promise.all(
			(
				[
					["checkfu", "checkfu", "apps/cli"],
					["@checkfu/sdk", "checkfu-sdk", "packages/sdk"],
				] as const
			).map(async ([name, stem, sourceDirectory]) => {
				const { version } = decodeVersion(
					readFileSync(join(repoRoot, sourceDirectory, "package.json"), "utf8"),
				)
				const body = JSON.stringify({ name, version })
				const bytes = gzipSync(
					await packTar([
						{
							header: { name: "package/package.json", type: "file", size: Buffer.byteLength(body) },
							body,
						},
					]),
				)
				const filename = `${stem}-${version}.tgz`
				writeFileSync(join(qualified, filename), bytes)
				return { name, version, filename, size: bytes.byteLength, integrity: integrityOf(bytes) }
			}),
		)
		const recordPath = join(qualified, QUALIFIED_RECORD)
		const record = JSON.stringify({
			commit: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: repoRoot,
				encoding: "utf8",
			}).trim(),
			packages,
		})
		writeFileSync(recordPath, record)
		const candidateIntegrity = integrityOf(record)
		const run = (action: "report" | "release", input: string, output: string, summary: string) => {
			const arguments_ = action === "release" ? [qualified, candidateIntegrity, input] : [input]
			const result = spawnSync("bun", [importer, action, ...arguments_], {
				cwd: scratch,
				encoding: "utf8",
				timeout: 45_000,
				env: { ...process.env, CHECKFU_VERIFICATION_DIR: output, GITHUB_STEP_SUMMARY: summary },
			})
			expect(result.error).toBeUndefined()
			return result
		}
		const output = join(scratch, "output")
		mkdirSync(output)
		const matrix = join(output, "matrix.json")
		const summary = join(output, "summary.md")
		const github = join(scratch, "github.md")
		writeFileSync(github, "existing summary\n")
		const alias = join(scratch, "evidence-alias.json")
		symlinkSync(matrix, alias, "file")
		for (const [action, input, target] of [
			["report", matrix, matrix],
			["release", summary, summary],
			["report", alias, matrix],
			["release", github, github],
		] as const) {
			for (const file of [matrix, summary, github]) {
				writeFileSync(file, file === target ? original : `keep ${file}\n`)
			}
			const result = run(action, input, output, github)
			expect(result.status).toBe(1)
			expect(result.stderr).toContain(`Verification input ${input} overlaps output ${target}`)
			for (const file of [matrix, summary, github]) {
				expect(readFileSync(file, "utf8")).toBe(file === target ? original : `keep ${file}\n`)
			}
		}

		const distinct = join(scratch, "other")
		mkdirSync(distinct)
		const input = join(distinct, "matrix.json")
		writeFileSync(input, original)
		const missingDirectory = join(scratch, "new-report")
		const untouched = join(scratch, "untouched.md")
		writeFileSync(untouched, "unchanged\n")
		for (const unsafe of [
			untouched + sep,
			[scratch, "missing-parent", "..", "untouched.md"].join(sep),
			[scratch, "missing-dot", "."].join(sep),
			[scratch, "missing-parent", "child", ".."].join(sep),
		]) {
			expect(() =>
				prepareEvidenceDirectory(
					repoRoot,
					missingDirectory,
					["matrix.json", "summary.md"],
					unsafe,
					[input],
				),
			).toThrow("Unsafe verification output path")
			expect(readFileSync(untouched, "utf8")).toBe("unchanged\n")
			expect(existsSync(missingDirectory)).toBe(false)
		}
		expect(existsSync(join(scratch, "missing-dot"))).toBe(false)
		expect(existsSync(join(scratch, "missing-parent"))).toBe(false)
		const unsafeDirectory = [scratch, "missing-parent", "..", "new-report"].join(sep)
		expect(run("report", input, unsafeDirectory, github).stderr).toContain(
			"Unsafe verification output path",
		)
		expect(existsSync(missingDirectory)).toBe(false)
		for (const summaryPath of [
			missingDirectory,
			join(missingDirectory, "matrix.json", "step.md"),
		]) {
			const result = run("report", input, missingDirectory, summaryPath)
			expect(result.stderr).toContain("overlaps output")
			expect(existsSync(missingDirectory)).toBe(false)
			expect(readFileSync(input, "utf8")).toBe(original)
		}
		const child = join(distinct, "child")
		mkdirSync(child)
		const childAlias = join(scratch, "child-alias")
		symlinkSync(child, childAlias, "junction")
		const traversingSummary = `${childAlias}${sep}..${sep}matrix.json`
		const redirected = run("release", input, missingDirectory, traversingSummary)
		expect(redirected.stderr).toContain(`Verification input ${input} overlaps output ${input}`)
		expect(readFileSync(input, "utf8")).toBe(original)
		expect(existsSync(missingDirectory)).toBe(false)

		const probe = join(distinct, "summary.md")
		writeFileSync(probe, "filesystem probe")
		if (existsSync(join(distinct, "ſummary.md"))) {
			const numeric = join(scratch, "123")
			mkdirSync(numeric)
			const dangling = join(scratch, "dangling")
			mkdirSync(dangling)
			const danglingProbe = join(dangling, "probe")
			symlinkSync(join(scratch, "no-target"), danglingProbe, "file")
			for (const destination of [missingDirectory, numeric, dangling]) {
				const alias = join(destination, "ſummary.md")
				const result = run("report", input, destination, alias)
				expect(result.stderr).toContain("overlaps output")
				expect(existsSync(join(destination, "matrix.json"))).toBe(false)
				expect(existsSync(join(destination, "summary.md"))).toBe(false)
				expect(readFileSync(input, "utf8")).toBe(original)
			}
			expect(existsSync(missingDirectory)).toBe(false)
			expect(lstatSync(danglingProbe).isSymbolicLink()).toBe(true)
		}

		const collision = run("report", input, output, summary)
		expect(collision.stderr).toContain(`Verification output ${summary} overlaps output ${summary}`)
		expect(readFileSync(input, "utf8")).toBe(original)
		const packageCollision = run("release", input, output, recordPath)
		expect(packageCollision.stderr).toContain(
			`Verification input ${recordPath} overlaps output ${recordPath}`,
		)
		expect(readFileSync(recordPath, "utf8")).toBe(record)
		writeFileSync(github, "existing summary\n")
		const summaries: Array<string> = []
		for (const action of ["report", "release"] as const) {
			const result = run(action, "other/matrix.json", output, github)
			expect(result.status).toBe(1)
			expect(result.stdout).toContain("Verification evidence")
			expect(readFileSync(input, "utf8")).toBe(original)
			const matrixText = readFileSync(matrix, "utf8")
			const reportSummary = readFileSync(summary, "utf8")
			expect(matrixText).toContain('"releaseQualified": false')
			expect(reportSummary).toContain("Release qualified: **false**")
			if (action === "release") {
				expect(matrixText).toContain('"candidateDigest"')
				expect(matrixText).toContain("- SDK declaration")
				expect(reportSummary).toContain("The release differs from the protected public contract")
			}
			summaries.push(reportSummary)
		}
		expect(readFileSync(github, "utf8")).toBe(`existing summary\n${summaries.join("")}`)
	} finally {
		rmSync(scratch, { recursive: true, force: true })
	}
}, 120_000)
