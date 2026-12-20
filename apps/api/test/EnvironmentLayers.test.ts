import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it } from "vitest"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { baseFingerprint } from "../src/Workspace/EnvironmentLayers.ts"

const directories: Array<string> = []
afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true })
	}
})

const localMachine: Sandbox = {
	incarnation: "inc-1",
	exec: (command) =>
		Effect.sync(() => {
			const [program = "bash", ...args] = typeof command === "string" ? [command] : command
			const ran = spawnSync(program, args, { encoding: "utf8" })
			return {
				exitCode: ran.status ?? 1,
				stdout: ran.stdout,
				stderr: ran.stderr,
			} satisfies ExecResult
		}),
	readFile: () => Effect.succeed(new Uint8Array()),
	readTextFile: () => Effect.succeed(""),
	writeFile: () => Effect.void,
}

describe("a machine's base image fingerprint", () => {
	it("is read once before the first setup and kept, so files a setup writes later never change it (KIR-1508)", async () => {
		const directory = mkdtempSync(join(tmpdir(), "checkfu-base-"))
		directories.push(directory)
		const record = join(directory, "var", "lib", "checkfu-base-image")

		const first = await baseFingerprint(localMachine, undefined, record)
		expect(first).toMatch(/^[0-9a-f]{64}$/u)
		expect(readFileSync(record, "utf8").trim()).toBe(first)

		const recorded = "f".repeat(64)
		writeFileSync(record, `${recorded}\n`)
		expect(await baseFingerprint(localMachine, undefined, record)).toBe(recorded)
	})
})
