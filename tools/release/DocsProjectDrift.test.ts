import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const checkfu = String.raw`#!/bin/sh
[ "$#" -eq 5 ] && [ "$*" = "--format json apply . --dry-run" ] || exit 9
printf '%s\n' "$*" >> "$CHECKFU_FIXTURE_CALLS"
if [ "$CHECKFU_FIXTURE_EXIT" != 0 ]; then
  echo "fixture command failed" >&2
  exit "$CHECKFU_FIXTURE_EXIT"
fi
cat "$CHECKFU_FIXTURE_PREVIEW"
`

it("enforces the documented CI policy through one read-only preview", () => {
	const guide = readFileSync(
		new URL("../../apps/docs/guides/agents-as-code.mdx", import.meta.url),
		"utf8",
	)
	const source = guide.split("```sh project-drift.sh\n")[1]?.split("\n```")[0]
	if (source === undefined) {
		throw new Error("Expected a named project drift example.")
	}
	const directory = mkdtempSync(join(tmpdir(), "checkfu-project-drift-"))
	try {
		const project = join(directory, "project")
		mkdirSync(project)
		const lock = join(project, "checkfu-lock.json")
		const locked = '{"base_url":"https://deployment.example","resources":{}}\n'
		writeFileSync(lock, locked)
		writeFileSync(join(directory, "checkfu"), checkfu, { mode: 0o700 })
		const status = join(directory, "status.json")
		const invocations = join(directory, "calls.txt")
		const unchanged = { action: "unchanged", file: "agents/a.md" }
		const run = (output: string, exit = 0) => {
			writeFileSync(status, output)
			writeFileSync(invocations, "")
			const child = spawnSync("/bin/sh", ["-c", source], {
				cwd: project,
				env: {
					...process.env,
					PATH: `${directory}:${process.env["PATH"] ?? ""}`,
					CHECKFU_FIXTURE_CALLS: invocations,
					CHECKFU_FIXTURE_PREVIEW: status,
					CHECKFU_FIXTURE_EXIT: String(exit),
				},
				encoding: "utf8",
				timeout: 10_000,
			})
			expect(child.error).toBeUndefined()
			expect(readFileSync(invocations, "utf8")).toBe("--format json apply . --dry-run\n")
			expect(readFileSync(lock, "utf8")).toBe(locked)
			return child
		}
		expect(run(JSON.stringify([unchanged])).status).toBe(0)
		for (const action of [
			"create",
			"update",
			"blocked",
			"skipped",
			"archive",
			"revoke",
			"forget",
		]) {
			const response = run(
				JSON.stringify([
					unchanged,
					{ action, file: "agents/b.md", reason: "synthetic private configuration" },
				]),
			)
			expect(response.status).toBe(1)
			expect(response.stderr).toBe(JSON.stringify({ action, file: "agents/b.md" }) + "\n")
		}
		const control = String.fromCharCode(27)
		const file = "agents/" + control + "notes.md"
		const drift = run(JSON.stringify([{ file, action: "update" }]))
		expect(drift).toMatchObject({ status: 1 })
		expect(drift.stderr).not.toContain(control)
		expect(JSON.parse(drift.stderr)).toEqual({ action: "update", file })
		for (const invalid of [
			"[]",
			"{}",
			"{",
			'[{"action":"unknown","file":"bad.md"}]',
			'[{"action":"unchanged"}]',
			`${JSON.stringify([unchanged])}\n[]`,
		]) {
			expect(run(invalid)).toMatchObject({
				status: 1,
				stderr: "Expected a nonempty Checkfu project preview.\n",
			})
		}
		for (const exit of [6, 7]) {
			expect(run("", exit)).toMatchObject({ status: exit, stderr: "fixture command failed\n" })
		}
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}, 60_000)
