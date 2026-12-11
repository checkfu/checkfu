import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import {
	decodePersistedMountState,
	encodePersistedMountState,
	isSafeMountRelativePath,
	materializeSandboxMounts,
	syncMemoryMountsBack,
} from "../src/Workspace/MountMaterializer.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const toBytes = (value: string | Uint8Array): Uint8Array =>
	typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)

interface FakeSandboxControls {
	findResult?: (root: string) => {
		readonly exitCode: number
		readonly stdout: string
		readonly stderr: string
	}
}

const makeFakeSandbox = (controls: FakeSandboxControls = {}) => {
	const files = new Map<string, Uint8Array>()
	const commands: Array<ReadonlyArray<string>> = []

	const sandbox: Sandbox = {
		incarnation: "inc-mounts",
		exec: (command) => {
			const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
			commands.push(argv)
			if (argv[0] === "rm" && argv[1] === "-rf") {
				const target = argv.at(-1) ?? ""
				for (const path of files.keys()) {
					if (path === target || path.startsWith(`${target}/`)) {
						files.delete(path)
					}
				}
			}
			if (argv[0] === "find") {
				const root = argv[2] ?? ""
				if (controls.findResult !== undefined) {
					return Effect.succeed(controls.findResult(root))
				}
				const matched = [...files.keys()].filter((path) => path.startsWith(`${root}/`)).toSorted()
				const stdout = matched.length === 0 ? "" : `${matched.join("\0")}\0`
				return Effect.succeed({ exitCode: 0, stdout, stderr: "" })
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
	it("materializes skills, uploads, and artifacts as read-only root-owned files and writable memory stores as harness:agent", async () => {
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
		expect(files.has("/home/harness/.claude/skills/deploy-checks/SKILL.md")).toBe(true)
		expect(files.has("/mnt/session/uploads/report.csv")).toBe(true)
		expect(files.has("/mnt/artifacts/build-output/dist/manifest.json")).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/project-notes/decisions.md`)).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/team-handbook/rules.md`)).toBe(true)

		// Read-only roots are locked down as root:root with 0555 directories; writable memory stores are harness:agent
		expect(
			commands.some(
				(argv) => argv[0] === "chown" && argv[2] === "root:root" && argv.at(-1) === "/mnt/skills",
			),
		).toBe(true)
		expect(
			commands.some(
				(argv) =>
					argv[0] === "chown" && argv[2] === "root:root" && argv.at(-1) === "/mnt/session/uploads",
			),
		).toBe(true)
		expect(
			commands.some(
				(argv) =>
					argv[0] === "chown" && argv[2] === "root:root" && argv.at(-1) === "/mnt/artifacts",
			),
		).toBe(true)
		expect(
			commands.some(
				(argv) =>
					argv[0] === "chown" &&
					argv[2] === "root:root" &&
					argv.at(-1) === `${MEMORY_MOUNT_ROOT}/team-handbook`,
			),
		).toBe(true)
		expect(
			commands.some(
				(argv) =>
					argv[0] === "chown" &&
					argv[2] === "harness:agent" &&
					argv.at(-1) === `${MEMORY_MOUNT_ROOT}/project-notes`,
			),
		).toBe(true)

		// Simulate turn mutations: add a new note, remove obsolete.md, leave decisions.md unchanged,
		// and attempt a write to the read_only store (must be ignored on sync-back).
		files.set(`${MEMORY_MOUNT_ROOT}/project-notes/new-finding.md`, encoder.encode("Found it.\n"))
		files.delete(`${MEMORY_MOUNT_ROOT}/project-notes/obsolete.md`)
		files.set(`${MEMORY_MOUNT_ROOT}/team-handbook/rules.md`, encoder.encode("Tampered.\n"))

		const written: Array<{
			readonly store: string
			readonly path: string
			readonly content: string
			readonly expectedSha256: string | null
		}> = []
		const removed: Array<{
			readonly store: string
			readonly path: string
			readonly expectedSha256: string
		}> = []

		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (store, path, content, expectedSha256) => {
					written.push({ store, path, content, expectedSha256 })
					return Effect.void
				},
				remove: (store, path, expectedSha256) => {
					removed.push({ store, path, expectedSha256 })
					return Effect.void
				},
			}),
		)

		expect(report.unchanged).toBe(1)
		expect(report.written).toEqual(["project-notes/new-finding.md"])
		expect(report.deleted).toEqual(["project-notes/obsolete.md"])
		expect(report.skippedReadOnly).toEqual(["team-handbook"])
		expect(written).toEqual([
			{
				store: "project-notes",
				path: "new-finding.md",
				content: "Found it.\n",
				expectedSha256: null,
			},
		])
		expect(removed).toHaveLength(1)
		expect(removed[0]?.store).toBe("project-notes")
		expect(removed[0]?.path).toBe("obsolete.md")
		expect(removed[0]?.expectedSha256).toMatch(/^[0-9a-f]{64}$/u)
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

	it("refuses to delete memory files when find exits nonzero or output is truncated", async () => {
		const controls: FakeSandboxControls = {}
		const { sandbox } = makeFakeSandbox(controls)
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "project-notes",
						access: "read_write",
						files: [{ relativePath: "important.md", content: "Do not wipe me.\n" }],
					},
				],
			}),
		)

		const written: Array<string> = []
		const removed: Array<string> = []
		const writer = {
			write: (store: string, path: string) => {
				written.push(`${store}/${path}`)
				return Effect.void
			},
			remove: (store: string, path: string) => {
				removed.push(`${store}/${path}`)
				return Effect.void
			},
		}

		// Nonzero find exit code must fail with zero writes and zero removals
		controls.findResult = () => ({ exitCode: 1, stdout: "", stderr: "permission denied" })
		await expect(
			Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer)),
		).rejects.toThrow(/Failed to scan memory store/)
		expect(written).toEqual([])
		expect(removed).toEqual([])

		// Truncated stdout (missing trailing NUL) must also fail with zero writes and zero removals
		controls.findResult = (root) => ({
			exitCode: 0,
			stdout: `${root}/important.md`,
			stderr: "",
		})
		await expect(
			Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer)),
		).rejects.toThrow(/missing NUL terminator/)
		expect(written).toEqual([])
		expect(removed).toEqual([])

		// Genuine empty scan (exit 0, empty stdout) removes the deleted file as expected
		controls.findResult = () => ({ exitCode: 0, stdout: "", stderr: "" })
		const emptyReport = await Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer))
		expect(emptyReport.deleted).toEqual(["project-notes/important.md"])
		expect(removed).toEqual(["project-notes/important.md"])
	})

	it("preserves exact memory paths with trailing spaces using NUL-delimited scans", async () => {
		const { sandbox } = makeFakeSandbox()
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "notes",
						access: "read_write",
						files: [{ relativePath: "spaced/file .md", content: "Exact path.\n" }],
					},
				],
			}),
		)

		const written: Array<string> = []
		const removed: Array<string> = []
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (store, path) => {
					written.push(`${store}/${path}`)
					return Effect.void
				},
				remove: (store, path) => {
					removed.push(`${store}/${path}`)
					return Effect.void
				},
			}),
		)

		expect(report.unchanged).toBe(1)
		expect(report.written).toEqual([])
		expect(report.deleted).toEqual([])
		expect(written).toEqual([])
		expect(removed).toEqual([])
	})

	it("cleans stale harness skill directories when skills are removed or switched with cleanMissing", async () => {
		const { sandbox, files } = makeFakeSandbox()
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				harness: "claude-code",
				skills: [{ name: "deploy", content: "# Deploy\n" }],
				cleanMissing: true,
			}),
		)
		expect(files.has("/mnt/skills/deploy/SKILL.md")).toBe(true)
		expect(files.has("/home/harness/.claude/skills/deploy/SKILL.md")).toBe(true)

		// Switching harness cleans the previous harness's stale skill directory.
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				harness: "codex",
				skills: [{ name: "review", content: "# Review\n" }],
				cleanMissing: true,
			}),
		)
		expect(files.has("/home/harness/.claude/skills/deploy/SKILL.md")).toBe(false)
		expect(files.has("/home/harness/.codex/skills/review/SKILL.md")).toBe(true)

		// Removing all skills with cleanMissing removes both /mnt/skills and all harness skill dirs.
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				harness: "codex",
				skills: [],
				cleanMissing: true,
			}),
		)
		expect(files.has("/mnt/skills/review/SKILL.md")).toBe(false)
		expect(files.has("/home/harness/.codex/skills/review/SKILL.md")).toBe(false)
	})

	it("round-trips persisted mount state so memory edits still sync back after DO eviction", async () => {
		const { sandbox, files } = makeFakeSandbox()
		const initial = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "notes",
						access: "read_write",
						files: [{ relativePath: "plan.md", content: "v1\n" }],
					},
					{
						name: "handbook",
						access: "read_only",
						files: [{ relativePath: "rules.md", content: "fixed\n" }],
					},
				],
			}),
		)

		// Simulate DO KV persistence + eviction via structured clone.
		const persisted = structuredClone(encodePersistedMountState(true, initial))
		const restored = decodePersistedMountState(persisted)
		expect(restored.materialized).toBe(true)
		expect(restored.snapshot).toBeDefined()
		expect(restored.snapshot!.memoryStores.find((s) => s.name === "handbook")?.hashes.size).toBe(0)

		// Edit /mnt/memory after eviction and sync back using restored snapshot.
		files.set(`${MEMORY_MOUNT_ROOT}/notes/plan.md`, encoder.encode("v2\n"))
		const written: Array<{
			readonly path: string
			readonly content: string
			readonly expected: string | null
		}> = []
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, restored.snapshot!, {
				write: (_store, path, content, expected) => {
					written.push({ path, content, expected })
					return Effect.void
				},
				remove: () => Effect.void,
			}),
		)
		expect(report.written).toEqual(["notes/plan.md"])
		expect(report.skippedReadOnly).toEqual(["handbook"])
		expect(written).toHaveLength(1)
		expect(written[0]?.content).toBe("v2\n")
		expect(written[0]?.expected).toMatch(/^[0-9a-f]{64}$/u)
	})
})
