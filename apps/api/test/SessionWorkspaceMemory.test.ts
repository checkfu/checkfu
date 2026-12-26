import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { setTimeout } from "node:timers/promises"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { afterEach, vi } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { Sandbox, Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import type { MemoryOutcome } from "../src/Workspace/SessionMemory.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const TURN = { turn: 1 }
const FOLDER = "/mnt/memory/notes/"
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
const refused: MemoryOutcome = { ok: false, code: "EEXIST", message: "It changed meanwhile." }

/** The files under the machine's mounted memory store, by their path in the machine. */
const makeFolder = (host: (path: string) => string) => {
	const paths = () =>
		existsSync(host(FOLDER))
			? readdirSync(host(FOLDER), { recursive: true, encoding: "utf8" })
					.filter((path) => statSync(host(`${FOLDER}${path}`)).isFile())
					.map((path) => `${FOLDER}${path}`)
					.toSorted()
			: []
	const get = (path: string) =>
		existsSync(host(path)) ? readFileSync(host(path), "utf8") : undefined
	return {
		get,
		keys: paths,
		entries: () => paths().map((path) => [path, get(path) ?? ""] as const),
		set: (path: string, text: string) => {
			mkdirSync(dirname(host(path)), { recursive: true })
			writeFileSync(host(path), text)
		},
		delete: (path: string) => rmSync(host(path)),
		/** Another machine: nothing under /mnt. */
		clear: () => rmSync(host("/mnt"), { recursive: true, force: true }),
		append: (path: string) => {
			const file = openSync(host(path), "a")
			return {
				write: (text: string) => void writeSync(file, text),
				close: () => closeSync(file),
			}
		},
	}
}

/** A session with one writable memory store, and a machine whose mounts are in a folder here. */
const sessionWithMemory = async (sessionId: string) => {
	const store = new Map([
		["/a.md", "a"],
		["/b.md", "b"],
	])
	const disk = mkdtempSync(join(tmpdir(), "checkfu-session-memory-"))
	const host = (path: string) => join(disk, path)
	const folder = makeFolder(host)
	/** How many of the next changes the store is too busy to take. */
	const busy = { changes: 0 }
	const mounts: Array<{ name: string; id?: string; access: string }> = [
		{ name: "notes", id: "memstore_notes", access: "read_write" },
	]
	const machine = {
		/** Whether the machine fails the next write of mounted files. */
		failsWrite: false,
		/** Bytes of mounted files sent to it. */
		bytesSent: 0,
		/** How many of the next looks at the memory folder fail. */
		failsScans: 0,
		/** Whether the next look at the memory folder never answers. */
		hangs: false,
		up: true,
		opened: 0,
		/** Another number is another machine: calls to the one before it fail. */
		incarnation: 1,
		/** What each command does, by its text. */
		commands: new Map<string, () => Promise<void>>(),
	}
	const exec = async (argv: ReadonlyArray<string>, stdin: string | Uint8Array = "") => {
		const script = argv[2] ?? ""
		if (argv[0] === "/usr/bin/python3" && argv.includes("scan")) {
			if (machine.hangs) {
				machine.hangs = false
				return Promise.withResolvers<never>().promise
			}
			if (machine.failsScans > 0) {
				machine.failsScans -= 1
				return { exitCode: 1, stdout: "", stderr: "Permission denied" }
			}
		}
		if (script.startsWith("while ")) {
			if (machine.failsWrite) {
				machine.failsWrite = false
				return { exitCode: 1, stdout: "", stderr: "the disk went away" }
			}
			machine.bytesSent += stdin.length
		}
		if (
			argv[0] === "/usr/bin/python3" ||
			script.startsWith("while ") ||
			(argv[0] === "mkdir" && argv.at(-1)?.startsWith("/mnt/") === true)
		) {
			const [file = "", ...args] = argv.map((arg) => (arg.startsWith("/mnt") ? host(arg) : arg))
			const ran = spawnSync(file, args, { encoding: "utf8", input: stdin })
			return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }
		}
		for (const [text, run] of machine.commands) {
			if (argv.includes(text)) {
				await run()
				if (argv.at(-1) === "0") {
					return { exitCode: 0, stdout: "started\n", stderr: "" }
				}
			}
		}
		const packed = argv[2]?.includes("tar -c") === true
		return { exitCode: 0, stdout: packed ? "1\n" : "", stderr: "0" }
	}
	const sandboxes: (typeof Sandboxes)["Service"] = {
		open: () =>
			Effect.sync((): Sandbox => {
				const { incarnation } = machine
				machine.opened += 1
				return {
					incarnation: String(incarnation),
					exec: (command, options) =>
						incarnation === machine.incarnation
							? Effect.promise(() =>
									exec(typeof command === "string" ? [command] : command, options?.stdin),
								)
							: Effect.fail(new SandboxError({ message: "The machine was replaced." })),
					readFile: () => Effect.succeed(new Uint8Array([1])),
					readTextFile: () => Effect.succeed(""),
					writeFile: () => Effect.void,
				}
			}),
		remove: () =>
			Effect.sync(() => {
				machine.up = false
				folder.clear()
			}),
		gone: (_, incarnation) => Effect.sync(() => incarnation !== String(machine.incarnation)),
	}
	const write = (
		path: string,
		content: string,
		admitted: boolean,
		storeId: string | undefined,
	): MemoryOutcome => {
		if (storeId !== undefined && !mounts.some(({ id }) => id === undefined || id === storeId)) {
			return { ok: false, code: "EROFS", message: "The session no longer has that store." }
		}
		if (mounts.some(({ access }) => access === "read_only")) {
			return { ok: false, code: "EROFS", message: "The memory store notes is read-only." }
		}
		if (busy.changes > 0) {
			busy.changes -= 1
			return { ok: false, code: "EIO", message: "The memory store is busy. Try again." }
		}
		if (!admitted) {
			return refused
		}
		store.set(path, content)
		return { ok: true, content_sha256: sha256(content), receipt: null }
	}
	const harness = makeWorkspaceHarness(sessionId, {
		sandboxes,
		api: {
			artifactMounts: async () => [],
			newWorkPaused: async () => false,
			reportMachineTime: async () => undefined,
			memoryMounts: async () => [...mounts],
			memoryList: async () =>
				[...store].map(([path, text]) => ({ path, size: text.length, updated_at: 0 })),
			memoryRead: async (_: string, __: string, path: string) => {
				const content = store.get(path)
				return content === undefined
					? null
					: { content, content_sha256: sha256(content), updated_at: 0 }
			},
			memoryWrite: async (
				_: string,
				__: string,
				path: string,
				content: string,
				___: boolean,
				storeId?: string,
			) => write(path, content, !store.has(path), storeId),
			memoryReplace: async (
				_: string,
				__: string,
				path: string,
				content: string,
				expected: string,
				storeId?: string,
			) => write(path, content, sha256(store.get(path) ?? "") === expected, storeId),
			memoryRemove: async (_: string, __: string, path: string) => {
				store.delete(path)
				return { ok: true, content_sha256: "", receipt: null }
			},
		},
	})
	harness.kv.set("machine", { phase: "awake", incarnation: "1", notice: false })
	harness.kv.set("environment-config", {
		turn: 1,
		config: { type: "cloud", networking: { type: "unrestricted" } },
		environment_id: "env_1",
	})
	let workspace = await harness.boot()
	return {
		store,
		busy,
		folder,
		mounts,
		machine,
		bash: (command: string, taskId = 1) =>
			Effect.runPromise(
				workspace.runTool(
					{ id: `call_${taskId}`, name: "bash", arguments: { command } },
					TURN,
					taskId,
				),
			),
		/** Starts a background process, as the agent's tool or as the API does. */
		start: async (by: string, command: string, taskId = 1): Promise<string> =>
			JSON.stringify(
				by === "the agent"
					? await Effect.runPromise(
							workspace.runTool(
								{ id: `call_${taskId}`, name: "process_start", arguments: { command } },
								TURN,
								taskId,
							),
						)
					: await Effect.runPromise(
							workspace.process(TURN, { type: "start", command, maxSeconds: 0 }),
						),
			),
		restart: async () => {
			workspace = await harness.boot()
		},
		/** Moves the clock to the next planned look at the machine, and runs it. */
		nextCheck: async () => {
			await setTimeout(2)
			vi.setSystemTime(Math.max(Date.now(), harness.nextAlarmAt() ?? 0))
			await harness.runAlarms()
			await setTimeout(2)
		},
		interrupt: () => Effect.runPromise(workspace.interrupt(TURN)),
		endTurn: () => Effect.runPromise(workspace.checkpoint(TURN)),
		[Symbol.dispose]: () => {
			harness[Symbol.dispose]()
			rmSync(disk, { recursive: true, force: true })
		},
	}
}

afterEach(() => {
	vi.useRealTimers()
})

describe("the memory folders of a session's machine", { timeout: 30_000 }, () => {
	it("keep the store's memories when writing the folders stops half way", async () => {
		using session = await sessionWithMemory("sess_memory_cut")
		expect(await session.bash("true")).toMatchObject({ isError: false })
		session.store.set("/c.md", "c")
		session.machine.failsWrite = true
		expect(await session.bash("true")).toMatchObject({ isError: true })
		expect(session.folder.keys()).toEqual([`${FOLDER}a.md`, `${FOLDER}b.md`])
		await session.endTurn()
		expect([...session.store.keys()]).toEqual(["/a.md", "/b.md", "/c.md"])
	})

	it("stay in place for a command while another one starts and ends beside it", async () => {
		using session = await sessionWithMemory("sess_memory_beside")
		session.machine.commands.set("long", async () => {
			session.folder.set(`${FOLDER}new.md`, "new")
			session.folder.delete(`${FOLDER}b.md`)
			await session.bash("short", 2)
			expect(session.folder.keys()).toEqual([`${FOLDER}a.md`, `${FOLDER}new.md`])
			session.folder.set(`${FOLDER}new.md`, "newer")
		})
		await session.bash("long")
		expect(Object.fromEntries(session.store)).toEqual({ "/a.md": "a", "/new.md": "newer" })
	})

	it("save what a process wrote after the last command before the next one gets fresh folders", async () => {
		using session = await sessionWithMemory("sess_memory_process")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.store.set("/a.md", "theirs")
		session.folder.set(`${FOLDER}b.md`, "written later")
		const next = await session.bash("true")
		expect(Object.fromEntries(session.store)).toEqual({
			"/a.md": "theirs",
			"/b.md": "written later",
		})
		expect(JSON.stringify(next.content)).toContain("notes/a.md")
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain("notes/a.md")
	})

	it.each([
		{ what: "another store of the same name", name: "notes" },
		{ what: "a store of another name", name: "diary" },
	])("keep unsaved text aside, out of $what that takes the store's place", async ({ name }) => {
		using session = await sessionWithMemory("sess_memory_other_store")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.folder.set(`${FOLDER}new.md`, "new")
		session.mounts.splice(0, 1, { name, id: "memstore_other", access: "read_write" })
		session.store.clear()
		session.store.set("/a.md", "a")

		const said = JSON.stringify((await session.bash("true")).content)
		expect(Object.fromEntries(session.store)).toEqual({ "/a.md": "a" })
		expect(said).toContain("notes/new.md")
		expect(said).toContain("/mnt/unsaved-memory/notes")
		expect(session.folder.get("/mnt/unsaved-memory/notes/a.md")).toBe("mine")
		expect(session.folder.get("/mnt/unsaved-memory/notes/new.md")).toBe("new")
		expect(session.folder.get(`/mnt/memory/${name}/a.md`)).toBe("a")
		expect(session.folder.get(`/mnt/memory/${name}/new.md`)).toBeUndefined()

		session.folder.set(`/mnt/memory/${name}/b.md`, "later")
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain("unsaved-memory")
		expect(Object.fromEntries(session.store)).toEqual({ "/a.md": "a", "/b.md": "later" })
	})

	it("keep unsaved text aside when the store becomes read-only", async () => {
		using session = await sessionWithMemory("sess_memory_read_only")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.folder.set(`${FOLDER}new.md`, "new")
		session.mounts.splice(0, 1, { name: "notes", id: "memstore_notes", access: "read_only" })

		const said = JSON.stringify((await session.bash("true")).content)
		expect(said).toContain("/mnt/unsaved-memory/notes")
		expect(session.folder.get("/mnt/unsaved-memory/notes/a.md")).toBe("mine")
		expect(session.folder.get("/mnt/unsaved-memory/notes/new.md")).toBe("new")
		expect(session.folder.entries()).toEqual([
			[`${FOLDER}a.md`, "a"],
			[`${FOLDER}b.md`, "b"],
		])
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain("unsaved-memory")
	})

	it("keep unsaved text aside when the API no longer says which store it is", async () => {
		using session = await sessionWithMemory("sess_memory_store_unnamed")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.store.set("/a.md", "theirs")
		session.mounts.splice(0, 1, { name: "notes", access: "read_write" })
		const said = JSON.stringify((await session.bash("true")).content)
		expect(said).toContain("cannot go to the memory store attached now")
		expect(session.folder.get("/mnt/unsaved-memory/notes/a.md")).toBe("mine")
		expect(session.folder.get(`${FOLDER}a.md`)).toBe("theirs")
		expect(session.store.get("/a.md")).toBe("theirs")
	})

	it("keep unsaved text aside when writing the other store's folder stops half way", async () => {
		using session = await sessionWithMemory("sess_memory_other_store_cut")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.mounts.splice(0, 1, { name: "notes", id: "memstore_other", access: "read_write" })
		session.store.clear()
		session.store.set("/c.md", "c")
		session.machine.failsWrite = true
		expect(await session.bash("true")).toMatchObject({ isError: true })
		const said = JSON.stringify((await session.bash("true")).content)
		expect(said).toContain("/mnt/unsaved-memory/notes")
		expect(session.folder.get("/mnt/unsaved-memory/notes/a.md")).toBe("mine")
		expect(Object.fromEntries(session.store)).toEqual({ "/c.md": "c" })
		expect(session.folder.keys()).toEqual([`${FOLDER}c.md`])
	})

	it("leave nothing aside when all was saved before another store takes the place", async () => {
		using session = await sessionWithMemory("sess_memory_other_store_saved")
		session.machine.commands.set("write", async () => {
			session.folder.set(`${FOLDER}a.md`, "mine")
		})
		await session.bash("write")
		expect(session.store.get("/a.md")).toBe("mine")
		session.mounts.splice(0, 1, { name: "notes", id: "memstore_other", access: "read_write" })
		session.store.clear()
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain("unsaved-memory")
		expect(session.folder.keys()).toEqual([])
		expect(session.store.size).toBe(0)
	})

	it("keep every memory a command removed when its new file was not saved, and say so once", async () => {
		using session = await sessionWithMemory("sess_memory_move_refused")
		const move = (to: string) => async () => {
			session.folder.delete(`${FOLDER}a.md`)
			session.folder.set(`${FOLDER}${to}`, "a")
		}
		session.machine.commands.set("refused", async () => {
			session.store.set("/c.md", "theirs")
			await move("c.md")()
		})
		const said = JSON.stringify((await session.bash("refused")).content)
		expect(said).toContain("notes/c.md")
		expect(said).toContain("'notes/a.md'")
		expect(Object.fromEntries(session.store)).toEqual({
			"/a.md": "a",
			"/b.md": "b",
			"/c.md": "theirs",
		})
		session.machine.commands.set("repaired", move("d.md"))
		expect(JSON.stringify((await session.bash("repaired")).content)).not.toContain("notes/")
		expect(Object.fromEntries(session.store)).toEqual({
			"/b.md": "b",
			"/c.md": "theirs",
			"/d.md": "a",
		})
	})

	it.each(["the agent", "the API"])(
		"are there for a process that %s starts, and are brought up to date for the next one",
		async (by) => {
			using session = await sessionWithMemory(`sess_memory_start_${by === "the API"}`)
			const seen: Array<Record<string, string>> = []
			const looks = async () => void seen.push(Object.fromEntries(session.folder.entries()))
			for (const name of ["first", "second", "third"]) {
				session.machine.commands.set(name, looks)
			}
			const mounted = { [`${FOLDER}a.md`]: "a", [`${FOLDER}b.md`]: "b" }
			await session.start(by, "first")
			expect(seen).toEqual([mounted])

			// The first process writes on while the store changes and the second one starts.
			session.folder.set(`${FOLDER}a.md`, "written by the first")
			session.store.set("/b.md", "theirs")
			await session.start(by, "second", 2)
			expect(seen[1]).toEqual({
				[`${FOLDER}a.md`]: "written by the first",
				[`${FOLDER}b.md`]: "theirs",
			})
			await session.endTurn()
			expect(Object.fromEntries(session.store)).toEqual({
				"/a.md": "written by the first",
				"/b.md": "theirs",
			})

			session.machine.incarnation = 2
			session.folder.clear()
			expect(await session.start(by, "third", 3)).toContain("was not run")
			await session.start(by, "third", 4)
			expect(seen[2]).toEqual({
				[`${FOLDER}a.md`]: "written by the first",
				[`${FOLDER}b.md`]: "theirs",
			})
			expect(JSON.stringify((await session.bash("true", 5)).content)).toContain("went with it")
		},
	)

	it("save what a process writes to a file it holds open across commands, which send no file again", async () => {
		using session = await sessionWithMemory("sess_memory_open")
		await session.start("the agent", "job")
		const log = session.folder.append(`${FOLDER}a.md`)
		const { bytesSent } = session.machine
		for (const [index, line] of [" 1", " 2", " 3"].entries()) {
			log.write(line)
			await session.bash("true", index + 2)
		}
		expect(session.store.get("/a.md")).toBe("a 1 2 3")
		expect(session.machine.bytesSent).toBe(bytesSent)

		session.store.set("/a.md", "theirs")
		const said = JSON.stringify((await session.bash("true", 5)).content)
		log.close()
		expect(said).toContain("notes/a.md")
		expect(said).toContain("still writes to the old one")
		expect(session.folder.get(`${FOLDER}a.md`)).toBe("theirs")
		expect(JSON.stringify((await session.bash("true", 6)).content)).not.toContain("notes/a.md")
	})

	it("name at most ten files that gave way to the store's newer text", async () => {
		using session = await sessionWithMemory("sess_memory_many")
		const many = Array.from({ length: 40 }, (_, index) => `/many/${index}.md`)
		many.forEach((path) => session.store.set(path, "old"))
		await session.start("the agent", "job")
		many.forEach((path) => session.store.set(path, "new"))
		const said = JSON.stringify((await session.bash("true", 2)).content)
		expect(said.match(/notes\/many\//gu)).toHaveLength(10)
		expect(said).toContain("and 30 more")
	})

	it.each([false, true])(
		"do not bring back a memory deleted in the store after placing stopped half way (restarts %s)",
		async (restarts) => {
			using session = await sessionWithMemory(`sess_memory_deleted_${restarts}`)
			session.machine.commands.set("make", async () => {
				session.folder.set(`${FOLDER}made.md`, "made here")
			})
			await session.bash("make")
			expect(session.store.get("/made.md")).toBe("made here")
			session.store.set("/b.md", "newer")
			session.machine.failsWrite = true
			expect(await session.bash("true")).toMatchObject({ isError: true })
			session.store.delete("/made.md")
			if (restarts) {
				await session.restart()
			}
			await session.bash("true")
			await session.endTurn()
			expect(Object.fromEntries(session.store)).toEqual({ "/a.md": "a", "/b.md": "newer" })
			expect(session.folder.keys()).toEqual([`${FOLDER}a.md`, `${FOLDER}b.md`])
		},
	)

	it("are there for a command while another one waits for a machine that is gone", async () => {
		using session = await sessionWithMemory("sess_memory_beside_gone")
		let seen: ReadonlyArray<string> = []
		session.machine.commands.set("short", async () => {
			seen = session.folder.keys()
		})
		session.machine.commands.set("long", async () => {
			session.machine.incarnation = 2
			session.folder.clear()
			await session.bash("short", 2)
			await session.bash("short", 3)
		})
		await session.bash("long")
		expect(seen).toEqual([`${FOLDER}a.md`, `${FOLDER}b.md`])
	})

	it("leave out a memory that lies too many folders deep, and a command still removes another", async () => {
		using session = await sessionWithMemory("sess_memory_deep")
		const deep = `/${"d/".repeat(65)}x.md`
		session.store.set(deep, "deep")
		session.machine.commands.set("remove", async () => session.folder.delete(`${FOLDER}b.md`))
		expect(JSON.stringify((await session.bash("remove")).content)).toContain("64 folders deep")
		expect([...session.store.keys()]).toEqual(["/a.md", deep])
	})

	it("keep a process from starting when they cannot be placed, and the API is told why", async () => {
		using session = await sessionWithMemory("sess_memory_start_fails")
		let ran = false
		session.machine.commands.set("job", async () => {
			ran = true
		})
		session.machine.failsWrite = true
		const said = await session.start("the API", "job")
		expect(said).toContain('"unavailable"')
		expect(said).toContain("the disk went away")
		expect(ran).toBe(false)
	})

	it("name a change that the end of a turn could not save in the next command's result", async () => {
		using session = await sessionWithMemory("sess_memory_turn_end")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "mine")
		session.store.set("/a.md", "theirs")
		await session.endTurn()
		expect(session.store.get("/a.md")).toBe("theirs")
		expect(JSON.stringify((await session.bash("true")).content)).toContain("notes/a.md")
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain("notes/a.md")
	})

	it("say once which memory is left out of them for a name no file system holds", async () => {
		using session = await sessionWithMemory("sess_memory_left_out")
		const file = `${"議".repeat(90)}.md`
		const store = "録".repeat(90)
		session.store.set(`/${file}`, "kept")
		session.mounts.push({ name: store, id: "memstore_other", access: "read_only" })
		const first = await session.bash("true")
		expect(first).toMatchObject({ isError: false })
		const said = JSON.stringify(first.content)
		expect(said).toContain(`${FOLDER}${file}`)
		expect(said).toContain(`/mnt/memory/${store}"`)
		expect(said).not.toContain(`/mnt/memory/${store}/`)
		expect(said).not.toContain("a.md")
		expect(JSON.stringify((await session.bash("true")).content)).not.toContain(FOLDER)
		await session.endTurn()
		expect(session.store.get(`/${file}`)).toBe("kept")
	})

	it("keep the memories of a store that is no longer mounted", async () => {
		using session = await sessionWithMemory("sess_memory_unmounted")
		await session.bash("true")
		session.mounts.length = 0
		// A session's object lists its mounts again after ten seconds, and a new one at once.
		await session.restart()
		await session.bash("true")
		expect(session.folder.keys()).toEqual([])
		await session.endTurn()
		expect([...session.store.keys()]).toEqual(["/a.md", "/b.md"])
	})

	it("lose just the memory whose file was removed, also after the session's object restarted", async () => {
		using session = await sessionWithMemory("sess_memory_restart")
		await session.bash("true")
		await session.restart()
		session.folder.delete(`${FOLDER}b.md`)
		await session.endTurn()
		expect(Object.fromEntries(session.store)).toEqual({ "/a.md": "a" })
	})

	it.each([
		["the folder cannot be read", { failsScans: 1, changes: 0 }],
		["the store is busy", { failsScans: 0, changes: 1 }],
	])("keep a change for the next try when %s", async (_, { failsScans, changes }) => {
		using session = await sessionWithMemory(`sess_memory_kept_${failsScans}`)
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "written later")
		session.machine.failsScans = failsScans
		session.busy.changes = changes
		const next = await session.bash("true")
		expect(next).toMatchObject({ isError: false })
		expect(JSON.stringify(next.content)).toContain("left as they are for this command")
		expect(session.store.get("/a.md")).toBe("written later")
	})

	it("are written to a machine that replaced the one before, and take nothing from it", async () => {
		using session = await sessionWithMemory("sess_memory_replaced")
		await session.bash("true")
		session.machine.incarnation = 2
		session.folder.clear()
		const next = await session.bash("true")
		expect(JSON.stringify(next.content)).not.toContain("left as they are for this command")
		expect(session.folder.keys()).toEqual([`${FOLDER}a.md`, `${FOLDER}b.md`])
		session.machine.commands.set("replaced", async () => {
			session.machine.incarnation = 3
			session.folder.clear()
			session.folder.set(`${FOLDER}new.md`, "new")
		})
		await session.bash("replaced")
		await session.endTurn()
		expect([...session.store.keys()]).toEqual(["/a.md", "/b.md"])
	})

	it.each([
		["the session's object restarted", true],
		["the session's object still held the old one", false],
	])("say once that changes went with a machine that was replaced when %s", async (_, restarts) => {
		using session = await sessionWithMemory(`sess_memory_replaced_told_${restarts}`)
		await session.bash("true")
		session.machine.incarnation = 2
		session.folder.clear()
		if (restarts) {
			await session.restart()
		}
		const said: Array<string> = []
		for (let command = 0; command < 3; command += 1) {
			said.push(JSON.stringify((await session.bash("true")).content))
		}
		expect(said.filter((text) => text.includes("went with it"))).toHaveLength(1)
		expect(said.join("\n")).not.toContain("could not be read")
	})

	it("start no machine to be saved from one that is gone, and the next command says so", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		using session = await sessionWithMemory("sess_memory_gone")
		await session.bash("true")
		session.machine.incarnation = 2
		session.folder.clear()
		await session.restart()
		const { opened } = session.machine
		await session.nextCheck()
		await session.nextCheck()
		expect(session.machine.opened).toBe(opened)
		const said: Array<string> = []
		for (let command = 0; command < 3; command += 1) {
			said.push(JSON.stringify((await session.bash("true")).content))
		}
		expect(said[0]).toContain("The session's machine was replaced.")
		expect(said.filter((text) => text.includes("went with it"))).toHaveLength(1)
		expect([...session.store.keys()]).toEqual(["/a.md", "/b.md"])
	})

	it("are refreshed by the second command when they can never be read", async () => {
		using session = await sessionWithMemory("sess_memory_unreadable")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "unreadable")
		session.machine.failsScans = 3
		await session.bash("true")
		expect(session.folder.get(`${FOLDER}a.md`)).toBe("unreadable")
		await session.bash("true")
		expect(session.folder.get(`${FOLDER}a.md`)).toBe("a")
		expect(session.store.get("/a.md")).toBe("a")
	})

	it.each([
		{ failsScans: 1, changes: 0, restarts: false, saved: "written later" },
		{ failsScans: 0, changes: 1, restarts: false, saved: "written later" },
		{ failsScans: 3, changes: 0, restarts: false, saved: "a" },
		{ failsScans: 3, changes: 0, restarts: true, saved: "a" },
	])(
		"keep the machine up for up to two retries of a save that fails before sleep ($failsScans, $changes, restarts $restarts)",
		async ({ failsScans, changes, restarts, saved }) => {
			vi.useFakeTimers({ toFake: ["Date"] })
			using session = await sessionWithMemory(
				`sess_memory_sleep_${failsScans}_${changes}_${restarts}`,
			)
			await session.bash("true")
			session.folder.set(`${FOLDER}a.md`, "written later")
			session.machine.failsScans = failsScans
			session.busy.changes = changes
			await session.nextCheck()
			expect(session.machine.up).toBe(true)
			for (let check = 1; check < 4 && session.machine.up; check += 1) {
				if (restarts) {
					await session.restart()
				}
				await session.nextCheck()
			}
			expect(session.machine.up).toBe(false)
			expect(session.store.get("/a.md")).toBe(saved)
		},
	)

	it.each([
		{ why: "the store refused", failsScans: 0, named: "notes/a.md" },
		{ why: "could not be read", failsScans: 3, named: "could not be read" },
	])(
		"name a change that $why before the machine slept in the next command's result",
		async ({ failsScans, named }) => {
			vi.useFakeTimers({ toFake: ["Date"] })
			using session = await sessionWithMemory(`sess_memory_lost_${failsScans}`)
			await session.bash("true")
			session.folder.set(`${FOLDER}a.md`, "mine")
			session.store.set("/a.md", "theirs")
			session.machine.failsScans = failsScans
			for (let check = 0; check < 4 && session.machine.up; check += 1) {
				await session.nextCheck()
			}
			expect(session.machine.up).toBe(false)
			await session.restart()
			session.machine.commands.set("breaks", () => Promise.reject(new Error("no answer")))
			expect(await session.bash("breaks")).toMatchObject({ isError: true })
			expect(JSON.stringify((await session.bash("true")).content)).toContain(named)
			expect(JSON.stringify((await session.bash("true")).content)).not.toContain(named)
		},
	)

	it("are saved after an interrupted turn whose own save ran out of time", async () => {
		vi.useFakeTimers({ toFake: ["Date"] })
		using session = await sessionWithMemory("sess_memory_interrupted")
		await session.bash("true")
		session.folder.set(`${FOLDER}a.md`, "written later")
		session.machine.hangs = true
		await session.interrupt()
		await session.endTurn()
		expect(session.store.get("/a.md")).toBe("a")
		await session.nextCheck()
		expect(session.store.get("/a.md")).toBe("written later")
	})
})
