import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import * as Schema from "effect/Schema"
import { REPO_ROOT } from "./Generate.ts"
import {
	PublicSurfaceSnapshotSchema,
	computePublicSurfaceSnapshot,
	diffPublicSurfaceSnapshots,
} from "./PublicSurface.ts"
import type { PublicSurfaceSnapshot } from "./PublicSurface.ts"

export const PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH = "tools/forge/public-surface.snapshot.json"

const decodeSnapshotJson = Schema.decodeUnknownSync(
	Schema.fromJsonString(PublicSurfaceSnapshotSchema),
)

export const formatPublicSurfaceSnapshot = (snapshot: PublicSurfaceSnapshot): string =>
	`${JSON.stringify(snapshot, null, "\t")}\n`

export interface PublicSurfaceCheckResult {
	readonly ok: boolean
	readonly diffs: ReadonlyArray<string>
	readonly snapshot: PublicSurfaceSnapshot
}

export const runPublicSurfaceCheck = (options?: {
	readonly update?: boolean
	readonly repoRoot?: string
}): PublicSurfaceCheckResult => {
	const repoRoot = options?.repoRoot ?? REPO_ROOT
	const update = options?.update ?? false
	const snapshotPath = join(repoRoot, PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH)
	const actual = computePublicSurfaceSnapshot(repoRoot)

	if (update) {
		writeFileSync(snapshotPath, formatPublicSurfaceSnapshot(actual), "utf8")
		return { ok: true, diffs: [], snapshot: actual }
	}

	if (!existsSync(snapshotPath)) {
		return {
			ok: false,
			diffs: [`Missing committed snapshot at ${PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH}`],
			snapshot: actual,
		}
	}

	const expected = decodeSnapshotJson(readFileSync(snapshotPath, "utf8"))
	const diffs = diffPublicSurfaceSnapshots(expected, actual)
	return { ok: diffs.length === 0, diffs, snapshot: actual }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename

if (isMain) {
	const update = process.argv.includes("--update")
	const result = runPublicSurfaceCheck({ update })
	if (update) {
		process.stdout.write(`surface: updated ${PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH}\n`)
		process.exit(0)
	}
	if (!result.ok) {
		process.stderr.write(
			`Public surface drift detected (${result.diffs.length} difference${result.diffs.length === 1 ? "" : "s"}):\n`,
		)
		for (const line of result.diffs.slice(0, 50)) {
			process.stderr.write(`  - ${line}\n`)
		}
		if (result.diffs.length > 50) {
			process.stderr.write(`  ... and ${result.diffs.length - 50} more\n`)
		}
		process.stderr.write(
			`\nThe public API, SDK, CLI, YAML, and MCP surface is frozen.\n` +
				`If this change is intentional and reviewed, update ${PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH} with:\n` +
				`  bun run surface:update\n`,
		)
		process.exit(1)
	}
}
