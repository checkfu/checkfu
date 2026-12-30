import { spawnSync } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { candidateRecordInput, qualifiedPackages, QUALIFIED_RECORD } from "./Build.ts"
import { groupNames, groups, usesMachineImages } from "./Journeys.ts"
import type { Group } from "./Journeys.ts"
import { verifySource } from "./VerifySource.ts"

const root = resolve(import.meta.dirname, "../..")
const reportDirectory = process.env["CHECKFU_JOURNEY_REPORT_DIR"]
const usage = `Usage: bun run verify [all|workers|${groupNames.join("|")}] [--full]
       bun run verify release <qualified-directory> <integrity> <output-directory> <tag> [upgrade-from-tag]`

const bun = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
	spawnSync("bun", args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env } }).status ??
	1

const runGroup = (group: Group, full: boolean) => {
	const { cwd, script, filter, files } = groups[group]
	const candidate = candidateRecordInput()
	const env = {
		...(candidate === undefined
			? {}
			: { CHECKFU_RELEASE_CANDIDATES: resolve(candidate.recordPath) }),
		...(group.startsWith("browser") ? { CHECKFU_REQUIRE_BROWSER: "1" } : {}),
		...(group === "workerd-rest" && full ? { CHECKFU_PAIR_INBOUND: "1" } : {}),
		...(usesMachineImages(group) ? { CHECKFU_MACHINE_IMAGES: "1" } : {}),
	}
	if (group.startsWith("browser") && bun(["run", "--cwd", "apps/app", "build"]) !== 0) {
		return 1
	}
	return bun(
		[
			"run",
			"--cwd",
			cwd,
			script,
			...files,
			...(group === "browser-dashboard" ? ["--no-isolate"] : []),
			...(full || filter === undefined ? [] : ["--tagsFilter", filter]),
			...(reportDirectory === undefined
				? []
				: [
						"--reporter=default",
						"--reporter=json",
						`--outputFile.json=${resolve(root, reportDirectory, `${group}.json`)}`,
					]),
		],
		env,
	)
}

const [action = "all", ...inputs] = process.argv.slice(2)

if (action === "workers" && inputs.length === 0) {
	const { verifyInstalledWorkers } = await import("./InstalledWorkers.ts")
	await verifyInstalledWorkers()
} else if (action === "release") {
	const [directory, integrity, output, tag, upgradeFromTag] = inputs
	if (
		directory === undefined ||
		integrity === undefined ||
		output === undefined ||
		tag === undefined ||
		inputs.length > 5
	) {
		throw new Error(usage)
	}
	await mkdir(resolve(output), { recursive: true })
	const { writeDeploymentAssets } = await import("./DeploymentAssets.ts")
	const written = await writeDeploymentAssets({
		root,
		directory: resolve(output),
		tag,
		upgradeFromTag: upgradeFromTag || undefined,
		source: verifySource(root),
		packages: await qualifiedPackages(resolve(directory, QUALIFIED_RECORD), integrity, "commit"),
		requireOwner: () => {},
	})
	const { writeReleaseNotes } = await import("./ReleaseNotes.ts")
	writeReleaseNotes({
		root,
		directory: resolve(output),
		since: written.previous,
		commit: written.revision,
	})
} else {
	const selected = groupNames.filter((group) => action === "all" || group === action)
	const full = inputs.length === 1 && inputs[0] === "--full"
	if (selected.length === 0 || (inputs.length > 0 && !full)) {
		throw new Error(usage)
	}
	if (full && selected.some((group) => groups[group].script !== "test:workerd")) {
		throw new Error("Use --full with a Workerd test group.")
	}
	if (reportDirectory !== undefined) {
		await mkdir(resolve(root, reportDirectory), { recursive: true })
	}
	const failed = selected.filter((group) => runGroup(group, full) !== 0)
	if (failed.length > 0) {
		process.stderr.write(`Failed groups: ${failed.join(", ")}\n`)
		process.exitCode = 1
	}
}
