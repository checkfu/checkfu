import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, describe, expect, it } from "vitest"

const api = resolve(import.meta.dirname, "..")
const output = mkdtempSync(join(tmpdir(), "mcp-conformance-"))
afterAll(() => rmSync(output, { recursive: true, force: true }))

const conformance = (args: ReadonlyArray<string>) => {
	const run = spawnSync("bun", ["run", "test:conformance", "--output-dir", output, ...args], {
		cwd: api,
		encoding: "utf8",
		timeout: 240_000,
	})
	return { status: run.status, log: `${run.stdout}\n${run.stderr}` }
}

describe("MCP client conformance", { tags: ["acceptance"] }, () => {
	it("passes every scenario of the MCP conformance suite outside the recorded baseline", () => {
		const run = conformance([
			"--suite",
			"all",
			"--expected-failures",
			"test/conformance/baseline.yml",
		])
		expect(run.log).toContain("Baseline check passed")
		expect(run.status, run.log).toBe(0)
	}, 300_000)

	it("fails a baseline entry that has started passing", () => {
		const stale = join(output, "stale.yml")
		writeFileSync(
			stale,
			readFileSync(join(api, "test/conformance/baseline.yml"), "utf8") +
				"  - auth/metadata-default\n",
		)
		const run = conformance(["--scenario", "auth/metadata-default", "--expected-failures", stale])
		expect(run.status, run.log).not.toBe(0)
	}, 120_000)
})
