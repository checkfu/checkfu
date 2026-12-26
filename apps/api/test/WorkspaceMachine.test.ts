import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { makeRepoWorkspaceDisk } from "../src/Workspace/RepoWorkspaceDisk.ts"
import * as Effect from "effect/Effect"
import { describe, expect, it, vi } from "vitest"
import type { ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { machineTime, noteMachineTime, withCallSignal } from "../src/Workspace/CallSignal.ts"
import { SETUP_DRIVER, SETUP_STATE } from "../src/Workspace/MachineSetup.ts"
import type { MachineSetupPlan } from "../src/Workspace/MachineSetup.ts"
import type { Archive, WorkspaceCheckpointStore } from "../src/Workspace/RepoWorkspaceDisk.ts"
import { CLONE, cloneRepository } from "../src/Workspace/Repositories.ts"
import { makeSandboxMount } from "../src/Workspace/SandboxMount.ts"
import { makeWorkspaceAgentClient } from "../src/Workspace/WorkspaceAgentBridge.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"
import type { StoredFiles, WorkspaceMachineEvent } from "../src/Workspace/WorkspaceMachine.ts"
import type { WorkspaceToolResult } from "../src/Workspace/WorkspaceTools.ts"
import type { RepositoryMount } from "../src/Workspace/WorkspaceShapes.ts"

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)
const bytesOf = (value: string | Uint8Array): Uint8Array =>
	typeof value === "string" ? new TextEncoder().encode(value) : value
const joined = (parts: ReadonlyArray<Uint8Array>): string => parts.map(text).join("")

const SEEDED = "as stored before the first command"

interface Disk {
	readonly incarnation: string
	content: string
	readonly staged: Map<string, Uint8Array>
}

const makePlatform = () => {
	const state = {
		disk: undefined as Disk | undefined,
		opened: [] as Array<string>,
		removed: 0,
		commands: [] as Array<ReadonlyArray<string>>,
		envs: [] as Array<Readonly<Record<string, string>> | undefined>,
		users: [] as Array<string | undefined>,
		stopped: [] as Array<string>,
		stopUsers: [] as Array<string | undefined>,
		onStop: (): void => {},
		onWrite: (): void => {},
		answer: (): Promise<ExecResult> => Promise.resolve({ exitCode: 0, stdout: "", stderr: "0" }),
		failOpen: false,
		gone: (): Promise<boolean> => Promise.resolve(false),
		openAttempts: 0,
		openDelayMs: 0,
		failRemove: false,
		failUnpack: false,
		failWrite: false,
		opening: Promise.resolve(),
		writing: Promise.resolve(),
		packing: Promise.resolve(),
	}
	const done = (stdout = "", exitCode = 0): ExecResult => ({ exitCode, stdout, stderr: "" })
	const stagedUnder = (disk: Disk, directory: string): ReadonlyArray<Uint8Array> =>
		[...disk.staged.entries()]
			.filter(([path]) => path.startsWith(`${directory}/`))
			.toSorted(([a], [b]) => a.localeCompare(b))
			.map(([, bytes]) => bytes)
	const sandboxOn = (disk: Disk): Sandbox => {
		const alive = <A>(work: () => A | Promise<A>): Effect.Effect<A> =>
			Effect.suspend(() =>
				state.disk === disk
					? Effect.promise(async () => work())
					: Effect.die(new Error("The machine is not running.")),
			)
		return {
			incarnation: disk.incarnation,
			exec: (command, options) =>
				alive(() => {
					if (typeof command === "string") {
						return done()
					}
					if (command[0] === "rm") {
						for (const path of disk.staged.keys()) {
							if (path === command.at(-1) || path.startsWith(`${command.at(-1)}/`)) {
								disk.staged.delete(path)
							}
						}
						return done()
					}
					const [, , script = "", , ...args] = command
					if (script.includes("tar -x")) {
						if (state.failUnpack) {
							return done("", 1)
						}
						expect(script).toContain("tar -x -C /")
						const [staging = "", format] = args
						const unpacked = joined(stagedUnder(disk, staging))
						disk.content = format === "zstd" ? unpacked : SEEDED
						return done()
					}
					if (script.includes("tar -c")) {
						expect(script).toContain("tar -c -C /")
						return state.packing.then(() => {
							disk.staged.set(`${args[1]}/000000`, bytesOf(disk.content))
							return done("1\n")
						})
					}
					if (script.includes(': >"$call.stop"')) {
						state.stopped.push(args[0] ?? "")
						state.stopUsers.push(options?.user)
						state.onStop()
						return done()
					}
					state.commands.push(command)
					state.envs.push(options?.env)
					state.users.push(options?.user)
					return state.answer()
				}),
			readFile: (path) => alive(() => disk.staged.get(path) ?? new Uint8Array()),
			readTextFile: (path) => alive(() => text(disk.staged.get(path) ?? new Uint8Array())),
			writeFile: (path, content) =>
				alive(async () => {
					state.onWrite()
					await state.writing
					if (state.failWrite) {
						throw new Error("staging write failed")
					}
					disk.staged.set(path, bytesOf(content))
				}),
		}
	}
	return {
		state,
		kill: () => {
			state.disk = undefined
		},
		sandboxes: {
			gone: () => Effect.promise(() => state.gone()),
			open: (key: string) =>
				Effect.andThen(
					Effect.andThen(
						Effect.promise(() => state.opening),
						Effect.suspend(() => {
							state.openAttempts += 1
							return Effect.sleep(state.openDelayMs)
						}),
					),
					Effect.suspend(() => {
						if (state.failOpen) {
							return Effect.die(new Error("no machine to be had"))
						}
						if (state.disk === undefined) {
							state.opened.push(key)
							state.disk = {
								incarnation: String(state.opened.length),
								content: "",
								staged: new Map(),
							}
						}
						return Effect.succeed(sandboxOn(state.disk))
					}),
				),
			remove: () =>
				Effect.suspend(() => {
					if (state.failRemove) {
						return Effect.die(new Error("the machine could not be removed"))
					}
					state.removed += 1
					state.disk = undefined
					return Effect.void
				}),
		},
	}
}

const makeStored = () => {
	const tree = new Map<string, ReadonlyArray<string>>([
		["/workspace", ["seed.txt", "api", "docs"]],
		["/workspace/api", ["README.md"]],
		["/workspace/docs", ["README.md"]],
		["/mnt/session/outputs", []],
	])
	const stored: StoredFiles = {
		readdir: (path) => {
			const names = tree.get(path)
			return names === undefined
				? Promise.reject(new Error(`no such path: ${path}`))
				: Promise.resolve(
						names.map((name) => ({
							name,
							isDirectory: tree.has(`${path}/${name}`),
							isSymbolicLink: false,
						})),
					)
		},
		lstat: () =>
			Promise.resolve({ mode: 0o755, size: 0, mtime: 0, isDirectory: true, isSymbolicLink: false }),
		readlink: () => Promise.resolve(""),
		readFile: () =>
			Promise.resolve(
				new ReadableStream({
					start: (controller) => {
						controller.close()
					},
				}),
			),
	}
	return { tree, stored }
}

const pause = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

const deferred = () => {
	let release: () => void = () => undefined
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	return { held, release }
}

const makeMachine = (
	source?: StoredFiles,
	extra: Partial<Parameters<typeof makeWorkspaceMachine>[0]> = {},
) => {
	const platform = makePlatform()
	const kept = new Map<string, unknown>()
	const { tree, stored } = makeStored()
	interface Kept {
		readonly bytes: ReadonlyArray<Uint8Array>
		readonly compressed: boolean
	}
	const saved = {
		archive: undefined as Kept | undefined,
		fail: false,
		hold: Promise.resolve(),
		started: 0,
		version: 0,
	}
	const collect = async (archive: Archive): Promise<Kept> => {
		const bytes: Array<Uint8Array> = []
		for await (const chunk of archive.chunks) {
			bytes.push(chunk)
		}
		return { bytes, compressed: archive.compressed }
	}
	const disk: WorkspaceCheckpointStore = {
		headCommitId: () => (saved.archive === undefined ? null : String(saved.version)),
		read: () =>
			saved.archive === undefined
				? undefined
				: {
						chunks: (async function* () {
							yield* saved.archive?.bytes ?? []
						})(),
						compressed: saved.archive.compressed,
					},
		replace: async (archive) => {
			saved.started += 1
			const next = await collect(archive)
			await saved.hold
			if (saved.fail) {
				throw new Error("no room to save")
			}
			saved.archive = next
			saved.version++
		},
	}
	let touches = 0
	let settled = 0
	const options = {
		sandboxes: platform.sandboxes,
		key: "sess_1",
		store: {
			get: <A>(key: string) => kept.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				kept.set(key, value)
			},
			delete: (key: string) => {
				kept.delete(key)
			},
		},
		disk,
		directory: "/workspace",
		extraDirectories: ["/mnt/session/outputs"],
		stored: source ?? stored,
		settled: () => {
			settled += 1
			return Promise.resolve()
		},
		touched: () => {
			touches += 1
		},
		...extra,
	}
	const content = (machine: ReturnType<typeof makeWorkspaceMachine>) =>
		machine.inMachine((sandbox) =>
			Effect.map(sandbox.readFile("/probe"), () => platform.state.disk?.content),
		)
	return {
		...platform,
		kept,
		tree,
		saved,
		touches: () => touches,
		settled: () => settled,
		content,
		savedContent: () => saved.archive?.bytes.map(text).join(""),
		lifecycle: () => kept.get("machine"),
		machine: makeWorkspaceMachine(options),
		again: () => makeWorkspaceMachine(options),
	}
}

describe("machine setup", () => {
	const SETUP = { packages: { npm: ["@scope/cli@1.2.3"] }, script: "cd /workspace/repo" }
	const REPOSITORY: RepositoryMount = {
		id: "repo_1",
		url: "https://github.com/acme/repo",
		mount_path: "/workspace/repo",
		checkout: null,
		access: "read_write",
	}
	const isSetup = (command: ReadonlyArray<string>) => command.includes(SETUP_DRIVER)
	const isClone = (command: ReadonlyArray<string>) => command.includes(CLONE)
	const textOf = (result: WorkspaceToolResult) =>
		result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n")
	const run = (
		machine: ReturnType<typeof makeWorkspaceMachine>,
		argv: ReadonlyArray<string>,
		signal?: AbortSignal,
	) => machine.command(argv, { cwd: "/workspace", seconds: 5 }, signal)
	const ok = { exitCode: 0, stdout: "", stderr: "0" }
	const withRepository = (state: ReturnType<typeof makeMachine>["state"]) => {
		let cloned = false
		state.answer = () => {
			const last = state.commands.at(-1) ?? []
			if (isClone(last)) {
				cloned = true
			}
			if (isSetup(last) && !cloned) {
				return Promise.resolve({
					exitCode: 1,
					stdout:
						"checkfu-setup-step script\nno such directory: /workspace/repo\n\ncheckfu-setup-failed script 1\n",
					stderr: "",
				})
			}
			return Promise.resolve(ok)
		}
	}

	it("runs setup after prepare has cloned the repositories, before the agent's first command", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		withRepository(state)
		const cloned = await cloneRepository(machine, REPOSITORY, undefined)
		expect(textOf(cloned)).not.toContain("setup")
		const first = await run(machine, ["gh", "--version"])
		expect(
			state.commands.map((command) =>
				isClone(command) ? "clone" : isSetup(command) ? "setup" : command.at(-1),
			),
		).toEqual(["clone", "setup", "--version"])
		expect(textOf(first)).toContain("setup finished")
		expect(textOf(await run(machine, ["true"]))).not.toContain("setup")
		expect(state.commands.filter(isSetup)).toHaveLength(1)
	})

	it("leaves the notice for the agent's command when an internal command runs first", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		const internal = await machine.command(
			["true"],
			{ cwd: "/", seconds: 5, internal: true },
			undefined,
		)
		expect(textOf(internal)).not.toContain("setup")
		expect(state.commands.filter(isSetup)).toHaveLength(0)
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(
			textOf(await machine.command(["true"], { cwd: "/", seconds: 5, internal: true }, undefined)),
		).not.toContain("setup")
	})

	it("gives setup and the agent's commands the machine credentials' placeholders, never a token", async () => {
		const placeholder = "checkfu-credential-vcrd_gh"
		const { machine, state } = makeMachine(undefined, {
			setup: () => SETUP,
			environment: () => ({ GH_TOKEN: placeholder }),
		})
		await run(machine, ["gh", "--version"])
		const setupEnv = state.envs[state.commands.findIndex(isSetup)]
		const commandEnv =
			state.envs[state.commands.findIndex((command) => command.at(-1) === "--version")]
		expect(setupEnv).toMatchObject({
			CHECKFU_SETUP_VAR_GH_TOKEN: placeholder,
			DEBIAN_FRONTEND: "noninteractive",
		})
		expect(commandEnv).toMatchObject({ GH_TOKEN: placeholder })
		expect(JSON.stringify(state.envs)).not.toContain("ghp_")
	})

	it("runs setup again on the machine that replaces a slept one, and not while putting it to sleep", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		await run(machine, ["true"])
		await machine.sleep()
		expect(state.commands.filter(isSetup)).toHaveLength(1)
		await run(machine, ["true"])
		expect(state.commands.filter(isSetup)).toHaveLength(2)
	})

	it("runs setup again on the same machine when an environment update changed it, and not for the same setup", async () => {
		let setup: MachineSetupPlan = SETUP
		const { machine, state } = makeMachine(undefined, { setup: () => setup })
		await run(machine, ["true"])
		setup = { ...SETUP }
		await run(machine, ["true"])
		expect(state.commands.filter(isSetup)).toHaveLength(1)
		setup = { ...SETUP, packages: { pip: ["six"] } }
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(state.commands.filter(isSetup)).toHaveLength(2)
		await run(machine, ["true"])
		expect(state.commands.filter(isSetup)).toHaveLength(2)
	})

	it("tells the agent when setup failed, and still runs the command", async () => {
		const { machine, state, again } = makeMachine(undefined, { setup: () => SETUP })
		const lastOutput = "x".repeat(1995) + "last"
		state.answer = () => {
			const last = state.commands.at(-1) ?? []
			return Promise.resolve(
				isSetup(last)
					? {
							exitCode: 1,
							stdout: `checkfu-setup-step npm\n🧪${lastOutput}\ncheckfu-setup-failed npm 1\n`,
							stderr: "",
						}
					: { ...ok, stdout: "command ran\n" },
			)
		}
		await machine.setUp(undefined)
		const result = await run(again(), ["gh", "--version"])
		const received = textOf(result)
		expect(received).toContain("setup failed at the npm packages")
		expect(received).toContain(`last output:]\n${lastOutput}\ncommand ran`)
		expect(received.isWellFormed()).toBe(true)
		expect(result.isError).toBe(false)
		expect(state.commands.at(-1)?.slice(-2)).toEqual(["gh", "--version"])
		expect(textOf(await run(again(), ["true"]))).toBe("command ran")
		expect(state.commands.filter(isSetup)).toHaveLength(1)
	})

	it("runs an interrupted setup again on the next command, and not again once one completed", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		const started = deferred()
		const installing = deferred()
		state.onStop = installing.release
		let installs = 0
		state.answer = async () => {
			const last = state.commands.at(-1) ?? []
			if (last[0] === "sh" && last.includes(SETUP_STATE)) {
				return { ...ok, stdout: "checkfu-setup-step npm\ninstalling package" }
			}
			if (!isSetup(last)) {
				return ok
			}
			installs += 1
			if (installs > 1) {
				return ok
			}
			started.release()
			await installing.held
			return { exitCode: 143, stdout: "", stderr: "0 0" }
		}
		const turn = new AbortController()
		const interrupted = run(machine, ["gh", "--version"], turn.signal)
		await started.held
		turn.abort()
		const stopped = textOf(await interrupted)
		expect(stopped).toContain("interrupted")
		expect(stopped).not.toContain("setup")
		const next = await run(machine, ["gh", "--version"])
		expect(installs).toBe(2)
		expect(textOf(next)).toContain("setup finished")
		expect(textOf(await run(machine, ["true"]))).not.toContain("setup")
		expect(installs).toBe(2)
	})

	it("runs setup for the next command, not for a file operation that wakes a sleeping machine", async () => {
		const { machine, state, content } = makeMachine(undefined, { setup: () => SETUP })
		await run(machine, ["true"])
		expect(await machine.sleep()).toBe(true)
		expect(await content(machine)).toBe(SEEDED)
		expect(state.commands.filter(isSetup)).toHaveLength(1)
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(state.commands.filter(isSetup)).toHaveLength(2)
	})

	it("cleans up canceled script staging and runs setup on the next command", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		await machine.inMachine(() => Effect.void, undefined, { internal: true })
		const staging = deferred()
		const release = deferred()
		state.onWrite = staging.release
		state.writing = release.held
		const turn = new AbortController()
		const interrupted = run(machine, ["true"], turn.signal)
		await staging.held
		turn.abort()
		release.release()
		expect(textOf(await interrupted)).toContain("interrupted")
		expect(state.commands.filter(isSetup)).toHaveLength(0)
		expect(
			[...(state.disk?.staged.keys() ?? [])].some((path) => path.includes("checkfu-setup-")),
		).toBe(false)
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(state.commands.filter(isSetup)).toHaveLength(1)
	})

	it("lets a canceled tool leave setup running for other requests in its turn", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		const started = deferred()
		const release = deferred()
		state.answer = async () => {
			if (isSetup(state.commands.at(-1) ?? [])) {
				started.release()
				await release.held
			}
			return ok
		}
		const turn = new AbortController()
		const tool = new AbortController()
		const interrupted = withCallSignal(
			tool.signal,
			() => run(machine, ["true"], tool.signal),
			turn.signal,
		)
		await started.held
		tool.abort()
		try {
			expect(textOf(await interrupted)).toContain("interrupted")
			expect(state.stopped).toEqual([])
		} finally {
			release.release()
		}
		await machine.settledSetup()
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(state.commands.filter(isSetup)).toHaveLength(1)
	})

	it("runs nothing for an environment without setup", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => null })
		expect(textOf(await run(machine, ["true"]))).not.toContain("setup")
		expect(state.commands.filter(isSetup)).toHaveLength(0)
	})

	it("waits for a successful setup attachment before launching a command", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => SETUP })
		let attempts = 0
		Object.defineProperty(state, "opening", {
			get: () => {
				state.failOpen = ++attempts === 1
				return Promise.resolve()
			},
		})
		await expect(run(machine, ["true"])).rejects.toThrow("no machine to be had")
		expect(state.commands).toHaveLength(0)
		expect(textOf(await run(machine, ["true"]))).toContain("setup finished")
		expect(state.commands.filter(isSetup)).toHaveLength(1)
	})
})

describe("workspace machine", () => {
	it("starts one machine at the first call and fills it from what the session stored", async () => {
		const { machine, state, content, settled } = makeMachine()
		expect(machine.engaged()).toBe(false)
		expect(await Promise.all([content(machine), content(machine)])).toEqual([SEEDED, SEEDED])
		await content(machine)
		expect([state.opened.length, settled(), machine.engaged()]).toEqual([1, 1, true])
	})

	it.each(["read", "exclusive write"] as const)(
		"leaves the replacement notice for a live caller after a canceled %s",
		async (kind) => {
			const { machine, state, content, kill, again } = makeMachine()
			await content(machine)
			kill()
			const replacement = again()
			const opening = deferred()
			state.opening = opening.held
			const mount = makeSandboxMount("/workspace", replacement.inMachine)
			const controller = new AbortController()
			const options = { signal: controller.signal }
			const pending =
				kind === "read"
					? mount.readFile("target", options)
					: mount.writeFile!("target", new Blob(["fixture"]).stream(), {
							...options,
							exclusive: true,
						})
			const cancelled = new Error("Cancelled while opening the workspace")
			const result = expect(pending).rejects.toBe(cancelled)
			try {
				await expect.poll(() => replacement.busy()).toBe(true)
				controller.abort(cancelled)
			} finally {
				opening.release()
			}
			await result
			await expect(content(replacement)).rejects.toThrow("before the first command")
			await expect(content(replacement)).resolves.toBe(SEEDED)
		},
	)

	it("cancels the archive when a staging write fails and can restore it on retry", async () => {
		const chunk = new Uint8Array(256 * 1024)
		const chunks = 128
		let cancelled = 0
		const opened: Array<string> = []
		const { stored } = makeStored()
		const source: StoredFiles = {
			...stored,
			readdir: (path) =>
				Promise.resolve(
					path === "/workspace"
						? ["large", "later"].map((name) => ({
								name,
								isDirectory: false,
								isSymbolicLink: false,
							}))
						: [],
				),
			lstat: async (path) =>
				path === "/workspace/large" || path === "/workspace/later"
					? {
							mode: 0o644,
							size: path.endsWith("/large") ? chunks * chunk.length : 0,
							mtime: 0,
							isDirectory: false,
							isSymbolicLink: false,
						}
					: stored.lstat(path),
			readFile: (path) => {
				opened.push(path)
				let remaining = path.endsWith("/large") ? chunks : 0
				return Promise.resolve(
					new ReadableStream<Uint8Array>({
						pull: (controller) => {
							if (remaining === 0) {
								controller.close()
							} else {
								remaining--
								controller.enqueue(chunk)
							}
						},
						cancel: () => {
							cancelled++
						},
					}),
				)
			},
		}
		const { machine, state, content } = makeMachine(source)
		state.failWrite = true
		await expect(content(machine)).rejects.toThrow("staging write failed")
		await expect.poll(() => cancelled, { timeout: 1000 }).toBe(1)
		expect(opened).toEqual(["/workspace/large"])
		expect(state.disk).toBeUndefined()
		state.failWrite = false
		expect(await content(machine)).toBe(SEEDED)
		expect(opened).toEqual(["/workspace/large", "/workspace/large", "/workspace/later"])
	})

	it("cleans up a failed staging write before a read-ahead file opens", async () => {
		const first = new Uint8Array(4 * 1024 * 1024)
		const pending = Promise.withResolvers<ReadableStream<Uint8Array>>()
		const reading = deferred()
		const cancelled = deferred()
		const { stored } = makeStored()
		const source: StoredFiles = {
			...stored,
			readdir: (path) =>
				Promise.resolve(
					path === "/workspace"
						? ["first", "later"].map((name) => ({
								name,
								isDirectory: false,
								isSymbolicLink: false,
							}))
						: [],
				),
			lstat: (path) =>
				path === "/workspace/first" || path === "/workspace/later"
					? Promise.resolve({
							mode: 0o644,
							size: path.endsWith("/first") ? first.length : 0,
							mtime: 0,
							isDirectory: false,
							isSymbolicLink: false,
						})
					: stored.lstat(path),
			readFile: (path) => {
				if (path === "/workspace/later") {
					reading.release()
					return pending.promise
				}
				return Promise.resolve(
					new ReadableStream({
						start: (controller) => {
							controller.enqueue(first)
							controller.close()
						},
					}),
				)
			},
		}
		const { machine, state, content } = makeMachine(source)
		state.failWrite = true
		state.writing = reading.held
		try {
			await expect(
				Promise.race([
					content(machine),
					pause(1000).then(() => {
						throw new Error("Staging cleanup waited for the pending read")
					}),
				]),
			).rejects.toThrow("staging write failed")
			expect(state.disk).toBeUndefined()
		} finally {
			pending.resolve(new ReadableStream({ cancel: cancelled.release }))
		}
		await expect(
			Promise.race([cancelled.held.then(() => true), pause(1000).then(() => false)]),
		).resolves.toBe(true)
	})

	it("starts no machine for a call while the workspace is paused or cannot say, and keeps a running one", async () => {
		let answer: boolean | Error = true
		const startPaused = async (): Promise<boolean> => {
			if (answer instanceof Error) {
				throw answer
			}
			return answer
		}
		const { machine, state, content, kill, again } = makeMachine(undefined, { startPaused })
		await expect(content(machine)).rejects.toThrow("workspace_paused")
		answer = new Error("admission unreadable")
		await expect(content(machine)).rejects.toThrow("admission unreadable")
		expect([state.opened.length, machine.engaged()]).toEqual([0, false])
		answer = false
		expect(await content(machine)).toBe(SEEDED)
		answer = true
		expect(await content(again())).toBe(SEEDED)
		expect(await machine.sleep()).toBe(true)
		answer = false
		expect(await content(again())).toBe(SEEDED)
		kill()
		answer = true
		await expect(content(again())).rejects.toThrow("workspace_paused")
		expect(state.disk).toBeUndefined()
	})

	it("goes on without a machine when the first one cannot be had or filled", async () => {
		const { machine, state, content, tree } = makeMachine()
		state.failOpen = true
		await expect(content(machine)).rejects.toThrow("no machine to be had")
		expect(machine.engaged()).toBe(false)
		state.failOpen = false
		const working = tree.get("/workspace") ?? []
		tree.delete("/workspace")
		await expect(content(machine)).rejects.toThrow("no such path: /workspace")
		expect([machine.engaged(), state.disk, state.removed]).toEqual([false, undefined, 2])
		tree.set("/workspace", working)
		expect(await content(machine)).toBe(SEEDED)
		expect(machine.engaged()).toBe(true)
	})

	it("keeps a machine it could not fill until removing it succeeds, then goes on without it", async () => {
		const { machine, state, content, tree } = makeMachine()
		const working = tree.get("/workspace") ?? []
		tree.delete("/workspace")
		state.failRemove = true
		await expect(content(machine)).rejects.toThrow("no such path: /workspace")
		expect([machine.engaged(), state.disk === undefined]).toEqual([true, false])
		await expect(machine.sleep()).rejects.toThrow("could not be removed")
		expect(machine.engaged()).toBe(true)
		state.failRemove = false
		await machine.sleep()
		expect([machine.engaged(), state.disk, state.removed]).toEqual([false, undefined, 1])
		tree.set("/workspace", working)
		expect(await content(machine)).toBe(SEEDED)
	})

	it("removes a machine it could not wake from the saved disk, keeps the save, and wakes another later", async () => {
		const { machine, state, content, savedContent } = makeMachine()
		await content(machine)
		state.disk!.content = "saved work"
		await machine.sleep()
		expect([state.disk, savedContent()]).toEqual([undefined, "saved work"])
		state.failUnpack = true
		await expect(content(machine)).rejects.toThrow("Could not unpack")
		expect([state.disk, savedContent(), machine.engaged()]).toEqual([undefined, "saved work", true])
		state.failUnpack = false
		expect(await content(machine)).toBe("saved work")
	})

	it("removes, when it next goes to sleep, a machine it could neither wake nor remove", async () => {
		const { machine, state, content, savedContent } = makeMachine()
		await content(machine)
		await machine.sleep()
		state.failUnpack = true
		state.failRemove = true
		await expect(content(machine)).rejects.toThrow("Could not unpack")
		expect(state.disk === undefined).toBe(false)
		state.failRemove = false
		state.failUnpack = false
		await machine.sleep()
		expect([state.disk, savedContent() !== undefined, machine.engaged()]).toEqual([
			undefined,
			true,
			true,
		])
	})

	it("a first command joins a cold prewarm without a second start or speculative setup", async () => {
		const { machine, state, touches } = makeMachine(undefined, {
			setup: () => ({ script: "echo setup" }),
		})
		const opening = deferred()
		const started = deferred()
		Object.defineProperty(state, "opening", {
			get: () => {
				started.release()
				return opening.held
			},
		})
		const warm = machine.prewarm(new AbortController().signal)
		await started.held
		expect(touches()).toBe(0)
		expect(state.commands).toHaveLength(0)
		const command = machine.command(["true"], { cwd: "/", seconds: 5 }, undefined)
		opening.release()
		await warm
		await command
		expect(state.openAttempts).toBe(1)
		expect(state.commands).toHaveLength(2)
		expect(await machine.prewarm(new AbortController().signal)).toBe(false)
	})

	it("an unused prewarm leaves setup untouched, can sleep, and respects a paused workspace", async () => {
		const { machine, state, touches } = makeMachine(undefined, {
			setup: () => ({ script: "echo setup" }),
		})
		const signal = new AbortController().signal
		expect(await machine.prewarm(signal)).toBe(true)
		expect(state.commands).toHaveLength(0)
		expect(touches()).toBe(0)
		expect(await machine.sleep()).toBe(true)
		expect(await machine.prewarm(signal)).toBe(true)
		const paused = makeMachine(undefined, { startPaused: async () => true })
		await expect(paused.machine.prewarm(signal)).rejects.toThrow("paused")
		expect(paused.state.openAttempts).toBe(0)
	})

	it("preserves two command deadlines across reconstruction and saves both results before sleeping", async () => {
		const { machine, again, state, savedContent } = makeMachine()
		const first = deferred(),
			second = deferred()
		let completed = 0
		state.answer = async () => {
			const data = state.disk!
			await (state.commands.length === 1 ? first : second).held
			data.content = "result " + ++completed
			return { exitCode: 0, stdout: "", stderr: "0" }
		}
		const command = () => machine.command(["write"], { cwd: "/workspace", seconds: 10 }, undefined)
		const a = command()
		await expect.poll(() => state.commands.length).toBe(1)
		const b = command()
		await expect.poll(() => state.commands.length).toBe(2)
		const restored = again()
		expect(restored.busy()).toBe(true)
		expect(await restored.shouldStayAwake()).toBe(true)
		first.release()
		await a
		expect(restored.busy()).toBe(true)
		second.release()
		await b
		expect(restored.busy()).toBe(false)
		state.answer = async () => ({ exitCode: 0, stdout: "ended 30 10\n", stderr: "" })
		expect(await restored.shouldStayAwake()).toBe(false)
		expect(await restored.sleep()).toBe(true)
		expect(savedContent()).toContain("result 2")
		expect(completed).toBe(2)
		expect(state.removed).toBe(1)
	})
	it("expires a lost command and ignores a late reply after replacement or discard", async () => {
		let now = 0
		const { machine, state, again } = makeMachine(undefined, { now: () => now })
		const old = deferred(),
			fresh = deferred()
		const ok = { exitCode: 0, stdout: "", stderr: "0" }
		state.answer = async () => {
			await old.held
			return ok
		}
		const first = machine.command(["old"], { cwd: "/workspace", seconds: 5 }, undefined)
		await expect.poll(() => state.commands.length).toBe(1)
		const restored = again()
		now = 34_999
		expect(restored.busy()).toBe(true)
		now = 35_000
		expect(restored.busy()).toBe(false)
		await restored.remove()
		expect(again().busy()).toBe(false)
		state.answer = async () => {
			await fresh.held
			return ok
		}
		const replacement = again()
		await expect(
			replacement.command(["new"], { cwd: "/workspace", seconds: 30 }, undefined),
		).rejects.toMatchObject({ _tag: "MachineReplaced", call: "not_run" })
		const next = replacement.command(["new"], { cwd: "/workspace", seconds: 30 }, undefined)
		await expect.poll(() => state.commands.length).toBe(2)
		old.release()
		await first
		expect(again().busy()).toBe(true)
		await again().remove()
		expect(again().busy()).toBe(false)
		fresh.release()
		await next
		expect(again().busy()).toBe(false)
	})
	it("bounds unknown process probes and distinguishes active, idle and missing machines", async () => {
		let now = 0
		const { machine, state, again, content } = makeMachine(undefined, { now: () => now })
		expect(await machine.shouldStayAwake()).toBe(false)
		expect(state.openAttempts).toBe(0)
		await content(machine)
		state.answer = async () => {
			throw new Error("probe failed")
		}
		expect(await machine.shouldStayAwake()).toBe("unanswered")
		state.answer = async () => ({ exitCode: 1, stdout: "0", stderr: "" })
		now = 179_999
		expect(await again().shouldStayAwake()).toBe("unanswered")
		state.answer = async () => ({ exitCode: 0, stdout: "invalid", stderr: "" })
		now = 180_000
		expect(await again().shouldStayAwake()).toBe(false)
		state.answer = async () => ({ exitCode: 0, stdout: "running 30 0\n", stderr: "" })
		expect(await again().shouldStayAwake()).toBe(true)
		state.answer = async () => ({ exitCode: 0, stdout: "ended 30 10\n", stderr: "" })
		expect(await again().shouldStayAwake()).toBe(false)
	})

	it("ignores an idle answer when the container changes while the probe is outstanding", async () => {
		const { machine, again, state, content, kill } = makeMachine()
		await content(machine)
		const reply = deferred()
		state.answer = async () => {
			await reply.held
			return { exitCode: 0, stdout: "", stderr: "" }
		}
		const idle = machine.shouldStayAwake()
		await expect.poll(() => state.commands.length).toBe(1)
		kill()
		await expect(content(again())).rejects.toMatchObject({ _tag: "MachineReplaced" })
		reply.release()
		expect(await idle).toBe(true)
		expect(await again().shouldStayAwake()).toBe(false)
	})

	it("counts every call into the machine as activity, and is busy only while one runs", async () => {
		const { machine, state, touches } = makeMachine()
		const running = deferred()
		state.answer = async () => {
			await running.held
			return { exitCode: 0, stdout: "", stderr: "0" }
		}
		const call = machine.command(["make"], { cwd: "/workspace", seconds: 5 }, undefined)
		await pause(10)
		expect([machine.busy(), touches()]).toEqual([true, 1])
		running.release()
		await call
		expect([machine.busy(), touches()]).toEqual([false, 2])
	})

	it("does not start a command whose turn ended while the machine was starting", async () => {
		const { machine, state } = makeMachine()
		const starting = deferred()
		state.opening = starting.held
		const stopping = new AbortController()
		const call = machine.command(["make"], { cwd: "/workspace", seconds: 5 }, stopping.signal)
		await pause(10)
		stopping.abort()
		starting.release()
		expect(await call).toEqual({
			content: [{ type: "text", text: "[Stopped: the turn was interrupted.]" }],
			isError: true,
		})
		expect(state.commands).toEqual([])
	})

	it("saves the working directory when it sleeps, and wakes a new machine with it", async () => {
		const { machine, state, content, savedContent, again } = makeMachine()
		await content(machine)
		state.disk!.content = "after an afternoon of work"
		expect(await machine.sleep()).toBe(true)
		expect([state.disk, state.removed, savedContent()]).toEqual([
			undefined,
			1,
			"after an afternoon of work",
		])
		expect(await machine.sleep()).toBe(false)
		expect(await content(again())).toBe("after an afternoon of work")
		expect(state.opened.length).toBe(2)
		expect([...state.disk!.staged.keys()]).toEqual([])
	})

	it("opens its machine once to be saved and read before it stops", async () => {
		const read: Array<string> = []
		const { machine, state, content } = makeMachine(undefined, {
			stopping: async (inMachine) => {
				read.push(await inMachine((sandbox) => sandbox.readTextFile("/probe")))
			},
		})
		await content(machine)
		const { openAttempts } = state
		await machine.sleep()
		expect([state.openAttempts - openAttempts, read]).toEqual([1, [""]])
	})

	it("lets no call near the machine while it is saved, and waits for the ones under way", async () => {
		const { machine, state, content, saved } = makeMachine()
		await content(machine)
		state.disk!.content = "before the save"
		const call = deferred()
		const under = machine.inMachine(() => Effect.promise(() => call.held))
		const save = deferred()
		saved.hold = save.held
		const sleeping = machine.sleep()
		await Promise.resolve()
		expect(saved.started).toBe(0)
		call.release()
		await under
		const first = state.disk
		const late = content(machine).then((value) => [value, state.disk === first])
		await pause(20)
		expect(saved.started).toBe(1)
		save.release()
		await sleeping
		expect(await late).toEqual(["before the save", false])
		expect(state.opened.length).toBe(2)
	})

	it("starts no machine for a waiting command until a restore is stored", async () => {
		const { machine, state, content, saved } = makeMachine()
		await content(machine)
		state.disk!.content = "before the merge"
		const merge = deferred()
		const merging = Promise.withResolvers<void>()
		const sleeping = machine.sleep(async () => {
			merging.resolve()
			await merge.held
			saved.archive = { bytes: [new TextEncoder().encode("merged")], compressed: true }
		})
		await merging.promise
		const late = content(machine)
		await pause(20)
		expect(state.opened).toHaveLength(1)
		merge.release()
		expect(await sleeping).toBe(true)
		expect(await late).toBe("merged")

		state.disk!.content = "kept"
		await expect(machine.sleep(() => Promise.reject(new Error("no merge")))).rejects.toThrow(
			"no merge",
		)
		expect(await content(machine)).toBe("kept")
	})

	it("keeps the last save and the machine when a save fails", async () => {
		const { machine, state, content, saved, savedContent } = makeMachine()
		await content(machine)
		state.disk!.content = "first"
		await machine.sleep()
		await content(machine)
		state.disk!.content = "second"
		saved.fail = true
		await expect(machine.sleep()).rejects.toThrow("no room to save")
		expect([savedContent(), state.removed]).toEqual(["first", 1])
		expect(await content(machine)).toBe("second")
		expect([...state.disk!.staged.keys()]).toEqual([])
	})

	it("checkpoints an active workspace without restarting the machine", async () => {
		const { machine, state, content, savedContent, kill, again } = makeMachine()
		await machine.checkpoint()
		expect(state.opened).toEqual([])
		await content(machine)
		const active = state.disk!
		active.content = "ready for approval"
		await machine.checkpoint()
		expect(savedContent()).toBe("ready for approval")
		expect(state.disk).toBe(active)
		expect(state.removed).toBe(0)
		active.content = "after the checkpoint"
		kill()
		const restarted = again()
		await expect(content(restarted)).rejects.toThrow(
			/^This call was not run\. The session's machine was replaced\. .*restored from the last save.* Check the files, then run the call again if it is still needed\.$/u,
		)
		expect(await content(restarted)).toBe("ready for approval")
	})

	it("knows a machine still running after its object was evicted, whatever a command removed in it", async () => {
		const { machine, state, content, again } = makeMachine()
		await content(machine)
		state.disk!.content = ""
		expect(await content(again())).toBe("")
		expect(state.opened.length).toBe(1)
		await again().sleep()
		expect(await content(again())).toBe("")
	})

	it("tells the call that finds its machine replaced, once, and fills the new one from the last save", async () => {
		const { machine, state, content, kill } = makeMachine()
		await content(machine)
		state.disk!.content = "saved"
		await machine.sleep()
		await content(machine)
		state.disk!.content = "not saved"
		kill()
		await expect(content(machine)).rejects.toThrow(
			/^This call may not have finished: the machine went away while it ran\. .*workspace and outputs were restored from the last save/u,
		)
		expect(await content(machine)).toBe("saved")
		expect(state.opened.length).toBe(3)
	})

	it("tells a call whose host went away mid-call that its machine was replaced once the host answers again", async () => {
		const { machine, state, content, kill } = makeMachine(undefined, { reopenDelaysMs: [5, 5, 5] })
		await content(machine)
		state.disk!.content = "saved"
		await machine.sleep()
		await content(machine)
		kill()
		state.failOpen = true
		const opened = state.opened.length
		const answer = content(machine)
		await pause(8)
		state.failOpen = false
		await expect(answer).rejects.toThrow("workspace and outputs were restored from the last save")
		expect(state.opened.length - opened).toBe(1)
		expect(await content(machine)).toBe("saved")
	})

	it("answers a plain line, not the transport's error, when the host stays away", async () => {
		const events: Array<string> = []
		const { machine, state, content, kill } = makeMachine(undefined, {
			reopenDelaysMs: [1, 1],
			onEvent: (event) => events.push(event.event),
		})
		await content(machine)
		kill()
		state.failOpen = true
		const answer = content(machine)
		await expect(answer).rejects.toThrow("stopped answering during this call")
		await expect(answer).rejects.toThrow("may or may not have run")
		await expect(answer).rejects.not.toThrow("no machine to be had")
		expect(events).toContain("workspace.machine.unreachable")
	})

	it("stops looking for a machine once its looks have taken as long as the waits between them add up to", async () => {
		const { machine, state, content, kill } = makeMachine(undefined, { reopenDelaysMs: [5, 5, 5] })
		await content(machine)
		kill()
		state.failOpen = true
		state.openDelayMs = 40
		const attempts = state.openAttempts
		await expect(content(machine)).rejects.toThrow("stopped answering during this call")
		expect(state.openAttempts - attempts).toBe(1)
	})

	it("keeps the replacement notice after an internal read reattaches", async () => {
		const { machine, state, content, kill } = makeMachine()
		await content(machine)
		state.disk!.content = "saved"
		await machine.sleep()
		await content(machine)
		kill()

		const read = () =>
			machine.inMachine(
				(sandbox) => Effect.map(sandbox.readFile("/probe"), () => state.disk?.content),
				undefined,
				{ internal: true },
			)
		await expect(read()).rejects.toThrow("The machine is not running.")
		expect(await read()).toBe("saved")
		await expect(content(machine)).rejects.toThrow(
			"workspace and outputs were restored from the last save",
		)
		expect(await content(machine)).toBe("saved")
	})

	it("runs an internal command on a replacement and leaves the notice for the model", async () => {
		const { machine, state, content, kill, again } = makeMachine()
		await content(machine)
		kill()
		const replacement = again()
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "cloned\n", stderr: "7 0" })

		expect(
			await replacement.command(
				["git", "clone"],
				{ cwd: "/", seconds: 20, internal: true },
				undefined,
			),
		).toEqual({ content: [{ type: "text", text: "cloned" }], isError: false })
		await expect(content(replacement)).rejects.toThrow("before the first command")
		expect(await content(replacement)).toBe(SEEDED)
	})

	it("fills a machine replaced before any save from what the session stored, and says so", async () => {
		const { state, content, kill, again } = makeMachine()
		await content(again())
		state.disk!.content = "never saved"
		kill()
		const evicted = again()
		await expect(content(evicted)).rejects.toThrow("before the first command")
		expect(await content(evicted)).toBe(SEEDED)
	})

	it("passes on a failure that was not the machine's, with the machine as it was", async () => {
		const { machine, state } = makeMachine()
		await machine.inMachine(() => Effect.void)
		await expect(machine.inMachine(() => Effect.die(new Error("disk full")))).rejects.toThrow(
			"disk full",
		)
		expect(state.opened.length).toBe(1)
	})

	it("keeps the notice for the next call when a replaced machine is found while going to sleep", async () => {
		const { machine, state, content, kill, savedContent } = makeMachine()
		await content(machine)
		state.disk!.content = "saved"
		await machine.sleep()
		await content(machine)
		kill()
		await machine.sleep()
		expect([savedContent(), state.disk]).toEqual(["saved", undefined])
		await expect(content(machine)).rejects.toThrow(
			"workspace and outputs were restored from the last save",
		)
		expect(await content(machine)).toBe("saved")
	})

	it("starts no machine to put one to sleep that is gone, and keeps one that cannot be asked", async () => {
		const { machine, state, content, kill, savedContent } = makeMachine()
		state.gone = async () => true
		await content(machine)
		kill()
		expect(await machine.shouldStayAwake()).toBe(false)
		expect(await machine.sleep()).toBe(true)
		expect([state.openAttempts, savedContent()]).toEqual([1, undefined])
		await expect(content(machine)).rejects.toThrow("The session's machine was replaced")

		state.gone = () => Promise.reject(new Error("no answer"))
		state.disk!.content = "later work"
		await machine.sleep()
		expect(savedContent()).toBe("later work")
	})

	it.each([false, true])(
		"leaves nothing of a machine wrongly taken for gone beside the restored save (its removal fails: %s)",
		async (failRemove) => {
			const events: Array<WorkspaceMachineEvent> = []
			const { machine, state, content, lifecycle } = makeMachine(undefined, {
				onEvent: (event) => {
					events.push(event)
				},
			})
			await content(machine)
			state.disk!.content = "saved"
			await machine.sleep()
			await content(machine)
			const old = state.disk!
			old.content = "changed later"
			old.staged.set("/workspace/old.txt", new Uint8Array([1]))
			state.gone = () => Promise.resolve(true)
			state.failRemove = failRemove
			expect(await machine.sleep()).toBe(true)
			expect(lifecycle()).toEqual({ phase: "asleep", incarnation: "", notice: true })
			expect(state.opened).toHaveLength(2)
			if (!failRemove) {
				await expect(content(machine)).rejects.toThrow("The session's machine was replaced")
				expect(await content(machine)).toBe("saved")
				expect(lifecycle()).toMatchObject({ phase: "awake", incarnation: "3" })
				expect(state.disk).not.toBe(old)
				expect([...state.disk!.staged.keys()]).not.toContain("/workspace/old.txt")
			}
			expect(events.find(({ event }) => event === "workspace.machine.gone")).toMatchObject({
				fields: { incarnation: "2", removed: !failRemove },
			})
		},
	)

	it("records a lost machine as asleep after a replacement cannot restore its disk", async () => {
		const { machine, state, content, kill, lifecycle, savedContent } = makeMachine()
		await content(machine)
		state.disk!.content = "saved work"
		await machine.sleep()
		await content(machine)
		expect(lifecycle()).toEqual({ phase: "awake", incarnation: "2", notice: false })
		kill()

		state.failUnpack = true
		await expect(machine.sleep()).rejects.toThrow("Could not unpack")
		expect(lifecycle()).toEqual({ phase: "asleep", incarnation: "", notice: true })
		expect(state.disk).toBeUndefined()
		expect(savedContent()).toBe("saved work")

		await machine.sleep()
		expect(state.opened).toHaveLength(3)
		state.failUnpack = false
		await expect(content(machine)).rejects.toThrow(
			"workspace and outputs were restored from the last save",
		)
		expect(await content(machine)).toBe("saved work")
		expect(state.opened).toHaveLength(4)
		expect(lifecycle()).toEqual({ phase: "awake", incarnation: "4", notice: false })
	})

	it("preserves evidence of a lost sandbox when restart cleanup succeeds after another failed open", async () => {
		const { machine, state, content, kill, lifecycle, again } = makeMachine()
		await content(machine)
		await machine.sleep()
		await content(machine)
		kill()

		state.failUnpack = true
		state.failRemove = true
		await expect(machine.sleep()).rejects.toThrow("Could not unpack")
		expect(lifecycle()).toEqual({ phase: "starting", incarnation: "2", notice: false })

		state.failRemove = false
		state.failOpen = true
		const restarted = again()
		await expect(content(restarted)).rejects.toThrow("no machine to be had")
		expect(lifecycle()).toEqual({ phase: "asleep", incarnation: "", notice: true })
		expect(state.disk).toBeUndefined()

		state.failOpen = false
		await restarted.sleep()
		expect(state.opened).toHaveLength(3)
	})

	it("removes only a machine the session asked for", async () => {
		const { machine, state, content } = makeMachine()
		expect([await machine.sleep(), await machine.remove()]).toEqual([false, false])
		await content(machine)
		expect(await machine.remove()).toBe(true)
		expect(state.removed).toBe(1)
	})

	it("forwards custom depCache.depDirs as dep_dirs to workspace-agent POST /dep-cache/save", async () => {
		const calls: Array<{ readonly method: string; readonly path: string; readonly body?: string }> =
			[]
		const client = makeWorkspaceAgentClient({
			request: async (input) => {
				calls.push(input)
				if (input.path === "/hydrate") {
					return {
						status: 200,
						body: JSON.stringify({
							ref: "refs/heads/main",
							commit_id: "c1",
							target_dir: "/workspace",
							total_files: 0,
							downloaded_files: 0,
							skipped_files: 0,
							removed_files: 0,
							bytes_downloaded: 0,
							duration_ms: 1,
						}),
					}
				}
				if (input.path === "/commit") {
					return {
						status: 200,
						body: JSON.stringify({
							commit_id: "c2",
							ref: "refs/heads/main",
							changed_files: 0,
							deleted_files: 0,
							uploaded_blobs: 0,
							hashed_files: 0,
							total_files: 0,
							scan_ms: 1,
							commit_ms: 1,
						}),
					}
				}
				if (input.path === "/dep-cache/restore") {
					return { status: 200, body: JSON.stringify({ source: "none", restored: false }) }
				}
				return {
					status: 200,
					body: JSON.stringify({ saved: true, directories: ["node_modules", ".venv"] }),
				}
			},
		})
		const { machine, content } = makeMachine(undefined, {
			workspaceAgent: () => ({
				client: () => client,
				refName: "refs/heads/main",
				depCache: { depDirs: ["node_modules", ".venv"] },
			}),
		})
		await content(machine)
		await machine.checkpoint()
		const save = calls.find((call) => call.path === "/dep-cache/save")
		expect(JSON.parse(save?.body ?? "{}")).toEqual({
			target_dir: "/workspace",
			dep_dirs: ["node_modules", ".venv"],
		})
	})

	const agentThatRestores = (
		restore: () => { readonly status: number; readonly body: string },
		calls: Array<string> = [],
		commitFails = () => false,
	) =>
		makeWorkspaceAgentClient({
			request: async ({ path }) =>
				calls.push(path) > 0 && path === "/dep-cache/restore"
					? restore()
					: path === "/commit" && commitFails()
						? { status: 502, body: "storage unavailable" }
						: {
								status: 200,
								body: JSON.stringify(
									path === "/dep-cache/save"
										? { saved: true, directories: [] }
										: {
												ref: "refs/heads/main",
												commit_id: "c1",
												target_dir: "/workspace",
												total_files: 1,
												downloaded_files: 1,
												skipped_files: 0,
												removed_files: 0,
												bytes_downloaded: 3,
												duration_ms: 1,
												changed_files: 0,
												deleted_files: 0,
												uploaded_blobs: 0,
												hashed_files: 0,
												scan_ms: 1,
												commit_ms: 1,
											},
								),
							},
		})
	const refusal = (status: number, code: string) => ({
		status,
		body: JSON.stringify({ ok: false, code, error: code }),
	})

	it.each([
		["cannot be unpacked", refusal(422, "archive_unusable"), true],
		["is over the unpack limits", refusal(413, "archive_limit_exceeded"), true],
		["meets a link where its folder was", refusal(400, "symlink_escape"), true],
		["fails for a reason the agent does not know", refusal(500, "internal_error"), false],
	])(
		"starts the machine when the dependency archive %s, and tells the agent once",
		async (_, answer, replaced) => {
			const events: Array<WorkspaceMachineEvent> = []
			let restored = answer
			const calls: Array<string> = []
			let commitFails = false
			const client = agentThatRestores(
				() => restored,
				calls,
				() => commitFails,
			)
			const { machine, state, kept, again } = makeMachine(undefined, {
				workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main", depCache: {} }),
				onEvent: (event) => {
					events.push(event)
				},
			})
			kept.set("machine-agent-commit", "c1")
			state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })
			const ran = async (target: ReturnType<typeof makeWorkspaceMachine>, internal = false) => {
				const result = await target.command(
					["bash", "-c", "make"],
					{ cwd: "/workspace", seconds: 5, ...(internal ? { internal: true } : {}) },
					undefined,
				)
				return result.content.map((part) => (part.type === "text" ? part.text : "")).join("")
			}
			expect(await ran(machine, true)).toBe("built")
			const told = await ran(machine)
			expect(told).toMatch(/^Note: .*dependency folders.*install.*\nbuilt$/su)
			expect(told.includes("stays on this machine only")).toBe(!replaced)
			expect(await ran(machine)).toBe("built")
			expect(state.opened).toHaveLength(1)
			expect(events.filter(({ event }) => event === "workspace.machine.dependencies_lost")).toEqual(
				[
					expect.objectContaining({
						level: "warning",
						fields: expect.objectContaining({ session_id: "sess_1", incarnation: "1" }),
					}),
				],
			)

			// An archive that may be good is not replaced from a machine that lacks its folders.
			await again().sleep()
			expect(calls.includes("/dep-cache/save")).toBe(replaced)

			// Nor from the next one, when that starts from a full archive of the files.
			if (!replaced) {
				commitFails = true
				await ran(again())
				await again().sleep()
				commitFails = false
				await ran(again())
				await again().sleep()
				expect(calls).not.toContain("/dep-cache/save")
			}

			// A later machine that restored them says nothing, and saves them.
			calls.length = 0
			restored = { status: 200, body: JSON.stringify({ source: "session", restored: true }) }
			expect(await ran(again())).toBe("built")
			await again().sleep()
			expect(calls).toContain("/dep-cache/save")
		},
	)

	it.each([
		["cannot be unpacked", refusal(422, "archive_unusable"), true],
		["may be good", refusal(500, "internal_error"), false],
	])(
		"after a restart, tells of folders lost at an earlier start only if they stay lost: the archive %s",
		async (_, answer, stillLost) => {
			let restored = answer
			const client = agentThatRestores(() => restored)
			const { machine, state, kept, again } = makeMachine(undefined, {
				workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main", depCache: {} }),
			})
			kept.set("machine-agent-commit", "c1")
			state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })
			const command = { cwd: "/workspace", seconds: 5 }
			await machine.command(["bash", "-c", "make"], { ...command, internal: true }, undefined)
			await again().sleep()
			restored = { status: 200, body: JSON.stringify({ source: "session", restored: true }) }
			const { content } = await again().command(["bash", "-c", "make"], command, undefined)
			const text = content.map((part) => (part.type === "text" ? part.text : "")).join("")
			expect(text.includes("dependency folders")).toBe(stillLost)
			expect(text).not.toContain("stays on this machine only")
		},
	)

	it.each([
		["storage does not answer or breaks off", refusal(502, "upstream_error")],
		["the agent does not answer", { status: 503, body: "no agent" }],
	])(
		"fails the start when %s, and restores the dependencies at the next one",
		async (_, failure) => {
			let restored = failure
			const client = agentThatRestores(() => restored)
			const { machine, state, kept } = makeMachine(undefined, {
				workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main", depCache: {} }),
			})
			kept.set("machine-agent-commit", "c1")
			state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })
			const ran = () =>
				machine.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)
			await expect(ran()).rejects.toThrow("/dep-cache/restore failed")
			restored = { status: 200, body: JSON.stringify({ source: "session", restored: true }) }
			expect((await ran()).content).toEqual([{ type: "text", text: "built" }])
		},
	)

	it("commits each command's changes through the workspace agent and starts from its commit", async () => {
		const calls: Array<string> = []
		const bodies = new Map<string, unknown>()
		let failCommits = false
		let commits = 0
		const client = makeWorkspaceAgentClient({
			request: async ({ path, body }) => {
				bodies.set(path, JSON.parse(body ?? "{}"))
				calls.push(
					`${path} ${(JSON.parse(body ?? "{}") as { message?: string }).message ?? ""}`.trim(),
				)
				if (path === "/commit") {
					if (failCommits) {
						return { status: 502, body: "storage unavailable" }
					}
					commits += 1
					return {
						status: 200,
						body: JSON.stringify({
							commit_id: `c${commits}`,
							ref: "refs/heads/main",
							changed_files: 1,
							deleted_files: 0,
							uploaded_blobs: 1,
							hashed_files: 1,
							total_files: 1,
							scan_ms: 1,
							commit_ms: 1,
						}),
					}
				}
				if (path === "/hydrate") {
					return {
						status: 200,
						body: JSON.stringify({
							ref: "refs/heads/main",
							commit_id: `c${commits}`,
							target_dir: "/workspace",
							total_files: 1,
							downloaded_files: 1,
							skipped_files: 0,
							removed_files: 0,
							bytes_downloaded: 3,
							duration_ms: 1,
						}),
					}
				}
				if (path === "/dep-cache/restore") {
					return { status: 200, body: JSON.stringify({ source: "none", restored: false }) }
				}
				return { status: 413, body: "dependency archive too large" }
			},
		})
		const events: Array<WorkspaceMachineEvent> = []
		const { machine, state, again, saved } = makeMachine(undefined, {
			workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main", depCache: {} }),
			onEvent: (event) => {
				events.push(event)
			},
		})
		const ran = (target: ReturnType<typeof makeWorkspaceMachine>) =>
			target.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })

		// The first start restores the workspace's earlier save; the agent has saved nothing yet.
		expect(await ran(machine)).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(calls).toEqual(["/commit workspace command"])

		// A commit that fails is told to the model with the command's answer, once while it keeps failing.
		failCommits = true
		const unsaved = await ran(machine)
		expect(unsaved.isError).toBe(false)
		expect(unsaved.content).toEqual([
			{
				type: "text",
				text: expect.stringMatching(
					/^Note: the last automatic save of this workspace failed.*\nbuilt$/su,
				),
			},
		])
		expect(events.at(-1)).toMatchObject({
			event: "workspace.save.failed",
			fields: { mode: "command", attempt: 1 },
		})
		expect(await ran(machine)).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(events.at(-1)).toMatchObject({
			event: "workspace.save.failed",
			fields: { mode: "command", attempt: 2 },
		})
		failCommits = false

		// Sleep commits once more; a dependency archive that is refused does not fail the save.
		expect(await machine.sleep()).toBe(true)
		expect(calls.slice(-2)).toEqual(["/commit workspace sleep", "/dep-cache/save"])

		// The next machine starts from the agent's commit, and its files go to the agent's user.
		calls.length = 0
		state.commands.length = 0
		expect(await ran(again())).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(calls).toEqual(["/hydrate", "/dep-cache/restore", "/commit workspace command"])
		// The workspace and the session's outputs are saved and restored as one tree.
		expect(bodies.get("/hydrate")).toEqual({
			ref: "refs/heads/main",
			roots: ["/workspace", "/mnt/session/outputs"],
		})
		expect(bodies.get("/commit")).toEqual({
			ref: "refs/heads/main",
			roots: ["/workspace", "/mnt/session/outputs"],
			message: "workspace command",
		})
		expect(state.commands[0]?.slice(0, 2)).toEqual(["bash", "-c"])
		expect(state.commands[0]?.[2]).toContain("chown -hR agent:agent")
		expect(state.commands[0]?.slice(3)).toEqual(["bash", "/workspace", "/mnt/session/outputs"])

		// A workspace the agent cannot commit is saved as an archive, and the next machine starts from it.
		const archived = again()
		failCommits = true
		await ran(archived)
		expect(saved.archive).toBeUndefined()
		expect(await archived.sleep()).toBe(true)
		expect(saved.archive).toBeDefined()
		failCommits = false
		calls.length = 0
		await ran(again())
		expect(calls).toEqual(["/commit workspace command"])
	})

	it("asks a machine whose image may lack the workspace agent whether it answers, and saves archives where it does not", async () => {
		const calls: Array<string> = []
		let answers = false
		const client = makeWorkspaceAgentClient({
			request: async ({ path }) => {
				calls.push(path)
				if (path === "/health") {
					return answers
						? {
								status: 200,
								body: JSON.stringify({
									ok: true,
									uid: 1002,
									gid: 1002,
									version: "test",
									workspace: "/workspace",
									concurrency: 4,
								}),
							}
						: { status: 502, body: "no agent" }
				}
				if (path === "/commit") {
					return {
						status: 200,
						body: JSON.stringify({
							commit_id: "c1",
							ref: "refs/heads/main",
							changed_files: 1,
							deleted_files: 0,
							uploaded_blobs: 1,
							hashed_files: 1,
							total_files: 1,
							scan_ms: 1,
							commit_ms: 1,
						}),
					}
				}
				return { status: 200, body: JSON.stringify({ saved: false }) }
			},
		})
		const { machine, state, again, saved } = makeMachine(undefined, {
			workspaceAgent: () => ({
				client: () => client,
				refName: "refs/heads/main",
				mayBeAbsent: true,
			}),
			agentProbeDelaysMs: [1, 1],
		})
		const ran = (target: ReturnType<typeof makeWorkspaceMachine>) =>
			target.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })

		// A machine without the agent runs its commands with nothing said about saving, and sleeps to an archive.
		expect(await ran(machine)).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(await ran(machine)).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(await machine.sleep()).toBe(true)
		// The agent is asked once and again after each wait, and only when the machine starts.
		expect(calls).toEqual(["/health", "/health", "/health"])
		expect(saved.archive).toBeDefined()

		// The next machine's agent answers, so its commands are committed.
		answers = true
		calls.length = 0
		expect(await ran(again())).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(calls).toEqual(["/health", "/commit"])
	})

	it("still counts failed agent commits after a save falls back to an archive, and tells the model once", async () => {
		let failCommits = true
		const client = makeWorkspaceAgentClient({
			request: async ({ path }) =>
				path === "/commit" && failCommits
					? { status: 502, body: "agent socket missing" }
					: path === "/commit"
						? {
								status: 200,
								body: JSON.stringify({
									commit_id: "c1",
									ref: "refs/heads/main",
									changed_files: 1,
									deleted_files: 0,
									uploaded_blobs: 1,
									hashed_files: 1,
									total_files: 1,
									scan_ms: 1,
									commit_ms: 1,
								}),
							}
						: { status: 404, body: "" },
		})
		const events: Array<WorkspaceMachineEvent> = []
		const { machine, state, saved } = makeMachine(undefined, {
			workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main" }),
			onEvent: (event) => {
				events.push(event)
			},
		})
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })
		const textOf = (result: WorkspaceToolResult): string =>
			result.content[0]?.type === "text" ? result.content[0].text : ""
		const ran = () =>
			machine.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)

		await ran()
		await ran()
		expect(events.some((event) => event.event === "workspace.save.history_failing")).toBe(false)
		await machine.checkpoint()
		expect(saved.archive).toBeDefined()
		expect(
			events.filter((event) => event.event === "workspace.save.history_failing").at(-1),
		).toMatchObject({
			level: "error",
			fields: { agent_commit_failures: 3, cause: expect.stringContaining("agent socket missing") },
		})
		expect(events.at(-1)).toMatchObject({
			event: "workspace.save.succeeded",
			fields: { mode: "checkpoint", agent_commit_failures: 3 },
		})

		failCommits = true
		expect(textOf(await ran())).toContain(
			"the last 4 saves of this workspace could not be committed",
		)
		expect(textOf(await ran())).not.toContain("could not be committed")

		failCommits = false
		await ran()
		await machine.checkpoint()
		expect(events.at(-1)).toMatchObject({
			event: "workspace.save.succeeded",
			fields: { agent_commit_failures: 0 },
		})
	})

	it("suggests a virtual environment only when pip refuses to install into managed Python", async () => {
		const { machine, state } = makeMachine()
		const run = (stdout: string, exitCode: number) => {
			state.answer = () => Promise.resolve({ exitCode, stdout, stderr: `${stdout.length} 0 0` })
			return machine.command(
				["bash", "-c", "python3 -m pip install requests"],
				{ cwd: "/workspace", seconds: 5 },
				undefined,
			)
		}
		const error = "stderr: error: externally-managed-environment"
		const refused = await run(error, 1)
		expect(refused.isError).toBe(true)
		expect(refused.content).toEqual([
			{
				type: "text",
				text:
					error +
					"\n[Exit code 1.]\nUse a virtual environment. Run `python3 -m venv .venv`, then install packages with `.venv/bin/python -m pip install`.",
			},
		])
		expect((await run(error, 0)).content).toEqual([{ type: "text", text: error }])
		const other = "stderr: error: no matching distribution"
		expect((await run(other, 1)).content).toEqual([
			{ type: "text", text: other + "\n[Exit code 1.]" },
		])
	})

	it("answers a command with its output as the machine kept it, and how it ended", async () => {
		const { machine, state } = makeMachine()
		const run = (answer: ExecResult) => {
			state.answer = () => Promise.resolve(answer)
			return machine.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)
		}
		expect(await run({ exitCode: 0, stdout: "built\n", stderr: "6 0" })).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(await run({ exitCode: 0, stdout: "", stderr: "0 0" })).toEqual({
			content: [{ type: "text", text: "(no output)" }],
			isError: false,
		})
		const kept = "head\n[995 bytes and about 10 lines omitted]\nstderr: tail\n"
		expect(await run({ exitCode: 2, stdout: kept, stderr: "1005 0 995" })).toEqual({
			content: [
				{
					type: "text",
					text: "head\n[995 bytes and about 10 lines omitted]\nstderr: tail\n[Exit code 2.]",
				},
			],
			isError: true,
			truncated: true,
		})
		expect(await run({ exitCode: 0, stdout: "built\n", stderr: "6 0 0" })).toEqual({
			content: [{ type: "text", text: "built" }],
			isError: false,
		})
		expect(await run({ exitCode: 124, stdout: "", stderr: "Timed out after 35000 ms." })).toEqual({
			content: [{ type: "text", text: "[Stopped after 5 seconds.]" }],
			isError: true,
		})
		expect(await run({ exitCode: 124, stdout: "", stderr: "0 0" })).toEqual({
			content: [{ type: "text", text: "[Exit code 124.]" }],
			isError: true,
		})
		expect(await run({ exitCode: 124, stdout: "", stderr: "0 1" })).toEqual({
			content: [{ type: "text", text: "[Stopped after 5 seconds.]" }],
			isError: true,
		})
		expect(await run({ exitCode: 137, stdout: "", stderr: "0 1" })).toEqual({
			content: [{ type: "text", text: "[Stopped after 5 seconds.]" }],
			isError: true,
		})
		expect(await run({ exitCode: 137, stdout: "half\n", stderr: "5 0 0" })).toEqual({
			content: [
				{
					type: "text",
					text: "half\n[Exit code 137: killed, usually because the machine ran out of memory.]",
				},
			],
			isError: true,
		})
		expect(await run({ exitCode: 1, stdout: "cp: no space\n", stderr: "13 0 0 full" })).toEqual({
			content: [
				{
					type: "text",
					text: "Note: the machine cannot write to /tmp, usually because its disk has no room left, and the workspace cannot be saved until it can. Delete files that are not needed, such as build output, caches or downloads.\ncp: no space\n[Exit code 1.]",
				},
			],
			isError: true,
		})
		expect(await run({ exitCode: 137, stdout: "", stderr: "0 0 0 full" })).toMatchObject({
			content: [{ text: expect.stringMatching(/\n\[Exit code 137: killed\.\]$/u) }],
		})
		const lost = "Cannot connect to the Docker daemon.\nThe command may or may not have run."
		expect(await run({ exitCode: 1, stdout: "", stderr: `${lost}\n` })).toEqual({
			content: [{ type: "text", text: `${lost}\n[Exit code 1.]` }],
			isError: true,
		})
		expect(await run({ exitCode: 143, stdout: "", stderr: "0 1" })).toEqual({
			content: [{ type: "text", text: "[Exit code 143.]" }],
			isError: true,
		})
		expect(await run({ exitCode: 0, stdout: "", stderr: "0 1" })).toEqual({
			content: [{ type: "text", text: "(no output)" }],
			isError: false,
		})
		expect(state.commands.at(-1)?.slice(4, 6)).toEqual(["/workspace", "5"])
		expect(state.commands.at(-1)?.slice(-3)).toEqual(["bash", "-c", "make"])
	})

	it("stops a command whose call is stopped, and does not start one already stopped", async () => {
		const { machine, state } = makeMachine()
		const stopping = new AbortController()
		const running = deferred()
		const started = deferred()
		const stopped = deferred()
		state.onStop = stopped.release
		state.answer = async () => {
			started.release()
			await running.held
			return { exitCode: 143, stdout: "half\n", stderr: "5" }
		}
		const call = machine.command(
			["sleep", "600"],
			{ cwd: "/workspace", seconds: 600 },
			stopping.signal,
		)
		await started.held
		expect(state.stopped).toEqual([])
		stopping.abort()
		await stopped.held
		expect(state.stopped).toEqual([state.commands.at(-1)?.[9]])
		running.release()
		expect(await call).toEqual({
			content: [{ type: "text", text: "half\n[Stopped: the turn was interrupted.]" }],
			isError: true,
		})
		const before = state.commands.length
		expect(
			await machine.command(["make"], { cwd: "/workspace", seconds: 5 }, stopping.signal),
		).toEqual({
			content: [{ type: "text", text: "[Stopped: the turn was interrupted.]" }],
			isError: true,
		})
		expect(state.commands.length).toBe(before)
	})

	it("drops untrusted commands and their stop helper to agent while keeping internal and setup commands root", async () => {
		const { machine, state } = makeMachine(undefined, { setup: () => ({ script: "true" }) })
		await machine.command(["true"], { cwd: "/", seconds: 5, internal: true }, undefined)
		await machine.command(["id", "-u"], { cwd: "/workspace", seconds: 5 }, undefined)
		const running = deferred()
		const started = deferred()
		const stopped = deferred()
		state.onStop = stopped.release
		state.answer = async () => {
			started.release()
			await running.held
			return { exitCode: 143, stdout: "", stderr: "0 0" }
		}
		const abort = new AbortController()
		const pending = machine.command(
			["sleep", "30"],
			{ cwd: "/workspace", seconds: 30 },
			abort.signal,
		)
		await started.held
		abort.abort()
		await stopped.held
		running.release()
		await pending
		expect(state.users).toEqual([undefined, undefined, "agent", "agent"])
		expect(state.stopUsers).toEqual(["agent"])
		expect(state.commands[0]?.[2]).toContain("/run/checkfu-internal-calls")
		expect(state.commands[1]?.[2]).toContain("/run/checkfu-internal-calls")
		expect(state.commands[2]?.[2]).toContain("/tmp/checkfu-calls")
		expect(state.envs[2]).toMatchObject({ HOME: "/home/agent", USER: "agent", LOGNAME: "agent" })
	})

	it("commits the agent's own commands as its git identity, and as Checkfu without one", async () => {
		let identity: { readonly name: string; readonly email: string } | undefined = {
			name: "Ada Lovelace",
			email: "ada@example.com",
		}
		const { machine, state } = makeMachine(undefined, { gitIdentity: () => identity })
		state.answer = async () => ({ exitCode: 0, stdout: "", stderr: "0 0" })
		await machine.command(["git", "commit"], { cwd: "/workspace", seconds: 5 }, undefined)
		await machine.command(["true"], { cwd: "/", seconds: 5, internal: true }, undefined)
		identity = undefined
		await machine.command(["git", "commit"], { cwd: "/workspace", seconds: 5 }, undefined)
		const authored = state.envs.filter((env) => env?.["GIT_AUTHOR_NAME"] !== undefined)
		expect(authored.map((env) => [env?.["GIT_AUTHOR_NAME"], env?.["GIT_COMMITTER_EMAIL"]])).toEqual(
			[
				["Ada Lovelace", "ada@example.com"],
				["Checkfu", "agent@checkfu.com"],
				["Checkfu", "agent@checkfu.com"],
			],
		)
	})

	it("emits structured lifecycle events for start, save, restore, save failure, and replacement", async () => {
		let now = 1000
		const events: Array<WorkspaceMachineEvent> = []
		const { machine, kill, saved, state } = makeMachine(undefined, {
			now: () => now,
			onEvent: (event) => {
				events.push(event)
			},
		})
		Object.defineProperty(state, "opening", {
			get: () => {
				now += 700
				return Promise.resolve()
			},
		})

		await machine.command(["echo", "init"], { cwd: "/workspace", seconds: 5 }, undefined)
		expect(events.map((e) => e.event)).toEqual(["workspace.machine.started"])
		expect(events[0]?.fields).toMatchObject({ session_id: "sess_1", incarnation: "1" })
		expect(typeof events[0]?.fields.bytes).toBe("number")
		expect(events[0]?.fields.open_ms).toBe(700)

		now = 2000
		await machine.checkpoint()
		expect(events.at(-1)?.event).toBe("workspace.save.succeeded")
		expect(events.at(-1)?.fields).toMatchObject({
			session_id: "sess_1",
			mode: "checkpoint",
		})

		now = 3000
		await machine.sleep()
		expect(events.at(-1)?.event).toBe("workspace.save.succeeded")
		expect(events.at(-1)?.fields).toMatchObject({ mode: "sleep" })

		now = 4000
		await machine.command(["echo", "wake"], { cwd: "/workspace", seconds: 5 }, undefined)
		expect(events.at(-1)?.event).toBe("workspace.machine.restored")
		expect(events.at(-1)?.fields).toMatchObject({
			session_id: "sess_1",
			incarnation: "2",
			previous_incarnation: null,
			open_ms: 700,
		})

		now = 5000
		saved.fail = true
		await expect(machine.checkpoint()).rejects.toThrow("no room to save")
		expect(events.at(-1)).toMatchObject({
			level: "warning",
			event: "workspace.save.failed",
			fields: {
				session_id: "sess_1",
				mode: "checkpoint",
				attempt: 1,
				cause: "no room to save",
			},
		})

		now = 9500
		kill()
		await expect(
			machine.command(["echo", "after-loss"], { cwd: "/workspace", seconds: 5 }, undefined),
		).rejects.toThrow("replaced after its last save failed")
		const replaced = events.find((e) => e.event === "workspace.machine.replaced")
		expect(replaced).toMatchObject({
			level: "warning",
			event: "workspace.machine.replaced",
			fields: {
				session_id: "sess_1",
				previous_incarnation: "2",
				incarnation: "3",
				ms_since_last_save: 6500,
				previous_save_failed: true,
				failed_save_count: 1,
			},
		})
	})

	it.each([
		{
			what: "a file over the limit",
			refusal: {
				status: 413,
				code: "too_large",
				error:
					'syncer: workspace exceeds storage limits: "workspace/big.bin" is 600000000 bytes, over the 536870912-byte file limit',
			},
			told: 'The reason: "workspace/big.bin" is 600000000 bytes, over the 536870912-byte file limit. Delete it or make it smaller',
		},
		{
			what: "a full disk",
			refusal: {
				status: 500,
				code: "internal_error",
				error: "syncer: write state: no space left on device",
			},
			told: "too little free space to save the workspace. Delete files that are not needed",
		},
	])("says with the first command that is not saved how to repair $what", async (testCase) => {
		const { status, ...body } = testCase.refusal
		const client = makeWorkspaceAgentClient({
			request: async () => ({ status, body: JSON.stringify({ ok: false, ...body }) }),
		})
		const { machine, state } = makeMachine(undefined, {
			workspaceAgent: () => ({ client: () => client, refName: "refs/heads/main" }),
		})
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "built\n", stderr: "6 0" })
		const ran = () =>
			machine.command(["bash", "-c", "make"], { cwd: "/workspace", seconds: 5 }, undefined)
		expect((await ran()).content).toEqual([
			{ type: "text", text: expect.stringContaining(testCase.told) },
		])
		expect((await ran()).content).toEqual([{ type: "text", text: "built" }])
	})

	it("warns the model once after a failed save and clears the warning after a successful save", async () => {
		const textOf = (result: WorkspaceToolResult): string =>
			result.content[0]?.type === "text" ? result.content[0].text : ""
		const { machine, saved, state } = makeMachine()
		state.answer = () => Promise.resolve({ exitCode: 0, stdout: "ok\n", stderr: "3 0" })

		await machine.command(["echo", "start"], { cwd: "/workspace", seconds: 5 }, undefined)

		saved.fail = true
		await expect(machine.sleep()).rejects.toThrow("no room to save")

		const first = await machine.command(
			["echo", "one"],
			{ cwd: "/workspace", seconds: 5 },
			undefined,
		)
		expect(first.isError).toBe(false)
		expect(textOf(first)).toContain("last automatic save of this workspace failed")
		expect(textOf(first)).toContain("ok")

		const second = await machine.command(
			["echo", "two"],
			{ cwd: "/workspace", seconds: 5 },
			undefined,
		)
		expect(textOf(second)).toBe("ok")

		await expect(machine.checkpoint()).rejects.toThrow("no room to save")
		saved.fail = false
		await machine.checkpoint()
		const afterRecovery = await machine.command(
			["echo", "three"],
			{ cwd: "/workspace", seconds: 5 },
			undefined,
		)
		expect(textOf(afterRecovery)).toBe("ok")
	})

	describe("a save that runs out of time", () => {
		const TIMED_OUT = "Workspace checkpoint timed out."
		const textOf = (result: WorkspaceToolResult): string =>
			result.content[0]?.type === "text" ? result.content[0].text : ""
		const start = async () => {
			const events: Array<WorkspaceMachineEvent> = []
			const made = makeMachine(undefined, {
				onEvent: (event) => {
					events.push(event)
				},
			})
			made.state.answer = () => Promise.resolve({ exitCode: 0, stdout: "ok\n", stderr: "3 0" })
			const say = async (): Promise<string> =>
				textOf(await made.machine.command(["echo"], { cwd: "/workspace", seconds: 5 }, undefined))
			const timeOut = async (): Promise<void> => {
				made.state.packing = new Promise<void>(() => {})
				const budget = new AbortController()
				const saving = made.machine.checkpoint(budget.signal)
				await pause(10)
				budget.abort(new Error(TIMED_OUT))
				await expect(saving).rejects.toThrow()
				made.state.packing = Promise.resolve()
			}
			await say()
			return { ...made, events, say, timeOut }
		}
		const failures = (events: ReadonlyArray<WorkspaceMachineEvent>) =>
			events.filter((event) => event.event === "workspace.save.failed")

		it("is recorded as a failed save, and the model is told once", async () => {
			const { events, say, timeOut, savedContent } = await start()
			await timeOut()
			expect(savedContent()).toBeUndefined()
			expect(failures(events)).toMatchObject([
				{
					level: "warning",
					fields: { session_id: "sess_1", mode: "checkpoint", attempt: 1, cause: TIMED_OUT },
				},
			])
			expect(await say()).toContain("last automatic save of this workspace failed")
			expect(await say()).toBe("ok")
		})

		it("is recorded when the time ran out before the save began", async () => {
			const { machine, events } = await start()
			await expect(machine.checkpoint(AbortSignal.abort(new Error(TIMED_OUT)))).rejects.toThrow(
				TIMED_OUT,
			)
			expect(failures(events)).toMatchObject([{ fields: { attempt: 1, cause: TIMED_OUT } }])
		})

		it("makes the replacement notice say that recent changes were lost", async () => {
			const { events, say, timeOut, kill } = await start()
			await timeOut()
			kill()
			await expect(say()).rejects.toThrow("replaced after its last save failed")
			expect(events.find((event) => event.event === "workspace.machine.replaced")).toMatchObject({
				fields: { previous_save_failed: true, failed_save_count: 1 },
			})
		})

		it("is forgotten once a later save succeeds", async () => {
			const { machine, events, say, timeOut, kill, savedContent, state } = await start()
			await timeOut()
			await timeOut()
			expect(failures(events).map((event) => event.fields["attempt"])).toEqual([1, 2])
			state.disk!.content = "saved in time"
			await machine.checkpoint()
			expect(savedContent()).toBe("saved in time")
			expect(await say()).toBe("ok")
			kill()
			await expect(say()).rejects.toThrow("restored from the last save")
		})
	})

	describe("a save before sleep that keeps failing", () => {
		const IDLE_MS = 600_000
		const start = async () => {
			const events: Array<WorkspaceMachineEvent> = []
			const made = makeMachine(undefined, {
				onEvent: (event) => {
					events.push(event)
				},
			})
			await made.content(made.machine)
			made.state.disk!.content = "first"
			await made.machine.sleep()
			await made.content(made.machine)
			made.state.disk!.content = "second"
			made.saved.fail = true
			const failing = async (times: number): Promise<ReadonlyArray<number>> => {
				const waits: Array<number> = []
				for (let attempt = 0; attempt < times; attempt += 1) {
					await expect(made.machine.sleep()).rejects.toThrow("no room to save")
					waits.push(made.machine.sleepRetryMs(IDLE_MS))
				}
				return waits
			}
			const abandoned = () => events.filter((event) => event.event === "workspace.save.abandoned")
			return { ...made, failing, abandoned }
		}

		it("is tried a few times, further apart each time, and then the machine is let go", async () => {
			const { machine, state, saved, content, savedContent, failing, abandoned } = await start()
			expect(machine.sleepRetryMs(IDLE_MS)).toBe(IDLE_MS)
			expect(await failing(3)).toEqual([60_000, 120_000, 240_000])
			expect(machine.sleepRetryMs(90_000)).toBe(90_000)
			expect([state.disk?.content, state.removed, abandoned()]).toEqual(["second", 1, []])
			expect(await machine.sleep()).toBe(true)
			expect([state.disk, state.removed, savedContent()]).toEqual([undefined, 2, "first"])
			expect(abandoned()).toMatchObject([
				{
					level: "error",
					fields: {
						session_id: "sess_1",
						attempts: 4,
						cause: "no room to save",
						message: expect.stringContaining(
							"Changes since the last successful save were not saved",
						),
					},
				},
			])
			expect(machine.sleepRetryMs(IDLE_MS)).toBe(IDLE_MS)
			expect(await machine.sleep()).toBe(false)
			saved.fail = false
			await expect(content(machine)).rejects.toThrow("replaced after its last save failed")
			expect(await content(machine)).toBe("first")
		})

		it("is counted from the start again after a save succeeds", async () => {
			const { machine, state, saved, content, savedContent, failing, abandoned } = await start()
			await failing(3)
			saved.fail = false
			await machine.checkpoint()
			expect(machine.sleepRetryMs(IDLE_MS)).toBe(IDLE_MS)
			saved.fail = true
			await failing(3)
			saved.fail = false
			expect(await machine.sleep()).toBe(true)
			expect([state.removed, savedContent(), abandoned()]).toEqual([2, "second", []])
			expect(await content(machine)).toBe("second")
			saved.fail = true
			expect(await failing(1)).toEqual([60_000])
			expect(state.disk).toBeDefined()
		})
	})
})

describe("machine time", () => {
	it("reports how long each operation ran in the ready machine, a failed one too, and not the start", async () => {
		let at = 1000
		const ran: Array<readonly [number, number]> = []
		const { machine, state } = makeMachine(undefined, {
			now: () => at,
			ran: (startedAt, ms) => ran.push([startedAt, ms]),
		})
		state.opening = Promise.resolve().then(() => {
			at += 5000
		})
		const spend = (ms: number, fail = false) =>
			machine.inMachine(() =>
				Effect.suspend(() => {
					at += ms
					return fail ? Effect.die(new Error("timed out")) : Effect.void
				}),
			)
		await spend(40)
		await expect(spend(7, true)).rejects.toThrow("timed out")
		expect(ran).toEqual([
			[6000, 40],
			[6040, 7],
		])
	})

	it("reports the machine's start and setup as the setup time of the command that waited for it, apart from its own", async () => {
		let at = 1000
		const events: Array<WorkspaceMachineEvent> = []
		const { machine, state } = makeMachine(undefined, {
			now: () => at,
			ran: noteMachineTime,
			setup: () => ({ script: "true" }),
			onEvent: (event) => {
				events.push(event)
			},
		})
		Object.defineProperty(state, "opening", {
			get: () => {
				at += 5000
				return Promise.resolve()
			},
		})
		state.answer = () => {
			at += state.commands.at(-1)?.includes(SETUP_DRIVER) === true ? 20_000 : 30
			return Promise.resolve({ exitCode: 0, stdout: "", stderr: "0" })
		}
		const timed = await withCallSignal(new AbortController().signal, async () => {
			await machine.command(["true"], { cwd: "/workspace", seconds: 5 }, undefined)
			return machineTime()
		})
		expect(timed).toEqual({
			started_at: "1970-01-01T00:00:01.000Z",
			duration_ms: 30,
			setup_ms: 25_000,
		})
		const again = await withCallSignal(new AbortController().signal, async () => {
			await machine.command(["true"], { cwd: "/workspace", seconds: 5 }, undefined)
			return machineTime()
		})
		expect(again).toEqual({ started_at: new Date(at - 30).toISOString(), duration_ms: 30 })
		expect(events.filter(({ event }) => event === "workspace.machine.set_up")).toMatchObject([
			{ level: "info", fields: { session_id: "sess_1", duration_ms: 20_000, ok: true } },
		])
	})

	it("adds up one tool call's operations, apart from another call's and from work outside a call", async () => {
		const { signal } = new AbortController()
		noteMachineTime(1, 5)
		const call = (startedAt: number, ms: number) =>
			withCallSignal(signal, async () => {
				await pause(1)
				await withCallSignal(signal, async () => {
					noteMachineTime(startedAt, ms)
				})
				noteMachineTime(startedAt + ms, 1)
				return machineTime()
			})
		const none = withCallSignal(signal, async () => machineTime())
		expect(await Promise.all([call(1000, 20), call(2000, 30), none])).toEqual([
			{ started_at: "1970-01-01T00:00:01.000Z", duration_ms: 21 },
			{ started_at: "1970-01-01T00:00:02.000Z", duration_ms: 31 },
			undefined,
		])
	})
})
it.each(["checkpoint", "sleep", "published", "cleanup", "crash", "absent", "unavailable"])(
	"restores the last published workspace after %s",
	async (scenario) => {
		const sql = makeTestDoSql()
		try {
			const open = () => makeRepoWorkspaceDisk(sql.sql)
			let disk = open()
			let available = false
			let fail = false
			let committed = ""
			const client = makeWorkspaceAgentClient({
				request: async ({ path }) => {
					if (path === "/commit") {
						if (fail) {
							return { status: 502, body: "unavailable" }
						}
						committed = state.disk!.content
						return {
							status: 200,
							body: JSON.stringify({
								commit_id: "c1",
								ref: "refs/heads/main",
								changed_files: 1,
								deleted_files: 0,
								uploaded_blobs: 1,
								hashed_files: 1,
								total_files: 1,
								scan_ms: 1,
								commit_ms: 1,
							}),
						}
					}
					if (path === "/hydrate") {
						state.disk!.content = committed
						return {
							status: 200,
							body: JSON.stringify({
								commit_id: "c1",
								ref: "refs/heads/main",
								target_dir: "/workspace",
								total_files: 1,
								downloaded_files: 1,
								skipped_files: 0,
								removed_files: 0,
								bytes_downloaded: 1,
								duration_ms: 1,
							}),
						}
					}
					throw new Error(path)
				},
			})
			const { machine, state, content, again, kill, kept } = makeMachine(undefined, {
				workspaceAgent: () =>
					available ? { client: () => client, refName: "refs/heads/main" } : undefined,
				disk: {
					headCommitId: () => disk.headCommitId(),
					read: () => disk.read(),
					replace: (archive) => disk.replace(archive),
				},
			})
			await content(machine)
			state.disk!.content = "older archive"
			await machine.checkpoint()
			available = true
			state.disk!.content = "A"
			await machine.checkpoint()
			expect(committed).toBe("A")
			state.disk!.content = "B"
			fail = true
			if (scenario === "absent") {
				available = false
			}
			let atPublication: Map<string, unknown> | undefined
			if (scenario === "crash") {
				vi.spyOn(disk.repo, "collectGarbage").mockImplementationOnce(async () => {
					atPublication = new Map(kept)
					throw new Error("crash")
				})
				await expect(machine.checkpoint()).rejects.toThrow("crash")
				kept.clear()
				for (const [key, value] of atPublication!) {
					kept.set(key, value)
				}
			} else if (scenario === "cleanup") {
				vi.spyOn(disk.repo, "collectGarbage").mockRejectedValueOnce(new Error("cleanup"))
				await expect(machine.checkpoint()).rejects.toThrow("cleanup")
			} else if (scenario === "published" || scenario === "absent") {
				await machine.sleep()
			} else {
				vi.spyOn(disk.repo, "putBlob").mockRejectedValue(new Error("no room"))
				if (scenario === "sleep") {
					for (let i = 0; i < 3; i++) {
						await expect(machine.sleep()).rejects.toThrow("no room")
					}
					expect(await machine.sleep()).toBe(true)
				} else {
					await expect(machine.checkpoint()).rejects.toThrow("no room")
				}
			}
			kill()
			disk = open()
			available = scenario !== "unavailable"
			const restarted = again()
			if (!available) {
				await expect(content(restarted)).rejects.toThrow(/agent/u)
				available = true
			}
			if (scenario !== "published" && scenario !== "absent") {
				await expect(content(restarted)).rejects.toThrow(/replaced|went away/u)
			}
			expect(await content(restarted)).toBe(
				["published", "absent", "cleanup", "crash"].includes(scenario) ? "B" : "A",
			)
			fail = false
			state.disk!.content = "C"
			await restarted.sleep()
			expect(await content(again())).toBe("C")
		} finally {
			sql.close()
		}
	},
)
