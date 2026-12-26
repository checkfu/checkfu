import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { MAX_MEMORIES_PER_STORE, MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { ExecResult, Sandbox, SandboxExecOptions } from "../src/Sandbox/Sandboxes.ts"
import { ARTIFACT_MOUNT_ROOT } from "@checkfu/domain/Session"
import {
	decodePersistedMountState,
	encodePersistedMountState,
	isSafeMountRelativePath,
	loadSessionMountPlan,
	makeSessionMemoryWriteBack,
	materializeSandboxMounts,
	mountsLeftOut,
	syncMemoryMountsBack,
	withLeftOutMounts,
	withNotSavedMemory,
} from "../src/Workspace/MountMaterializer.ts"
import type { SandboxMountSnapshot } from "../src/Workspace/MountMaterializer.ts"
import { MOUNT_PART_BYTES } from "../src/Workspace/MountPlacement.ts"
import type { SessionArtifacts } from "../src/Workspace/SessionArtifacts.ts"
import type { SessionMemory } from "../src/Workspace/SessionMemory.ts"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const toBytes = (value: string | Uint8Array): Uint8Array =>
	typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)

const tempDirs: Array<string> = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

interface FakeSandboxControls {
	scanResult?: ((root: string) => ExecResult) | undefined
	beforeRead?: ((path: string) => void) | undefined
	beforeReadBatch?: ((paths: ReadonlyArray<string>) => void) | undefined
}

const makeFakeSandbox = (controls: FakeSandboxControls = {}) => {
	const rootDir = mkdtempSync(join(tmpdir(), "checkfu-mounts-"))
	tempDirs.push(rootDir)
	const toHost = (containerPath: string) => join(rootDir, containerPath.replace(/^\/+/u, ""))
	const commands: Array<ReadonlyArray<string>> = []
	const execRecords: Array<{ readonly argv: ReadonlyArray<string>; readonly user?: string }> = []
	let readFileCalls = 0
	let maxTransferBytes = 0

	const recordBytes = (size: number) => {
		if (size > maxTransferBytes) {
			maxTransferBytes = size
		}
	}

	const sandbox: Sandbox = {
		incarnation: "inc-mounts",
		exec: (command, options?: SandboxExecOptions) => {
			const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
			commands.push(argv)
			execRecords.push({ argv, ...(options?.user === undefined ? {} : { user: options.user }) })
			if (argv[0] === "rm" && argv[1] === "-rf") {
				rmSync(toHost(argv.at(-1) ?? ""), { recursive: true, force: true })
				return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
			}
			if (argv[0] === "mkdir" && argv[1] === "-p") {
				for (const path of argv.slice(3)) {
					mkdirSync(toHost(path), { recursive: true })
				}
				return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
			}
			if (argv[0] === "sh" && argv[2]?.startsWith("while ")) {
				const ran = spawnSync(
					"sh",
					argv.slice(1).map((arg) => (arg.startsWith("/") ? toHost(arg) : arg)),
					{ encoding: "utf8", input: options?.stdin },
				)
				return Effect.succeed({ exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr })
			}
			if (argv[0] === "find") {
				const root = argv[2] ?? ""
				if (controls.scanResult !== undefined) {
					return Effect.succeed(controls.scanResult(root))
				}
				const hostRoot = toHost(root)
				const ran = spawnSync("find", ["-P", hostRoot, "-mindepth", "1", "-type", "f", "-print0"], {
					encoding: "utf8",
				})
				const stdout = ran.stdout.replaceAll(hostRoot, root)
				recordBytes(encoder.encode(stdout).byteLength)
				return Effect.succeed({ exitCode: ran.status ?? 1, stdout, stderr: ran.stderr })
			}
			if (argv[0] === "/usr/bin/python3") {
				const script = argv.indexOf("-c") + 1
				const mode = argv[script + 1] ?? ""
				const root = argv[script + 2] ?? ""
				if (mode === "scan" && controls.scanResult !== undefined) {
					return Effect.succeed(controls.scanResult(root))
				}
				if (mode === "read" && controls.beforeReadBatch !== undefined) {
					const rawStdin =
						typeof options?.stdin === "string"
							? options.stdin
							: options?.stdin === undefined
								? "[]"
								: decoder.decode(options.stdin)
					controls.beforeReadBatch(JSON.parse(rawStdin) as ReadonlyArray<string>)
				}
				const mapped = argv.map((arg, index) =>
					index > script && arg.startsWith("/") ? toHost(arg) : arg,
				)
				const ran = spawnSync("/usr/bin/python3", mapped.slice(1), {
					encoding: "utf8",
					env: { ...process.env, LC_ALL: "en_US.ISO8859-1" },
					...(options?.stdin === undefined ? {} : { input: options.stdin }),
				})
				recordBytes(encoder.encode(ran.stdout).byteLength)
				return Effect.succeed({ exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr })
			}
			return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
		},
		readFile: (path) => {
			readFileCalls += 1
			controls.beforeRead?.(path)
			const host = toHost(path)
			if (!existsSync(host)) {
				return Effect.fail(new SandboxError({ message: `ENOENT: ${path}` }))
			}
			const data = new Uint8Array(readFileSync(host))
			recordBytes(data.byteLength)
			return Effect.succeed(data)
		},
		readTextFile: (path) => {
			readFileCalls += 1
			const host = toHost(path)
			if (!existsSync(host)) {
				return Effect.fail(new SandboxError({ message: `ENOENT: ${path}` }))
			}
			return Effect.succeed(readFileSync(host, "utf8"))
		},
		writeFile: (path, content) => {
			const host = toHost(path)
			mkdirSync(dirname(host), { recursive: true })
			writeFileSync(host, toBytes(content))
			return Effect.void
		},
	}

	const files = {
		has: (path: string) => existsSync(toHost(path)),
		set: (path: string, content: Uint8Array) => {
			const host = toHost(path)
			mkdirSync(dirname(host), { recursive: true })
			writeFileSync(host, content)
		},
		delete: (path: string) => {
			rmSync(toHost(path), { force: true })
		},
		symlink: (target: string, linkPath: string) => {
			const host = toHost(linkPath)
			mkdirSync(dirname(host), { recursive: true })
			if (existsSync(host)) {
				unlinkSync(host)
			}
			symlinkSync(target, host)
		},
	}

	return {
		sandbox,
		files,
		commands,
		execRecords,
		rootDir,
		toHost,
		stats: () => ({ readFileCalls, maxTransferBytes }),
		resetStats: () => {
			readFileCalls = 0
			maxTransferBytes = 0
			execRecords.length = 0
		},
	}
}

describe("Sandbox mount materialization and memory write-back", () => {
	it("mounts a 1 GiB artifact file byte for byte while holding one part at a time", async () => {
		const size = 1024 * 1024 * 1024 + 123
		const period = 251
		const pattern = Uint8Array.from(
			{ length: MOUNT_PART_BYTES + period },
			(_, index) => (index * 31 + 7) % period,
		)
		const source = (offset: number, length: number) =>
			pattern.subarray(offset % period, (offset % period) + length)
		const expected = createHash("sha256")
		for (let offset = 0; offset < size; offset += MOUNT_PART_BYTES) {
			expected.update(source(offset, Math.min(MOUNT_PART_BYTES, size - offset)))
		}
		let loading = true
		let readDuringLoad = false
		let largestRead = 0
		const artifacts: SessionArtifacts = {
			mounts: async () => [`${ARTIFACT_MOUNT_ROOT}/big`],
			files: async () => [{ path: "data.bin", size }],
			read: async (_mount, _path, offset, length) => {
				readDuringLoad ||= loading
				largestRead = Math.max(largestRead, length)
				return source(offset, length).slice()
			},
		}
		const memory = { mounts: async () => [] } as unknown as SessionMemory
		const plan = await Effect.runPromise(loadSessionMountPlan(artifacts, memory))
		loading = false
		expect(readDuringLoad).toBe(false)

		const staged = new Map<string, { hash: ReturnType<typeof createHash>; parts: number }>()
		const files = new Map<string, string>()
		const answers = [{ need: [0] }, { kept: [], outdated: [], aside: [] }]
		let largestWrite = 0
		const ok = { exitCode: 0, stdout: "", stderr: "" }
		const sandbox: Sandbox = {
			incarnation: "inc-large",
			exec: (command) =>
				Effect.sync(() => {
					const argv = typeof command === "string" ? ["sh", "-c", command] : [...command]
					if (argv[0] === "sh" && argv[1] === "-c" && argv[2]?.startsWith("cat ")) {
						const parts = staged.get(argv[4] ?? "")
						if (parts !== undefined) {
							files.set(argv[5]?.split("/").at(-1) ?? "", parts.hash.digest("hex"))
						}
					}
					if (argv[0] === "/usr/bin/python3") {
						return { ...ok, stdout: JSON.stringify(answers.shift()) }
					}
					return ok
				}),
			readFile: () => Effect.die("not read"),
			readTextFile: () => Effect.die("not read"),
			writeFile: (path, content) =>
				Effect.sync(() => {
					const bytes = typeof content === "string" ? encoder.encode(content) : content
					largestWrite = Math.max(largestWrite, bytes.byteLength)
					const slash = path.lastIndexOf("/")
					const dir = path.slice(0, slash)
					if (dir.startsWith("/tmp/checkfu-mount-")) {
						const entry = staged.get(dir) ?? { hash: createHash("sha256"), parts: 0 }
						expect(path.slice(slash + 1)).toBe(String(entry.parts).padStart(8, "0"))
						entry.hash.update(bytes)
						entry.parts += 1
						staged.set(dir, entry)
					} else {
						files.set(path, createHash("sha256").update(bytes).digest("hex"))
					}
				}),
		}
		await Effect.runPromise(materializeSandboxMounts(sandbox, plan))
		expect(files.get("0")).toBe(expected.digest("hex"))
		expect(largestRead).toBeLessThanOrEqual(MOUNT_PART_BYTES)
		expect(largestWrite).toBeLessThanOrEqual(MOUNT_PART_BYTES)
	}, 120_000)

	it("writes many mounted files in a few commands", async () => {
		const { sandbox, commands, toHost } = makeFakeSandbox()
		const notes = Array.from({ length: 250 }, (_, index) => ({
			relativePath: `topic ${index % 5}/it's $HOME ${index}.md`,
			content: index === 7 ? "" : `é note ${index}\n`.repeat(index % 40),
		}))
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [{ name: "notes", access: "read_write", files: notes }],
			}),
		)
		for (const { relativePath, content } of notes) {
			expect(readFileSync(toHost(`${MEMORY_MOUNT_ROOT}/notes/${relativePath}`), "utf8")).toBe(
				content,
			)
		}
		expect(commands.length).toBeLessThan(20)
	})

	it("materializes skills, uploads, and artifacts as read-only root-owned files and writable memory stores for the agent user", async () => {
		const { sandbox, files } = makeFakeSandbox()
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				skills: [
					{
						name: "deploy-checks",
						files: [
							{
								relativePath: "SKILL.md",
								content: "---\nname: deploy-checks\n---\nCheck rollout.\n",
							},
							{ relativePath: "scripts/check.sh", content: "echo ok\n" },
						],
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
		expect(files.has("/mnt/session/uploads/report.csv")).toBe(true)
		expect(files.has("/mnt/artifacts/build-output/dist/manifest.json")).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/project-notes/decisions.md`)).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/team-handbook/rules.md`)).toBe(true)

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

	it("mounts folders and memories named in any script, and leaves out only names a file system cannot hold", async () => {
		const { sandbox, files } = makeFakeSandbox()
		const tooLong = "議".repeat(90)
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				artifacts: [
					{ name: "Quarterly Report", files: [{ relativePath: "index.html", content: "<p>" }] },
					{ name: tooLong, files: [{ relativePath: "index.html", content: "<p>" }] },
				],
				memoryStores: [
					{
						name: "顧客メモ",
						access: "read_write",
						files: [
							{ relativePath: "方針.md", content: "First.\n" },
							{ relativePath: `${tooLong}.md`, content: "Kept in the store.\n" },
						],
					},
					{
						name: tooLong,
						access: "read_write",
						files: [{ relativePath: "a.md", content: "Kept in the store.\n" }],
					},
				],
			}),
		)
		expect(files.has("/mnt/artifacts/Quarterly Report/index.html")).toBe(true)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/顧客メモ/方針.md`)).toBe(true)
		expect(snapshot.writtenFiles).toBe(2)

		// More than one scan answers with, so that the names also go to the machine and back.
		const changed = ["方針.md", ...Array.from({ length: 7 }, (_, i) => `議事録${i}.md`)]
		for (const name of changed) {
			files.set(`${MEMORY_MOUNT_ROOT}/顧客メモ/${name}`, encoder.encode(name.padEnd(80_000, "x")))
		}
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: () => Effect.void,
				remove: () => Effect.void,
			}),
		)
		expect(report.written.toSorted()).toEqual(changed.map((name) => `顧客メモ/${name}`).toSorted())
		expect(report.deleted).toEqual([])
		expect(report.notSaved).toEqual([])
	})

	it("names every mounted file and folder that it leaves out", async () => {
		const { sandbox, files } = makeFakeSandbox()
		const tooLong = "議".repeat(90)
		const content = "x"
		const plan = {
			skills: [
				{ name: "review", content, files: [{ relativePath: `docs/${tooLong}.md`, content }] },
			],
			uploads: [
				{ relativePath: "report.pdf", content },
				{ relativePath: `${tooLong}.pdf`, content },
			],
			artifacts: [
				{ name: "site", files: [{ relativePath: `${tooLong}.html`, content }] },
				{ name: tooLong, files: [{ relativePath: "index.html", content }] },
			],
			memoryStores: [
				{
					name: "notes",
					access: "read_write" as const,
					files: [{ relativePath: `${tooLong}.md`, content }],
				},
			],
		}
		await Effect.runPromise(materializeSandboxMounts(sandbox, plan))
		expect(files.has("/mnt/session/uploads/report.pdf")).toBe(true)
		const leftOut = mountsLeftOut(plan)
		expect(leftOut).toEqual([
			`/mnt/session/uploads/${tooLong}.pdf`,
			`/mnt/artifacts/site/${tooLong}.html`,
			`/mnt/artifacts/${tooLong}`,
			`/mnt/skills/review/docs/${tooLong}.md`,
			`${MEMORY_MOUNT_ROOT}/notes/${tooLong}.md`,
		])
		expect(leftOut.filter((path) => files.has(path))).toEqual([])
		const told = withLeftOutMounts(
			{ content: [{ type: "text", text: "done" }], isError: false },
			leftOut,
		)
		expect(told.content).toEqual([
			{ type: "text", text: "done" },
			{ type: "text", text: expect.stringContaining(leftOut.join("\n")) },
		])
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
		const { sandbox, toHost } = makeFakeSandbox(controls)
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

		// Nonzero scan exit code must fail with zero writes and zero removals
		controls.scanResult = () => ({ exitCode: 1, stdout: "", stderr: "permission denied" })
		await expect(
			Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer)),
		).rejects.toThrow(/Failed to scan memory store/)
		expect(written).toEqual([])
		expect(removed).toEqual([])

		// Truncated stdout (missing completion terminator) must also fail with zero writes and zero removals
		controls.scanResult = (root) => ({
			exitCode: 0,
			stdout: `${root}/important.md`,
			stderr: "",
		})
		await expect(
			Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer)),
		).rejects.toThrow(/Incomplete memory store scan/)
		expect(written).toEqual([])
		expect(removed).toEqual([])

		// Genuine empty scan removes the deleted file as expected
		controls.scanResult = undefined
		rmSync(toHost(`${MEMORY_MOUNT_ROOT}/project-notes/important.md`), { force: true })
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

	it("cleans stale skill directories when skills are replaced or removed with cleanMissing", async () => {
		const { sandbox, files } = makeFakeSandbox()
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				skills: [{ name: "deploy", files: [{ relativePath: "SKILL.md", content: "# Deploy\n" }] }],
				cleanMissing: true,
			}),
		)
		expect(files.has("/mnt/skills/deploy/SKILL.md")).toBe(true)

		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				skills: [{ name: "review", files: [{ relativePath: "SKILL.md", content: "# Review\n" }] }],
				cleanMissing: true,
			}),
		)
		expect(files.has("/mnt/skills/deploy/SKILL.md")).toBe(false)
		expect(files.has("/mnt/skills/review/SKILL.md")).toBe(true)

		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				skills: [],
				cleanMissing: true,
			}),
		)
		expect(files.has("/mnt/skills/review/SKILL.md")).toBe(false)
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

	it("saves a store's edits, then takes the store out of the machine without deleting its memories", async () => {
		const { sandbox, files } = makeFakeSandbox()
		const store = (name: string, content: string) => ({
			name,
			access: "read_write" as const,
			files: [{ relativePath: "plan.md", content }],
		})
		const calls: Array<string> = []
		const writer = {
			write: (name: string, path: string, content: string) =>
				Effect.sync(() => void calls.push(`write ${name}/${path} ${content}`)),
			remove: (name: string, path: string) =>
				Effect.sync(() => void calls.push(`remove ${name}/${path}`)),
		}
		const mounted = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [store("leaving", "v1"), store("staying", "v1")],
			}),
		)
		files.set(`${MEMORY_MOUNT_ROOT}/leaving/plan.md`, encoder.encode("v2"))
		await Effect.runPromise(syncMemoryMountsBack(sandbox, mounted, writer))

		const next = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [store("staying", "v1")],
				cleanMissing: true,
			}),
		)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/leaving/plan.md`)).toBe(false)
		const report = await Effect.runPromise(syncMemoryMountsBack(sandbox, next, writer))
		expect(report.deleted).toEqual([])
		expect(calls).toEqual(["write leaving/plan.md v2"])
	})

	it("drops privileges and refuses symlink, symlinked-directory, and TOCTOU swap reads", async () => {
		const controls: FakeSandboxControls = {}
		const { sandbox, files, execRecords, rootDir, toHost, stats, resetStats } =
			makeFakeSandbox(controls)
		const secretDir = join(rootDir, "outside-secret")
		mkdirSync(secretDir, { recursive: true })
		const secretFile = join(secretDir, "token.txt")
		writeFileSync(secretFile, "ROOT-SECRET-999\n")

		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "notes",
						access: "read_write",
						files: [
							{ relativePath: "keep.md", content: "v1\n" },
							{ relativePath: "target.md", content: "orig\n" },
						],
					},
				],
			}),
		)
		files.set(`${MEMORY_MOUNT_ROOT}/notes/keep.md`, encoder.encode("v2\n"))
		files.symlink(secretFile, `${MEMORY_MOUNT_ROOT}/notes/link.md`)
		files.symlink(secretDir, `${MEMORY_MOUNT_ROOT}/notes/sub-link`)
		controls.beforeRead = (path) => {
			if (path === `${MEMORY_MOUNT_ROOT}/notes/target.md`) {
				files.symlink(secretFile, path)
			}
		}
		resetStats()

		const written: Array<{ readonly path: string; readonly content: string }> = []
		await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (_store, path, content) => {
					written.push({ path, content })
					return Effect.void
				},
				remove: () => Effect.void,
			}),
		)

		expect(JSON.stringify(written)).not.toContain("ROOT-SECRET-999")
		expect(written).toEqual([{ path: "keep.md", content: "v2\n" }])
		expect(stats().readFileCalls).toBe(0)
		expect(execRecords.length).toBeGreaterThan(0)
		expect(execRecords.every((entry) => entry.user === "agent")).toBe(true)

		// Replacing the store root itself with a symlink must fail closed without reading or deleting
		rmSync(toHost(`${MEMORY_MOUNT_ROOT}/notes`), { recursive: true, force: true })
		files.symlink(secretDir, `${MEMORY_MOUNT_ROOT}/notes`)
		const rootSwapRemoved: Array<string> = []
		await expect(
			Effect.runPromise(
				syncMemoryMountsBack(sandbox, snapshot, {
					write: () => Effect.void,
					remove: (_store, path) => {
						rootSwapRemoved.push(path)
						return Effect.void
					},
				}),
			),
		).rejects.toThrow(/Failed to scan memory store/)
		expect(rootSwapRemoved).toEqual([])
	})

	it("rejects oversized memory files without unbounded DO reads and safely batches large syncs", async () => {
		const controls: FakeSandboxControls = {}
		const { sandbox, files, execRecords, rootDir, toHost, stats, resetStats } =
			makeFakeSandbox(controls)
		const secretDir = join(rootDir, "outside-batch")
		mkdirSync(secretDir, { recursive: true })
		const secretFile = join(secretDir, "secret.txt")
		writeFileSync(secretFile, "BATCH-SECRET-777\n")

		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "notes",
						access: "read_write",
						files: [{ relativePath: "keep.md", content: "ok\n" }],
					},
				],
			}),
		)
		files.set(
			`${MEMORY_MOUNT_ROOT}/notes/huge.md`,
			new Uint8Array(MAX_MEMORY_CONTENT_BYTES + 200_000).fill(0x61),
		)
		resetStats()

		const written: Array<{ readonly path: string; readonly content: string }> = []
		const removed: Array<string> = []
		const oversized = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (_store, path, content) => {
					written.push({ path, content })
					return Effect.void
				},
				remove: (_store, path) => {
					removed.push(path)
					return Effect.void
				},
			}),
		)
		expect(oversized.notSaved).toEqual([
			`Memory file 'notes/huge.md' exceeds ${MAX_MEMORY_CONTENT_BYTES} bytes.`,
		])
		expect(stats().maxTransferBytes).toBeLessThan(MAX_MEMORY_CONTENT_BYTES)
		expect(stats().readFileCalls).toBe(0)
		expect(written).toEqual([])
		expect(removed).toEqual([])

		// Replace oversized file with 8 x 80 KiB files (640 KiB > 512 KiB batch budget) and race-swap:
		// - leaf file sub/f8.md -> symlink to secretFile
		// - parent dir swapdir -> symlink to secretDir
		files.delete(`${MEMORY_MOUNT_ROOT}/notes/huge.md`)
		const chunk = "x".repeat(80_000)
		for (let i = 1; i <= 6; i += 1) {
			files.set(`${MEMORY_MOUNT_ROOT}/notes/sub/f${i}.md`, encoder.encode(`${i}:${chunk.slice(2)}`))
		}
		files.set(
			`${MEMORY_MOUNT_ROOT}/notes/swapdir/secret.txt`,
			encoder.encode(`7:${chunk.slice(2)}`),
		)
		files.set(`${MEMORY_MOUNT_ROOT}/notes/sub/f8.md`, encoder.encode(`8:${chunk.slice(2)}`))
		controls.beforeReadBatch = (paths) => {
			if (paths.includes("sub/f8.md")) {
				files.symlink(secretFile, `${MEMORY_MOUNT_ROOT}/notes/sub/f8.md`)
			}
			if (paths.includes("swapdir/secret.txt")) {
				rmSync(toHost(`${MEMORY_MOUNT_ROOT}/notes/swapdir`), { recursive: true, force: true })
				files.symlink(secretDir, `${MEMORY_MOUNT_ROOT}/notes/swapdir`)
			}
		}
		resetStats()

		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (_store, path, content) => {
					written.push({ path, content })
					return Effect.void
				},
				remove: () => Effect.void,
			}),
		)
		expect(JSON.stringify(written)).not.toContain("BATCH-SECRET-777")
		expect(stats().readFileCalls).toBe(0)
		expect(stats().maxTransferBytes).toBeLessThan(900_000)
		expect(execRecords.every((entry) => entry.user === "agent")).toBe(true)
		expect(report.written.toSorted()).toEqual([1, 2, 3, 4, 5, 6].map((i) => `notes/sub/f${i}.md`))
	})

	it("saves a command's valid memory writes beside one it cannot save, and names that one", async () => {
		const { sandbox, files } = makeFakeSandbox({})
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{
						name: "notes",
						access: "read_write",
						files: [{ relativePath: "kept.md", content: "kept\n" }],
					},
				],
			}),
		)
		files.set(`${MEMORY_MOUNT_ROOT}/notes/a.md`, encoder.encode("a\n"))
		files.set(
			`${MEMORY_MOUNT_ROOT}/notes/m.md`,
			new Uint8Array(MAX_MEMORY_CONTENT_BYTES + 50_000).fill(0x7a),
		)
		files.set(`${MEMORY_MOUNT_ROOT}/notes/bin.md`, new Uint8Array([0xff, 0xfe, 0x20, 0x62]))
		files.set(`${MEMORY_MOUNT_ROOT}/notes/kept.md`, new Uint8Array([0xff, 0xfe]))
		files.set(`${MEMORY_MOUNT_ROOT}/notes/z.md`, encoder.encode("z\n"))

		const written: Array<string> = []
		const removed: Array<string> = []
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (_store, path) => {
					written.push(path)
					return Effect.void
				},
				remove: (_store, path) => {
					removed.push(path)
					return Effect.void
				},
			}),
		)

		expect(written.toSorted()).toEqual(["a.md", "z.md"])
		expect(removed).toEqual([])
		expect(report.notSaved.toSorted()).toEqual([
			"Memory file 'notes/bin.md' is not valid UTF-8 text.",
			"Memory file 'notes/kept.md' is not valid UTF-8 text.",
			`Memory file 'notes/m.md' exceeds ${MAX_MEMORY_CONTENT_BYTES} bytes.`,
		])
		const notes = report.nextSnapshot.memoryStores.find((store) => store.name === "notes")
		expect(notes?.hashes.get("kept.md")).toBe(snapshot.memoryStores[0]?.hashes.get("kept.md"))
		expect(notes?.hashes.has("m.md")).toBe(false)

		const result = withNotSavedMemory(
			{ content: [{ type: "text", text: "done" }], isError: false },
			report.notSaved,
		)
		expect(result.content.map((part) => ("text" in part ? part.text : ""))).toEqual([
			"done",
			expect.stringContaining("m.md"),
		])
	})
})

describe("a machine without the memory folders", () => {
	it("removes nothing from the store", async () => {
		const { sandbox } = makeFakeSandbox({})
		const snapshot = await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				memoryStores: [
					{ name: "notes", access: "read_write", files: [{ relativePath: "a.md", content: "a" }] },
				],
			}),
		)
		await Effect.runPromise(sandbox.exec(["rm", "-rf", "--", MEMORY_MOUNT_ROOT]))
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: () => Effect.die(new Error("Nothing changed.")),
				remove: () => Effect.die(new Error("Nothing was removed.")),
			}),
		)
		expect(report).toMatchObject({ deleted: [], notSaved: [], unanswered: false })
		expect(snapshot).toMatchObject(report.nextSnapshot)
	})
})

describe("placing the mounts again", () => {
	const LIST = "/mnt/.checkfu/placed.json"
	const NOTES = `${MEMORY_MOUNT_ROOT}/notes`
	/** A machine with one store `notes`, whose memories are a map, and what the last save knows. */
	const placing = (memories: Readonly<Record<string, string>>, id: string | undefined = "ms_1") => {
		const fake = makeFakeSandbox()
		const store = new Map(Object.entries(memories))
		const uploads = new Map<string, { readonly content: string; readonly identity?: string }>()
		const writer = makeSessionMemoryWriteBack({
			mounts: async () => [],
			stat: async () => null,
			list: async () => [],
			read: async () => null,
			readRange: async () => null,
			write: async (_, path, content) => {
				if (store.has(path.slice(1))) {
					return { ok: false, code: "EEXIST", message: "It is there." }
				}
				store.set(path.slice(1), content)
				return { ok: true, content_sha256: "", receipt: null }
			},
			replace: async (_, path, content, expected) => {
				const now = createHash("sha256")
					.update(store.get(path.slice(1)) ?? "")
					.digest("hex")
				if (now !== expected) {
					return { ok: false, code: "EEXIST", message: "It changed meanwhile." }
				}
				store.set(path.slice(1), content)
				return { ok: true, content_sha256: "", receipt: null }
			},
			remove: async (_, path) => {
				store.delete(path.slice(1))
				return { ok: true, content_sha256: "", receipt: null }
			},
		})
		let before: Parameters<typeof materializeSandboxMounts>[2]
		return {
			...fake,
			store,
			uploads,
			read: (path: string) => readFileSync(fake.toHost(path), "utf8"),
			as: (other: string) => {
				id = other
			},
			forgetSnapshot: () => {
				before = undefined
			},
			save: async () => {
				const { nextSnapshot, notSaved, unsaved } = await Effect.runPromise(
					syncMemoryMountsBack(
						fake.sandbox,
						before?.snapshot ?? { memoryStores: [], writtenFiles: 0 },
						writer,
					),
				)
				before = { snapshot: nextSnapshot, unsaved }
				return notSaved
			},
			place: async () => {
				const mounts = await Effect.runPromise(
					materializeSandboxMounts(
						fake.sandbox,
						{
							cleanMissing: true,
							uploads: [...uploads].map(([relativePath, file]) => ({ relativePath, ...file })),
							memoryStores: [
								{
									name: "notes",
									id,
									access: "read_write",
									files: [...store].map(([relativePath, content]) => ({ relativePath, content })),
								},
							],
						},
						before,
					),
				)
				before = { snapshot: mounts, unsaved: { files: [], stores: [] } }
				return mounts
			},
			/** Files sent to the machine since the last look. */
			sent: () => {
				const sent = fake.commands
					.filter((argv) => argv[2]?.startsWith("while ") === true)
					.reduce((sum, argv) => sum + (argv.length - 4) / 2, 0)
				fake.commands.length = 0
				return sent
			},
		}
	}

	it("sends only what the machine lacks, and all of what has no identity", async () => {
		const on = placing({ "a.md": "a", "b.md": "b" })
		on.uploads.set("known.txt", { content: "one", identity: "file_1" })
		on.uploads.set("unknown.txt", { content: "one" })
		await on.place()
		expect(on.sent()).toBe(4)
		on.store.set("b.md", "newer")
		await on.save()
		await on.place()
		expect(on.sent()).toBe(2)
		expect(on.read(`${NOTES}/b.md`)).toBe("newer")
		on.uploads.set("known.txt", { content: "two", identity: "file_2" })
		await on.place()
		expect(on.read("/mnt/session/uploads/known.txt")).toBe("two")
	})

	it.each(["", "{", '{"files":{}}', "null"])(
		"writes everything afresh and removes what is not wanted when the list reads %j",
		async (list) => {
			const on = placing({ "a.md": "a" })
			on.uploads.set("a.txt", { content: "a", identity: "file_a" })
			await on.place()
			on.files.set(LIST, encoder.encode(list))
			// As when placing stopped after this file was moved in and before the list was written.
			on.files.set("/mnt/session/uploads/deleted.txt", encoder.encode("deleted"))
			on.sent()
			await on.save()
			await on.place()
			expect(on.sent()).toBe(2)
			expect(on.files.has("/mnt/session/uploads/deleted.txt")).toBe(false)
			expect(on.read(`${NOTES}/a.md`)).toBe("a")
		},
	)

	it("replaces a file that something else wrote since the list, also of the same size", async () => {
		const on = placing({})
		on.uploads.set("a.txt", { content: "new", identity: "file_a" })
		await on.place()
		on.files.set("/mnt/session/uploads/a.txt", encoder.encode("old"))
		await on.place()
		expect(on.read("/mnt/session/uploads/a.txt")).toBe("new")
	})

	it("takes away files that were not saved, and leaves one changed after the save", async () => {
		const on = placing({ "a.md": "a", "b.md": "b" })
		await on.place()
		on.files.set(`${NOTES}/a.md`, encoder.encode("mine"))
		on.store.set("a.md", "theirs")
		on.files.set(`${NOTES}/binary`, new Uint8Array([0xff]))
		on.files.set(`${NOTES}/large`, new Uint8Array(MAX_MEMORY_CONTENT_BYTES + 1))
		expect(await on.save()).toHaveLength(3)
		on.files.set(`${NOTES}/b.md`, encoder.encode("later"))
		on.files.set(`${NOTES}/new.md`, encoder.encode("later"))
		await on.place()
		expect(on.read(`${NOTES}/a.md`)).toBe("theirs")
		expect(on.files.has(`${NOTES}/binary`)).toBe(false)
		expect(on.files.has(`${NOTES}/large`)).toBe(false)
		expect(await on.save()).toEqual([])
		expect(Object.fromEntries(on.store)).toEqual({
			"a.md": "theirs",
			"b.md": "later",
			"new.md": "later",
		})
	})

	it("does not let a file changed after the save overwrite a newer text of the store", async () => {
		const on = placing({ "a.md": "a" })
		await on.place()
		await on.save()
		on.files.set(`${NOTES}/a.md`, encoder.encode("later"))
		on.store.set("a.md", "theirs")
		await on.place()
		expect(on.read(`${NOTES}/a.md`)).toBe("later")
		expect(await on.save()).toEqual([expect.stringContaining("notes/a.md")])
		await on.place()
		expect(on.read(`${NOTES}/a.md`)).toBe("theirs")
	})

	it("goes by the list when placing stopped before, so a changed file is saved and a missing one put back", async () => {
		const on = placing({ "a.md": "a", "b.md": "b" })
		await on.place()
		on.files.set(`${NOTES}/a.md`, encoder.encode("later"))
		on.files.delete(`${NOTES}/b.md`)
		on.forgetSnapshot()
		await on.place()
		expect(await on.save()).toEqual([])
		expect(Object.fromEntries(on.store)).toEqual({ "a.md": "later", "b.md": "b" })
	})

	it("keeps a memory in the store when a changed file lies where it belongs", async () => {
		const on = placing({ "a.md": "a" })
		await on.place()
		await on.save()
		on.files.set(`${NOTES}/users/later.md`, encoder.encode("later"))
		on.store.set("users", "theirs")
		const { memoryStores } = await on.place()
		expect(memoryStores[0]?.hashes.has("users")).toBe(false)
		await on.save()
		expect(on.store.get("users")).toBe("theirs")
	})

	it("follows no link the agent put in a memory folder", async () => {
		const on = placing({ "a.md": "a" })
		await on.place()
		const outside = join(on.rootDir, "outside")
		mkdirSync(outside)
		writeFileSync(join(outside, "x.md"), "outside")
		on.files.symlink(outside, `${NOTES}/dir`)
		on.files.symlink(join(outside, "x.md"), `${NOTES}/b.md`)
		on.store.set("dir/x.md", "in the store")
		on.store.set("b.md", "in the store")
		await on.save()
		await on.place()
		expect(readFileSync(join(outside, "x.md"), "utf8")).toBe("outside")
		expect(on.read(`${NOTES}/dir/x.md`)).toBe("in the store")
		expect(on.read(`${NOTES}/b.md`)).toBe("in the store")
	})

	it("leaves nothing of another store that had the same folder", async () => {
		const on = placing({ "a.md": "a" })
		await on.place()
		await on.save()
		on.files.set(`${NOTES}/later.md`, encoder.encode("later"))
		on.store.clear()
		on.as("ms_2")
		await on.place()
		await on.save()
		expect(on.store.size).toBe(0)
	})

	it("removes an uploaded file and folders the store no longer has", async () => {
		const on = placing({ "dir/a.md": "a", "b.md": "b" })
		on.uploads.set("sub/a.txt", { content: "a", identity: "file_a" })
		await on.place()
		await on.save()
		on.uploads.clear()
		on.store.delete("dir/a.md")
		await on.place()
		expect(on.files.has("/mnt/session/uploads")).toBe(false)
		expect(on.files.has(`${NOTES}/dir`)).toBe(false)
		expect(on.files.has(`${NOTES}/b.md`)).toBe(true)
	})

	// A Mac's file system takes no such name.
	it.skipIf(process.platform === "darwin")("takes away a file whose name is not text", async () => {
		const on = placing({ "a.md": "a" })
		await on.place()
		const path = Buffer.concat([Buffer.from(`${on.toHost(NOTES)}/`), Buffer.from([0xff])])
		writeFileSync(path, "one")
		expect(await on.save()).toHaveLength(1)
		await on.place()
		expect(existsSync(path)).toBe(false)
	})
})

describe("a memory store left over a limit", () => {
	it("saves no change to that store, names the limit, still saves the other stores, and the next command finds the store's folder as the note says", async () => {
		const { sandbox, files } = makeFakeSandbox({})
		const plan = {
			memoryStores: [
				{
					name: "big",
					access: "read_write" as const,
					files: [{ relativePath: "keep.md", content: "v3\n" }],
				},
				{ name: "small", access: "read_write" as const, files: [] },
			],
		}
		const snapshot = await Effect.runPromise(materializeSandboxMounts(sandbox, plan))
		files.set(`${MEMORY_MOUNT_ROOT}/big/keep.md`, encoder.encode("v4\n"))
		for (let i = 1; i <= MAX_MEMORIES_PER_STORE + 5; i++) {
			files.set(`${MEMORY_MOUNT_ROOT}/big/many/f${i}.md`, encoder.encode(`${i}\n`))
		}
		files.set(`${MEMORY_MOUNT_ROOT}/small/new.md`, encoder.encode("new\n"))

		const written: Array<string> = []
		const report = await Effect.runPromise(
			syncMemoryMountsBack(sandbox, snapshot, {
				write: (store, path) => {
					written.push(`${store}/${path}`)
					return Effect.void
				},
				remove: (store, path) => {
					written.push(`removed ${store}/${path}`)
					return Effect.void
				},
			}),
		)

		expect(written).toEqual(["small/new.md"])
		expect(report.notSaved).toEqual([
			`Memory store 'big' holds more than ${MAX_MEMORIES_PER_STORE} files, so none of this command's changes to it were saved, and the next command finds the folder as the store holds it. Keep it to at most ${MAX_MEMORIES_PER_STORE} files.`,
		])
		const big = report.nextSnapshot.memoryStores.find((store) => store.name === "big")
		expect(big).toEqual(snapshot.memoryStores.find((store) => store.name === "big"))

		await Effect.runPromise(materializeSandboxMounts(sandbox, { ...plan, cleanMissing: true }))
		expect(files.has(`${MEMORY_MOUNT_ROOT}/big/many/f1.md`)).toBe(false)
		expect(files.has(`${MEMORY_MOUNT_ROOT}/big/keep.md`)).toBe(true)
	})
})

describe("a command that removes memories and leaves something unsaved", () => {
	const big = "x".repeat(MAX_MEMORY_CONTENT_BYTES + 1)
	/** Two stores of one session, `a` mounted first, and the folders commands change. */
	const mounted = async (memories: Readonly<Record<string, string>>, limit = 10) => {
		const { sandbox, files, toHost } = makeFakeSandbox()
		const store = new Map(Object.entries(memories))
		const refuse = async (message: string) => ({ ok: false, code: "EEXIST", message }) as const
		const accept = async (change: () => void) => {
			change()
			return { ok: true, content_sha256: "", receipt: null } as const
		}
		const writer = makeSessionMemoryWriteBack({
			mounts: async () => [],
			stat: async () => null,
			list: async () => [],
			read: async () => null,
			readRange: async () => null,
			write: (name, path, content) => {
				const key = `${name}${path}`
				if ([...store.keys()].some((held) => key === held || key.startsWith(`${held}/`))) {
					return refuse(`${key} is taken.`)
				}
				return store.size >= limit
					? refuse(`${name} is full.`)
					: accept(() => store.set(key, content))
			},
			replace: (name, path, content) => accept(() => store.set(`${name}${path}`, content)),
			remove: (name, path) => accept(() => store.delete(`${name}${path}`)),
		})
		const mount = () =>
			Effect.runPromise(
				materializeSandboxMounts(sandbox, {
					cleanMissing: true,
					memoryStores: ["a", "b"].map((name) => ({
						name,
						access: "read_write" as const,
						files: [...store].flatMap(([key, content]) =>
							key.startsWith(`${name}/`)
								? [{ relativePath: key.slice(name.length + 1), content }]
								: [],
						),
					})),
				}),
			)
		let snapshot: SandboxMountSnapshot = await mount()
		return {
			store,
			root: toHost(MEMORY_MOUNT_ROOT),
			mount: async () => {
				snapshot = await mount()
			},
			put: (path: string, content: string | Uint8Array) =>
				files.set(`${MEMORY_MOUNT_ROOT}/${path}`, toBytes(content)),
			drop: (path: string) => files.delete(`${MEMORY_MOUNT_ROOT}/${path}`),
			save: async () => {
				const report = await Effect.runPromise(syncMemoryMountsBack(sandbox, snapshot, writer))
				snapshot = report.nextSnapshot
				return report
			},
		}
	}
	type Mounted = Awaited<ReturnType<typeof mounted>>
	const move = (from: string, to: string, content: string) => (on: Mounted) => {
		on.drop(from)
		on.put(to, content)
	}

	it.each<{
		readonly what: string
		readonly before: Readonly<Record<string, string>>
		readonly limit?: number
		readonly command: (on: Mounted) => void
		readonly kept: ReadonlyArray<string>
		readonly repair: (on: Mounted) => void
	}>([
		{
			what: "a merge into a file that is too large",
			before: { "a/1.md": "one", "a/2.md": "two" },
			command: (on) => {
				on.put("a/all.md", big)
				on.drop("a/1.md")
				on.drop("a/2.md")
			},
			kept: ["a/1.md", "a/2.md"],
			repair: (on) => on.put("a/all.md", "one two"),
		},
		{
			what: "a move in a full store",
			before: { "a/1.md": "one", "a/2.md": "two" },
			limit: 2,
			command: move("a/1.md", "a/3.md", "one"),
			kept: ["a/1.md"],
			repair: (on) => on.drop("a/3.md"),
		},
		{
			what: "a move onto a memory someone else has just made",
			before: { "a/1.md": "one" },
			command: (on) => {
				on.store.set("a/2.md", "theirs")
				move("a/1.md", "a/2.md", "one")(on)
			},
			kept: ["a/1.md"],
			repair: move("a/2.md", "a/3.md", "one"),
		},
		{
			what: "a file made a folder of the same name",
			before: { "a/1.md": "one" },
			command: move("a/1.md", "a/1.md/part.md", "one"),
			kept: ["a/1.md"],
			repair: (on) => {
				rmSync(join(on.root, "a/1.md"), { recursive: true })
				on.put("a/part.md", "one")
			},
		},
		{
			what: "a move to another store that refuses it",
			before: { "a/1.md": "one" },
			command: (on) => {
				on.store.set("b/1.md", "theirs")
				move("a/1.md", "b/1.md", "one")(on)
			},
			kept: ["a/1.md"],
			repair: move("b/1.md", "b/2.md", "one"),
		},
		{
			what: "a move to another store that is over a limit",
			before: { "a/1.md": "one" },
			command: (on) => {
				move("a/1.md", "b/1.md", "one")(on)
				on.put(`b/${"deep/".repeat(70)}x.md`, "x")
			},
			kept: ["a/1.md"],
			repair: (on) => rmSync(join(on.root, "b/deep"), { recursive: true }),
		},
		{
			what: "a move into a file that is not text",
			before: { "a/1.md": "one" },
			command: (on) => {
				on.drop("a/1.md")
				on.put("b/1.gz", new Uint8Array([0xff, 0xfe]))
			},
			kept: ["a/1.md"],
			repair: (on) => on.drop("b/1.gz"),
		},
	])(
		"removes nothing after $what, and removes it once all is saved",
		async ({ before, limit, command, kept, repair }) => {
			const on = await mounted(before, limit)
			command(on)
			const held = await on.save()
			expect(held.deleted).toEqual([])
			expect(Object.fromEntries(on.store)).toMatchObject(before)
			expect(held.notSaved).toHaveLength(2)
			for (const path of kept) {
				expect(held.notSaved[1]).toContain(`'${path}'`)
			}

			// The next command's folders are the store's, with all that was kept.
			await on.save()
			await on.mount()
			expect(Object.fromEntries(on.store)).toMatchObject(before)

			const again = await mounted(before, limit)
			command(again)
			await again.save()
			repair(again)
			const done = await again.save()
			expect(done.notSaved).toEqual([])
			expect(done.deleted.toSorted()).toEqual(kept)
		},
	)

	// A Mac's file system takes no such name.
	it.skipIf(process.platform === "darwin")(
		"removes nothing when a file's name is not text",
		async () => {
			const on = await mounted({ "a/1.md": "one" })
			on.drop("a/1.md")
			writeFileSync(Buffer.concat([Buffer.from(`${on.root}/b/`), Buffer.from([0xff])]), "one")
			const held = await on.save()
			expect([...on.store.keys()]).toEqual(["a/1.md"])
			expect(held.notSaved).toHaveLength(2)
		},
	)

	it("removes a memory, and saves a move, when nothing is left unsaved", async () => {
		const on = await mounted({ "a/1.md": "one", "a/2.md": "two" })
		on.drop("a/2.md")
		move("a/1.md", "b/1.md", "one")(on)
		expect((await on.save()).notSaved).toEqual([])
		expect(Object.fromEntries(on.store)).toEqual({ "b/1.md": "one" })
	})
})

describe("a memory write the store refuses", () => {
	const lost =
		"/x.md was changed by someone else after this session read it, so this change was not saved. Read it again."
	const refusing: SessionMemory = {
		mounts: () => Promise.resolve([]),
		stat: () => Promise.resolve(null),
		list: () => Promise.resolve([]),
		read: () => Promise.resolve(null),
		readRange: () => Promise.resolve(null),
		write: () => Promise.resolve({ ok: false, code: "EEXIST", message: lost }),
		replace: () => Promise.resolve({ ok: false, code: "EEXIST", message: lost }),
		remove: () => Promise.resolve({ ok: false, code: "EEXIST", message: lost }),
	}
	const writeBack = makeSessionMemoryWriteBack(refusing)

	it("names the file and the store's reason, with nothing in between", async () => {
		const replaced = await Effect.runPromise(
			Effect.flip(writeBack.write("cas-drv", "x.md", "fromA2", "0".repeat(64))),
		)
		expect(replaced.message).toBe(`Failed to write memory 'cas-drv/x.md': ${lost}`)
		const created = await Effect.runPromise(
			Effect.flip(writeBack.write("cas-drv", "x.md", "fromA2", null)),
		)
		expect(created.message).toBe(`Failed to write memory 'cas-drv/x.md': ${lost}`)
		const removed = await Effect.runPromise(
			Effect.flip(writeBack.remove("cas-drv", "x.md", "0".repeat(64))),
		)
		expect(removed.message).toBe(`Failed to remove memory 'cas-drv/x.md': ${lost}`)
	})
})
