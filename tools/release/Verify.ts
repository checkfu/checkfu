import { spawn, execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { candidateRecordInput, qualifiedPackages, QUALIFIED_RECORD } from "./Build.ts"
import {
	Evidence,
	browserBuildCommand,
	RunnerReport,
	groupNames,
	groups,
	journeys,
	matrix,
	surfaces,
} from "./Verification.ts"
import type { Group } from "./Verification.ts"
import { prepareEvidenceDirectory, reserveOutput } from "./VerifyDirectory.ts"
import { verifySource } from "./VerifySource.ts"

const root = resolve(import.meta.dirname, "../..")
const git = (...args: Array<string>) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
const source = () => verifySource(root)

const run = async (
	group: Group,
	directory: string,
	full: boolean,
	scratch: string,
	requireOwner: () => void,
) => {
	const spec = groups(group)
	const before = source()
	const startedAt = new Date().toISOString()
	const reporter = `${group}.vitest.json`
	const raw = join(scratch, reporter)
	const args = [
		"run",
		"--cwd",
		join(root, spec.cwd),
		spec.script,
		...spec.files,
		...(full ? [] : ["--tagsFilter", spec.tagsFilter]),
		"--reporter=default",
		"--reporter=json",
		`--outputFile.json=${raw}`,
	]
	const candidate = candidateRecordInput()
	const execute = (command: ReadonlyArray<string>) =>
		new Promise<number>((done) => {
			const child = spawn("bun", command, {
				cwd: root,
				stdio: "inherit",
				env: {
					...process.env,
					CHECKFU_PROVE: "1",
					...(candidate === undefined
						? {}
						: { CHECKFU_RELEASE_CANDIDATES: resolve(candidate.recordPath) }),
					...(group === "browser" || group === "upgrade" ? { CHECKFU_REQUIRE_BROWSER: "1" } : {}),
				},
			})
			child.once("error", (error) => {
				process.stderr.write(
					`Unable to start the ${group} verification command (${error.message}).\n`,
				)
				done(1)
			})
			child.once("exit", (code) => done(code ?? 1))
		})
	const preparation =
		group === "browser"
			? { command: browserBuildCommand, exitCode: await execute(browserBuildCommand.slice(1)) }
			: undefined
	const exitCode =
		preparation !== undefined && preparation.exitCode !== 0
			? preparation.exitCode
			: await execute(args)
	const text = await readFile(raw, "utf8").catch((error: unknown) => {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			process.stderr.write(`Unable to read the ${group} suite reporter (${String(error)}).\n`)
		}
		return null
	})
	const runner =
		text === null
			? null
			: Option.getOrNull(Schema.decodeOption(Schema.fromJsonString(RunnerReport))(text))
	if (text !== null && runner === null) {
		process.stderr.write(
			`Unable to read the ${group} suite reporter. Its results are unverified.\n`,
		)
	}
	const evidence: Evidence = {
		group,
		source: before,
		finishedSource: source(),
		startedAt,
		finishedAt: new Date().toISOString(),
		node: execFileSync("node", ["--version"], { encoding: "utf8" }).trim(),
		platform: `${process.platform}/${process.arch}`,
		command: ["bun", ...args],
		...(preparation === undefined ? {} : { preparation }),
		exitCode,
		runner,
	}
	requireOwner()
	await writeFile(join(directory, `${group}.json`), JSON.stringify(evidence, null, 2))
	requireOwner()
	if (text === null) {
		await rm(join(directory, reporter), { force: true })
	} else {
		await writeFile(join(directory, reporter), text)
	}
	return evidence
}

const checkedCandidate = async (recordPath: string, integrity: string) => {
	const absolute = resolve(recordPath)
	const packages = await qualifiedPackages(absolute, integrity, "commit")
	return {
		integrity,
		packages,
		inputs: [
			absolute,
			...packages.map(({ metadata }) => join(dirname(absolute), metadata.filename)),
		],
	}
}

const prepareRelease = (directory: string | undefined, integrity: string | undefined) => {
	if (directory === undefined || integrity === undefined) {
		throw new Error(
			"Usage: bun run verify release <qualified-directory> <integrity> <evidence.json ...>",
		)
	}
	return checkedCandidate(join(directory, QUALIFIED_RECORD), integrity)
}

const [action = "all", ...inputs] = process.argv.slice(2)
const importing = action === "report" || action === "release"
const explicitCandidate = importing ? undefined : candidateRecordInput()
const candidate =
	action === "release"
		? await prepareRelease(inputs[0], inputs[1])
		: explicitCandidate === undefined
			? undefined
			: await checkedCandidate(explicitCandidate.recordPath, explicitCandidate.integrity)
const evidenceInputs = action === "release" ? inputs.slice(2) : importing ? inputs : []
const selected = importing ? [] : groupNames.filter((group) => group === action || action === "all")
const full =
	inputs.length === 1 &&
	inputs[0] === "--full" &&
	selected.length === 1 &&
	selected.every((group) => groups(group).script === "test:workerd")
const lockName = ".checkfu-verification.lock"
const reportFiles = ["matrix.json", "summary.md", lockName]
const groupFiles = (group: Group) => [`${group}.json`, `${group}.vitest.json`]
const evidenceName = new RegExp(
	`^(?:${[...reportFiles, ...groupNames.flatMap(groupFiles)]
		.map((name) => name.replaceAll(".", String.raw`\.`))
		.join("|")})$`,
	"iu",
)
if (!importing && inputs.length !== 0 && !full) {
	throw new Error("Use --full with a Workerd test group.")
}
if (!importing && selected.length === 0) {
	throw new Error(
		`Usage: bun run verify [all|${groupNames.join("|")}|report|release] [evidence.json ...]`,
	)
}
const { directory, githubSummary } = prepareEvidenceDirectory(
	root,
	process.env["CHECKFU_VERIFICATION_DIR"] ??
		join(
			root,
			".checkfu",
			"verification",
			`${git("rev-parse", "HEAD")}-${Date.now()}-${process.pid}`,
		),
	[...reportFiles, ...selected.flatMap(groupFiles)],
	process.env["GITHUB_STEP_SUMMARY"],
	[...evidenceInputs, ...(candidate?.inputs ?? [])],
)
if (githubSummary !== undefined && evidenceName.test(basename(githubSummary).normalize("NFC"))) {
	throw new Error(
		"The GitHub step summary must use a filename outside the verification evidence names.",
	)
}
await mkdir(directory, { recursive: true })
const lock = join(directory, lockName)
const reservation = await reserveOutput(
	lock,
	(cause) =>
		new Error(
			`Verification directory in use at ${directory}. Choose a different directory, or confirm the previous command and its suite have exited before removing ${lock}.`,
			{ cause },
		),
)
const requireOwner = () => {
	if (!reservation.owns()) {
		throw new Error(`Verification no longer owns ${lock}. Choose another directory for the report.`)
	}
}
try {
	const packageEvidence =
		candidate === undefined
			? undefined
			: action === "release"
				? {
						integrity: candidate.integrity,
						contract: await (
							await import("./Contract.ts")
						).comparePackedContract(root, candidate.packages[1].bytes),
					}
				: { integrity: candidate.integrity }
	const evidence: Array<Evidence> = []
	if (importing) {
		for (const file of evidenceInputs) {
			evidence.push(
				Schema.decodeSync(Schema.fromJsonString(Evidence))(await readFile(file, "utf8")),
			)
		}
	} else {
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-verification-run-"))
		try {
			for (const group of selected) {
				evidence.push(await run(group, directory, full, scratch, requireOwner))
			}
		} finally {
			await rm(scratch, { recursive: true, force: true })
		}
	}

	const report = matrix(source(), evidence, packageEvidence)
	const lines = [
		"| User promise | API | MCP | SDK | YAML | UI | CLI |",
		"|---|---|---|---|---|---|---|",
	]
	for (const row of report.cells) {
		lines.push(
			`| ${row.promise} | ${surfaces.map((surface) => row.surfaces[surface]?.status ?? "unverified").join(" | ")} |`,
		)
	}
	lines.push("", "| Domain or runtime guarantee | Result | Scope |", "|---|---|---|")
	for (const row of report.cases.filter((row) => row.surfaces.length === 0)) {
		lines.push(`| ${row.promise} | ${row.status} | ${row.boundary} |`)
	}
	if (report.contract !== undefined) {
		const count = report.contract.differences.length
		lines.push(
			"",
			count === 0
				? "The release matches the protected public contract."
				: `The release differs from the protected public contract in ${count} entries. See matrix.json for the fingerprints and affected entries.`,
		)
	}
	lines.push(
		"",
		`Release qualified: **${report.releaseQualified}**. Full boundaries, provenance and case results: matrix.json.`,
	)
	const summary = `${lines.join("\n")}\n`
	requireOwner()
	await writeFile(join(directory, "matrix.json"), JSON.stringify(report, null, 2))
	requireOwner()
	await writeFile(join(directory, "summary.md"), summary)
	if (githubSummary !== undefined) {
		requireOwner()
		await writeFile(githubSummary, summary, { flag: "a" })
	}
	process.stdout.write(`Verification evidence: ${directory}\n`)
	const deploymentTag = process.env["CHECKFU_DEPLOYMENT_RELEASE_TAG"]
	if (action === "release" && deploymentTag && report.releaseQualified && candidate !== undefined) {
		const { UpgradeEvidence, writeDeploymentAssets } = await import("./DeploymentAssets.ts")
		const upgrade = Schema.decodeUnknownOption(UpgradeEvidence)(
			report.cases.find(({ id }) => id === "retained-session-upgrade")?.evidence[0]?.meta,
		)
		await writeDeploymentAssets({
			root,
			directory,
			tag: deploymentTag,
			source: report.source,
			packages: candidate.packages,
			upgrade: Option.getOrUndefined(upgrade),
			requireOwner,
		})
	}
	const selectedCases =
		action === "report" || action === "release"
			? journeys
			: journeys.filter((journey) => evidence.some((run) => run.group === journey.group))
	if (
		selectedCases.some(
			(journey) => report.cases.find((row) => row.id === journey.id)?.status !== "passed",
		) ||
		(action === "release" && !report.releaseQualified)
	) {
		process.exitCode = 1
	}
} finally {
	await reservation.release()
}
