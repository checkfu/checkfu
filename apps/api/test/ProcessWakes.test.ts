import { afterAll, describe, expect, it } from "vitest"
import { nextProcessWake } from "../src/Session/ProcessWakeLimit.ts"
import { processEnd, wakeMessage } from "../src/Workspace/ProcessWakes.ts"
import { runProcessTool } from "../src/Workspace/ProcessTools.ts"
import { makeLocalMachine } from "./helpers/LocalMachine.ts"

const machine = makeLocalMachine()
const { signal } = new AbortController()
const ID = "p0123456789ab"

const tools = (id: string, wake: (id: string, command: string) => boolean = () => true) => {
	const seen: Array<string> = []
	const call = (name: Parameters<typeof runProcessTool>[0], args: unknown) =>
		runProcessTool(
			name,
			args,
			machine.run,
			{
				workingDirectory: machine.workspace,
				newId: () => id,
				sleep: (ms) =>
					new Promise((resolve) => {
						setTimeout(resolve, ms / 100)
					}),
				wake,
				sawEnd: (ended) => seen.push(ended),
			},
			signal,
		)
	return { call, seen }
}

afterAll(() => machine.remove())

describe("waking a session when a process ends", () => {
	it("tells how each process ended, and nothing of one that was stopped", async () => {
		const ended = tools(ID)
		await ended.call("process_start", { command: "sleep 0.5; exit 3", wake_on_exit: true })
		expect(await processEnd(ID, machine.run, signal)).toBe("running")
		await expect.poll(() => processEnd(ID, machine.run, signal)).toBe("exited with code 3")
		expect(wakeMessage({ id: ID, command: "npm test", turn: 1 }, "exited with code 3")).toBe(
			`Background process ${ID} exited with code 3. Read its output with process_read.\nCommand: npm test`,
		)
		expect(await processEnd(ID, undefined, signal)).toBe("ended when the machine stopped")

		const other = "pba9876543210"
		const stopped = tools(other)
		await stopped.call("process_start", { command: "sleep 30", wake_on_exit: true })
		await stopped.call("process_stop", { process_id: other })
		expect(await processEnd(other, machine.run, signal)).toBeUndefined()
	}, 20_000)

	it("asks for a wake only when told to, and takes it back once the agent has seen the end", async () => {
		const watched = "p000000000003"
		const asked: Array<string> = []
		await tools("p000000000001", (id) => asked.push(id) > 0).call("process_start", {
			command: "true",
		})
		expect(asked).toEqual([])
		const { call, seen } = tools(watched, (id) => asked.push(id) > 0)
		await call("process_start", { command: "sleep 0.3", wake_on_exit: true })
		expect(asked).toEqual([watched])
		await call("process_watch", { process_id: watched, pattern: "never", timeout_seconds: 10 })
		expect(seen).toEqual([watched])
	})

	it("counts the turns in a row that processes started, from the last message of anyone else", () => {
		const message = (payload: { readonly process_wakes?: number }) => ({
			type: "user.message",
			payloadJson: JSON.stringify({ type: "user.message", ...payload }),
		})
		const started = { type: "session.status_running", payloadJson: "{}" }
		expect(nextProcessWake([message({}), started])).toBe(1)
		expect(nextProcessWake([message({ process_wakes: 4 }), started])).toBe(5)
		expect(nextProcessWake([message({ process_wakes: 4 }), message({})])).toBe(1)
	})

	it("does not start a command whose end it cannot wait for", async () => {
		const refused = "p000000000002"
		const { call } = tools(refused, () => false)
		expect(await call("process_start", { command: "true", wake_on_exit: true })).toMatchObject({
			isError: true,
		})
		expect(await call("process_read", { process_id: refused })).toMatchObject({ isError: true })
	})
})
