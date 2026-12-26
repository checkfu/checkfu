import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { archiveOf } from "../src/Workspace/WorkspaceMachine.ts"

/** Packs a directory with the machine's own script, and a tar that ends as given. */
const packed = async (mode: "sleep" | "checkpoint", exitCode: number, messages: string) => {
	const home = mkdtempSync(join(tmpdir(), "checkfu-archive-"))
	const tool = (name: string, script: string) => {
		writeFileSync(join(home, name), `#!/bin/sh\n${script}\n`)
		chmodSync(join(home, name), 0o755)
	}
	writeFileSync(join(home, "messages"), messages)
	tool("tar", `printf archive; cat "${home}/messages" >&2; exit ${exitCode}`)
	tool("zstd", "cat")
	// A sleep stops the agent's processes first; here it finds none.
	tool("id", "exit 1")
	tool("tr", "exit 1")
	const sandbox: Sandbox = {
		incarnation: "1",
		exec: (command) =>
			Effect.sync(() => {
				const [file = "", ...args] = typeof command === "string" ? ["sh", "-c", command] : command
				const ran = spawnSync(file, args, {
					encoding: "utf8",
					env: { PATH: `${home}:/usr/bin:/bin` },
				})
				return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }
			}),
		readFile: (path) => Effect.sync(() => readFileSync(path)),
		readTextFile: (path) => Effect.sync(() => readFileSync(path, "utf8")),
		writeFile: () => Effect.void,
	}
	try {
		let text = ""
		for await (const part of archiveOf(sandbox, join(home, "workspace"), [], mode)) {
			text += new TextDecoder().decode(part)
		}
		return text
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
}

// As GNU tar 1.35 words them.
const CHANGED = "tar: workspace/.checkfu/processes/p1.log: file changed as we read it\n"
const REMOVED = "tar: workspace/build.tmp: File removed before we read it\n"
const SHRANK = "tar: workspace/build.log: File shrank by 66034688 bytes; padding with zeros\n"

describe("the archive of a machine whose processes run", () => {
	it.each([
		["nothing changed", 0, ""],
		["a file grew", 1, CHANGED],
		["a file grew and another was removed", 1, CHANGED + REMOVED],
		["a file grew beside a socket", 1, `tar: workspace/app.sock: socket ignored\n${CHANGED}`],
	])("is kept when %s while it was packed", async (_, exitCode, messages) => {
		expect(await packed("checkpoint", exitCode, messages)).toBe("archive")
	})

	it.each([
		["a file was cut short and filled with zeros", 1, CHANGED + SHRANK],
		[
			"the name of a file cut short reads like a message that is let through",
			1,
			`${CHANGED}tar: workspace/a: socket ignored: File shrank by 8 bytes; padding with zeros\n`,
		],
		["tar says something else", 1, "tar: unknown option\n"],
		["tar says nothing", 1, ""],
		["tar failed", 2, `${CHANGED}tar: Exiting with failure status due to previous errors\n`],
	])("is refused when %s", async (_, exitCode, messages) => {
		await expect(packed("checkpoint", exitCode, messages)).rejects.toThrow("Could not pack")
	})

	it("is refused when a file changed after the processes were stopped", async () => {
		await expect(packed("sleep", 1, CHANGED)).rejects.toThrow("Could not pack")
	})
})
