import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { runLogDetails, stageAlchemyDirectory } from "./WorkerdStack.ts"

const dirs: Array<string> = []

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("gives every stage its own Alchemy directory", () => {
	expect(stageAlchemyDirectory("wd-a")).not.toBe(stageAlchemyDirectory("wd-b"))
})

it("keeps this run's errors and SQLite records from the Alchemy run log", () => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-run-log-"))
	dirs.push(root)
	mkdirSync(join(root, "log"))
	const record = (time: number, level: string, message: unknown, fqn?: string) =>
		JSON.stringify({
			time,
			level,
			process: "sidecar",
			attributes: fqn === undefined ? {} : { fqn },
			data: { message, cause: null },
		})
	writeFileSync(
		join(root, "log", "2026-12-01T00-00-00-pid1.ndjson"),
		[
			record(5, "error", "an earlier run failed"),
			record(20, "info", "Port 1341 is in use"),
			record(21, "debug", "SQLITE_BUSY: database is locked", "ListingDatabase"),
			record(22, "error", { name: "Error", message: "metadata.sqlite" }),
			"not json",
		].join("\n"),
	)

	expect(runLogDetails(root, 10)).toEqual([
		"[debug sidecar ListingDatabase] SQLITE_BUSY: database is locked",
		'[error sidecar] {"name":"Error","message":"metadata.sqlite"}',
	])
	expect(runLogDetails(join(root, "missing"), 0)).toEqual([])
})
