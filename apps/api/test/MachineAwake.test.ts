import { setTimeout } from "node:timers/promises"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { afterEach, vi } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import type { Sandbox, Sandboxes } from "../src/Sandbox/Sandboxes.ts"
import type { RunnerSilence } from "../src/SelfHosted/RunnerContact.ts"
import type { MachineUse } from "../src/Workspace/MachineUse.ts"
import {
	PROCESS_DIRECTORY,
	PROCESS_STOP_SCRIPT,
	PROCESS_TIMES_SCRIPT,
} from "../src/Workspace/ProcessTools.ts"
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
const NO_HOST = new SandboxError({ message: "No runner is polling." })

interface FakeProcess {
	readonly from: number
	/** When it ends by itself; it runs on without one. */
	to?: number
}

/** A session whose machine is awake, on a clock that only the test moves. */
const awakeSession = async (sessionId: string, phase: "awake" | "asleep" = "awake") => {
	vi.useFakeTimers({ toFake: ["Date"], now: BEGAN })
	const machine = {
		up: true,
		answers: true,
		/** Holds the next open until it resolves. */
		opens: Promise.resolve(),
		probe: () => Promise.resolve(),
		beforeScript: (_script: string) => Promise.resolve(),
		/** Whether anything can be asked of the machine's host. */
		reachable: true,
		incarnation: 1,
		reads: 0,
		afterProbe: (): void => {},
		opened: 0,
		commandMs: 0,
		/** What its self-hosted runner's environment says of the runner's silence. */
		silence: null as RunnerSilence | null,
		/** What the script that starts a process prints. */
		startAnswer: "started",
		/** What happens while the next command runs. */
		during: () => {},
		processes: [] as Array<FakeProcess>,
		/** How many processes it was told to stop. */
		stopped: 0,
		/** How long the next process runs. */
		runsFor: undefined as number | undefined,
	}
	const api = {
		paused: false,
		acceptWake: true,
		reportsToFail: 0,
		resultTakenBy: null as "automation" | "parent" | null,
	}
	const uses: Array<MachineUse> = []
	const wakes: Array<string> = []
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
		machine.during()
		if (script.includes("mkfifo") && script.includes(PROCESS_DIRECTORY)) {
			const from = Date.now()
			machine.processes.push({
				from,
				...(machine.runsFor === undefined ? {} : { to: from + machine.runsFor }),
			})
			return machine.startAnswer
		}
		if (script === PROCESS_STOP_SCRIPT) {
			machine.stopped += 1
			machine.processes.pop()
			return "stopped"
		}
		if (script.includes("offset=$2")) {
			machine.reads += 1
			if (machine.incarnation !== 1) {
				return "ended 0 0\n"
			}
			const [last] = machine.processes.slice(-1)
			if (last === undefined) {
				return "missing"
			}
			return last?.to !== undefined && last.to <= Date.now() ? "exited 3 0 0\n" : "running 0 0\n"
		}
		return script.includes("kill -KILL") ? "missing" : script.includes("tar -c") ? "1\n" : ""
	}
	const sandbox = (): Sandbox => ({
		incarnation: String(machine.incarnation),
		exec: (command: string | ReadonlyArray<string>) =>
			Effect.promise(async () => {
				const script = typeof command === "string" ? command : (command[2] ?? "")
				await machine.beforeScript(script)
				if (command[4] === "list") {
					return { exitCode: 0, stdout: "[]", stderr: "" }
				}
				return machine.answers || script !== PROCESS_TIMES_SCRIPT
					? { exitCode: 0, stdout: answer(script), stderr: "0" }
					: { exitCode: 1, stdout: "", stderr: "" }
			}),
		readFile: () => Effect.succeed(new Uint8Array([1])),
		readTextFile: () => Effect.succeed(""),
		writeFile: () => Effect.void,
	})
	const sandboxes: (typeof Sandboxes)["Service"] = {
		open: () =>
			Effect.suspend((): Effect.Effect<Sandbox, SandboxError> => {
				machine.opened += 1
				return machine.reachable
					? Effect.as(
							Effect.promise(() => machine.opens),
							sandbox(),
						)
					: Effect.fail(NO_HOST)
			}),
		remove: () =>
			Effect.suspend(() => {
				if (!machine.reachable) {
					return Effect.fail(NO_HOST)
				}
				machine.up = false
				return Effect.void
			}),
		gone: (_, incarnation) =>
			machine.reachable
				? Effect.promise(async () => {
						await machine.probe()
						const gone = incarnation !== String(machine.incarnation)
						machine.afterProbe()
						return gone
					})
				: Effect.fail(NO_HOST),
		silence: Effect.sync(() => machine.silence),
	}
	const harness = makeWorkspaceHarness(sessionId, {
		sandboxes,
		api: {
			artifactMounts: async () => [],
			memoryMounts: async () => [],
			newWorkPaused: async () => api.paused,
			resultTakenBy: async () => api.resultTakenBy,
			wakeSession: async (_: string, wake: { readonly text: string }) => {
				wakes.push(wake.text)
				return api.acceptWake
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
	harness.kv.set("machine", { phase, incarnation: phase === "awake" ? "1" : "", notice: false })
	harness.kv.set("environment-config", {
		turn: 1,
		config: { type: "cloud", networking: { type: "unrestricted" } },
		environment_id: "env_1",
	})
	let workspace = await harness.boot()
	/** Lets what an alarm or a call started in the background finish. */
	const settle = () => setTimeout(2)
	return {
		machine,
		api,
		uses,
		wakes,
		get workspace() {
			return workspace
		},
		restart: async () => {
			workspace = await harness.boot()
		},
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
		/** The state a deploy finds when the last release kept no record of an awake machine. */
		forgetOwner: () => {
			const key = "waking-processes"
			const held = harness.kv.get(key) as Array<{ incarnation?: string }>
			for (const process of held) {
				delete process.incarnation
			}
			harness.kv.set(key, held)
		},
		forgetRecord: () => harness.kv.delete("awake-machine"),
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
	it.each([2, 3])("keeps work admitted during idle probe %i alive", async (probe) => {
		using session = await awakeSession("sess_during_idle")
		await session.command(0)
		const waiting = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let checks = 0
		session.machine.probe = async () => {
			if (++checks === probe) {
				waiting.resolve()
				await release.promise
			}
		}
		const idle = session.until(BEGAN + 10 * MINUTE + 50)
		await waiting.promise
		try {
			session.machine.runsFor = 2 * MINUTE
			expect(
				await session.tool("process_start", { command: "build", wake_on_exit: true }),
			).toMatchObject({ isError: false })
		} finally {
			release.resolve()
		}
		await idle
		await session.until(BEGAN + 11 * MINUTE)
		expect(session.machine.up).toBe(true)
		expect(session.wakes).toEqual([])
		await session.until(BEGAN + 13 * MINUTE)
		expect(session.wakes).toHaveLength(1)
		expect(session.wakes[0]).toContain("exited with code 3")
		await session.until(BEGAN + 25 * MINUTE)
		expect(session.machine.up).toBe(false)
	})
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

	it("does not call a machine working whose runner no longer calls", async () => {
		using session = await awakeSession("sess_runner_gone")
		const read = () => Effect.runPromise(session.workspace.machineStatus("sess_runner_gone"))
		await session.tool("process_start", { command: "serve" })
		session.machine.reachable = false
		session.machine.answers = false
		expect(await read()).toMatchObject({ machine: { state: "awake" }, working: true })
		session.machine.silence = { seenAt: BEGAN }
		expect(await read()).toEqual({
			services: [],
			machine: { state: "unknown", seenAt: BEGAN },
			working: false,
		})
		session.machine.silence = null
		expect(await read()).toMatchObject({ machine: { state: "awake" }, working: true })
	})

	it("says what keeps the machine up and when it stops, without keeping it up", async () => {
		using session = await awakeSession("sess_says")
		const read = () => Effect.runPromise(session.workspace.machineStatus("sess_says"))
		await session.command(1000)
		const idle = await read()
		expect(idle).toEqual({
			services: [],
			machine: {
				state: "awake",
				reason: "idle_timer",
				sleepsAt: BEGAN + 1000 + 10 * MINUTE,
			},
			working: false,
		})

		session.machine.runsFor = 30 * MINUTE
		await session.tool("process_start", { command: "build" })
		const started = Date.now()
		await session.until(started + 20 * MINUTE)
		expect(await read()).toMatchObject({
			machine: { reason: "background_process", sleepsAt: started + 6 * HOUR },
			working: true,
		})
		vi.setSystemTime(started + 31 * MINUTE)
		expect(await read()).toMatchObject({ machine: { reason: "idle_timer" }, working: false })
		await session.until(started + HOUR)
		expect(session.machine.up).toBe(false)
		expect(await read()).toEqual({
			services: [],
			machine: { state: "asleep" },
			working: false,
		})
	})

	it("says that a machine starts while it starts ahead of the first command", async () => {
		using session = await awakeSession("sess_prewarm", "asleep")
		const read = () => Effect.runPromise(session.workspace.machineStatus("sess_prewarm"))
		const opens = Promise.withResolvers<void>()
		session.machine.opens = opens.promise
		const started = Effect.runPromise(session.workspace.prewarm(TURN, "on_tool_call"))
		await vi.waitFor(() => expect(session.machine.opened).toBe(1))
		expect(await read()).toEqual({
			services: [],
			machine: { state: "awake", reason: "command", sleepsAt: null },
			working: true,
		})
		opens.resolve()
		await started
		expect(await read()).toMatchObject({
			machine: { state: "awake", reason: "idle_timer" },
			working: false,
		})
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

	it.each([
		["the turn is interrupted", ({ interrupt }: SessionWorkspaceShape) => interrupt(TURN)],
		["its caller stops it", ({ stopTask }: SessionWorkspaceShape) => stopTask(TURN, 1)],
		["the session is archived", ({ discard }: SessionWorkspaceShape) => discard("sess_cut_off")],
	] as const)(
		"records the time of a command once when %s in the middle of it",
		async (_, cutOff) => {
			using session = await awakeSession("sess_cut_off")
			let ended = Promise.resolve()
			session.machine.commandMs = 15_000
			session.machine.during = () => {
				session.machine.during = () => {}
				session.machine.commandMs = 0
				ended = Effect.runPromise(cutOff(session.workspace))
			}
			const answered = await session.tool("bash", { command: "sleep 300" }).catch(() => undefined)
			await ended
			await session.until(Date.now() + 2 * MINUTE)
			expect(answered ?? {}).not.toHaveProperty("machine")
			expect(session.uses.map(({ reason, machine }) => [reason, machine.duration_ms])).toEqual([
				["interrupted_call", 15_000],
			])
		},
	)

	it("stops what an interrupted turn left running, and starts no turn for it", async () => {
		using session = await awakeSession("sess_stopped_turn")
		session.machine.runsFor = 10 * MINUTE
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		await Effect.runPromise(session.workspace.interrupt(TURN))
		await session.until(BEGAN + HOUR)
		expect(session.machine.stopped).toBe(1)
		expect(session.wakes).toEqual([])
		expect(session.machine.up).toBe(false)
	})

	it("holds no wake in a turn whose result an automation or a parent agent takes", async () => {
		using session = await awakeSession("sess_step")
		for (const taker of ["automation", "parent"] as const) {
			session.api.resultTakenBy = taker
			const refused = await session.tool("process_start", { command: "build", wake_on_exit: true })
			expect(refused).toMatchObject({ isError: true })
			expect(JSON.stringify(refused)).toContain("takes the result of this turn")
			expect(session.machine.processes).toEqual([])
		}
	})

	it.each(["legacy", "current"])(
		"waits through runner outages after a %s restart",
		async (version) => {
			using session = await awakeSession("sess_wait_runner")
			session.machine.runsFor = 1000
			await session.tool("process_start", { command: "build", wake_on_exit: true })
			if (version === "legacy") {
				session.forgetOwner()
			}
			session.machine.reachable = false
			await session.restart()
			await session.until(BEGAN + 16_000)
			expect(session.wakes).toEqual([])
			session.machine.reachable = true
			await session.until(BEGAN + MINUTE)
			expect(session.wakes).toEqual([expect.stringContaining("exited with code 3")])
		},
	)

	it("does not stop a restored PID on another machine", async () => {
		using session = await awakeSession("sess_lost_stop")
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		session.machine.incarnation = 2
		await Effect.runPromise(session.workspace.interrupt(TURN))
		await session.restart()
		await session.until(BEGAN + MINUTE)
		expect(session.machine.stopped).toBe(0)
		expect(session.wakes).toEqual([])
	})

	it("rejects a replacement attached after the runner probe", async () => {
		using session = await awakeSession("sess_lost_attach")
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		await session.restart()
		session.machine.afterProbe = () => {
			session.machine.incarnation = 2
		}
		await session.until(BEGAN + MINUTE)
		expect(session.machine.reads).toBe(0)
		expect(session.wakes).toEqual([expect.stringContaining("ended when the machine stopped")])
	})

	it("reports loss without opening a replacement to check a restored PID", async () => {
		using session = await awakeSession("sess_lost_process")
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		const { opened, reads } = session.machine
		session.machine.incarnation = 2
		await session.restart()
		await session.until(BEGAN + MINUTE)
		expect.soft(session.wakes).toEqual([expect.stringContaining("ended when the machine stopped")])
		expect(session.machine).toMatchObject({ opened, reads })
	})

	it("tells the session how a process ended before it stops the machine", async () => {
		using session = await awakeSession("sess_told_first")
		// It ends between the last look at it, at 10:00, and the idle check at 10:08.
		session.machine.runsFor = 10 * MINUTE + 5000
		await session.tool("process_start", { command: "build", wake_on_exit: true })
		await session.command(8000)
		await session.until(BEGAN + HOUR)
		expect(session.wakes).toHaveLength(1)
		expect(session.wakes[0]).toContain("exited with code 3.")
		expect(session.machine.up).toBe(false)
	})

	it("says why a process did not start, and nothing when it cannot know", async () => {
		const start = { type: "start", command: "npm test", maxSeconds: 3600 } as const
		using asleep = await awakeSession("sess_no_start", "asleep")
		asleep.machine.reachable = false
		expect(await asleep.process(start)).toEqual({
			type: "unavailable",
			reason: "No runner is polling.",
		})
		asleep.machine.reachable = true
		asleep.api.paused = true
		expect(await asleep.process(start)).toEqual({ type: "paused" })
		asleep.api.paused = false
		expect(await asleep.process(start)).toMatchObject({ type: "started" })

		using silent = await awakeSession("sess_silent_runner")
		silent.machine.silence = { seenAt: BEGAN }
		expect(await silent.process(start)).toMatchObject({
			type: "unavailable",
			reason: expect.stringContaining("No runner is polling"),
		})
		expect(silent.machine.processes).toEqual([])

		using replaced = await awakeSession("sess_replaced")
		replaced.machine.incarnation = 2
		expect(await replaced.process(start)).toMatchObject({
			type: "refused",
			message: expect.stringMatching(
				/^This call was not run\. The session's machine was replaced/u,
			),
		})
		expect(replaced.machine.processes).toEqual([])

		using lost = await awakeSession("sess_lost_answer")
		lost.machine.startAnswer = ""
		await expect(lost.process(start)).rejects.toThrow("may be running")

		using cutOff = await awakeSession("sess_paused_meanwhile")
		cutOff.machine.during = () => {
			cutOff.machine.incarnation = 2
			cutOff.api.paused = true
			throw new Error("Network connection lost.")
		}
		await expect(cutOff.process(start)).rejects.toThrow(
			/^This call may not have finished: .* workspace_paused: /u,
		)
	})

	it("gives up on a report that fails three times, so that an archive can end", async () => {
		using session = await awakeSession("sess_unreported")
		await session.process({ type: "start", command: "npm test", maxSeconds: 3600 })
		vi.setSystemTime(Date.now() + MINUTE)
		session.api.reportsToFail = 3
		await Effect.runPromise(session.workspace.discard("sess_unreported"))
		expect(session.api.reportsToFail).toBe(0)
		expect(session.uses).toEqual([])
		expect(session.machine.up).toBe(false)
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

	it("counts a long command and a process beside it once", async () => {
		using session = await awakeSession("sess_beside")
		await session.tool("process_start", { command: "serve" })
		const inCommand = await session.command(5 * MINUTE)
		expect(inCommand).toBeGreaterThanOrEqual(5 * MINUTE)
		await session.until(BEGAN + HOUR + inCommand)
		expect(session.reported("background_process")).toBe(HOUR)
	})

	it("reports the whole time between two looks that both saw one running, whatever start time it shows", async () => {
		using session = await awakeSession("sess_moving_start")
		await session.tool("process_start", { command: "serve" })
		await session.until(BEGAN + 11 * MINUTE)
		expect(session.reported("background_process")).toBe(10 * MINUTE)
		session.machine.processes = [
			{
				get from() {
					return Date.now()
				},
			},
		]
		await session.until(BEGAN + 2 * HOUR)
		expect(session.reported("background_process")).toBe(2 * HOUR)
	})

	it("looks again after a minute when the machine does not answer once", async () => {
		using session = await awakeSession("sess_silent_once")
		await session.tool("process_start", { command: "serve" })
		await session.until(BEGAN + 11 * MINUTE)
		session.machine.answers = false
		await session.until(BEGAN + 20 * MINUTE)
		session.machine.answers = true
		await session.until(BEGAN + 21 * MINUTE)
		expect(session.reported("background_process")).toBe(21 * MINUTE)
	})

	it("keeps a machine it has no record of awake while a process runs in it", async () => {
		using session = await awakeSession("sess_no_record")
		await session.tool("process_start", { command: "serve" })
		session.forgetRecord()
		await session.until(BEGAN + HOUR)
		expect(session.machine.up).toBe(true)
		expect(session.reported("background_process")).toBe(50 * MINUTE)
	})

	it("reports nothing for a machine that does not answer, and lets it sleep", async () => {
		using session = await awakeSession("sess_silent")
		await session.command(1000)
		session.machine.answers = false
		await session.until(BEGAN + HOUR)
		expect(session.uses).toEqual([])
		expect(session.machine.up).toBe(false)
	})

	it("is asked for less and less while its host is away, and sleeps on time once a command ran again", async () => {
		using session = await awakeSession("sess_host_away")
		await session.command(1000)
		session.machine.reachable = false
		await session.restart()
		await session.until(BEGAN + 24 * HOUR)
		const { opened } = session.machine
		await session.until(BEGAN + 48 * HOUR)
		expect(session.machine.opened - opened).toBeGreaterThan(0)
		expect(session.machine.opened - opened).toBeLessThan(20)

		session.machine.reachable = true
		await session.command(1000)
		expect(session.machine.up).toBe(true)
		await session.until(Date.now() + 11 * MINUTE)
		expect(session.machine.up).toBe(false)
	})

	it("is started once to list the outputs after one was lost, not for each turn without a command", async () => {
		using session = await awakeSession("sess_lost_outputs")
		await session.command(1000)
		session.machine.incarnation = 2
		await session.until(BEGAN + 15 * MINUTE)
		const opened: Array<boolean> = []
		for (const turn of [2, 3, 4]) {
			const before = session.machine.opened
			expect(await Effect.runPromise(session.workspace.listOutputs(turn))).toMatchObject({
				ok: true,
			})
			opened.push(session.machine.opened > before)
			await session.until(Date.now() + 15 * MINUTE)
		}
		expect(opened).toEqual([true, false, false])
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

	it("stops a machine started ahead of a command that never comes after 30 seconds", async () => {
		using session = await awakeSession("sess_prewarmed", "asleep")
		await Effect.runPromise(session.workspace.prewarm(TURN, "on_tool_call"))
		await session.until(BEGAN + 29_000)
		expect(session.machine.up).toBe(true)
		await session.until(BEGAN + MINUTE)
		expect(session.machine.up).toBe(false)
	})

	it("keeps a machine started ahead for the whole idle time once a command used it", async () => {
		using session = await awakeSession("sess_prewarm_used", "asleep")
		await Effect.runPromise(session.workspace.prewarm(TURN, "on_tool_call"))
		await session.command(1000)
		await session.until(BEGAN + 5 * MINUTE)
		expect(session.machine.up).toBe(true)
	})
})
describe("process wake ownership", () => {
	const start = async (session: Awaited<ReturnType<typeof awakeSession>>) => {
		const result = await session.tool("process_start", { command: "build", wake_on_exit: true })
		const id = /p[a-f0-9]{12}/u.exec(JSON.stringify(result))?.[0]
		if (!id) {
			throw new Error("Process did not start")
		}
		return id
	}
	it("waits for the start to return before looking for a pid", async () => {
		using session = await awakeSession("sess_starting")
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		session.machine.runsFor = 4000
		session.machine.beforeScript = async (script) => {
			if (script.includes("mkfifo")) {
				entered.resolve()
				await release.promise
			}
		}
		const started = start(session)
		await entered.promise
		try {
			await session.until(BEGAN + 16_000)
		} finally {
			release.resolve()
		}
		await started
		await session.until(BEGAN + 31_000)
		expect(session.wakes).toHaveLength(1)
		expect(session.wakes[0]).toContain("exited with code 3")
	})
	it("discards an older poll after the agent reads the exit", async () => {
		using session = await awakeSession("sess_seen")
		session.machine.runsFor = 1000
		const id = await start(session)
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		session.machine.beforeScript = async (script) => {
			if (script.includes("offset=$2")) {
				session.machine.beforeScript = () => Promise.resolve()
				entered.resolve()
				await release.promise
			}
		}
		const poll = session.until(BEGAN + 16_000)
		await entered.promise
		try {
			expect(JSON.stringify(await session.tool("process_read", { process_id: id }))).toContain(
				"exited 3",
			)
		} finally {
			release.resolve()
		}
		await poll
		await session.until(BEGAN + 31_000)
		expect(session.wakes).toEqual([])
	})
	it.each(["process_stop", "api", "restart"])(
		"respects %s after a deferred wake",
		async (action) => {
			using session = await awakeSession("sess_retry")
			session.machine.runsFor = 1000
			session.api.acceptWake = false
			const id = await start(session)
			await session.until(BEGAN + 16_000)
			expect(session.wakes).toHaveLength(1)
			if (action === "restart") {
				session.machine.incarnation = 2
				await session.restart()
			} else if (action === "api") {
				expect(await session.process({ type: "stop", id })).toEqual({ type: "stopped" })
			} else {
				expect(await session.tool("process_stop", { process_id: id })).toMatchObject({
					isError: false,
				})
			}
			session.api.acceptWake = true
			await session.until(BEGAN + 60_000)
			expect(session.wakes).toHaveLength(action === "restart" ? 2 : 1)
			expect(session.wakes.at(-1)).toContain("exited with code 3")
		},
	)
})
