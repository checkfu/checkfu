import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import {
	isSafeMountRelativePath,
	materializeSandboxMounts,
	syncMemoryMountsBack,
} from "../src/Workspace/MountMaterializer.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const makeFakeSandbox = () => {
	const files = new Map<string, Uint8Array>()
	const commands: Array<ReadonlyArray<string>> = []
	const toBytes = (value: string | Uint8Array): Uint8Array =>
		typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)

	const sandbox: Sandbox = {
		incarnation: "inc-mounts",
		exec: (command) => {
			const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
			commands.push(argv)
			if (argv[0] === "rm" && argv[1] === "-rf") {
				const target = argv.at(-1) ?? ""
				for (const path of [...files.keys()]) {
					if (path === target || path.startsWith(`${target}/`)) {
						files.delete(path)
					}
				}
			}
			if (argv[0] === "find") {
				const root = argv[2] ?? ""
				const matched = [...files.keys()].filter((path) => path.startsWith(`${root}/`)).sort()
				return Effect.succeed({ exitCode: 0, stdout: matched.join("\n"), stderr: "" })
			}
			return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
		},
		readFile: (path) => {
			const data = files.get(path)
			if (data === undefined) {
				return Effect.fail(new SandboxError({ message: `ENOENT: ${path}` }))
			}
			return Effect.succeed(data)
		},
		readTextFile: (path) => {
			const data = files.get(path)
			if (data === undefined) {
				return Effect.fail(new SandboxError({ message: `ENOENT: ${path}` }))
			}
			return Effect.succeed(decoder.decode(data))
		},
		writeFile: (path, content) => {
			files.set(path, toBytes(content))
			return Effect.void
		},
	}

	return { sandbox, files, commands }
}

describe("Sandbox mount materialization and memory write-back", () => {
	it("materializes skills, session uploads, artifacts, and memory stores as real files owned by agent", async () => {
		const { sandbox, files, commands } = makeFakeSandbox()
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				harness: "claude-code",
				skills: [
					{
						name: "deploy-checks",
						content: "---\nname: deploy-checks\n---\nCheck rollout.\n",
						files: [{ relativePath: "scripts/check.sh", content: "echo ok\n" }],
					},
				],
				uploads: [{ relativePath: "report.csv", content: "id,total\n1,42\n" }],
				artifacts: [
					{
						name: "build-output",
						files: [{ relativePath: "dist/manifest.json", content: '{"ok":true}' }],
					},
				],
				memoryStores: [
					{
						name: "project-notes",
						access: "read_write",
						files: [
							{ relativePath: "decisions.md", content: "Keep relay allowlist strict.\n" },
							{ relativePath: "obsolete.md", content: "Remove me.\n" },
						],
					},
					{
						name: "team-handbook",
						access: "read_only",
						files: [{ relativePath: "rules.md", content: "Immutable.\n" }],
					},
				],
			}),
		)

		expect(snapshot.writtenFiles).toBe(7)
		expect(files.has("/mnt/skills/deploy-checks/SKILL.md")).toBe(true)
		expect(files.has("/mnt/skills/deploy-checks/scripts/check.sh")).toBe(true)
		expect(files.has("/home/agent/.claude/skills/deploy-checks/SKILL.md")).toBe(true)
		expect(files.has("/mnt/session/uploads/report.csv")).toBe(true)
		expect(files.has("/mnt/artifacts/build-output/dist/manifest.json")).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/project-notes/decisions.md`)).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/team-handbook/rules.md`)).toBe(true)

		// Every materialized root is chowned to agent:agent
		expect(commands.some((argv) => argv[0] === "chown" && argv.at(-1) === "/mnt/skills")).toBe(true)
		expect(
			commands.some((argv) => argv[0] === "chown" && argv.at(-1) === "/mnt/session/uploads"),
		).toBe(true)
		expect(commands.some((argv) => argv[0] === "chown" && argv.at(-1) === "/mnt/artifacts")).toBe(
			true,
		)
		expect(commands.some((argv) => argv[0] === "chown" && argv.at(-1) === MEMORY_MOUNT_ROOT)).toBe(
			true,
		)

		// Simulate turn mutations: add a new note, remove obsolete.md, leave decisions.md unchanged,
		// and attempt a write to the read_only store (must be ignored on sync-back).
		files.set(`${MEMORY_MOUNT_ROOT}/project-notes/new-finding.md`, encoder.encode("Found it.\n"))
		files.delete(`${MEMORY_MOUNT_ROOT}/project-notes/obsolete.md`)
		files.set(`${MEMORY_MOUNT_ROOT}/team-handbook/rules.md`, encoder.encode("Tampered.\n"))

		const written: Array<{
			readonly store: string
			readonly path: string
			readonly content: string
		}> = []
		const removed: Array<{ readonly store: string; readonly path: string }> = []

		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (store, path, content) => {
					written.push({ store, path, content })
					return Effect.void
				},
				remove: (store, path) => {
					removed.push({ store, path })
					return Effect.void
				},
			}),
		)

		expect(report.unchanged).toBe(1)
		expect(report.written).toEqual(["project-notes/new-finding.md"])
		expect(report.deleted).toEqual(["project-notes/obsolete.md"])
		expect(report.skippedReadOnly).toEqual(["team-handbook"])
		expect(written).toEqual([
			{ store: "project-notes", path: "new-finding.md", content: "Found it.\n" },
		])
		expect(removed).toEqual([{ store: "project-notes", path: "obsolete.md" }])
	})

	it("rejects path traversal and unsafe mount names", () => {
		expect(isSafeMountRelativePath("docs/guide.md")).toBe(true)
		expect(isSafeMountRelativePath("../secret")).toBe(false)
		expect(isSafeMountRelativePath("/etc/passwd")).toBe(false)
		expect(isSafeMountRelativePath("a//b")).toBe(false)
		expect(isSafeMountRelativePath("")).toBe(false)

		const { sandbox } = makeFakeSandbox()
		expect(() =>
			Effect.runSync(
				materializeSandboxMounts(sandbox, {
					uploads: [{ relativePath: "../escape.txt", content: "nope" }],
				}),
			),
		).toThrow(RangeError)

		expect(() =>
			Effect.runSync(
				materializeSandboxMounts(sandbox, {
					artifacts: [{ name: "../bad", files: [] }],
				}),
			),
		).toThrow(RangeError)
	})
})
