import { execFile, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import { ARTIFACT_MOUNT_ROOT } from "@checkfu/domain/Session"
import { MEMORY_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { createTarPacker } from "modern-tar"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Sandbox } from "../../src/Sandbox/Sandboxes.ts"
import { runMachineCommand } from "../../src/Workspace/MachineCommand.ts"
import { SETUP_DRIVER, runSetup } from "../../src/Workspace/MachineSetup.ts"
import {
	materializeSandboxMounts,
	syncMemoryMountsBack,
} from "../../src/Workspace/MountMaterializer.ts"
import { MOUNT_PART_BYTES } from "../../src/Workspace/MountPlacement.ts"
import { cloneCommand } from "../../src/Workspace/Repositories.ts"
import type { RepositoryMount } from "../../src/Workspace/WorkspaceShapes.ts"
import {
	COMMAND_HEAD_BYTES,
	COMMAND_OUTPUT_LINES,
	COMMAND_TAIL_BYTES,
} from "../../src/Workspace/WorkspaceTools.ts"
import { saveArtifact } from "../../src/Workspace/ArtifactTool.ts"
import { makeSandboxMount, makeSandboxOutputFiles } from "../../src/Workspace/SandboxMount.ts"
import { MAX_OUTPUT_FILE_BYTES, makeSessionOutputs } from "../../src/Workspace/SessionOutputs.ts"
import type { InSandbox } from "../../src/Workspace/SandboxMount.ts"
import {
	archiveOf,
	makeWorkspaceMachine,
	packDirectories,
	unpackInto,
} from "../../src/Workspace/WorkspaceMachine.ts"
import type { StoredFiles } from "../../src/Workspace/WorkspaceMachine.ts"

import { IMAGE_BUILD, containerSandbox, docker } from "./ContainerSandbox.ts"

const body = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start: (controller) => {
			if (bytes.byteLength > 0) {
				controller.enqueue(bytes)
			}
			controller.close()
		},
	})

type Stored =
	| { readonly kind: "file"; readonly mode: number; readonly content: Uint8Array }
	| { readonly kind: "dir"; readonly mode: number }
	| { readonly kind: "link"; readonly target: string }

const storedFiles = (tree: ReadonlyMap<string, Stored>): StoredFiles => {
	const at = (path: string): Stored => {
		const entry = tree.get(path)
		if (entry === undefined) {
			throw Object.assign(new Error(`Nothing stored at ${path}`), { code: "ENOENT" })
		}
		return entry
	}
	return {
		readdir: (path) =>
			Promise.resolve(
				[...tree.entries()].flatMap(([name, entry]) => {
					const below = name.startsWith(`${path}/`) ? name.slice(path.length + 1) : "/"
					return below.includes("/")
						? []
						: [
								{
									name: below,
									isDirectory: entry.kind === "dir",
									isSymbolicLink: entry.kind === "link",
								},
							]
				}),
			),
		lstat: (path) => {
			const entry = at(path)
			return Promise.resolve({
				mode: entry.kind === "link" ? 0o777 : entry.mode,
				size: entry.kind === "file" ? entry.content.byteLength : 0,
				mtime: Date.UTC(2026, 0, 2),
				isDirectory: entry.kind === "dir",
				isSymbolicLink: entry.kind === "link",
			})
		},
		readlink: (path) => {
			const entry = at(path)
			return Promise.resolve(entry.kind === "link" ? entry.target : "")
		},
		readFile: (path) => {
			const entry = at(path)
			return Promise.resolve(body(entry.kind === "file" ? entry.content : new Uint8Array()))
		},
	}
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value)
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")
const patterned = (length: number): Uint8Array =>
	Uint8Array.from({ length }, (_, index) => (index * 31 + (index >> 8) * 7) % 256)
const collect = async (body: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
	new Uint8Array(await new Response(body).arrayBuffer())
const codeOf = (work: Promise<unknown>): Promise<string> =>
	work.then(
		() => "no error",
		(error: unknown) => String(Predicate.hasProperty(error, "code") ? error.code : error),
	)

const names = (entries: ReadonlyArray<{ readonly name: string; readonly type: string }> | null) =>
	entries?.map(({ name, type }) => `${type} ${name}`).sort()

const pause = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

const packDepTarGz = async (): Promise<string> => {
	const { readable, controller } = createTarPacker()
	const chunks: Array<Uint8Array> = []
	const reading = (async () => {
		const reader = readable.getReader()
		try {
			for (;;) {
				const next = await reader.read()
				if (next.done) {
					break
				}
				chunks.push(next.value)
			}
		} finally {
			reader.releaseLock()
		}
	})()
	await controller
		.add({ name: "node_modules/pkg/", type: "directory", mode: 0o755, size: 0 })
		.close()
	const depFiles = [
		{ name: "node_modules/pkg/index.js", content: "module.exports = 'v1'\n", mode: 0o644 },
		{ name: "node_modules/pkg/bin/tool.sh", content: "#!/bin/sh\necho dep-ok\n", mode: 0o755 },
	]
	for (const file of depFiles) {
		const bytes = text(file.content)
		const entry = controller.add({
			name: file.name,
			type: "file",
			size: bytes.byteLength,
			mode: file.mode,
		})
		const writer = entry.getWriter()
		await writer.write(bytes)
		await writer.close()
	}
	controller.finalize()
	await reading
	return Buffer.from(gzipSync(Buffer.concat(chunks))).toString("base64")
}

describe("a session's machine, in a container of its image", () => {
	let container = ""
	let sandbox: Sandbox
	const sent: Array<ReadonlyArray<string>> = []
	const inContainer: InSandbox = (call) =>
		Effect.runPromise(
			call({
				...sandbox,
				exec: (command, options) => {
					sent.push(typeof command === "string" ? [command] : command)
					return sandbox.exec(command, options)
				},
			}),
		)
	const clone = (repository: RepositoryMount) =>
		Effect.runPromise(sandbox.exec(cloneCommand(repository), { cwd: "/" }))
	const sh = async (script: string): Promise<string> => {
		const ran = await Effect.runPromise(sandbox.exec(["bash", "-c", script]))
		return ran.stdout
	}
	const command = (script: string, lines = COMMAND_OUTPUT_LINES) =>
		Effect.runPromise(
			runMachineCommand(sandbox, ["bash", "-c", script], {
				cwd: "/workspace",
				seconds: 30,
				root: "/workspace",
				headBytes: COMMAND_HEAD_BYTES,
				tailBytes: COMMAND_TAIL_BYTES,
				lines,
				env: {},
				markStderr: true,
			}),
		)
	const agentSh = async (script: string): Promise<string> => {
		const ran = await Effect.runPromise(sandbox.exec(["bash", "-c", script], { user: "agent" }))
		return ran.stdout
	}

	beforeAll(async () => {
		const built = spawnSync("docker", IMAGE_BUILD, { encoding: "utf8" })
		if (built.status !== 0) {
			throw new Error(`The machine's image did not build: ${built.stderr}`)
		}
		const started = await docker([
			"run",
			"--detach",
			"--rm",
			built.stdout.trim(),
			"sleep",
			"infinity",
		])
		container = started.stdout.toString("utf8").trim()
		sandbox = containerSandbox(container)
	}, 300_000)

	afterAll(async () => {
		if (container !== "") {
			await docker(["rm", "--force", container])
		}
	}, 60_000)

	it("keeps the start and the end of a command's long output, and marks its stderr lines", async () => {
		const long = await command(
			String.raw`printf 'first line\n'; head -c 1048576 /dev/zero | tr '\0' x | fold -w 99; printf '\nlast line\n'`,
		)
		expect(long.exitCode).toBe(0)
		expect(Number.parseInt(long.stderr, 10)).toBeGreaterThan(1_048_576)
		expect(long.stdout.startsWith("first line\nxxx")).toBe(true)
		expect(long.stdout.endsWith("xxx\nlast line\n")).toBe(true)
		expect(long.stdout).toMatch(/\n\[\d+ bytes and about \d+ lines omitted\]\n/u)
		expect(new TextEncoder().encode(long.stdout).byteLength).toBeLessThan(50 * 1024)

		const short = await command("echo out; echo err >&2; sleep 0.2; echo done")
		expect(short.stdout).toBe("out\nstderr: err\ndone\n")

		const many = await command("seq 1 1000", 100)
		const kept = many.stdout.trimEnd().split("\n")
		expect(kept.slice(0, 3)).toEqual(["1", "2", "3"])
		expect(kept[50]).toMatch(/^\[\d+ bytes and about 900 lines omitted\]$/u)
		expect(kept.at(-1)).toBe("1000")
		expect(kept).toHaveLength(101)
	}, 60_000)

	it("stops setup at the deadline and returns the last output from the Linux machine", async () => {
		await sh("rm -rf /run/lock")
		const started = Date.now()
		const result = await Effect.runPromise(
			runSetup(
				sandbox,
				{
					script: [
						String.raw`printf "%0100000d\n" 0`,
						"echo last setup output",
						'(trap "" TERM; echo $BASHPID > /tmp/checkfu-setup-test.pid; exec sleep 123) & wait',
					].join("\n"),
				},
				{ seconds: 2, now: Date.now },
			),
		)
		expect(Date.now() - started).toBeLessThan(10_000)
		expect(result).toMatchObject({ ok: false, step: "script" })
		if (result === undefined || result.ok) {
			throw new Error("Expected the setup to exceed its deadline")
		}
		expect(result.tail).toContain("Setup stopped at its limit of 2 seconds.")
		expect(result.tail).toContain("last setup output")
		expect(result.tail.length).toBeLessThan(2100)
		const processState = await sh(
			'pid=$(cat /tmp/checkfu-setup-test.pid); rm -f /tmp/checkfu-setup-test.pid; if [ -r "/proc/$pid/stat" ]; then cut -d " " -f 3 "/proc/$pid/stat"; fi',
		)
		expect(["", "Z"]).toContain(processState.trim())
	}, 15_000)

	it("interrupts a running setup process inside the Linux machine", async () => {
		const turn = new AbortController()
		const setup = Effect.runPromise(
			runSetup(
				sandbox,
				{
					script:
						'(trap "" TERM; echo $BASHPID > /tmp/checkfu-setup-interrupt.pid; exec sleep 123) & wait',
				},
				{ seconds: 30, now: Date.now, signal: turn.signal },
			),
		)
		try {
			await expect
				.poll(() => sh("test -s /tmp/checkfu-setup-interrupt.pid && echo ready"), {
					timeout: 8000,
					interval: 100,
				})
				.toBe("ready\n")
		} finally {
			turn.abort()
		}
		const started = Date.now()
		const result = await setup
		expect(Date.now() - started).toBeLessThan(10_000)
		expect(result).toBeUndefined()
		const processState = await sh(
			'pid=$(cat /tmp/checkfu-setup-interrupt.pid); rm -f /tmp/checkfu-setup-interrupt.pid; if [ -r "/proc/$pid/stat" ]; then cut -d " " -f 3 "/proc/$pid/stat"; fi',
		)
		expect(["", "Z"]).toContain(processState.trim())
	}, 15_000)

	it("keeps setup eligible when an interrupt reaches the machine before its command", async () => {
		const queued = Promise.withResolvers<void>()
		const proceed = Promise.withResolvers<void>()
		const stopped = Promise.withResolvers<void>()
		const delayed: Sandbox = {
			...sandbox,
			exec: (command, options) => {
				const sent = sandbox.exec(command, options)
				if (typeof command === "string") {
					return sent
				}
				if (command.includes(SETUP_DRIVER)) {
					return Effect.promise(() => {
						queued.resolve()
						return proceed.promise
					}).pipe(Effect.andThen(sent))
				}
				return command[2]?.includes(': >"$call.stop"')
					? sent.pipe(Effect.tap(() => Effect.sync(stopped.resolve)))
					: sent
			},
		}
		const turn = new AbortController()
		const setup = Effect.runPromise(
			runSetup(
				delayed,
				{ script: "touch /tmp/checkfu-reordered-setup" },
				{ now: Date.now, signal: turn.signal },
			),
		)
		try {
			await queued.promise
			turn.abort()
			await stopped.promise
		} finally {
			proceed.resolve()
		}
		expect(await setup).toBeUndefined()
		expect(await sh("test ! -e /tmp/checkfu-reordered-setup && echo absent")).toBe("absent\n")
	}, 15_000)

	it("copies a stored directory in whole: nested, empty, executable, linked, and larger than one part", async () => {
		const large = patterned(9 * 1024 * 1024 + 5)
		const tree = new Map<string, Stored>([
			["/workspace", { kind: "dir", mode: 0o755 }],
			["/workspace/repo", { kind: "dir", mode: 0o755 }],
			["/workspace/repo/README.md", { kind: "file", mode: 0o644, content: text("# Repo\n") }],
			["/workspace/repo/bin", { kind: "dir", mode: 0o755 }],
			[
				"/workspace/repo/bin/run.sh",
				{ kind: "file", mode: 0o755, content: text("#!/bin/sh\necho ran\n") },
			],
			["/workspace/repo/empty", { kind: "dir", mode: 0o700 }],
			["/workspace/repo/latest", { kind: "link", target: "bin/run.sh" }],
			[
				'/workspace/repo/it\'s a "name" – ü.txt',
				{ kind: "file", mode: 0o600, content: text("odd\n") },
			],
			["/workspace/large.bin", { kind: "file", mode: 0o644, content: large }],
			["/workspace/nothing", { kind: "file", mode: 0o644, content: new Uint8Array() }],
		])
		await unpackInto(sandbox, "/workspace", {
			chunks: packDirectories(storedFiles(tree), ["/workspace"]),
			compressed: false,
		})
		await sh("rm -rf /workspace/repo/bin")
		await unpackInto(sandbox, "/workspace", {
			chunks: packDirectories(storedFiles(tree), ["/workspace/repo/bin"]),
			compressed: false,
		})
		expect(await sh("cd /workspace && find . -mindepth 1 | sort")).toBe(
			[
				"./large.bin",
				"./nothing",
				"./repo",
				"./repo/README.md",
				"./repo/bin",
				"./repo/bin/run.sh",
				"./repo/empty",
				'./repo/it\'s a "name" – ü.txt',
				"./repo/latest",
				"",
			].join("\n"),
		)
		expect(await sh("cd /workspace/repo && stat -c '%a %F' bin/run.sh empty README.md")).toBe(
			"755 regular file\n2700 directory\n644 regular file\n",
		)
		expect(await sh("cd /workspace/repo && readlink latest && ./latest")).toBe("bin/run.sh\nran\n")
		expect(await sh("sha256sum < /workspace/large.bin | cut -d' ' -f1")).toBe(`${sha256(large)}\n`)
		expect(await sh("ls /tmp | grep checkfu- | grep -vc '^checkfu-calls$' || true")).toBe("0\n")
	}, 120_000)

	it("saves a directory of the machine and unpacks it as it was, in a machine that has nothing", async () => {
		await sh(
			String.raw`mkdir -p /workspace/save/repo/bin /workspace/save/empty && cd /workspace/save && printf '#!/bin/sh\necho ran\n' > repo/bin/run.sh && chmod 755 repo/bin/run.sh && ln -s bin/run.sh repo/latest && printf 'odd\n' > "repo/it's a \"name\".txt" && chmod 600 repo/it* && head -c 9000000 /dev/urandom > large.bin && : > nothing`,
		)
		const listing = String.raw`cd "$0" && find . -mindepth 1 -printf '%P %y %m %s %l\n' | sort && sha256sum large.bin`
		const before = await Effect.runPromise(sandbox.exec(["sh", "-c", listing, "/workspace/save"]))
		const chunks: Array<Uint8Array> = []
		for await (const chunk of archiveOf(sandbox, "/workspace/save")) {
			chunks.push(chunk)
		}
		expect(chunks.length).toBeGreaterThan(2)
		expect(chunks.every((chunk) => chunk.byteLength <= 4 * 1024 * 1024)).toBe(true)
		await sh("rm -rf /workspace/save")
		await unpackInto(sandbox, "/workspace/save", {
			chunks: (async function* () {
				yield* chunks
			})(),
			compressed: true,
		})
		const after = await Effect.runPromise(sandbox.exec(["sh", "-c", listing, "/workspace/save"]))
		expect(after.stdout).toBe(before.stdout)
		expect(before.stdout).toContain("repo/latest l 777 10 bin/run.sh")
		expect(await sh("/workspace/save/repo/latest")).toBe("ran\n")
		for await (const chunk of archiveOf(sandbox, "/workspace/save")) {
			expect(chunk.byteLength).toBeGreaterThan(0)
			break
		}
		const corrupt = chunks.map((chunk, index) =>
			index === chunks.length - 1
				? Uint8Array.from(chunk, (byte, at) => (at === chunk.byteLength - 1 ? byte ^ 0xff : byte))
				: chunk,
		)
		await sh("rm -rf /workspace/save")
		await expect(
			unpackInto(sandbox, "/workspace/save", {
				chunks: (async function* () {
					yield* corrupt
				})(),
				compressed: true,
			}),
		).rejects.toThrow("Could not unpack")
		await sh("rm -rf /workspace/save")
		expect(await sh("ls /tmp | grep checkfu- | grep -vc '^checkfu-calls$' || true")).toBe("0\n")

		const gone: Array<Uint8Array> = []
		for await (const chunk of archiveOf(sandbox, "/workspace/gone")) {
			gone.push(chunk)
		}
		await sh("rm -rf /workspace/gone")
		await unpackInto(sandbox, "/workspace/gone", {
			chunks: (async function* () {
				yield* gone
			})(),
			compressed: true,
		})
		expect(await sh("test -d /workspace/gone && ls -A /workspace/gone | wc -l")).toBe("0\n")
		await sh("rm -rf /workspace/gone")
	}, 120_000)

	it("hashes and streams outputs beyond the old 4 MiB total cap and skips symlinks", async () => {
		const root = "/mnt/session/outputs/bounded-capture"
		const outputs = makeSessionOutputs(makeSandboxOutputFiles(root, inContainer))
		const oneMiB = patterned(1024 * 1024)
		try {
			await sh(`mkdir -p -- ${root}/reports`)
			for (const name of ["a", "b", "c", "d", "e"]) {
				await Effect.runPromise(sandbox.writeFile(`${root}/reports/${name}.txt`, oneMiB))
			}
			const listing = await outputs.list()
			expect(listing.ok && listing.files.reduce((sum, { size }) => sum + size, 0)).toBe(
				5 * 1024 * 1024,
			)
			if (!listing.ok) {
				throw new Error(listing.reason)
			}
			const read = await outputs.read(
				listing.files.slice(0, 2).map((file) => ({ path: file.path, size: file.size })),
			)
			expect(read.map(({ bytes }) => sha256(bytes))).toEqual(Array(2).fill(sha256(oneMiB)))

			const chunk = await outputs.read([
				{ path: "reports/e.txt", size: oneMiB.byteLength, offset: 512 * 1024, length: 4096 },
			])
			expect(chunk).toHaveLength(1)
			expect(chunk[0]?.bytes).toEqual(oneMiB.subarray(512 * 1024, 512 * 1024 + 4096))

			const reports = ["a", "b", "c", "d", "e"].map((name) => `reports/${name}.txt`)
			await sh(`ln -s reports/a.txt ${root}/alias.txt`)
			const withAlias = await outputs.list()
			expect(withAlias.ok && withAlias.files.map(({ path }) => path)).toEqual(reports)
			expect(withAlias.ok && withAlias.skipped).toEqual([
				{ path: "alias.txt", reason: "Not a regular file." },
			])
		} finally {
			await sh(`rm -rf -- ${root}`)
		}
	}, 45_000)

	it("uses the opened file's size and keeps oversized bytes inside the machine", async () => {
		const root = "/mnt/session/outputs/inspection-budget"
		const observed: Array<{ path: string | undefined; stdout: string }> = []
		const measured: InSandbox = (operation) =>
			inContainer((inside) =>
				operation({
					...inside,
					exec: (args, options) =>
						inside.exec(args, options).pipe(
							Effect.tap(({ stdout }) =>
								Effect.sync(() => {
									if (typeof args !== "string" && args.at(4) === "hash") {
										observed.push({ path: args.at(-1), stdout })
									}
								}),
							),
						),
				}),
			)
		const files = makeSandboxOutputFiles(root, measured)
		try {
			await sh("mkdir -p -- " + root)
			const large = MAX_OUTPUT_FILE_BYTES + 1
			await sh("truncate -s " + large + " " + root + "/large.txt " + root + "/shrunk.txt")
			await sh("touch " + root + "/empty.txt " + root + "/gone.txt " + root + "/grown.txt")
			const enumerated = await files.list(6)
			await sh("rm -- " + root + "/gone.txt")
			await sh("truncate -s " + large + " " + root + "/grown.txt")
			await Effect.runPromise(sandbox.writeFile(root + "/shrunk.txt", "small"))
			const outputs = makeSessionOutputs({ ...files, list: async () => enumerated })
			expect(await outputs.list()).toMatchObject({
				ok: true,
				files: [
					{ path: "empty.txt", size: 0 },
					{ path: "shrunk.txt", size: 5 },
				],
				skipped: [
					{ path: "gone.txt", reason: "Changed while it was being read." },
					{ path: "grown.txt", reason: "Larger than " + MAX_OUTPUT_FILE_BYTES + " bytes." },
					{ path: "large.txt", reason: "Larger than " + MAX_OUTPUT_FILE_BYTES + " bytes." },
				],
			})
			expect(observed).toEqual([
				{
					path: "empty.txt",
					stdout: JSON.stringify({ size: 0, sha256: sha256(new Uint8Array(0)) }),
				},
				{ path: "gone.txt", stdout: "" },
				{ path: "grown.txt", stdout: "too_large" },
				{ path: "large.txt", stdout: "too_large" },
				{
					path: "shrunk.txt",
					stdout: JSON.stringify({ size: 5, sha256: sha256(new TextEncoder().encode("small")) }),
				},
			])
		} finally {
			await sh("rm -rf -- " + root)
		}
	}, 45_000)

	it("lists outputs with a visible skip for a directory past the path limit", async () => {
		const root = "/mnt/session/outputs/long-path-capture"
		const first = "a".repeat(200)
		const second = "b".repeat(200)
		const boundary = [first, second, "c".repeat(110)].join("/")
		const pruned = `${boundary}/child`
		const outputs = makeSessionOutputs(makeSandboxOutputFiles(root, inContainer))
		try {
			await sh(`mkdir -p -- ${root}/${pruned}`)
			await Effect.runPromise(sandbox.writeFile(`${root}/${pruned}/deliverable.txt`, "nested"))
			const skipped = [
				{ path: "a".repeat(128), reason: "Directory path too long. Its contents were skipped." },
			]
			expect(await outputs.list()).toEqual({ ok: true, files: [], skipped })
			await Effect.runPromise(sandbox.writeFile(`${root}/visible.txt`, "ok"))
			expect(await outputs.list()).toMatchObject({
				ok: true,
				files: [{ path: "visible.txt" }],
				skipped,
			})
		} finally {
			await sh(`rm -rf -- ${root}`)
		}
	}, 45_000)

	it("captures a workspace artifact through the guarded machine reader", async () => {
		const root = "/workspace/artifact-capture"
		const input = { name: "Report", directory: `${root}/./` }
		const saved = new Map<string, string>()
		const capture = () =>
			saveArtifact(input, {
				capture: (directory) => makeSandboxOutputFiles(directory, inContainer),
				checkSource: async () => {
					throw new Error("An ordinary save does not check for a source Artifact.")
				},
				checkUpdate: async () => {
					throw new Error("An ordinary save does not check a mounted Artifact.")
				},
				updateArtifact: async () => {
					throw new Error("An ordinary save does not change a mounted Artifact.")
				},
				saveFile: async ({ directory, path }, bytes) => {
					expect(directory).toBe(root)
					saved.set(path, new TextDecoder().decode(bytes))
					return { ok: true, file_id: path }
				},
				saveArtifact: async () => ({
					ok: true,
					artifact_id: "art_example",
					version: 1,
					file_count: 1,
					changed: true,
				}),
			})
		try {
			await sh(`mkdir -p -- ${root}/assets; printf hello > ${root}/assets/a.txt`)
			expect((await capture()).isError).toBe(false)
			expect(Object.fromEntries(saved)).toEqual({ "assets/a.txt": "hello" })
			saved.clear()
			await sh(`ln -s assets/a.txt ${root}/alias.txt`)
			const refused = await capture()
			expect(refused.isError).toBe(true)
			expect(refused.content[0]).toEqual({
				type: "text",
				text: "alias.txt is not a regular file. Remove it or save a different directory.",
			})
			expect(saved.size).toBe(0)
		} finally {
			await sh(`rm -rf -- ${root}`)
		}
	}, 45_000)

	it("reads and lists what is in the machine", async () => {
		const mount = makeSandboxMount("/workspace", inContainer)
		await sh(
			String.raw`mkdir -p /workspace/m/sub/deep && cd /workspace/m && printf 'hello\n' > a.txt && printf x > sub/b && ln -s a.txt link && ln -s nowhere broken && chmod 640 a.txt && touch -d @1700000000 a.txt`,
		)
		expect(await mount.stat("m/a.txt")).toEqual({
			type: "file",
			size: 6,
			mtime: 1_700_000_000_000,
			mode: 0o640,
		})
		expect((await mount.stat("m"))?.type).toBe("dir")
		expect((await mount.stat(""))?.type).toBe("dir")
		expect((await mount.stat("m/link"))?.size).toBe(6)
		expect(await mount.stat("m/broken")).toBeNull()
		expect(await mount.stat("m/none")).toBeNull()

		expect(names(await mount.readdir("m"))).toEqual(["dir sub", "file a.txt", "file link"])
		const linked = (await mount.readdir("m"))?.find(({ name }) => name === "link")
		expect(linked).toEqual({ name: "link", ...(await mount.stat("m/link")) })
		expect(names(await mount.readdir("m", { recursive: true, limit: 100 }))).toEqual([
			"dir sub",
			"dir sub/deep",
			"file a.txt",
			"file link",
			"file sub/b",
		])
		expect(await mount.readdir("m/none")).toBeNull()
		expect(await codeOf(mount.readdir("m/a.txt"))).toBe("ENOTDIR")
		await expect(mount.readdir("m", { recursive: true, limit: 3 })).rejects.toThrow(
			"holds more than 3 files and directories",
		)
		await sh(
			String.raw`mkdir -p '/workspace/m/back\slash' && touch '/workspace/m/back\slash/in' /workspace/m/-dash $'/workspace/m/new\nline'`,
		)
		expect(names(await mount.readdir("m", { recursive: true, limit: 100 }))).toEqual([
			"dir sub",
			"dir sub/deep",
			"file -dash",
			"file a.txt",
			"file link",
			"file new\nline",
			"file sub/b",
		])
		expect((await mount.stat("m/-dash"))?.type).toBe("file")
		expect((await mount.stat("m/new\nline"))?.type).toBe("file")

		await sh("cd /workspace && ln -s m/sub linked && mkdir walked && ln -s ../m/sub walked/inner")
		expect(names(await mount.readdir("linked"))).toEqual(["dir deep", "file b"])
		expect(names(await mount.readdir("linked", { recursive: true, limit: 100 }))).toEqual([
			"dir deep",
			"file b",
		])
		expect(names(await mount.readdir("walked", { recursive: true, limit: 100 }))).toEqual([
			"dir inner",
		])
		const inner = (await mount.readdir("walked"))?.find(({ name }) => name === "inner")
		expect(inner).toEqual({ name: "inner", ...(await mount.stat("walked/inner")) })

		await sh("mkdir /workspace/crowd && cd /workspace/crowd && seq 1 100001 | xargs touch")
		await expect(mount.readdir("crowd")).rejects.toThrow("holds more than 100000 files")
		await expect(mount.readdir("", { recursive: true })).rejects.toThrow("holds more than 100000")
		await sh("rm -rf /workspace/crowd")
	}, 120_000)

	it("reads a file whole, in part, and across the chunks it asks the machine for", async () => {
		const mount = makeSandboxMount("/workspace", inContainer)
		const bytes = patterned(2 * 1024 * 1024 + 4097)
		await Effect.runPromise(sandbox.writeFile("/workspace/r/big.bin", bytes))
		const whole = await mount.readFile("r/big.bin")
		expect(whole?.stat.size).toBe(bytes.byteLength)
		expect(sha256(await collect(whole?.body ?? new ReadableStream()))).toBe(sha256(bytes))
		const range = async (offset: number, length?: number) => {
			const read = await mount.readFile("r/big.bin", {
				range: { offset, ...(length === undefined ? {} : { length }) },
			})
			expect(read?.offset).toBe(offset)
			return collect(read?.body ?? new ReadableStream())
		}
		sent.length = 0
		expect(await range(1024 * 1024 - 3, 9)).toEqual(
			bytes.subarray(1024 * 1024 - 3, 1024 * 1024 + 6),
		)
		expect(sent.map((command) => command.slice(-2))).toEqual([[String(1024 * 1024 - 3), "9"]])
		sent.length = 0
		const boundary = await range(0, 1024 * 1024)
		expect(sha256(boundary)).toBe(sha256(bytes.subarray(0, 1024 * 1024)))
		expect(sent.map((command) => command.slice(-2))).toEqual([["0", String(1024 * 1024)]])
		expect(await range(bytes.byteLength - 5)).toEqual(bytes.subarray(-5))
		expect(await range(bytes.byteLength - 5, 500)).toEqual(bytes.subarray(-5))
		expect(await range(bytes.byteLength + 10, 5)).toEqual(new Uint8Array())
		expect(await range(7, 1024 * 1024 + 11)).toEqual(bytes.subarray(7, 1024 * 1024 + 18))
		await Effect.runPromise(sandbox.writeFile("/workspace/r/empty.bin", new Uint8Array()))
		await sh("ln -s big.bin /workspace/r/link.bin")
		const empty = await mount.readFile("r/empty.bin")
		expect(empty?.stat.size).toBe(0)
		expect(await collect(empty?.body ?? new ReadableStream())).toEqual(new Uint8Array())
		const link = await mount.readFile("r/link.bin", { range: { offset: 1, length: 5 } })
		expect(await collect(link?.body ?? new ReadableStream())).toEqual(bytes.subarray(1, 6))
		expect(await mount.readFile("r/none")).toBeNull()
		expect(await codeOf(mount.readFile("r"))).toBe("EISDIR")
	}, 120_000)

	it("errors a bounded range after an equal-size rewrite of its open file", async () => {
		const path = "/workspace/r/changing.bin"
		const chunkSize = 1024 * 1024
		const offset = 3
		const bytes = patterned(chunkSize + offset + 5)
		const replacement = (bytes.at(-1) ?? 0) ^ 0xff
		await Effect.runPromise(sandbox.writeFile(path, bytes))
		await sh(`chown agent:agent ${path}`)
		const second = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const mount = makeSandboxMount("/workspace", (call) =>
			Effect.runPromise(
				call({
					...sandbox,
					exec: (args, options) => {
						const next = sandbox.exec(args, options)
						if (
							typeof args === "string" ||
							args.at(-3) !== path ||
							args.at(-2) !== String(offset + chunkSize)
						) {
							return next
						}
						return Effect.promise(async () => {
							second.resolve()
							await release.promise
						}).pipe(Effect.andThen(next))
					},
				}),
			),
		)
		const opened = await mount.readFile("r/changing.bin", {
			range: { offset, length: chunkSize + 5 },
		})
		if (opened === null) {
			throw new Error("Expected an open file")
		}
		expect(opened.offset).toBe(offset)
		expect(opened.stat.size).toBe(bytes.byteLength)
		const reader = opened.body.getReader()
		try {
			const first = await reader.read()
			expect(first.value?.byteLength).toBe(chunkSize)
			expect(sha256(first.value ?? new Uint8Array())).toBe(
				sha256(bytes.subarray(offset, offset + chunkSize)),
			)
			const next = codeOf(reader.read())
			await second.promise
			const revised = await Effect.runPromise(
				sandbox.exec([
					"/usr/bin/python3",
					"-I",
					"-c",
					`import os, sys
path, value = sys.argv[1:]
before = os.stat(path)
with open(path, "r+b") as file:
    file.seek(-1, os.SEEK_END)
    file.write(bytes([int(value)]))
os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
after = os.stat(path)
assert before.st_ino == after.st_ino
assert before.st_size == after.st_size
assert before.st_mtime_ns == after.st_mtime_ns
assert before.st_ctime_ns != after.st_ctime_ns
`,
					path,
					String(replacement),
				]),
			)
			expect(revised.exitCode, revised.stderr).toBe(0)
			release.resolve()
			expect(await next).toBe("EAGAIN")
		} finally {
			release.resolve()
			reader.releaseLock()
		}
		const fresh = makeSandboxMount("/workspace", inContainer)
		const tail = await fresh.readFile("r/changing.bin", {
			range: { offset: bytes.byteLength - 1, length: 1 },
		})
		expect(await collect(tail?.body ?? new ReadableStream())).toEqual(Uint8Array.of(replacement))
		await fresh.writeFile?.("r/changing.bin", body(text("later clean write")), {})
		const stored = await fresh.readFile("r/changing.bin")
		expect(await collect(stored?.body ?? new ReadableStream())).toEqual(text("later clean write"))
	}, 120_000)

	it("creates names up to the filesystem component limit without leaving staging files", async () => {
		const mount = makeSandboxMount("/workspace", inContainer)
		const names = ["a".repeat(214), "b".repeat(215), "c".repeat(255), "é".repeat(127) + "d"]
		const payload = patterned(97)
		expect(names.map((name) => text(name).byteLength)).toEqual([214, 215, 255, 255])
		for (const name of names) {
			const path = `long-names/${name}`
			await mount.writeFile?.(path, body(payload), { exclusive: true, mode: 0o640 })
			const saved = await mount.readFile(path)
			expect(saved?.stat).toMatchObject({ mode: 0o640, size: payload.byteLength })
			expect(await collect(saved?.body ?? new ReadableStream())).toEqual(payload)
		}
		const race = "r".repeat(255)
		const target = `long-names/${race}`
		const created = await Promise.all(
			["one", "two"].map((content) =>
				codeOf(
					mount.writeFile?.(target, body(text(content)), { exclusive: true }) ?? Promise.resolve(),
				),
			),
		)
		expect(created.toSorted()).toEqual(["EEXIST", "no error"])
		const winner = await mount.readFile(target)
		expect(["one", "two"]).toContain(
			new TextDecoder().decode(await collect(winner?.body ?? new ReadableStream())),
		)
		expect((await mount.readdir("long-names"))?.map(({ name }) => name).toSorted()).toEqual(
			[...names, race].toSorted(),
		)
		const overlong = mount.writeFile?.(`long-names/${"x".repeat(256)}`, body(payload), {
			exclusive: true,
		})
		expect(await codeOf(overlong ?? Promise.resolve())).toBe("EIO")
	}, 120_000)

	it("preserves commit and refusal outcomes if removing the staged file fails", async () => {
		const mount = makeSandboxMount("/workspace", (call) =>
			inContainer((machine) =>
				call({
					...machine,
					exec: (command, options) =>
						typeof command !== "string" && command[2] === 'rm -f -- "$1"; rmdir -- "$2"'
							? Effect.succeed({ exitCode: 1, stdout: "", stderr: "cleanup failed" })
							: machine.exec(command, options),
				}),
			),
		)
		const target = "cleanup-fault/one.txt"
		const write = (value: string) =>
			mount.writeFile?.(target, body(text(value)), { exclusive: true }) ?? Promise.resolve()
		try {
			expect(await codeOf(write("first"))).toBe("no error")
			expect(await codeOf(write("second"))).toBe("EEXIST")
			expect(await sh("cat /workspace/cleanup-fault/one.txt")).toBe("first")
		} finally {
			await sh("rm -rf -- /workspace/cleanup-fault")
		}
	}, 120_000)

	it("writes, creates, removes, renames and sets modes in the machine", async () => {
		const mount = makeSandboxMount("/workspace", inContainer)
		const binary = patterned(70_000)
		await mount.writeFile?.("w/new/dir/file.bin", body(binary), { mode: 0o750 })
		expect(await sh("sha256sum < /workspace/w/new/dir/file.bin | cut -d' ' -f1")).toBe(
			`${sha256(binary)}\n`,
		)
		expect(await sh("stat -c %a /workspace/w/new/dir/file.bin")).toBe("750\n")
		await mount.writeFile?.("w/new/dir/file.bin", body(text("replaced")), {})
		expect(await sh("cat /workspace/w/new/dir/file.bin")).toBe("replaced")

		const created = await Promise.all(
			["one", "two"].map((content) =>
				codeOf(
					mount.writeFile?.("w/once.txt", body(text(content)), { exclusive: true }) ??
						Promise.resolve(),
				),
			),
		)
		expect(created.toSorted((a, b) => a.localeCompare(b))).toEqual(["EEXIST", "no error"])
		expect(["one", "two"]).toContain(await sh("cat /workspace/w/once.txt"))
		expect(await sh("ls -A /workspace/w")).toBe("new\nonce.txt\n")

		await mount.mkdir?.("w/a/b/c", { recursive: true })
		await mount.mkdir?.("w/a/b/c", { recursive: true })
		expect(await codeOf(mount.mkdir?.("w/a/b/c", {}) ?? Promise.resolve())).toBe("EIO")
		await mount.chmod?.("w/once.txt", 0o400, {})
		expect(await sh("stat -c %a /workspace/w/once.txt")).toBe("400\n")
		expect(await codeOf(mount.chmod?.("w/none", 0o400, {}) ?? Promise.resolve())).toBe("ENOENT")

		await mount.rename?.("w/once.txt", "w/a/moved.txt", {})
		expect(await sh("ls /workspace/w/a")).toBe("b\nmoved.txt\n")
		expect(await codeOf(mount.rename?.("w/a/moved.txt", "w/a/b", {}) ?? Promise.resolve())).toBe(
			"EIO",
		)
		expect(await codeOf(mount.rename?.("w/none", "w/x", {}) ?? Promise.resolve())).toBe("ENOENT")

		expect(await codeOf(mount.rm?.("w/a", {}) ?? Promise.resolve())).toBe("EISDIR")
		expect(await sh("ls /workspace/w/a")).toBe("b\nmoved.txt\n")
		await sh("mkfifo /workspace/w/pipe")
		const blocked = Date.now()
		expect(
			await codeOf(mount.writeFile?.("w/pipe", body(text("x")), {}) ?? Promise.resolve()),
		).not.toBe("no error")
		expect(Date.now() - blocked).toBeLessThan(10_000)
		await sh("rm /workspace/w/pipe")
		expect(await codeOf(mount.rm?.("w/none", {}) ?? Promise.resolve())).toBe("ENOENT")
		await mount.rm?.("w/a/moved.txt", {})
		await mount.rm?.("w/a", { recursive: true })
		expect(await sh("ls -A /workspace/w")).toBe("new\n")
	}, 120_000)

	it("reaches nothing the agent's user cannot through a link the agent planted", async () => {
		const mount = makeSandboxMount("/workspace", inContainer)
		await sh("printf secret > /opt/checkfu-secret && chmod 0400 /opt/checkfu-secret")
		await agentSh("ln -s /opt/checkfu-secret /workspace/leak && ln -s /opt /workspace/optdir")
		try {
			const read = await mount.readFile("leak").then(
				async (file) => (file === null ? "" : new TextDecoder().decode(await collect(file.body))),
				() => "refused",
			)
			expect(read).toBe("refused")
			for (const reach of [
				() => mount.writeFile?.("leak", body(text("x")), {}),
				() => mount.chmod?.("leak", 0o644, {}),
				() => mount.rename?.("optdir/checkfu-secret", "stolen", {}),
				() => mount.rm?.("optdir/checkfu-secret", {}),
			]) {
				expect(await codeOf(reach() ?? Promise.resolve())).not.toBe("no error")
			}
			expect(await sh("stat -c '%u %a %s' /opt/checkfu-secret; cat /opt/checkfu-secret")).toBe(
				"0 400 6\nsecret",
			)

			await mount.writeFile?.("made.txt", body(text("hi")), {})
			expect(await sh("stat -c %u /workspace/made.txt; cat /workspace/made.txt")).toBe("1001\nhi")
		} finally {
			await sh(
				"rm -rf /opt/checkfu-secret /workspace/leak /workspace/optdir /workspace/made.txt /workspace/stolen",
			)
		}
	}, 120_000)

	it("clones a repository only where its checkout is missing, and leaves nothing behind when a clone fails", async () => {
		await sh(
			"git init -q -b main /srv/origin && git -C /srv/origin -c user.email=a@b -c user.name=a commit -q --allow-empty -m first",
		)
		const mount = {
			id: "sesrsc_1",
			type: "github_repository" as const,
			access: "read_write" as const,
			url: "file:///srv/origin",
			mount_path: "/workspace/repos/api",
			checkout: { type: "branch" as const, name: "main" },
		}
		expect((await clone(mount)).exitCode).toBe(0)
		expect(
			(
				await Effect.runPromise(
					sandbox.exec(["git", "-C", "/workspace/repos/api", "branch", "--show-current"], {
						user: "agent",
					}),
				)
			).stdout,
		).toBe("main\n")
		await sh("echo edit > /workspace/repos/api/notes.txt")
		expect((await clone(mount)).exitCode).toBe(0)
		expect(await sh("cat /workspace/repos/api/notes.txt")).toBe("edit\n")
		await sh("rm -rf /workspace/repos/api")
		expect((await clone(mount)).exitCode).toBe(0)
		expect(await sh("ls -A /workspace/repos")).toBe("api\n")
		const missing = {
			...mount,
			mount_path: "/workspace/repos/gone",
			checkout: { type: "branch" as const, name: "nope" },
		}
		expect((await clone(missing)).exitCode).not.toBe(0)
		expect((await clone(missing)).exitCode).not.toBe(0)
		expect(await sh("ls -A /workspace/repos")).toBe("api\n")
		const sibling = { ...mount, mount_path: "/workspace/repos/.cloning-web" }
		expect((await clone(sibling)).exitCode).toBe(0)
		await sh("rm -rf /workspace/repos/web")
		expect((await clone({ ...mount, mount_path: "/workspace/repos/web" })).exitCode).toBe(0)
		expect(await sh("ls -A /workspace/repos")).toBe(".cloning-web\napi\nweb\n")
		expect(await sh("stat -c %a /workspace/repos/web")).toBe("2755\n")
		await sh("rm -rf /workspace/repos /srv/origin")
	}, 30_000)

	it("measures repository admission before and after disk restore", async () => {
		// The origin lives outside the disposable machine and counts actual Git transport requests.
		const origin = "/srv/checkout-measurement"
		const url = "git://127.0.0.1:19447/repo"
		await sh(
			`mkdir -p ${origin} && git init -q -b main ${origin}/repo && git -C ${origin}/repo -c user.email=a@b -c user.name=a commit -q --allow-empty -m seed`,
		)
		const commit = (await sh(`git -C ${origin}/repo rev-parse HEAD`)).trim()
		const daemon = await docker([
			"exec",
			"--detach",
			container,
			"sh",
			"-c",
			`exec git daemon --verbose --listen=127.0.0.1 --port=19447 --export-all --base-path=${origin} ${origin} 2>${origin}/git.log`,
		])
		expect(daemon.exitCode).toBe(0)
		const ready = await sh(
			`for i in $(seq 1 50); do git ls-remote "${url}" HEAD 2>/dev/null && break; sleep 0.1; done`,
		)
		expect(ready).toContain(commit)
		const transfers = async () =>
			Number((await sh(`grep -c 'Request upload-pack' ${origin}/git.log`)).trim())
		const initialRequests = await transfers()
		const image = (await docker(["inspect", "--format={{.Config.Image}}", container])).stdout
			.toString()
			.trim()
		const kept = new Map<string, unknown>()
		let live = ""
		let starts = 0
		let restores = 0
		let probes = 0
		let saved: { bytes: Array<Uint8Array>; compressed: boolean } | undefined
		const remove = async () => {
			if (live !== "") {
				const removed = await docker(["rm", "--force", live])
				expect(removed.exitCode).toBe(0)
				live = ""
			}
		}
		const machine = makeWorkspaceMachine({
			sandboxes: {
				open: () =>
					Effect.promise(async () => {
						if (!live) {
							const started = await docker([
								"run",
								"--detach",
								"--rm",
								"--network",
								`container:${container}`,
								image,
								"sleep",
								"infinity",
							])
							expect(started.exitCode, started.stderr.toString()).toBe(0)
							live = started.stdout.toString().trim()
							starts++
						}
						return containerSandbox(live)
					}),
				remove: () => Effect.promise(remove),
			},
			key: "checkout-measurement",
			directory: "/workspace",
			store: {
				get: <A>(key: string) => kept.get(key) as A | undefined,
				put: (k, v) => {
					kept.set(k, v)
				},
				delete: (k) => {
					kept.delete(k)
				},
			},
			stored: storedFiles(new Map([["/workspace", { kind: "dir", mode: 0o755 }]])),
			settled: async () => {},
			touched: () => {},
			disk: {
				headCommitId: () => (saved === undefined ? null : "checkpoint"),
				read: () => {
					const disk = saved
					return disk === undefined
						? undefined
						: {
								compressed: disk.compressed,
								chunks: (async function* () {
									restores++
									yield* disk.bytes
								})(),
							}
				},
				replace: async (archive) => {
					const bytes: Array<Uint8Array> = []
					for await (const chunk of archive.chunks) {
						bytes.push(chunk)
					}
					saved = { compressed: archive.compressed, bytes }
				},
			},
		})
		const mounts: ReadonlyArray<RepositoryMount> = [
			{
				id: "sesrsc_branch",
				url,
				access: "read_only",
				mount_path: "/workspace/branch",
				checkout: { type: "branch", name: "main" },
			},
			{
				id: "sesrsc_commit",
				url,
				access: "read_only",
				mount_path: "/workspace/pinned",
				checkout: { type: "commit", sha: commit },
			},
		]
		const run = async (args: ReadonlyArray<string>) => {
			const result = await machine.command(args, { cwd: "/", seconds: 20 }, undefined)
			expect(result.isError, JSON.stringify(result.content)).toBe(false)
			return result.content
		}
		const prepare = async () => {
			for (const mount of mounts) {
				await run(cloneCommand(mount))
				probes++
			}
		}
		const counts = async () => [starts, restores, probes, (await transfers()) - initialRequests]
		try {
			await prepare()
			expect(await counts()).toEqual([1, 0, 2, 2])
			await prepare()
			expect(await counts()).toEqual([1, 0, 4, 2])
			await machine.sleep()
			await prepare()
			expect(await counts()).toEqual([2, 1, 6, 2])
			await run(["git", "-C", "/workspace/branch", "fetch", "--quiet", "origin"])
			expect(await counts()).toEqual([2, 1, 6, 3])
			await machine.sleep()
			await run(["git", "-C", "/workspace/branch", "fetch", "--quiet", "origin"])
			expect(await counts()).toEqual([3, 2, 6, 4])
			await run(["rm", "-rf", "/workspace/pinned"])
			await machine.sleep()
			await prepare()
			expect(await counts()).toEqual([4, 3, 8, 5])
			expect(await run(["git", "-C", "/workspace/pinned", "rev-parse", "HEAD"])).toEqual([
				{ type: "text", text: commit },
			])
		} finally {
			await remove()
		}
	}, 120_000)

	it("runs a command to its end, its limit or its last output, whichever a call can hold", async () => {
		const kept = new Map<string, unknown>()
		const machine = makeWorkspaceMachine({
			sandboxes: { open: () => Effect.succeed(sandbox), remove: () => Effect.void },
			key: "sess_1",
			store: {
				get: <A>(key: string) => kept.get(key) as A | undefined,
				put: (key, value) => {
					kept.set(key, value)
				},
				delete: (key) => {
					kept.delete(key)
				},
			},
			disk: {
				headCommitId: () => null,
				read: () => undefined,
				replace: async (archive) => {
					let bytes = 0
					for await (const chunk of archive.chunks) {
						bytes += chunk.byteLength
					}
					expect(bytes).toBeGreaterThan(0)
				},
			},
			directory: "/workspace/commands",
			stored: storedFiles(new Map([["/workspace/commands", { kind: "dir", mode: 0o755 }]])),
			settled: () => Promise.resolve(),
			touched: () => undefined,
		})
		const run = async (command: string, seconds = 20, cwd = "/workspace") => {
			const result = await machine.command(["bash", "-c", command], { cwd, seconds }, undefined)
			const [part] = result.content
			return { text: part?.type === "text" ? part.text : "", isError: result.isError }
		}
		expect(await run("echo out; echo err >&2; sleep 0.2; pwd")).toEqual({
			text: "out\nstderr: err\n/workspace",
			isError: false,
		})
		expect(await run("true")).toEqual({ text: "(no output)", isError: false })
		expect(await run("echo partly; exit 7")).toEqual({
			text: "partly\n[Exit code 7.]",
			isError: true,
		})
		expect(await run("git config user.name || git var GIT_AUTHOR_IDENT | cut -d'<' -f1")).toEqual({
			text: "Checkfu",
			isError: false,
		})
		expect((await run("pwd", 20, "/workspace/none")).isError).toBe(true)

		const long = await run("seq 1 200000")
		expect(long.isError).toBe(false)
		expect(long.text.startsWith("1\n2\n3\n")).toBe(true)
		expect(long.text).toMatch(/\n\[\d+ bytes and about \d+ lines omitted\]\n/u)
		expect(long.text.endsWith("\n199999\n200000")).toBe(true)
		expect(new TextEncoder().encode(long.text).byteLength).toBeLessThan(50 * 1024)
		expect(long.text.split("\n").length).toBeLessThan(2000)
		const lines = await run("yes | head -n 100000")
		expect(lines.text.split("\n").length).toBeLessThan(2000)
		expect(await run("sh -c 'exit 124'")).toEqual({ text: "[Exit code 124.]", isError: true })
		expect(await run("kill -TERM 0")).toEqual({ text: "[Exit code 143.]", isError: true })

		const started = Date.now()
		expect(await run("echo began; sleep 30", 1)).toEqual({
			text: "began\n[Stopped after 1 seconds.]",
			isError: true,
		})
		expect(await run("sleep 30 & echo started")).toEqual({ text: "started", isError: false })
		expect(Date.now() - started).toBeLessThan(15_000)
		expect(await run("cat; echo done")).toEqual({ text: "done", isError: false })

		expect((await run("rm -rf /workspace/commands && echo gone")).text).toBe("gone")
		expect(await run("pwd", 20, "/workspace/commands")).toEqual({
			text: "/workspace/commands",
			isError: false,
		})
		expect((await run("pwd", 20, "/workspace/none")).isError).toBe(true)
		expect(await sh("[ -e /workspace/none ] && echo made || echo absent")).toBe("absent\n")
		await sh("rm -rf /workspace/commands")
		const root = makeSandboxMount("/workspace/commands", inContainer)
		expect(await root.readdir("")).toEqual([])
		expect(await sh("[ -d /workspace/commands ] && echo there")).toBe("there\n")

		const stopping = new AbortController()
		const ticking = machine.command(
			[
				"bash",
				"-c",
				"(while true; do date >> ticks; sleep 0.1; done) & while true; do sleep 1; done",
			],
			{ cwd: "/workspace/commands", seconds: 120 },
			stopping.signal,
		)
		await pause(1500)
		const stopAt = Date.now()
		stopping.abort()
		const stopped = await ticking
		expect(Date.now() - stopAt).toBeLessThan(10_000)
		expect([stopped.isError, stopped.content.at(-1)]).toEqual([
			true,
			{ type: "text", text: "[Stopped: the turn was interrupted.]" },
		])
		const ticks = await sh("wc -l < /workspace/commands/ticks")
		expect(Number(ticks)).toBeGreaterThan(3)
		await pause(800)
		expect(await sh("wc -l < /workspace/commands/ticks")).toBe(ticks)
		expect(await sh("ls /tmp/checkfu-calls | wc -l")).toBe("0\n")

		await sh("rm -rf /workspace")
		expect(await run("pwd", 20, "/")).toEqual({ text: "/", isError: false })
		expect(await makeSandboxMount("/workspace/commands", inContainer).readdir("")).toEqual([])

		expect(
			(
				await run(
					"setsid bash -c 'while :; do date >> /workspace/commands/daemon.log; sleep 0.05; done' >/dev/null 2>&1 </dev/null & echo started",
					20,
					"/workspace/commands",
				)
			).text,
		).toBe("started")
		await pause(500)
		expect(Number(await sh("wc -l < /workspace/commands/daemon.log"))).toBeGreaterThan(2)
		await machine.sleep()
		const quiet = await sh("wc -l < /workspace/commands/daemon.log")
		await pause(500)
		expect(await sh("wc -l < /workspace/commands/daemon.log")).toBe(quiet)
		await sh("mkdir -p /workspace")

		expect(
			(
				await run(
					"(while true; do date >> busy.log; done) & echo writing",
					20,
					"/workspace/commands",
				)
			).text,
		).toBe("writing")
		await pause(300)
		for await (const chunk of archiveOf(sandbox, "/workspace/commands")) {
			expect(chunk.byteLength).toBeGreaterThan(0)
		}
		const written = await sh("wc -l < /workspace/commands/busy.log")
		await pause(500)
		expect(await sh("wc -l < /workspace/commands/busy.log")).toBe(written)
	}, 120_000)

	it("runs commands on a full disk, so that deleting files makes room for the next save", async () => {
		const image = (await docker(["inspect", "--format={{.Config.Image}}", container])).stdout
			.toString("utf8")
			.trim()
		// The machine keeps commands' output and packs its saves in /tmp, which is small here.
		const started = await docker([
			"run",
			"--detach",
			"--rm",
			"--tmpfs",
			"/tmp:size=8m,mode=1777",
			"--shm-size=1m",
			image,
			"sleep",
			"infinity",
		])
		const small = started.stdout.toString("utf8").trim()
		try {
			const kept = new Map<string, unknown>()
			let saved = 0
			const machine = makeWorkspaceMachine({
				sandboxes: {
					open: () => Effect.succeed(containerSandbox(small)),
					remove: () => Effect.void,
				},
				key: "sess_full",
				store: {
					get: <A>(key: string) => kept.get(key) as A | undefined,
					put: (key, value) => {
						kept.set(key, value)
					},
					delete: (key) => {
						kept.delete(key)
					},
				},
				disk: {
					headCommitId: () => null,
					read: () => undefined,
					replace: async (archive) => {
						for await (const chunk of archive.chunks) {
							saved += chunk.byteLength
						}
					},
				},
				directory: "/workspace",
				stored: storedFiles(new Map([["/workspace", { kind: "dir", mode: 0o755 }]])),
				settled: () => Promise.resolve(),
				touched: () => undefined,
			})
			const run = async (command: string, stdin?: string) => {
				const result = await machine.command(
					["bash", "-c", command],
					{ cwd: "/workspace", seconds: 20, ...(stdin === undefined ? {} : { stdin }) },
					undefined,
				)
				return result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
			}
			const note =
				"Note: the machine cannot write to /tmp, usually because its disk has no room left"
			await run("echo keep > /workspace/kept.txt; head -c 1048576 /dev/urandom > /workspace/data")
			expect(await run("cat /dev/zero > /tmp/big; true")).toContain(note)

			const full = await run("echo ran; echo problem >&2; exit 3")
			expect(full).toContain(note)
			expect(full).toMatch(/\nran\nstderr: problem\n\[Exit code 3\.\]$/u)
			expect(await run("cat", "its input")).toMatch(/\nits input$/u)
			const long = await run("seq 1 200000")
			expect(long).toMatch(/\n\[\d+ bytes and about \d+ lines omitted\]\n/u)
			expect(long.endsWith("\n199999\n200000")).toBe(true)
			await expect(machine.sleep()).rejects.toThrow("Could not pack /workspace")
			expect(saved).toBe(0)

			await run("cat /dev/zero > /dev/shm/big; true")
			expect(await run("echo never")).toBe(
				"The command was not run: the machine has no room left, neither on its disk nor in memory. Stop background processes that use memory, then try again.\n[Exit code 1.]",
			)
			await docker(["exec", small, "rm", "/dev/shm/big"])

			expect(await run("rm /tmp/big && echo removed")).toBe("removed")
			expect((await docker(["exec", small, "ls", "-A", "/dev/shm"])).stdout.toString("utf8")).toBe(
				"",
			)
			await machine.sleep()
			expect(saved).toBeGreaterThan(1_048_576)
		} finally {
			await docker(["rm", "--force", small])
		}
	}, 120_000)

	it("mounts a stored artifact file larger than one part byte for byte, read-only and leaving no staging", async () => {
		const size = MOUNT_PART_BYTES * 2 + 777
		const bytes = Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) % 251)
		await Effect.runPromise(
			materializeSandboxMounts(sandbox, {
				artifacts: [
					{
						name: "large",
						files: [
							{
								relativePath: "nested/data.bin",
								content: {
									_tag: "Stored",
									size,
									read: (offset, length) => Effect.succeed(bytes.slice(offset, offset + length)),
								},
							},
						],
					},
				],
			}),
		)
		const path = `${ARTIFACT_MOUNT_ROOT}/large/nested/data.bin`
		expect((await sh(`sha256sum ${path} | cut -d' ' -f1`)).trim()).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		)
		expect((await sh(`stat -c '%a %U:%G %s' ${path}`)).trim()).toBe(`444 root:root ${size}`)
		expect((await sh("ls -d /tmp/checkfu-mount-* 2>/dev/null | wc -l")).trim()).toBe("0")
	}, 120_000)

	it("syncs writable memory mounts as unprivileged agent without following symlinks, FIFOs, or TOCTOU swaps", async () => {
		const rootSecret = "/root/checkfu-memory-root-secret.txt"
		const waSecret = "/run/checkfu-workspace-agent/checkfu-memory-wa-secret.txt"
		try {
			await sh(
				[
					`printf 'ROOT-ONLY-SECRET\\n' > ${rootSecret} && chmod 0600 ${rootSecret}`,
					`printf 'UID-1002-CONTROL-SECRET\\n' > ${waSecret} && chown workspace-agent:workspace-agent ${waSecret} && chmod 0600 ${waSecret}`,
				].join(" && "),
			)
			const snapshot = await Effect.runPromise(
				materializeSandboxMounts(sandbox, {
					memoryStores: [
						{
							name: "notes",
							access: "read_write",
							files: [
								{ relativePath: "seed.md", content: "initial\n" },
								{ relativePath: "edit.md", content: "v1\n" },
							],
						},
						{
							name: "handbook",
							access: "read_only",
							files: [{ relativePath: "rules.md", content: "immutable\n" }],
						},
					],
				}),
			)
			expect((await sh(`stat -c '%a %U:%G' ${MEMORY_MOUNT_ROOT}`)).trim()).toBe("755 root:root")
			expect((await sh(`stat -c '%a %U:%G' ${MEMORY_MOUNT_ROOT}/notes`)).trim()).toBe(
				"775 agent:agent",
			)
			expect((await sh(`stat -c '%a %U:%G' ${MEMORY_MOUNT_ROOT}/handbook`)).trim()).toBe(
				"555 root:root",
			)

			// Verify unprivileged agent cannot touch read-only mounts or UID-1002 control files,
			// while planting symlinks, symlinked directories, and a FIFO inside writable memory.
			const agentAttempt = await Effect.runPromise(
				sandbox.exec(
					[
						"sh",
						"-c",
						[
							`! cat ${waSecret} 2>/dev/null`,
							`! printf 'bad' > ${MEMORY_MOUNT_ROOT}/handbook/rules.md 2>/dev/null`,
							`printf 'agent-updated\\n' > ${MEMORY_MOUNT_ROOT}/notes/edit.md`,
							`mkdir -p ${MEMORY_MOUNT_ROOT}/notes/sub`,
							`printf 'nested\\n' > ${MEMORY_MOUNT_ROOT}/notes/sub/new.md`,
							`rm -f ${MEMORY_MOUNT_ROOT}/notes/seed.md`,
							`ln -s ${rootSecret} ${MEMORY_MOUNT_ROOT}/notes/root-link.md`,
							`ln -s ${waSecret} ${MEMORY_MOUNT_ROOT}/notes/wa-link.md`,
							`ln -s /etc/hostname ${MEMORY_MOUNT_ROOT}/notes/etc-link.md`,
							`ln -s /run/checkfu-workspace-agent ${MEMORY_MOUNT_ROOT}/notes/wa-dir`,
							`ln -s /etc ${MEMORY_MOUNT_ROOT}/notes/etc-dir`,
							`mkfifo ${MEMORY_MOUNT_ROOT}/notes/pipe.md`,
						].join(" && "),
					],
					{ user: "agent" },
				),
			)
			expect(agentAttempt.exitCode, agentAttempt.stderr).toBe(0)

			let readFileCalls = 0
			const execUsers: Array<string | undefined> = []
			const auditedSandbox: Sandbox = {
				...sandbox,
				readFile: (path) => {
					readFileCalls += 1
					return sandbox.readFile(path)
				},
				exec: (command, options) => {
					execUsers.push(options?.user)
					return sandbox.exec(command, options)
				},
			}

			const written: Array<{ readonly path: string; readonly content: string }> = []
			const removed: Array<string> = []
			const report = await Effect.runPromise(
				syncMemoryMountsBack(auditedSandbox, snapshot, {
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

			expect(readFileCalls).toBe(0)
			expect(execUsers.length).toBeGreaterThan(0)
			expect(execUsers.every((user) => user === "agent")).toBe(true)
			expect(report.written.toSorted()).toEqual(["notes/edit.md", "notes/sub/new.md"])
			expect(report.deleted).toEqual(["notes/seed.md"])
			expect(report.skippedReadOnly).toEqual(["handbook"])
			expect(removed).toEqual(["seed.md"])
			expect(written).toEqual(
				expect.arrayContaining([
					{ path: "edit.md", content: "agent-updated\n" },
					{ path: "sub/new.md", content: "nested\n" },
				]),
			)
			const serialized = JSON.stringify(written)
			expect(serialized).not.toContain("ROOT-ONLY-SECRET")
			expect(serialized).not.toContain("UID-1002-CONTROL-SECRET")
		} finally {
			await sh(`rm -rf -- ${MEMORY_MOUNT_ROOT} ${rootSecret} ${waSecret}`)
		}
	}, 45_000)

	it("rejects oversized memory files inside the Linux machine and bounds batched transfer with TOCTOU safety", async () => {
		const rootSecret = "/root/checkfu-batch-root-secret.txt"
		try {
			await sh(`printf 'BATCH-ROOT-SECRET\\n' > ${rootSecret} && chmod 0600 ${rootSecret}`)
			const snapshot = await Effect.runPromise(
				materializeSandboxMounts(sandbox, {
					memoryStores: [
						{
							name: "budget",
							access: "read_write",
							files: [{ relativePath: "base.md", content: "keep\n" }],
						},
					],
				}),
			)
			// 50 MiB sparse file must be rejected via in-container fstat without transferring its bytes
			await sh(`truncate -s 52428800 ${MEMORY_MOUNT_ROOT}/budget/sparse-50m.md`)
			await sh(`chown agent:agent ${MEMORY_MOUNT_ROOT}/budget/sparse-50m.md`)

			let readFileCalls = 0
			let maxStdoutBytes = 0
			let swappedLeaf = false
			let swappedDir = false
			const measuredSandbox: Sandbox = {
				...sandbox,
				readFile: (path) => {
					readFileCalls += 1
					return sandbox.readFile(path)
				},
				exec: (command, options) =>
					Effect.gen(function* () {
						if (
							typeof command !== "string" &&
							command[command.indexOf("-c") + 2] === "read" &&
							typeof options?.stdin === "string"
						) {
							const batchPaths = JSON.parse(options.stdin) as ReadonlyArray<string>
							if (!swappedLeaf && batchPaths.includes("sub/f8.md")) {
								swappedLeaf = true
								yield* sandbox.exec(
									[
										"sh",
										"-c",
										`rm -f ${MEMORY_MOUNT_ROOT}/budget/sub/f8.md && ln -s ${rootSecret} ${MEMORY_MOUNT_ROOT}/budget/sub/f8.md`,
									],
									{ user: "agent" },
								)
							}
							if (!swappedDir && batchPaths.includes("swapdir/hostname")) {
								swappedDir = true
								yield* sandbox.exec(
									[
										"sh",
										"-c",
										`rm -rf ${MEMORY_MOUNT_ROOT}/budget/swapdir && ln -s /etc ${MEMORY_MOUNT_ROOT}/budget/swapdir`,
									],
									{ user: "agent" },
								)
							}
						}
						const result = yield* sandbox.exec(command, options)
						const size = new TextEncoder().encode(result.stdout).byteLength
						if (size > maxStdoutBytes) {
							maxStdoutBytes = size
						}
						return result
					}),
			}

			const written: Array<{ readonly path: string; readonly content: string }> = []
			const removed: Array<string> = []
			const oversized = await Effect.runPromise(
				syncMemoryMountsBack(measuredSandbox, snapshot, {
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
				expect.stringMatching(new RegExp(`exceeds ${MAX_MEMORY_CONTENT_BYTES} bytes`)),
			])
			expect(readFileCalls).toBe(0)
			expect(maxStdoutBytes).toBeLessThan(4096)
			expect(written).toEqual([])
			expect(removed).toEqual([])

			// Exact MAX_MEMORY_CONTENT_BYTES boundary succeeds; batched 8 x 80 KiB sync enforces
			// per-batch stdout bounds and refuses leaf + parent-dir TOCTOU symlink swaps.
			await sh(`rm -f ${MEMORY_MOUNT_ROOT}/budget/sparse-50m.md`)
			await Effect.runPromise(
				sandbox.exec(
					[
						"/usr/bin/python3",
						"-I",
						"-c",
						`import os, sys
root, limit = sys.argv[1], int(sys.argv[2])
os.makedirs(os.path.join(root, "sub"), exist_ok=True)
os.makedirs(os.path.join(root, "swapdir"), exist_ok=True)
with open(os.path.join(root, "exact.md"), "wb") as f:
    f.write(b"e" * limit)
for i in range(1, 7):
    with open(os.path.join(root, "sub", f"f{i}.md"), "wb") as f:
        f.write(f"{i}:".encode() + b"x" * 79998)
with open(os.path.join(root, "sub", "f8.md"), "wb") as f:
    f.write(b"8:" + b"x" * 79998)
with open(os.path.join(root, "swapdir", "hostname"), "wb") as f:
    f.write(b"7:" + b"x" * 79998)
`,
						`${MEMORY_MOUNT_ROOT}/budget`,
						String(MAX_MEMORY_CONTENT_BYTES),
					],
					{ user: "agent" },
				),
			)
			maxStdoutBytes = 0
			const report = await Effect.runPromise(
				syncMemoryMountsBack(measuredSandbox, snapshot, {
					write: (_store, path, content) => {
						written.push({ path, content })
						return Effect.void
					},
					remove: () => Effect.void,
				}),
			)
			expect(swappedLeaf).toBe(true)
			expect(swappedDir).toBe(true)
			expect(readFileCalls).toBe(0)
			expect(maxStdoutBytes).toBeLessThan(900_000)
			expect(report.unchanged).toBe(1)
			expect(report.written.toSorted()).toEqual([
				"budget/exact.md",
				...[1, 2, 3, 4, 5, 6].map((i) => `budget/sub/f${i}.md`),
			])
			expect(JSON.stringify(written)).not.toContain("BATCH-ROOT-SECRET")
		} finally {
			await sh(`rm -rf -- ${MEMORY_MOUNT_ROOT} ${rootSecret}`)
		}
	}, 45_000)

	it("drops untrusted shell commands to UID 1001 agent while allowing writes to UID 1002 hydrated and dep-cache files", async () => {
		const image = (await docker(["inspect", "--format={{.Config.Image}}", container])).stdout
			.toString()
			.trim()
		const started = await docker(["run", "--detach", "--rm", image, "sleep", "infinity"])
		expect(started.exitCode, started.stderr.toString()).toBe(0)
		const isolated = started.stdout.toString("utf8").trim()
		const isolatedSandbox = containerSandbox(isolated)
		const isoSh = async (script: string): Promise<string> => {
			const ran = await Effect.runPromise(isolatedSandbox.exec(["bash", "-c", script]))
			expect(ran.exitCode, ran.stderr).toBe(0)
			return ran.stdout
		}
		const tempHostDir = mkdtempSync(join(tmpdir(), "checkfu-ws-agent-bin-"))
		const goPackageDir = resolve(
			import.meta.dirname,
			"../../../../packages/pi/container/workspace-agent",
		)
		const execFileAsync = promisify(execFile)

		try {
			// Verify image base directory ownership and setgid permissions before anything runs.
			expect(
				(
					await isoSh(
						"stat -c '%u:%g %a' /workspace /mnt/session/outputs /run/checkfu-workspace-agent /run/checkfu-workspace",
					)
				).trim(),
			).toBe(["1001:1001 2775", "1001:1001 2775", "1002:1002 700", "1002:1002 700"].join("\n"))

			// Build Linux checkfu-workspace-agent matching the container architecture and install it.
			const arch = (await isoSh("uname -m")).trim()
			const goArch = arch === "aarch64" || arch === "arm64" ? "arm64" : "amd64"
			const hostBin = join(tempHostDir, "checkfu-workspace-agent")
			await execFileAsync("go", ["build", "-o", hostBin, "./cmd/workspace-agent"], {
				cwd: goPackageDir,
				env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: goArch, GOMAXPROCS: "2" },
				timeout: 90_000,
			})
			const copied = await docker([
				"cp",
				hostBin,
				`${isolated}:/usr/local/bin/checkfu-workspace-agent`,
			])
			expect(copied.exitCode, copied.stderr.toString()).toBe(0)
			await isoSh("chmod 0755 /usr/local/bin/checkfu-workspace-agent")

			// Start an in-container mock storage server (root-owned state) + real UID 1002 workspace-agent.
			const depArchiveBase64 = await packDepTarGz()
			const mockServerScript = `
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const blobs = new Map();
const seedFiles = [
  { path: "src/app.ts", body: "export const version = 1\\n", mode: 0o644 },
  { path: "scripts/run.sh", body: "#!/bin/sh\\necho script-ran\\n", mode: 0o755 },
];
const entries = seedFiles.map((f) => {
  const buf = Buffer.from(f.body);
  const sha = crypto.createHash("sha256").update(buf).digest("hex");
  blobs.set(sha, buf);
  return { path: f.path, sha256: sha, size: buf.length, mode: f.mode };
});
const depArchive = Buffer.from(${JSON.stringify(depArchiveBase64)}, "base64");
let lastCommit = null;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/repo/tree") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ref: "refs/heads/main", commit_id: "c1", tree_id: "t1", entries }));
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/repo/blobs/")) {
    const buf = blobs.get(url.pathname.slice("/repo/blobs/".length));
    if (!buf) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(buf);
    return;
  }
  if (req.method === "POST" && url.pathname === "/repo/blobs/check") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const { sha256s = [] } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ missing: sha256s.filter((s) => !blobs.has(s)) }));
    });
    return;
  }
  if (req.method === "PUT" && url.pathname.startsWith("/repo/blobs/")) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      blobs.set(url.pathname.slice("/repo/blobs/".length), Buffer.concat(chunks));
      res.writeHead(201);
      res.end();
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/repo/commits") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      lastCommit = {
        ref: url.searchParams.get("ref"),
        replace: url.searchParams.get("replace") === "true",
        entries: Buffer.concat(chunks).toString("utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line)),
      };
      fs.writeFileSync("/run/checkfu-last-commit.json", JSON.stringify(lastCommit));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ commit_id: "c2", tree_id: "t2", ref: lastCommit.ref }));
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/dep-cache/session") {
    res.writeHead(200, { "content-type": "application/gzip", "x-checkfu-archive-size": depArchive.length });
    res.end(depArchive);
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(18443, "127.0.0.1");
`
			await Effect.runPromise(isolatedSandbox.writeFile("/run/mock-storage.cjs", mockServerScript))
			await isoSh("chmod 0600 /run/mock-storage.cjs")
			const mockStarted = await docker([
				"exec",
				"--detach",
				isolated,
				"node",
				"/run/mock-storage.cjs",
			])
			expect(mockStarted.exitCode, mockStarted.stderr.toString()).toBe(0)

			const agentStarted = await docker([
				"exec",
				"--detach",
				isolated,
				"setpriv",
				"--reuid=workspace-agent",
				"--regid=workspace-agent",
				"--init-groups",
				"--",
				"/usr/local/bin/checkfu-workspace-agent",
				"--control-dir",
				"/run/checkfu-workspace-agent",
				"--workspace",
				"/workspace",
				"--storage-url",
				"http://127.0.0.1:18443",
			])
			expect(agentStarted.exitCode, agentStarted.stderr.toString()).toBe(0)

			await expect
				.poll(
					async () => {
						const probe = await Effect.runPromise(
							isolatedSandbox.exec([
								"curl",
								"--silent",
								"--fail",
								"--unix-socket",
								"/run/checkfu-workspace-agent/control.sock",
								"http://localhost/health",
							]),
						)
						return probe.exitCode === 0 ? (JSON.parse(probe.stdout) as unknown) : null
					},
					{ timeout: 10_000, interval: 100 },
				)
				.toMatchObject({ ok: true, uid: 1002, gid: 1002 })

			// Hydrate repo files + restore dep-cache via UID 1002 workspace-agent.
			const hydrateOut = await isoSh(
				'curl --silent --show-error --fail --unix-socket /run/checkfu-workspace-agent/control.sock -X POST -H "content-type: application/json" -d \'{"ref":"refs/heads/main"}\' http://localhost/hydrate',
			)
			expect(JSON.parse(hydrateOut)).toMatchObject({ total_files: 2, downloaded_files: 2 })
			const depOut = await isoSh(
				"curl --silent --show-error --fail --unix-socket /run/checkfu-workspace-agent/control.sock -X POST -H \"content-type: application/json\" -d '{}' http://localhost/dep-cache/restore",
			)
			expect(JSON.parse(depOut)).toMatchObject({ restored: true, source: "session" })

			// UID 1002 hydrated files carry exactly the modes they were saved with; dep-cache restore
			// still shares its files with the agent's group (GID 1001).
			const restoredPaths =
				"stat -c '%u:%g %a' /workspace/src /workspace/src/app.ts /workspace/scripts/run.sh /workspace/node_modules/pkg /workspace/node_modules/pkg/index.js /workspace/node_modules/pkg/bin/tool.sh"
			expect((await isoSh(restoredPaths)).trim()).toBe(
				[
					"1002:1001 2755",
					"1002:1001 644",
					"1002:1001 755",
					"1002:1001 2775",
					"1002:1001 664",
					"1002:1001 775",
				].join("\n"),
			)

			// Materialize read-only mounts and one writable memory store.
			await Effect.runPromise(
				materializeSandboxMounts(isolatedSandbox, {
					skills: [
						{ name: "sec", files: [{ relativePath: "SKILL.md", content: "# Read-only skill\n" }] },
					],
					uploads: [{ relativePath: "input.csv", content: "k,v\n1,2\n" }],
					artifacts: [{ name: "report", files: [{ relativePath: "out.txt", content: "ok\n" }] }],
					memoryStores: [
						{
							name: "ro-mem",
							access: "read_only",
							files: [{ relativePath: "rules.md", content: "fixed\n" }],
						},
						{
							name: "rw-mem",
							access: "read_write",
							files: [{ relativePath: "notes.md", content: "v1\n" }],
						},
					],
				}),
			)

			// Wire WorkspaceMachine with workspaceAgent already hydrated (preventing tar unpack overwrite).
			const kept = new Map<string, unknown>([["machine-agent-commit", "c1"]])
			const machine = makeWorkspaceMachine({
				sandboxes: {
					open: () => Effect.succeed(isolatedSandbox),
					remove: () => Effect.void,
				},
				key: "sess_uid_isolation",
				store: {
					get: <A>(k: string) => kept.get(k) as A | undefined,
					put: (k, v) => {
						kept.set(k, v)
					},
					delete: (k) => {
						kept.delete(k)
					},
				},
				disk: { headCommitId: () => null, read: () => undefined, replace: async () => {} },
				workspaceAgent: () => ({
					refName: "refs/heads/main",
					client: () => ({
						health: async () => ({
							ok: true,
							uid: 1002,
							gid: 1002,
							version: "0.1.0",
							workspace: "/workspace",
							concurrency: 6,
						}),
						hydrate: async () => ({
							ref: "refs/heads/main",
							commit_id: "c1",
							target_dir: "/workspace",
							total_files: 2,
							downloaded_files: 0,
							skipped_files: 2,
							removed_files: 0,
							bytes_downloaded: 0,
							duration_ms: 1,
						}),
						commit: async () => ({
							commit_id: "c2",
							ref: "refs/heads/main",
							changed_files: 0,
							deleted_files: 0,
							uploaded_blobs: 0,
							hashed_files: 0,
							total_files: 2,
							scan_ms: 1,
							commit_ms: 1,
						}),
						restoreDepCache: async () => ({ restored: true, source: "session" }),
						saveDepCache: async () => ({ saved: true }),
					}),
				}),
				directory: "/workspace",
				stored: storedFiles(new Map([["/workspace", { kind: "dir", mode: 0o755 }]])),
				settled: async () => {},
				touched: () => {},
			})
			const runUntrusted = async (script: string, cwd = "/workspace") => {
				const result = await machine.command(
					["bash", "-c", script],
					{ cwd, seconds: 15 },
					undefined,
				)
				const [part] = result.content
				return { text: part?.type === "text" ? part.text : "", isError: result.isError }
			}
			const runInternal = async (script: string) => {
				const result = await machine.command(
					["bash", "-c", script],
					{ cwd: "/", seconds: 15, internal: true },
					undefined,
				)
				const [part] = result.content
				return { text: part?.type === "text" ? part.text : "", isError: result.isError }
			}

			// 1. Internal command still runs as root (UID 0) and uses root-only /run/checkfu-internal-calls.
			expect(await runInternal("id -u")).toEqual({ text: "0", isError: false })
			// Starting the machine handed every restored path to the agent's user, keeping its mode.
			expect((await isoSh(restoredPaths)).trim()).toBe(
				[
					"1001:1001 2755",
					"1001:1001 644",
					"1001:1001 755",
					"1001:1001 2775",
					"1001:1001 664",
					"1001:1001 775",
				].join("\n"),
			)
			expect((await isoSh("stat -c '%u:%g %a' /run/checkfu-internal-calls")).trim()).toBe("0:0 700")

			// 2. Untrusted agent shell command drops to UID 1001 (agent), GID 1001, HOME=/home/agent, NoNewPrivs=1.
			expect(
				await runUntrusted(
					'printf \'%s:%s:%s:%s\' "$(id -u)" "$(id -g)" "$HOME" "$(awk \'/^NoNewPrivs:/{print $2}\' /proc/self/status)"',
				),
			).toEqual({
				text: "1001:1001:/home/agent:1",
				isError: false,
			})

			// 3. Untrusted agent MUST fail to access UID 1002/root control dirs, RO mounts, or system binaries/certs.
			for (const forbidden of [
				"ls /run/checkfu-workspace-agent",
				"curl --silent --show-error --fail --unix-socket /run/checkfu-workspace-agent/control.sock http://localhost/health",
				"ls /run/checkfu-workspace",
				"ls /run/checkfu-internal-calls",
				"echo pwn >> /mnt/skills/sec/SKILL.md",
				"touch /mnt/skills/sec/injected.txt",
				"echo pwn >> /mnt/session/uploads/input.csv",
				"echo pwn >> /mnt/artifacts/report/out.txt",
				"echo pwn >> /mnt/memory/ro-mem/rules.md",
				"echo pwn >> /etc/ssl/certs/ca-certificates.crt",
				"echo pwn >> /usr/local/bin/checkfu-workspace-agent",
			]) {
				const attempt = await runUntrusted(forbidden)
				expect(attempt.isError, `expected forbidden command to fail: ${forbidden}`).toBe(true)
			}

			// 4. Untrusted agent CAN read RO mounts, edit writable memory/outputs, AND edit/create/exec
			//    hydrated workspace files and unpacked dep-cache files without EACCES!
			expect(await runUntrusted("cat /mnt/skills/sec/SKILL.md")).toEqual({
				text: "# Read-only skill",
				isError: false,
			})
			expect(
				await runUntrusted(
					[
						"set -e",
						String.raw`printf 'export const version = 2\n' > /workspace/src/app.ts`,
						String.raw`printf 'export const created = true\n' > /workspace/src/created-by-agent.ts`,
						"/workspace/scripts/run.sh",
						String.raw`printf "module.exports = 'v2'\n" > /workspace/node_modules/pkg/index.js`,
						String.raw`printf 'extra\n' > /workspace/node_modules/pkg/extra.js`,
						"/workspace/node_modules/pkg/bin/tool.sh",
						String.raw`printf 'deliverable\n' > /mnt/session/outputs/result.txt`,
						String.raw`printf 'v2\n' > /mnt/memory/rw-mem/notes.md`,
					].join("\n"),
				),
			).toEqual({
				text: "script-ran\ndep-ok",
				isError: false,
			})

			// 5. Commit through UID 1002 workspace-agent picks up agent edits with canonical 0644/0755 modes.
			const commitOut = await isoSh(
				'curl --silent --show-error --fail --unix-socket /run/checkfu-workspace-agent/control.sock -X POST -H "content-type: application/json" -d \'{"ref":"refs/heads/main","message":"agent edits"}\' http://localhost/commit',
			)
			expect(JSON.parse(commitOut)).toMatchObject({ changed_files: 2, total_files: 3 })
			// The seeded tree names modes without type bits, so the first commit lists the whole tree.
			const committed = JSON.parse(await isoSh("cat /run/checkfu-last-commit.json")) as {
				readonly replace: boolean
				readonly entries: ReadonlyArray<{ readonly path: string; readonly mode: number }>
			}
			expect(committed.replace).toBe(true)
			const modesByPath = Object.fromEntries(
				committed.entries.map((entry) => [entry.path, entry.mode]),
			)
			// Tree modes carry git's regular-file type bits with the exact permissions.
			expect(modesByPath).toEqual({
				"scripts/run.sh": 0o10_0755,
				"src/app.ts": 0o10_0644,
				"src/created-by-agent.ts": 0o10_0644,
			})
		} finally {
			rmSync(tempHostDir, { recursive: true, force: true })
			await docker(["rm", "--force", isolated])
		}
	}, 120_000)
})
