import { setTimeout } from "node:timers/promises"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { afterEach, vi } from "vitest"
import type { Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import type { MachineUse } from "../src/Workspace/MachineUse.ts"
import { PROCESS_DIRECTORY, PROCESS_TIMES_SCRIPT } from "../src/Workspace/ProcessTools.ts"
import type { SessionWorkspaceShape } from "../src/Workspace/SessionWorkspace.do.ts"
import type { ProcessAnswer } from "../src/Workspace/WorkspaceShapes.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const BEGAN = 1_800_000_000_000
const TURN = { turn: 1 }

interface FakeProcess {
	readonly from: number
	/** When it ends by itself; it runs on without one. */
	to?: number
}

/** A session whose machine is awake, on a clock that only the test moves. */
const awakeSession = async (sessionId: string) => {
	vi.useFakeTimers({ toFake: ["Date"], now: BEGAN })
	const machine = {
		up: true,
		answers: true,
		commandMs: 0,
		processes: [] as Array<FakeProcess>,
		/** How long the next process runs. */
		runsFor: undefined as number | undefined,
	}
	const api = { paused: false, reportsToFail: 0 }
	const uses: Array<MachineUse> = []
	const wakes: Array<{ readonly text: string; readonly up: boolean }> = []
	const ago = (at: number) => Math.round((Date.now() - at) / 1000)
	const answer = (script: string): string => {
		if (script === PROCESS_TIMES_SCRIPT) {
			return machine.processes
				.map(({ from, to }) =>
					to === undefined || to > Date.now()
						? `running ${ago(from)} 0`
						: `ended ${ago(from)} ${ago(to)}`,
				)
				.join("\n")
		}
		vi.setSystemTime(Date.now() + machine.commandMs)
		if (script.includes("mkfifo") && script.includes(PROCESS_DIRECTORY)) {
			const from = Date.now()
			machine.processes.push({
				from,
				...(machine.runsFor === undefined ? {} : { to: from + machine.runsFor }),
			})
			return "started"
		}
		if (script.includes("offset=$2")) {
			const to = machine.processes[0]?.to
			return to === undefined || to > Date.now() ? "running 0 0\n" : "exited 3 0 0\n"
		}
		return script.includes("kill -KILL") ? "missing" : script.includes("tar -c") ? "1\n" : ""
	}
	const sandboxes: (typeof Sandboxes)["Service"] = {
		open: () =>
			Effect.succeed({
				incarnation: "1",
				exec: (command: string | ReadonlyArray<string>) =>
					Effect.sync(() => {
						const script = typeof command === "string" ? command : (command[2] ?? "")
						return machine.answers || script !== PROCESS_TIMES_SCRIPT
							? { exitCode: 0, stdout: answer(script), stderr: "0" }
							: { exitCode: 1, stdout: "", stderr: "" }
					}),
				readFile: () => Effect.succeed(new Uint8Array([1])),
				readTextFile: () => Effect.succeed(""),
				writeFile: () => Effect.void,
			}),
		remove: () =>
			Effect.sync(() => {
				machine.up = false
			}),
	}
	const harness = makeWorkspaceHarness(sessionId, {
		sandboxes,
		api: {
			artifactMounts: async () => [],
			memoryMounts: async () => [],
			newWorkPaused: async () => api.paused,
			wakeSession: async (_: string, { text }: { readonly text: string }) => {
				wakes.push({ text, up: machine.up })
				return true
			},
			reportMachineTime: async (_: string, use: MachineUse) => {
				if (api.reportsToFail > 0) {
					api.reportsToFail -= 1
					throw new Error("The session did not answer.")
				}
				uses.push(use)
			},
		},
	})
	harness.kv.set("machine", { phase: "awake", incarnation: "1", notice: false })
	harness.kv.set("environment-config", {
		turn: 1,
		config: { type: "cloud", networking: { type: "unrestricted" } },
		environment_id: "env_1",
	})
	const workspace = await harness.boot()
	/** Lets what an alarm or a call started in the background finish. */
	const settle = () => setTimeout(2)
	return {
		machine,
		api,
		uses,
		wakes,
		workspace,
		/** A command that takes `ms` in the machine. */
		command: async (ms: number) => {
			machine.commandMs = ms
			const ran = await Effect.runPromise(
				workspace.runTool({ id: "call_1", name: "bash", arguments: { command: "make" } }, TURN, 1),
			)
			machine.commandMs = 0
			expect(ran).toMatchObject({ isError: false, machine: { duration_ms: expect.any(Number) } })
			return ran.machine?.duration_ms ?? 0
		},
		tool: (name: string, args: Record<string, string | boolean>) =>
			Effect.runPromise(workspace.runTool({ id: "call_1", name, arguments: args }, TURN, 1)),
		process: (call: Parameters<SessionWorkspaceShape["process"]>[1]) =>
			Effect.runPromise(workspace.process(TURN, call)),
		/** Runs each alarm at its time until `at`, and `every` so often between them. */
		until: async (
			at: number,
			every?: { readonly ms: number; readonly run: () => Promise<ProcessAnswer> },
		) => {
			let next = every === undefined ? Number.POSITIVE_INFINITY : Date.now() + every.ms
			for (;;) {
				await settle()
				const alarm = harness.nextAlarmAt() ?? Number.POSITIVE_INFINITY
				if (Math.min(alarm, next) > at) {
					break
				}
				vi.setSystemTime(Math.max(Date.now(), Math.min(alarm, next)))
				if (every !== undefined && next <= alarm) {
					next += every.ms
					await every.run()
				} else {
					await harness.runAlarms()
				}
			}
			vi.setSystemTime(Math.max(Date.now(), at))
		},
		/** Milliseconds reported for `reason`. */
		reported: (reason: MachineUse["reason"]) =>
			uses.reduce((sum, use) => sum + (use.reason === reason ? use.machine.duration_ms : 0), 0),
		[Symbol.dispose]: () => harness[Symbol.dispose](),
	}
}

afterEach(() => {
	vi.useRealTimers()
})

describe("a machine that background processes keep awake", { timeout: 30_000 }, () => {
	it("reports the whole time one runs, once, and stops it at the limit", async () => {
		using session = await awakeSession("sess_left_running")
		await session.tool("process_start", { command: "serve" })
		await session.until(BEGAN + 5 * HOUR)
		expect(session.machine.up).toBe(true)
		expect(session.reported("background_process")).toBe(5 * HOUR)
		await session.until(BEGAN + 8 * HOUR)
		expect(session.machine.up).toBe(false)
		expect(session.reported("background_process")).toBe(6 * HOUR)
		expect(new Set(session.uses.map(({ id }) => id)).size).toBe(session.uses.length)
	})

	it("ends within one idle check of a pause, also while the session waits for it", async () => {
		using session = await awakeSession("sess_waits")
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		await session.until(BEGAN + 20 * MINUTE)
		session.api.paused = true
		await session.until(BEGAN + HOUR)
		expect(session.machine.up).toBe(false)
		expect(session.reported("background_process")).toBe(30 * MINUTE)
	})

	it("sleeps on time however often it is only looked at, and does not lose the time between looks", async () => {
		using idle = await awakeSession("sess_looked_at")
		await idle.command(1000)
		await idle.until(BEGAN + HOUR, {
			ms: 9 * MINUTE,
			run: () => idle.process({ type: "stop", id: "p000000000000" }),
		})
		expect(idle.machine.up).toBe(false)
		expect(idle.reported("background_process")).toBe(0)

		using session = await awakeSession("sess_polled")
		await session.tool("process_start", { command: "serve" })
		await session.until(BEGAN + 4 * HOUR, {
			ms: 9 * MINUTE,
			run: () => session.process({ type: "list" }),
		})
		expect(session.reported("background_process")).toBe(4 * HOUR)
	})

	it("reports a process that ended between two checks for just the time it ran", async () => {
		using session = await awakeSession("sess_short")
		session.machine.runsFor = 7 * MINUTE
		await session.tool("process_start", { command: "build" })
		await session.until(BEGAN + HOUR)
		expect(session.reported("background_process")).toBe(7 * MINUTE)
		expect(session.machine.up).toBe(false)
	})

	it("tells the session how a process ended before the machine sleeps, and leaves its output there to read", async () => {
		using session = await awakeSession("sess_ends_before_sleep")
		session.machine.runsFor = 10 * MINUTE + 3000
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		await session.until(BEGAN + 7000)
		await session.command(0)
		await session.until(BEGAN + HOUR)
		expect(session.wakes).toEqual([
			{ text: expect.stringContaining("exited with code 3"), up: true },
		])
		expect(session.machine.up).toBe(false)
	})

	it("counts a long command and a process beside it once", async () => {
		using session = await awakeSession("sess_beside")
		await session.tool("process_start", { command: "serve" })
		const inCommand = await session.command(5 * MINUTE)
		expect(inCommand).toBeGreaterThanOrEqual(5 * MINUTE)
		await session.until(BEGAN + HOUR + inCommand)
		expect(session.reported("background_process")).toBe(HOUR)
	})

	it("reports nothing for a machine that does not answer, and lets it sleep", async () => {
		using session = await awakeSession("sess_silent")
		await session.command(1000)
		session.machine.answers = false
		await session.until(BEGAN + HOUR)
		expect(session.uses).toEqual([])
		expect(session.machine.up).toBe(false)
	})

	it("reports what is left when the session is archived, though the first try fails", async () => {
		using session = await awakeSession("sess_archived")
		await session.tool("process_start", { command: "serve" })
		await session.until(BEGAN + 5 * MINUTE)
		session.api.reportsToFail = 1
		await Effect.runPromise(session.workspace.discard("sess_archived"))
		expect(session.reported("background_process")).toBe(5 * MINUTE)
		expect(session.machine.up).toBe(false)
	})
})
