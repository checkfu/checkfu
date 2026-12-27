import { execFile, execFileSync, spawn } from "node:child_process"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
	PROCESS_DIRECTORY,
	PROCESS_TIMES_SCRIPT,
	PROCESS_TOOL_DECLARATIONS,
	PROCESS_TOOL_NAMES,
	listProcesses,
	readProcess,
	readProcessTimes,
	runProcessTool,
	startProcess,
	stopProcess,
	waitForCommand,
} from "../src/Workspace/ProcessTools.ts"
import { SESSION_STATE_DIRECTORY } from "../src/Workspace/WorkspacePolicy.ts"
import type { MachineScript, ProcessRan } from "../src/Workspace/ProcessTools.ts"
import { makeLocalMachine } from "./helpers/LocalMachine.ts"

const textOf = (result: { readonly content: ReadonlyArray<{ readonly type: string }> }) =>
	result.content.map((part) => ("text" in part ? String(part.text) : "")).join("")

const options = {
	workingDirectory: "/workspace",
	newId: () => "p0123456789ab",
	sleep: async () => {},
	wake: async () => "held" as const,
	sawEnd: () => {},
}

const isAlive = (pid: number): boolean => {
	try {
		return process.kill(pid, 0)
	} catch {
		return false
	}
}

describe("background process tools", () => {
	it("declares each tool with an object of parameters", () => {
		expect(PROCESS_TOOL_DECLARATIONS.map(({ name }) => name)).toEqual([...PROCESS_TOOL_NAMES])
		for (const tool of PROCESS_TOOL_DECLARATIONS) {
			expect(tool.parameters.type).toBe("object")
		}
	})

	it("watches the output until a line matches, reading on from where it left off", async () => {
		const log = ["booting\n", "still booting\n", "listening on 8080\n"]
		const offsets: Array<string> = []
		let polls = 0
		const run: MachineScript = async (_script, args) => {
			offsets.push(args[1] ?? "")
			const shown = log.slice(0, Math.min(log.length, polls + 1)).join("")
			polls += 1
			return {
				ok: true,
				output: `running ${shown.length} ${shown.length}\n${shown.slice(Number(args[1]))}`,
			}
		}
		const result = await runProcessTool(
			"process_watch",
			{ process_id: "p0123456789ab", pattern: "listen" },
			run,
			options,
			new AbortController().signal,
		)
		expect(textOf(result)).toContain(
			"printed a matching line: listening on 8080\nRead or watch on from offset 40.\n",
		)
		expect(offsets).toEqual(["0", "8", "22"])
	})

	it.each([
		{ chunks: ["ready", "ing\n"], pattern: "^ready$", answer: "exited 0 before printing" },
		{ chunks: ["working\n"], pattern: "^$", answer: "exited 0 before printing" },
		{
			chunks: ["rea", "dy", ""],
			pattern: "^ready$",
			answer: "matching line: ready\nRead or watch on from offset 5.",
		},
		{
			chunks: ["€\nready\n€\nready\n"],
			pattern: "^ready$",
			answer: "matching line: ready\nRead or watch on from offset 10.",
		},
	])(
		"watches complete lines and resumes just after the match in $chunks",
		async ({ chunks, pattern, answer }) => {
			let poll = 0
			let size = 0
			const run: MachineScript = async () => {
				const chunk = chunks[poll++] ?? ""
				size += Buffer.byteLength(chunk)
				const state = poll < chunks.length ? "running" : "exited 0"
				return { ok: true, output: `${state} ${size} ${size}\n${chunk}` }
			}
			const result = await runProcessTool(
				"process_watch",
				{ process_id: "p0123456789ab", pattern },
				run,
				options,
				new AbortController().signal,
			)
			expect(textOf(result)).toContain(answer)
		},
	)

	it("resumes at the beginning of an incomplete line when the watch stops", async () => {
		const controller = new AbortController()
		const run: MachineScript = async () => {
			controller.abort()
			return { ok: true, output: "running 8 8\n€\nwait" }
		}
		const result = await runProcessTool(
			"process_watch",
			{ process_id: "p0123456789ab", pattern: "waiting" },
			run,
			options,
			controller.signal,
		)
		expect(textOf(result)).toContain("Read on from offset 4.")
	})

	it("refuses a pattern that is not a JavaScript regular expression, before it reads any output", async () => {
		const run: MachineScript = () => Promise.reject(new Error("No output is read."))
		for (const pattern of ["[[:digit:]]+", String.raw`ready\-to`]) {
			const refused = await runProcessTool(
				"process_watch",
				{ process_id: "p0123456789ab", pattern },
				run,
				options,
				new AbortController().signal,
			)
			expect(refused.isError).toBe(true)
			expect(textOf(refused)).toContain(`${pattern} is not a valid JavaScript regular expression`)
		}
	})

	it("cuts long output between characters, so the reads together are what was printed", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const id = "p000000000005"
		try {
			await startProcess(
				machine.run,
				{
					id,
					cwd: machine.workspace,
					command: String.raw`printf xx; yes € | head -n 40000 | tr -d '\n'`,
					startedBy: "agent",
					maxSeconds: 0,
				},
				signal,
			)
			await expect
				.poll(async () => (await listProcesses(machine.run, signal)).map(({ state }) => state))
				.toEqual(["exited 0"])
			let read = ""
			let offset = 0
			for (let part = 0; part < 3; part += 1) {
				const answer = textOf(
					await runProcessTool(
						"process_read",
						{ process_id: id, offset },
						machine.run,
						options,
						signal,
					),
				)
				read += answer.slice(answer.indexOf("\n") + 1)
				offset = Number(/read from offset (\d+) next/u.exec(answer)?.[1])
			}
			expect(offset).toBe(120_002)
			expect(read === `xx${"€".repeat(40_000)}`).toBe(true)
		} finally {
			machine.remove()
		}
	})

	it("says the process ended when it exits before a line matches", async () => {
		const run: MachineScript = async () => ({ ok: true, output: "exited 1 5 5\nboom\n" })
		const result = await runProcessTool(
			"process_watch",
			{ process_id: "p0123456789ab", pattern: "listen" },
			run,
			options,
			new AbortController().signal,
		)
		expect(textOf(result)).toContain("p0123456789ab exited 1 before printing a matching line")
	})

	it("reads all the output of a process that has ended before it says that no line matches", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const id = "p000000000004"
		const ended: Array<string> = []
		const watch = (pattern: string) =>
			runProcessTool(
				"process_watch",
				{ process_id: id, pattern },
				machine.run,
				{ ...options, sawEnd: (process) => ended.push(process) },
				signal,
			)
		try {
			await startProcess(
				machine.run,
				{
					id,
					cwd: machine.workspace,
					command: "seq 100000 130000; echo all tests passed",
					startedBy: "agent",
					maxSeconds: 0,
				},
				signal,
			)
			await expect
				.poll(async () => (await listProcesses(machine.run, signal)).map(({ state }) => state))
				.toEqual(["exited 0"])
			expect(textOf(await watch("^all tests"))).toContain(
				`${id} printed a matching line: all tests passed`,
			)
			expect(ended).toEqual([])
			const missed = textOf(await watch("^no such line"))
			expect(missed).toContain(`${id} exited 0 before printing a matching line.`)
			expect(missed.endsWith("130000\nall tests passed\n")).toBe(true)
			expect(ended).toEqual([id])
		} finally {
			machine.remove()
		}
	})

	it("says a stopped process was stopped, keeps nothing of it but that, and names a missing folder", async () => {
		const folder = mkdtempSync(join(tmpdir(), "checkfu-processes-"))
		// The scripts run in bash as in the machine, over a folder of their own.
		const run: MachineScript = (script, args) =>
			new Promise((resolve) => {
				execFile(
					"bash",
					["-c", script.replaceAll(PROCESS_DIRECTORY, folder), "bash", ...args],
					(error, stdout) => {
						resolve({ ok: error === null, output: stdout })
					},
				)
			})
		const signal = new AbortController().signal
		const id = "p0123456789ab"
		const times = async (): Promise<ReadonlyArray<ProcessRan> | undefined> =>
			readProcessTimes(
				(await run(PROCESS_TIMES_SCRIPT, [], { cwd: "/", seconds: 5 }, signal)).output,
				0,
			)
		// Named for the process, as its real wrapper is.
		const sleeper = spawn("bash", ["-c", "sleep 30; :", id], { detached: true, stdio: "ignore" })
		try {
			writeFileSync(join(folder, `${id}.pid`), `${sleeper.pid}\n`)
			writeFileSync(join(folder, `${id}.cmd`), "sleep 30")
			writeFileSync(join(folder, `${id}.log`), "tick\n")
			const call = (name: Parameters<typeof runProcessTool>[0], args: unknown) =>
				runProcessTool(name, args, run, options, signal)

			expect(textOf(await call("process_read", { process_id: id }))).toContain(`${id}: running.`)
			const started = new Date(Date.now() - 90_000)
			utimesSync(join(folder, `${id}.pid`), started, started)
			expect(await times()).toEqual([{ running: true, from: expect.closeTo(-90_000, -3.7), to: 0 }])
			expect(textOf(await call("process_stop", { process_id: id }))).toBe(`Stopped ${id}.`)
			expect(readdirSync(folder)).toEqual([`${id}.stopped`])
			// What a stop removes must not take the time the process ran with it.
			expect(await times()).toEqual([
				{ running: false, from: expect.closeTo(-90_000, -3.7), to: expect.closeTo(0, -3.7) },
			])
			const stopped = `${id} was stopped with process_stop, and its output went with it.`
			expect(await call("process_read", { process_id: id })).toEqual({
				content: [{ type: "text", text: stopped }],
				isError: true,
			})
			expect(textOf(await call("process_write", { process_id: id, input: "x" }))).toBe(stopped)
			expect(textOf(await call("process_watch", { process_id: id, pattern: "x" }))).toBe(stopped)
			expect(textOf(await call("process_stop", { process_id: id }))).toBe(`Stopped ${id}.`)
			expect(textOf(await call("process_list", {}))).toBe(
				"No background processes were started in this machine.",
			)
			expect(textOf(await call("process_read", { process_id: "p00000000000a" }))).toContain(
				"No background process p00000000000a was started",
			)

			const missing = join(folder, "nope")
			expect(textOf(await call("process_start", { command: "pwd", cwd: missing }))).toBe(
				`The process did not start: ${missing} is not a directory`,
			)
			expect(existsSync(join(folder, `${options.newId()}.pid`))).toBe(false)
		} finally {
			sleeper.kill("SIGKILL")
			rmSync(folder, { recursive: true, force: true })
		}
	})

	it("leaves no process whose id could not be kept, and does not say that it never started", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const folder = join(machine.workspace, ".checkfu", "processes")
		const ran = join(machine.workspace, "ran")
		const start = (run: MachineScript) =>
			startProcess(
				run,
				{
					id: "p0123456789ab",
					cwd: machine.workspace,
					command: `echo $$ > "${ran}"; sleep 60`,
					startedBy: "api",
					maxSeconds: 60,
				},
				signal,
			)
		try {
			// Only the write of the id fails, once the command runs.
			mkdirSync(join(folder, "p0123456789ab.pid"), { recursive: true })
			const refused = await start((script, ...rest) =>
				machine.run(
					script.replace("p=$!;", `p=$!; until [ -s "${ran}" ]; do sleep 0.05; done;`),
					...rest,
				),
			)
			expect(refused).toMatch(/^The process started and was stopped at once, .*directory/su)
			expect(readdirSync(folder)).toEqual(["p0123456789ab.pid"])
			await expect.poll(() => isAlive(Number(readFileSync(ran, "utf8")))).toBe(false)

			rmSync(join(folder, "p0123456789ab.pid"), { recursive: true })
			const late: MachineScript = async (...call) => ({
				...(await machine.run(...call)),
				ok: false,
			})
			expect(await start(late)).toBeUndefined()
			expect(await stopProcess(machine.run, "p0123456789ab", signal)).toBe("stopped")
		} finally {
			machine.remove()
		}
	})

	it("keeps the exit code when a process exits during the liveness check", async () => {
		const machine = makeLocalMachine()
		const id = "p0123456789ab"
		const folder = join(machine.workspace, ".checkfu", "processes")
		const exiting: MachineScript = (script, ...args) =>
			machine.run(
				`kill() { echo 3 >"$d/$id.exit"; return 1; }
${script}`,
				...args,
			)
		try {
			mkdirSync(folder, { recursive: true })
			writeFileSync(join(folder, id + ".pid"), "123")
			writeFileSync(join(folder, id + ".log"), "done")
			expect(await readProcess(exiting, id, 0, new AbortController().signal)).toMatchObject({
				state: "exited 3",
				text: "done",
			})
		} finally {
			machine.remove()
		}
	})

	it("stops a process when its pid is published before its process group exists", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const id = "p0123456789ab"
		const slowGroup: MachineScript = (script, ...args) =>
			machine.run(
				`setsid() { sleep 0.25; exec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$@"; }
${script}`,
				...args,
			)
		try {
			expect(
				await startProcess(
					slowGroup,
					{ id, cwd: machine.workspace, command: "sleep 30", startedBy: "api", maxSeconds: 30 },
					signal,
				),
			).toBeUndefined()
			const pid = Number(
				readFileSync(join(machine.workspace, ".checkfu", "processes", id + ".pid"), "utf8"),
			)
			expect(await stopProcess(machine.run, id, signal)).toBe("stopped")
			await expect.poll(() => isAlive(pid)).toBe(false)
		} finally {
			machine.remove()
		}
	})

	it("keeps the exit code and end of a command that ended before its time limit, and stops what it left", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const start = (id: string, command: string) =>
			startProcess(
				machine.run,
				{ id, cwd: machine.workspace, command, startedBy: "api", maxSeconds: 3 },
				signal,
			)
		try {
			await start("p000000000001", "sleep 60 & echo $! >left; exit 3")
			await start("p000000000002", "sleep 60")
			const left = join(machine.workspace, "left")
			await expect.poll(() => existsSync(left) && readFileSync(left, "utf8")).toMatch(/\d\n/u)
			const pid = Number(readFileSync(left, "utf8"))
			expect(isAlive(pid)).toBe(true)
			await expect.poll(() => isAlive(pid), { timeout: 10_000 }).toBe(false)
			await expect
				.poll(async () => (await listProcesses(machine.run, signal)).map(({ state }) => state))
				.toEqual(["exited 3", "exited 124"])
			const { output } = await machine.run(
				PROCESS_TIMES_SCRIPT,
				[],
				{ cwd: "/", seconds: 5 },
				signal,
			)
			const ran = (readProcessTimes(output, 0) ?? []).map(({ from, to }) => to - from)
			expect(ran[0]).toBeLessThan(2000)
			expect(ran[1]).toBeGreaterThanOrEqual(2000)
		} finally {
			machine.remove()
		}
	}, 20_000)

	it("waits for a command, and leaves one that outlasts the wait running in the background", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const adopted: Array<string> = []
		const bash = async (
			id: string,
			text: string,
			waitSeconds: number,
			maxSeconds = 3600,
			until: AbortSignal = signal,
		) => {
			const result = await waitForCommand(
				{ id, text, waitSeconds, maxSeconds },
				async (argv) => {
					const { ok, output } = await machine.run(
						argv[2] ?? "",
						argv.slice(4),
						{ cwd: machine.workspace, seconds: 30 },
						until,
					)
					return { content: [{ type: "text", text: output.trimEnd() }], isError: !ok }
				},
				async () => {
					adopted.push(id)
					return "held"
				},
			)
			return { text: textOf(result), isError: result.isError }
		}
		const kept = join(machine.workspace, ".checkfu", "processes")
		const states = async () => (await listProcesses(machine.run, signal)).map(({ state }) => state)
		try {
			const group = join(machine.workspace, "finished-group")
			await bash("p000000000006", `ps -o pgid= -p $$ > "${group}"; sleep 0.1`, 5, 12)
			const pgid = Number(readFileSync(group, "utf8"))
			expect(pgid).toBeGreaterThan(0)
			await expect.poll(() => isAlive(-pgid)).toBe(false)

			const ended = await bash("p000000000001", "echo out; echo err >&2; exit 3", 20)
			expect(ended.isError).toBe(true)
			expect(ended.text.split("\n").toSorted()).toEqual(["out", "stderr: err"])
			expect(adopted).toEqual([])
			expect(readdirSync(kept)).toEqual([])

			const removed = await bash("p000000000004", `echo seen; rm -rf ${kept}; exit 4`, 20)
			expect(removed).toEqual({ text: "seen", isError: true })
			writeFileSync(kept, "no folder can be made here")
			expect(await bash("p000000000005", "echo ran; exit 0", 20)).toEqual({
				text: "ran",
				isError: false,
			})
			rmSync(kept)

			const interrupt = new AbortController()
			const pidFile = join(machine.workspace, "pid")
			const waited = bash(
				"p000000000006",
				`echo $$ >${pidFile}; sleep 60`,
				20,
				3600,
				interrupt.signal,
			)
			await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8")).toMatch(/\d/u)
			const pid = Number(readFileSync(pidFile, "utf8"))
			expect(readdirSync(kept)).toHaveLength(3)
			interrupt.abort()
			await waited
			await expect.poll(() => readdirSync(kept)).toEqual([])
			await expect.poll(() => isAlive(pid)).toBe(false)

			const id = "p000000000002"
			const left = await bash(id, "echo begun; sleep 3; echo done", 1)
			expect(left.isError).toBe(false)
			expect(left.text).toMatch(/^begun\n\[Still running after \d+ seconds, now as background /u)
			expect(adopted).toEqual([id])
			expect(await states()).toEqual(["running"])
			const call = (name: Parameters<typeof runProcessTool>[0], args: unknown) =>
				runProcessTool(name, args, machine.run, options, signal)
			expect(textOf(await call("process_write", { process_id: id, input: "x" }))).toContain(
				"reads no input",
			)
			await expect.poll(states, { timeout: 10_000 }).toEqual(["exited 0"])
			expect(textOf(await call("process_read", { process_id: id }))).toContain("begun\ndone\n")

			await bash("p000000000003", "sleep 60", 0, 2)
			await expect.poll(states, { timeout: 10_000 }).toEqual(["exited 0", "exited 124"])
		} finally {
			machine.remove()
		}
	}, 40_000)

	it("keeps the end of a command that had ended when it was stopped", async () => {
		const machine = makeLocalMachine()
		const { signal } = new AbortController()
		const id = "p000000000003"
		try {
			await startProcess(
				machine.run,
				{ id, cwd: machine.workspace, command: "exit 0", startedBy: "api", maxSeconds: 0 },
				signal,
			)
			const states = async () =>
				(await listProcesses(machine.run, signal)).map(({ state }) => state)
			await expect.poll(states).toEqual(["exited 0"])
			const folder = join(machine.workspace, ".checkfu", "processes")
			const ended = new Date(Date.now() - 60_000)
			utimesSync(join(folder, `${id}.pid`), ended, ended)
			utimesSync(join(folder, `${id}.exit`), ended, ended)
			await stopProcess(machine.run, id, signal)
			const { output } = await machine.run(
				PROCESS_TIMES_SCRIPT,
				[],
				{ cwd: "/", seconds: 5 },
				signal,
			)
			expect((readProcessTimes(output, 0) ?? []).map(({ from, to }) => to - from)).toEqual([0])
		} finally {
			machine.remove()
		}
	})

	it("keeps a process's files out of a repository made at the workspace", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "checkfu-workspace-"))
		const run: MachineScript = (script, args) =>
			new Promise((resolve) => {
				execFile(
					"bash",
					[
						"-c",
						script.replaceAll(SESSION_STATE_DIRECTORY, join(workspace, ".checkfu")),
						"bash",
						...args,
					],
					(error, stdout) => {
						resolve({ ok: error === null, output: stdout })
					},
				)
			})
		try {
			execFileSync("git", ["init", "-q", "."], { cwd: workspace })
			const started = await runProcessTool(
				"process_start",
				{ command: "echo hi", cwd: workspace },
				run,
				options,
				new AbortController().signal,
			)
			expect(textOf(started)).toContain(options.newId())
			expect(existsSync(join(workspace, ".checkfu", "processes", `${options.newId()}.log`))).toBe(
				true,
			)
			writeFileSync(join(workspace, "notes.txt"), "mine\n")
			expect(
				execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
					cwd: workspace,
					encoding: "utf8",
				}),
			).toBe("?? notes.txt\n")
		} finally {
			rmSync(workspace, { recursive: true, force: true })
		}
	})

	it("refuses an ID it did not issue and arguments that do not fit", async () => {
		const run: MachineScript = async () => ({ ok: true, output: "missing\n" })
		const signal = new AbortController().signal
		expect(
			textOf(
				await runProcessTool("process_read", { process_id: "p0123456789ab" }, run, options, signal),
			),
		).toContain("No background process p0123456789ab")
		const bad = await runProcessTool("process_stop", { process_id: "../etc" }, run, options, signal)
		expect(bad.isError).toBe(true)
	})
})

it.each([
	{ ok: false, output: "stopped" },
	{ ok: true, output: "" },
])("requires confirmation that a process stopped ($ok, $output)", async (result) => {
	await expect(
		stopProcess(async () => result, "p0123456789ab", new AbortController().signal),
	).rejects.toThrow(/stop/i)
})

it("does not report an empty list or a successful write when the machine fails", async () => {
	const signal = new AbortController().signal
	await expect(listProcesses(async () => ({ ok: false, output: "" }), signal)).rejects.toThrow(
		/list/i,
	)
	const write = await runProcessTool(
		"process_write",
		{ process_id: "p0123456789ab", input: "go" },
		async () => ({ ok: false, output: "written" }),
		options,
		signal,
	)
	expect(write.isError).toBe(true)
})
