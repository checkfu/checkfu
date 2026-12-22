import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, readdir, copyFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import { packWorkspacePackages, workspaceRepoRoot } from "./PackWorkspace.ts"
import type { PackedWorkspaceManifest } from "./PackWorkspace.ts"

const rootManifest = Schema.fromJsonString(
	Schema.Struct({
		workspaces: Schema.Struct({ catalog: Schema.Record(Schema.String, Schema.String) }),
	}),
)

const checkWorkerConsumer = async (root: string, manifest: PackedWorkspaceManifest) => {
	const api = manifest.packages["@checkfu/api"]
	if (!api) {
		throw new Error("The API package is missing from the candidate.")
	}
	const {
		workspaces: { catalog },
	} = Schema.decodeSync(rootManifest)(
		await readFile(join(workspaceRepoRoot, "package.json"), "utf8"),
	)
	const dependencies: Record<string, string> = {}
	dependencies["@checkfu/api"] = api.url
	for (const name of [
		"alchemy",
		"@alchemy.run/cloudflare",
		"effect",
		"@effect/platform-bun",
		"@effect/platform-node",
		"@types/node",
		"typescript",
	]) {
		const version = catalog[name]
		if (!version) {
			throw new Error(`Missing version for ${name}`)
		}
		dependencies[name] = version
	}
	const source = join(import.meta.dirname, "fixtures/workers")
	for (const file of await readdir(source)) {
		await copyFile(join(source, file), join(root, file.replace(/\.txt$/u, "")))
	}
	await writeFile(
		join(root, "package.json"),
		JSON.stringify({ private: true, type: "module", dependencies }),
	)
	const options = {
		cwd: root,
		stdio: "inherit" as const,
		env: { PATH: process.env["PATH"], HOME: process.env["HOME"] },
	}
	execFileSync("bun", ["install", "--ignore-scripts"], options)
	execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit"], options)
	execFileSync("node", ["boot.mjs"], options)
	process.stdout.write(`Verified installed API and SessionHost Workers at ${manifest.commit}\n`)
}

export const verifyInstalledWorkers = async () => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-workers-"))
	try {
		const manifest = await packWorkspacePackages({ outDir: join(root, "archives") })
		await checkWorkerConsumer(root, manifest)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}
