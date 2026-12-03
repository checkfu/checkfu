import { execFileSync, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { expect, it } from "vitest"
import * as Schema from "effect/Schema"
import { Evidence, RunnerReport, journeys } from "./Verification.ts"
import { createQualifiedEvidence } from "./QualifiedEvidence.fixture.ts"

const repoRoot = resolve(import.meta.dirname, "../..")
const lock = ".checkfu-verification.lock"
const tag = "ui-session-admission"
const output = (path: string) => readFile(path, "utf8")
const decodeEvidence = Schema.decodeSync(Schema.fromJsonString(Evidence))
const decodeRunner = Schema.decodeSync(Schema.fromJsonString(RunnerReport))
const decodeMatrix = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			cases: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
		}),
	),
)

it.skipIf(process.platform === "win32")(
	"keeps reports attributable across competing, sequential, and interrupted verification runs",
	async () => {
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-verify-overlap-"))
		const root = join(scratch, "checkout")
		const releaseTools = join(root, "tools", "release")
		const verifier = join(releaseTools, "Verify.ts")
		const shim = join(scratch, "bun")
		const directory = join(scratch, "reports")
		const stepSummary = join(scratch, "step.md")
		const fixtureJourneys = join(scratch, "journeys.json")
		const children = new Set<ReturnType<typeof spawn>>()
		const bun = execFileSync("bun", ["--eval", "process.stdout.write(process.execPath)"], {
			encoding: "utf8",
		})
		const release = (id: string) => writeFile(join(scratch, id + ".release"), "")
		const start = (
			id: string,
			action: ReadonlyArray<string>,
			destination: string,
			mode = "passed",
			summary = stepSummary,
			binding?: { readonly recordPath?: string; readonly integrity?: string },
		) => {
			const child = spawn(bun, [verifier, ...action], {
				cwd: root,
				env: {
					...process.env,
					PATH: scratch + delimiter + process.env["PATH"],
					CHECKFU_VERIFICATION_DIR: destination,
					GITHUB_STEP_SUMMARY: summary,
					CHECKFU_FIXTURE_PATH: scratch,
					CHECKFU_FIXTURE_ID: id,
					CHECKFU_FIXTURE_MODE: mode,
					CHECKFU_FIXTURE_JOURNEYS: fixtureJourneys,
					CHECKFU_RELEASE_CANDIDATES: binding?.recordPath,
					CHECKFU_RELEASE_CANDIDATES_INTEGRITY: binding?.integrity,
				},
				stdio: ["ignore", "pipe", "pipe"],
			})
			children.add(child)
			let stdout = ""
			let stderr = ""
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString()
			})
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString()
			})
			const exited = new Promise<void>((done) => {
				child.once("exit", () => done())
			})
			const result = new Promise<{ code: number | null; stdout: string; stderr: string }>(
				(resolveResult) => {
					child.once("error", (error) => {
						stderr += error.message
					})
					child.once("close", (code) => {
						children.delete(child)
						resolveResult({ code, stdout, stderr })
					})
				},
			)
			return { child, exited, result }
		}
		const reporterReady = async (id: string) => {
			await expect
				.poll(() => existsSync(join(scratch, id + ".ready")), { timeout: 30_000 })
				.toBe(true)
		}
		const ready = (id: string, run: ReturnType<typeof start>) =>
			Promise.race([
				reporterReady(id),
				run.result.then(({ code, stdout, stderr }) => {
					throw new Error(`${id} exited before writing its reporter (${code})\n${stdout}${stderr}`)
				}),
			])
		try {
			await mkdir(releaseTools, { recursive: true })
			for (const file of [
				"Build.ts",
				"CandidateDirectory.ts",
				"Verify.ts",
				"VerifyDirectory.ts",
				"Verification.ts",
				"VerifySource.ts",
				"ReleaseSource.ts",
			]) {
				await copyFile(join(import.meta.dirname, file), join(releaseTools, file))
			}
			for (const directory of ["apps/cli", "packages/sdk"]) {
				await mkdir(join(root, directory), { recursive: true })
				await copyFile(
					join(repoRoot, directory, "package.json"),
					join(root, directory, "package.json"),
				)
			}
			await symlink(join(repoRoot, "node_modules"), join(root, "node_modules"), "junction")
			await symlink(
				join(repoRoot, "tools", "release", "node_modules"),
				join(releaseTools, "node_modules"),
				"junction",
			)
			await writeFile(join(root, ".gitignore"), "node_modules\n")
			const git = (...args: Array<string>) =>
				execFileSync("git", args, { cwd: root, stdio: "pipe" })
			git("init", "--quiet")
			git("add", ".")
			git(
				"-c",
				"user.email=fixture@checkfu.test",
				"-c",
				"user.name=Fixture",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"--quiet",
				"-m",
				"Seed verification fixture",
			)
			const qualified = join(scratch, "qualified")
			const { candidateIntegrity, recordPath } = await createQualifiedEvidence(qualified, root)
			await writeFile(fixtureJourneys, JSON.stringify(journeys))
			await writeFile(
				shim,
				`#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { CHECKFU_FIXTURE_PATH: path, CHECKFU_FIXTURE_ID: id,
	CHECKFU_FIXTURE_MODE: mode, CHECKFU_FIXTURE_JOURNEYS: journeysFile,
	CHECKFU_RELEASE_CANDIDATES_INTEGRITY: identity } = process.env;
const journeys = readFileSync(journeysFile, "utf8");
const args = process.argv.slice(2);
const cwd = args[2];
const file = args.find((arg) => arg.startsWith("--outputFile.json=")).slice(18);
if (mode === "invalid") {
	writeFileSync(file, "{");
	process.exit(1);
}
if (mode === "unreadable") {
	mkdirSync(file);
	process.exit(1);
}
const status = mode === "failed" ? "failed" : "passed";
const registered = JSON.parse(journeys).filter((journey) => join(process.cwd(), journey.file).startsWith(cwd + "/"));
const names = [...new Set(registered.map((journey) => journey.file))];
writeFileSync(file, JSON.stringify({
	success: status === "passed",
	testResults: names.map((name) => ({
		name: join(process.cwd(), name),
		assertionResults: registered.filter((journey) => journey.file === name).flatMap((journey) => {
			const named = journey.requiredClauses ?? [];
			const count = Math.max(journey.expectedCases ?? 1, named.length);
			const clauses = Array.from({ length: count }, (_, index) => named[index]);
			return clauses.map((clause, index) => ({
				title: id, fullName: id + " " + journey.id + " " + index, status, tags: ["acceptance", journey.id],
				failureMessages: status === "failed" ? ["fixture failure"] : [],
				meta: { contractClause: clause, candidateIntegrity: journey.usesPackageCandidates
					? (mode === "matching-package" ? identity : mode === "wrong-package" ? "unrelated" : undefined)
					: undefined },
			}));
		}),
	})),
}));
writeFileSync(join(path, id + ".ready"), file);
const deadline = Date.now() + 60_000;
if (mode !== "hold") process.exit(status === "passed" ? 0 : 1);
const timer = setInterval(() => {
	if (existsSync(join(path, id + ".release")) || Date.now() >= deadline) {
		clearInterval(timer);
		writeFileSync(join(path, id + ".exited"), "");
		process.exit(Date.now() >= deadline ? 2 : 0);
	}
}, 10);
`,
				{ mode: 0o700 },
			)
			await mkdir(directory)
			for (const file of ["ui.json", "ui.vitest.json", "matrix.json", "summary.md"]) {
				await writeFile(join(directory, file), "prior " + file)
			}
			await writeFile(stepSummary, "")
			const alias = join(scratch, "alias")
			await symlink(directory, alias)
			const owner = start("owner", ["ui"], directory, "hold")
			await ready("owner", owner)
			const competitors = [
				["same", ["ui"]],
				["other", ["mcp"]],
				["import", ["report"]],
				["full", ["project", "--full"]],
				["all", ["all"]],
				["release", ["release", qualified, candidateIntegrity]],
			] as const
			await Promise.all(
				competitors.map(async ([id, action]) => {
					const refused = await start(id, action, alias).result
					expect(refused.code).toBe(1)
					expect(refused.stderr).toContain("Verification directory in use")
					expect(existsSync(join(scratch, id + ".ready"))).toBe(false)
				}),
			)
			const colliding = join(scratch, "colliding-reports")
			const overlappingSummary = await start(
				"overlapping-summary",
				["report"],
				colliding,
				"passed",
				join(alias, "ui.json"),
			).result
			expect(overlappingSummary.code).toBe(1)
			expect(overlappingSummary.stderr).toContain("verification evidence names")
			expect(existsSync(join(colliding, "matrix.json"))).toBe(false)
			expect(existsSync(join(colliding, lock))).toBe(false)
			for (const file of ["ui.json", "ui.vitest.json", "matrix.json", "summary.md"]) {
				expect(await output(join(directory, file))).toBe("prior " + file)
			}
			expect(await output(stepSummary)).toBe("")

			const independent = join(scratch, "independent")
			expect((await start("independent", ["mcp"], independent).result).code).toBe(0)
			expect(await output(join(independent, "mcp.json"))).toContain('"title": "independent"')
			const packageCases = [
				{ id: "unbound", mode: "passed", binding: undefined, code: 0, status: "passed" },
				{
					id: "exact",
					mode: "matching-package",
					binding: { recordPath, integrity: candidateIntegrity },
					code: 0,
					status: "passed",
				},
				{
					id: "missing",
					mode: "passed",
					binding: { recordPath, integrity: candidateIntegrity },
					code: 1,
					status: "unverified",
				},
				{
					id: "different",
					mode: "wrong-package",
					binding: { recordPath, integrity: candidateIntegrity },
					code: 1,
					status: "unverified",
				},
			] as const
			const packageSummary = join(scratch, "package-summary.md")
			for (const { id, mode, binding, code, status } of packageCases) {
				const destination = join(scratch, "candidate-" + id)
				const result = await start(id, ["project"], destination, mode, packageSummary, binding)
					.result
				expect(result.code, result.stdout + result.stderr).toBe(code)
				const report = await output(join(destination, "matrix.json"))
				expect(report).toContain('"releaseQualified": false')
				const rows = decodeMatrix(report).cases
				expect(rows.find(({ id }) => id === "model-usage-clients")?.status).toBe(status)
				expect(rows.find(({ id }) => id === "model-request-accounting")?.status).toBe("passed")
			}
			const incompleteCandidate = join(scratch, "incomplete-candidate")
			const refused = await start(
				"incomplete-candidate",
				["project"],
				incompleteCandidate,
				"passed",
				packageSummary,
				{ recordPath },
			).result
			expect(refused.code).toBe(1)
			expect(refused.stderr).toContain(
				"Provide the candidate record path and its integrity together.",
			)
			expect(existsSync(join(incompleteCandidate, "matrix.json"))).toBe(false)
			await release("owner")
			const owned = await owner.result
			expect(owned.code, owned.stdout + owned.stderr).toBe(0)

			const inspect = async (id: string, status: "passed" | "failed") => {
				const receipt = decodeEvidence(await output(join(directory, "ui.json")))
				expect(receipt.runner).toEqual(
					decodeRunner(await output(join(directory, "ui.vitest.json"))),
				)
				expect(receipt.runner?.testResults[0]?.assertionResults[0]?.title).toBe(id)
				const matrix = decodeMatrix(await output(join(directory, "matrix.json")))
				expect(matrix.cases.find((row) => row.id === tag)?.status).toBe(status)
				const summary = await output(join(directory, "summary.md"))
				expect(summary).toContain(
					`| Correct a refused session without losing the form or admitting partial state | not applicable | not applicable | not applicable | not applicable | ${status} | not applicable |`,
				)
				expect(existsSync(join(directory, lock))).toBe(false)
				return summary
			}

			const first = await inspect("owner", "passed")
			const matrixFile = join(directory, "matrix.json")
			const completedMatrix = await output(matrixFile)
			const completedSummary = await start(
				"completed-summary",
				["report"],
				colliding,
				"passed",
				matrixFile,
			).result
			expect(completedSummary.code).toBe(1)
			expect(completedSummary.stderr).toContain("verification evidence names")
			expect(await output(matrixFile)).toBe(completedMatrix)
			expect(existsSync(join(colliding, "matrix.json"))).toBe(false)
			expect(await output(stepSummary)).toBe(
				(await output(join(independent, "summary.md"))) + first,
			)
			const artifact = join(scratch, "artifact", "ui.json")
			await mkdir(join(scratch, "artifact"))
			await copyFile(join(directory, "ui.json"), artifact)
			expect((await start("next", ["ui"], directory, "failed").result).code).toBe(1)
			const second = await inspect("next", "failed")
			expect(await output(stepSummary)).toBe(
				(await output(join(independent, "summary.md"))) + first + second,
			)

			const invalid = await start("invalid", ["ui"], directory, "invalid").result
			expect(invalid.code).toBe(1)
			expect(invalid.stderr).toContain("Its results are unverified")
			expect(await output(join(directory, "ui.vitest.json"))).toBe("{")
			expect(decodeEvidence(await output(join(directory, "ui.json")))).toMatchObject({
				runner: null,
				exitCode: 1,
			})
			const incomplete = join(scratch, "incomplete")
			expect(
				(await start("invalid-import", ["report", join(directory, "ui.json")], incomplete).result)
					.code,
			).toBe(1)
			const missing = decodeMatrix(await output(join(incomplete, "matrix.json")))
			expect(missing.cases.find((row) => row.id === tag)?.status).toBe("unverified")

			const unreadable = await start("unreadable", ["ui"], directory, "unreadable").result
			expect(unreadable.code).toBe(1)
			expect(unreadable.stderr).toContain("Unable to read the ui suite reporter")
			expect(existsSync(join(directory, "ui.vitest.json"))).toBe(false)
			expect(decodeEvidence(await output(join(directory, "ui.json")))).toMatchObject({
				runner: null,
				exitCode: 1,
			})

			const interrupted = start("interrupted", ["ui"], directory, "hold")
			await ready("interrupted", interrupted)
			const abandonedReporter = await output(join(scratch, "interrupted.ready"))
			interrupted.child.kill("SIGTERM")
			await interrupted.exited
			try {
				expect((await start("blocked", ["report"], directory).result).stderr).toContain(
					"confirm the previous command and its suite have exited",
				)
			} finally {
				await release("interrupted")
			}
			await interrupted.result
			await expect.poll(() => existsSync(join(scratch, "interrupted.exited"))).toBe(true)
			await rm(join(directory, lock))
			try {
				expect((await start("recovered", ["ui"], directory).result).code).toBe(0)
				await inspect("recovered", "passed")
				expect(await output(abandonedReporter)).toContain('"title":"interrupted"')
			} finally {
				await rm(resolve(abandonedReporter, ".."), { recursive: true, force: true })
			}

			const rotating = join(scratch, "rotating")
			const displaced = start("displaced", ["ui"], rotating, "hold")
			await ready("displaced", displaced)
			await rename(rotating, join(scratch, "previous-reports"))
			const replacement = start("replacement", ["ui"], rotating, "hold")
			await ready("replacement", replacement)
			try {
				await release("displaced")
				expect((await displaced.result).stderr).toContain("Verification no longer owns")
				expect(existsSync(join(rotating, lock))).toBe(true)
				expect(existsSync(join(rotating, "ui.json"))).toBe(false)
				expect(existsSync(join(rotating, "matrix.json"))).toBe(false)
			} finally {
				await release("replacement")
			}
			expect((await replacement.result).code).toBe(0)
			expect(await output(join(rotating, "ui.json"))).toContain('"title": "replacement"')
			expect(existsSync(join(rotating, lock))).toBe(false)

			const imported = join(scratch, "imported")
			const result = await start(
				"aggregate",
				["report", artifact, join(independent, "mcp.json")],
				imported,
			).result
			expect(result.code).toBe(1)
			expect(result.stdout).toContain("Verification evidence")
			const aggregate = await output(join(imported, "matrix.json"))
			expect(aggregate).toContain('"title": "owner"')
			expect(aggregate).toContain('"title": "independent"')
			expect(aggregate).toContain('"releaseQualified": false')
		} finally {
			for (const child of children) {
				child.kill("SIGTERM")
			}
			await rm(scratch, { recursive: true, force: true })
		}
	},
	180_000,
)
