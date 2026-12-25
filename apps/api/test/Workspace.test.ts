import { describe, expect, it } from "@effect/vitest"
import { RESERVED_TOOL_NAMES } from "@checkfu/sdk/Api"
import { BUILTIN_TOOL_NAMES, BUILTIN_TOOL_SERVER } from "@checkfu/sdk/Schemas"
import * as Harnesses from "@checkfu/pi/session-protocol"
import { mcpHostAllowed } from "@checkfu/domain/Mcp"
import {
	clearPersistedMountState,
	readPersistedMountState,
	writePersistedMountState,
} from "../src/Workspace/SessionWorkspace.do.ts"
import type { WorkspaceKvStore } from "../src/Workspace/SessionWorkspace.do.ts"
import { allowedHostsOf, createMachineEgress } from "../src/Workspace/MachineEgress.ts"
import { makeTurnFence } from "../src/Workspace/WorkspaceFence.ts"
import type { FencedTurn, TurnToken } from "../src/Workspace/WorkspaceFence.ts"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import {
	MAX_GREP_PATTERN_LENGTH,
	MAX_INLINE_IMAGE_BYTES,
	WORKSPACE_TOOL_OPTIONS,
	asLiteral,
	filePathRefusal,
	inHostFolder,
	grepPatternRefusal,
	workspaceExtension,
	workspaceToolDeclarations,
} from "../src/Workspace/WorkspaceTools.ts"
import type { WorkspaceTool } from "../src/Workspace/WorkspaceTools.ts"
import { requestConnection } from "../src/Workspace/ConnectionRequestTool.ts"
import type { ConnectionLink } from "../src/Workspace/ConnectionRequestTool.ts"

const store = () => {
	let newest: FencedTurn | undefined
	return {
		get: () => newest,
		put: (fenced: FencedTurn) => {
			newest = fenced
		},
	}
}

const untilAborted = (signal: AbortSignal): Promise<string> =>
	new Promise((resolve) => {
		signal.addEventListener("abort", () => resolve("stopped"), { once: true })
	})

const turn = (number: number): TurnToken => ({ turn: number })

describe("session workspace", () => {
	it("admits the newest turn and refuses every older one", async () => {
		const fence = makeTurnFence(store())
		expect(await fence.enter(turn(1))).toBe(true)
		expect(await fence.enter(turn(1))).toBe(true)
		expect(await fence.enter(turn(2))).toBe(true)
		expect(await fence.enter(turn(1))).toBe(false)
		expect(await fence.run(turn(1), () => Promise.resolve("written"))).toBeUndefined()
		expect(await fence.run(turn(2), () => Promise.resolve("written"))).toBe("written")
	})

	it("admits a turn only after the calls of the turn before it have finished", async () => {
		const fence = makeTurnFence(store())
		await fence.enter(turn(1))
		const order: Array<string> = []
		let finishWrite: () => void = () => undefined
		const write = fence.run(turn(1), async () => {
			order.push("old write started")
			await new Promise<void>((resolve) => {
				finishWrite = resolve
			})
			order.push("old write finished")
		})
		const entering = fence.enter(turn(2)).then((entered) => {
			order.push(`new turn entered: ${entered}`)
		})
		expect(await fence.run(turn(1), () => Promise.resolve("late"))).toBeUndefined()
		await Promise.resolve()
		expect(order).toEqual(["old write started"])
		finishWrite()
		await Promise.all([write, entering])
		expect(order).toEqual(["old write started", "old write finished", "new turn entered: true"])
	})

	it("refuses a turn that a later one overtook while it waited for running calls", async () => {
		const fence = makeTurnFence(store())
		await fence.enter(turn(1))
		let finish: () => void = () => undefined
		const write = fence.run(
			turn(1),
			() =>
				new Promise<void>((resolve) => {
					finish = resolve
				}),
		)
		const second = fence.enter(turn(2))
		const third = fence.enter(turn(3))
		finish()
		await write
		expect(await second).toBe(false)
		expect(await third).toBe(true)
	})

	it("stops the calls of the turn a newer one replaces before it waits for them, and no others", async () => {
		const fence = makeTurnFence(store())
		await fence.enter(turn(1))
		const order: Array<string> = []
		const clone = fence.run(turn(1), async (signal) => {
			order.push(await untilAborted(signal))
		})
		const again = fence.enter(turn(1))
		expect(await fence.enter(turn(0))).toBe(false)
		await Promise.resolve()
		expect(order).toEqual([])
		expect(await fence.enter(turn(2))).toBe(true)
		await clone
		expect(order).toEqual(["stopped"])
		expect(await again).toBe(false)
		expect(await fence.run(turn(2), async (signal) => signal.aborted)).toBe(false)
	})

	it("stops an interrupted turn's calls, and refuses its later calls even after a restart", async () => {
		const kept = store()
		const fence = makeTurnFence(kept)
		await fence.enter(turn(1))
		const running = fence.run(turn(1), untilAborted)
		fence.interrupt(turn(0))
		fence.interrupt(turn(1))
		expect(await running).toBe("stopped")
		expect(await fence.run(turn(1), () => Promise.resolve("written"))).toBeUndefined()
		const restarted = makeTurnFence(kept)
		expect(await restarted.run(turn(1), () => Promise.resolve("written"))).toBeUndefined()
		expect(await restarted.enter(turn(1))).toBe(false)
		expect(await restarted.enter(turn(2))).toBe(true)
		expect(await restarted.run(turn(2), () => Promise.resolve("written"))).toBe("written")
	})

	it("saves an interrupted turn's end once its calls have stopped, and not after a newer turn", async () => {
		const kept = store()
		const fence = makeTurnFence(kept)
		await fence.enter(turn(1))
		const order: Array<string> = []
		const running = fence.run(turn(1), async (signal) => {
			order.push(await untilAborted(signal))
		})
		fence.interrupt(turn(1))
		const saved = fence.save(turn(1), async (signal) => {
			order.push(signal.aborted ? "save aborted" : "saved")
			return "saved"
		})
		await running
		expect(await saved).toBe("saved")
		expect(order).toEqual(["stopped", "saved"])
		expect(await fence.run(turn(1), () => Promise.resolve("written"))).toBeUndefined()
		expect(await makeTurnFence(kept).save(turn(1), () => Promise.resolve("saved"))).toBe("saved")
		expect(await fence.enter(turn(2))).toBe(true)
		expect(await fence.save(turn(1), () => Promise.resolve("saved"))).toBeUndefined()
		expect(await fence.save(turn(2), () => Promise.resolve("saved"))).toBe("saved")
	})

	it("refuses a turn interrupted before it entered", async () => {
		const fence = makeTurnFence(store())
		await fence.enter(turn(1))
		fence.interrupt(turn(2))
		expect(await fence.enter(turn(2))).toBe(false)
		expect(await fence.enter(turn(1))).toBe(false)
		expect(await fence.enter(turn(3))).toBe(true)
	})

	it("drains the calls already running, and not one that starts later", async () => {
		const fence = makeTurnFence(store())
		await fence.enter(turn(1))
		const order: Array<string> = []
		let finish: () => void = () => undefined
		const write = fence.run(turn(1), async () => {
			await new Promise<void>((resolve) => {
				finish = resolve
			})
			order.push("write finished")
		})
		const drained = fence.drain().then(() => order.push("drained"))
		finish()
		await Promise.all([write, drained])
		expect(order).toEqual(["write finished", "drained"])
	})

	it.each([1, 2])("cancels task %i without aborting the other task", async (firstId) => {
		const fence = makeTurnFence<string>(store())
		const token = turn(1)
		const caller = new AbortController()
		const start = (id: number) => {
			const entered = Promise.withResolvers<AbortSignal>()
			const finish = Promise.withResolvers<string>()
			const ended = fence.runTask(token, id, caller.signal, (signal) => {
				entered.resolve(signal)
				return finish.promise
			})
			return { id, signal: entered.promise, finish: finish.resolve, ended }
		}
		const one = start(1)
		const two = start(2)
		const [first, remaining] = firstId === 1 ? [one, two] : [two, one]
		const duplicate = fence.runTask(token, firstId, caller.signal, () => {
			throw new Error("The same task started twice")
		})
		const [firstSignal, remainingSignal] = await Promise.all([first.signal, remaining.signal])
		const stopping = fence.stopTask(token, first.id)
		expect(firstSignal.aborted).toBe(true)
		expect(remainingSignal.aborted).toBe(false)
		first.finish("stopped")
		await stopping
		expect(await first.ended).toBe("stopped")
		expect(await duplicate).toBe("stopped")
		await fence.stopTask(token, first.id)
		expect(remainingSignal.aborted).toBe(false)
		const stoppingRemaining = fence.stopTask(token, remaining.id)
		expect(remainingSignal.aborted).toBe(true)
		remaining.finish("finished")
		await stoppingRemaining
		expect(await remaining.ended).toBe("finished")
	})

	it("registers tasks before running them and ignores stops for previous turns", async () => {
		const fence = makeTurnFence<string>(store())
		const caller = new AbortController()
		const stoppedBeforeStart = fence.runTask(turn(1), 1, caller.signal, () => {
			throw new Error("A stopped task started")
		})
		await fence.stopTask(turn(1), 1)
		expect(await stoppedBeforeStart).toBeUndefined()
		const started = Promise.withResolvers<AbortSignal>()
		const running = fence.runTask(turn(2), 1, caller.signal, (signal) => {
			started.resolve(signal)
			return untilAborted(signal)
		})
		const signal = await started.promise
		await fence.stopTask(turn(1), 1)
		expect(signal.aborted).toBe(false)
		caller.abort()
		expect(await running).toBe("stopped")
	})

	it("detaches caller on abort without cancelling underlying work when detachOnCallerAbort is enabled, while explicit interrupt/stopTask/newer turn still abort it", async () => {
		const fence = makeTurnFence<string>(store())
		const caller1 = new AbortController()
		const started = Promise.withResolvers<AbortSignal>()
		const finish = Promise.withResolvers<string>()
		const taskPromise = fence.runTask(
			turn(1),
			201_001,
			caller1.signal,
			(signal) => {
				started.resolve(signal)
				return finish.promise
			},
			{ detachOnCallerAbort: true },
		)
		const workSignal = await started.promise
		expect(workSignal.aborted).toBe(false)

		// Caller RPC disconnect detaches caller1 without aborting the underlying task.
		caller1.abort()
		expect(await taskPromise).toBeUndefined()
		expect(workSignal.aborted).toBe(false)

		// A reattached caller for the same (turn, taskId) joins the still-running task and gets its result.
		const caller2 = new AbortController()
		const reattached = fence.runTask(
			turn(1),
			201_001,
			caller2.signal,
			() => {
				throw new Error("Should not start a second underlying task")
			},
			{ detachOnCallerAbort: true },
		)
		finish.resolve("completed-after-detach")
		expect(await reattached).toBe("completed-after-detach")

		// Explicit stopTask still aborts a detached task.
		const caller3 = new AbortController()
		const started2 = Promise.withResolvers<AbortSignal>()
		const running2 = fence.runTask(
			turn(1),
			201_002,
			caller3.signal,
			(signal) => {
				started2.resolve(signal)
				return untilAborted(signal)
			},
			{ detachOnCallerAbort: true },
		)
		const workSignal2 = await started2.promise
		caller3.abort()
		expect(await running2).toBeUndefined()
		expect(workSignal2.aborted).toBe(false)
		await fence.stopTask(turn(1), 201_002)
		expect(workSignal2.aborted).toBe(true)

		// Explicit fence.interrupt still aborts a detached task.
		const caller4 = new AbortController()
		const started3 = Promise.withResolvers<AbortSignal>()
		const running3 = fence.runTask(
			turn(1),
			201_003,
			caller4.signal,
			(signal) => {
				started3.resolve(signal)
				return untilAborted(signal)
			},
			{ detachOnCallerAbort: true },
		)
		const workSignal3 = await started3.promise
		caller4.abort()
		expect(await running3).toBeUndefined()
		expect(workSignal3.aborted).toBe(false)
		fence.interrupt(turn(1))
		expect(workSignal3.aborted).toBe(true)
		await fence.drain()

		// Newer turn still aborts a detached task and drains it before admitting the new turn.
		const caller5 = new AbortController()
		const started4 = Promise.withResolvers<AbortSignal>()
		const running4 = fence.runTask(
			turn(2),
			202_001,
			caller5.signal,
			(signal) => {
				started4.resolve(signal)
				return untilAborted(signal)
			},
			{ detachOnCallerAbort: true },
		)
		const workSignal4 = await started4.promise
		caller5.abort()
		expect(await running4).toBeUndefined()
		expect(workSignal4.aborted).toBe(false)
		expect(await fence.enter(turn(3))).toBe(true)
		expect(workSignal4.aborted).toBe(true)
	})

	it("persists mount state in KV across simulated DO eviction", () => {
		const map = new Map<string, unknown>()
		const kv: WorkspaceKvStore = {
			get: <A>(key: string) => map.get(key) as A | undefined,
			put: (key: string, value: unknown) => {
				map.set(key, structuredClone(value))
			},
			delete: (key: string) => map.delete(key),
		}

		expect(readPersistedMountState(kv)).toEqual({ materialized: false, snapshot: undefined })
		const snapshot = {
			writtenFiles: 2,
			memoryStores: [
				{ name: "notes", access: "read_write" as const, hashes: new Map([["a.md", "h1"]]) },
				{ name: "handbook", access: "read_only" as const, hashes: new Map([["r.md", "h2"]]) },
			],
		}
		writePersistedMountState(kv, true, snapshot)
		const restored = readPersistedMountState(kv)
		expect(restored.materialized).toBe(true)
		expect(
			restored.snapshot?.memoryStores.find((s) => s.name === "notes")?.hashes.get("a.md"),
		).toBe("h1")
		expect(restored.snapshot?.memoryStores.find((s) => s.name === "handbook")?.access).toBe(
			"read_only",
		)

		clearPersistedMountState(kv)
		expect(readPersistedMountState(kv)).toEqual({ materialized: false, snapshot: undefined })
	})

	it("lets Pi run again only the bounded reads, never a pattern search that can run until a reset", () => {
		const tool = (name: string): WorkspaceTool => ({
			name,
			description: name,
			parameters: { type: "object", properties: {} },
		})
		const names = [
			"read",
			"ls",
			"find",
			"grep",
			"write",
			"edit",
			"delete",
			"bash",
			"copy_file",
			"save_artifact",
			"workspace_history",
			"workspace_diff",
			"workspace_restore",
		]
		const { tools } = workspaceExtension(names.map(tool), () =>
			Promise.resolve({ content: [], isError: false }),
		)
		expect(Object.fromEntries((tools ?? []).map(({ name, replay }) => [name, replay]))).toEqual({
			read: "safe",
			ls: "safe",
			find: "unsafe",
			grep: "unsafe",
			write: "unsafe",
			edit: "unsafe",
			delete: "unsafe",
			bash: "unsafe",
			copy_file: "unsafe",
			save_artifact: "unsafe",
			workspace_history: "safe",
			workspace_diff: "safe",
			workspace_restore: "unsafe",
		})
	})

	it("names the built-in tools and their server as the harness does", () => {
		expect(BUILTIN_TOOL_NAMES).toEqual(Harnesses.BUILTIN_TOOL_NAMES)
		expect(BUILTIN_TOOL_SERVER).toBe(Harnesses.BUILTIN_TOOL_SERVER)
	})

	it("asks for a connect link only for a well-formed service and hands the model what came back", async () => {
		const asked: Array<string> = []
		const request = (answer: ConnectionLink) => (args: unknown) =>
			requestConnection(args, async (service) => {
				asked.push(service)
				return answer
			})
		for (const args of [{}, { service: "" }, { service: "Not A Service" }, { service: 7 }]) {
			expect(
				await request({ ok: true, url: "https://api.example/connect/t", minutes: 15 })(args),
			).toMatchObject({ isError: true })
		}
		expect(asked).toEqual([])
		expect(
			await request({ ok: true, url: "https://api.example/connect/cns_tok_a.b", minutes: 15 })({
				service: "google-calendar",
			}),
		).toEqual({
			isError: false,
			content: [
				{
					type: "text",
					text: "Give the person this link as written, in your reply to this conversation and nowhere else: https://api.example/connect/cns_tok_a.b\nIt connects their google-calendar account and works for 15 minutes. Their next message can use the account.",
				},
			],
		})
		expect(
			await request({ ok: false, message: "No link here." })({ service: "google-calendar" }),
		).toEqual({ isError: true, content: [{ type: "text", text: "No link here." }] })
		expect(asked).toEqual(["google-calendar", "google-calendar"])
	})

	it("declares the workspace tools without a workspace to read", async () => {
		const declared = await workspaceToolDeclarations()
		expect(declared.map(({ name }) => name)).toEqual([
			"read",
			"ls",
			"find",
			"grep",
			"write",
			"edit",
			"delete",
			"bash",
			"process_start",
			"process_read",
			"process_write",
			"process_stop",
			"process_list",
			"process_watch",
			"copy_file",
			"save_artifact",
			"workspace_history",
			"workspace_diff",
			"workspace_restore",
			"send_channel_message",
			"request_connection",
			"subagent_start",
			"subagent_read",
			"subagent_message",
			"subagent_wait",
			"subagent_stop",
			"subagent_list",
		])
		expect(
			declared.map(({ name }) => name).filter((name) => !RESERVED_TOOL_NAMES.includes(name)),
		).toEqual([])
		expect(declared.every(({ description }) => description.length > 0)).toBe(true)
		const grep = declared.find(({ name }) => name === "grep")
		expect(Object.keys(grep?.parameters.properties ?? {})).toEqual([
			"path",
			"query",
			"include",
			"exclude",
			"regex",
			"ignoreCase",
			"context",
			"limit",
			"offset",
		])
		expect(grep?.parameters.properties?.["regex"]).toEqual({
			type: "boolean",
			description: "Read query as a JavaScript regular expression. False by default.",
		})
		expect(grep?.description).toContain("matched as written")
	})

	it("matches a grep query as written unless the call asks for a regular expression, and refuses a pattern that can run away", () => {
		const grep = (args: Record<string, string | boolean>) => ({
			id: "c",
			name: "grep",
			arguments: args,
		})
		expect(asLiteral(grep({ query: "a.b" })).arguments).toEqual({ query: "a.b", regex: false })
		expect(asLiteral(grep({ query: "a.b", regex: "yes" })).arguments).toEqual({
			query: "a.b",
			regex: false,
		})
		expect(asLiteral(grep({ query: "a.b", regex: true })).arguments).toEqual({
			query: "a.b",
			regex: true,
		})
		expect(
			grepPatternRefusal(grep({ query: String.raw`^fn [a-z]+\(`, regex: true })),
		).toBeUndefined()
		expect(grepPatternRefusal(grep({ query: "(a+)+$" }))).toBeUndefined()
		for (const runaway of [
			"(a+)+$",
			String.raw`(\w*)*x`,
			"(ab|a+){2,}",
			"^(a|a)*$",
			"^(a|aa)*$",
			String.raw`(\w|\d)+$`,
			"((a|a))*",
			"(?:(a|a)b?)+",
			"(a?){3}",
			"(?<x>a|a){2,5}",
		]) {
			expect(grepPatternRefusal(grep({ query: runaway, regex: true })), runaway).toContain(
				"repeats a group that holds a repeat or a choice",
			)
		}
		for (const safe of [
			"(ab)*c",
			"(?:abc)+x",
			"(a|b)?c",
			"a+|b+",
			String.raw`(?<year>\d{4})-(\d{2})`,
			"[(a|b)*]+",
			String.raw`\(a|b\)*`,
			"(a){1}",
		]) {
			expect(grepPatternRefusal(grep({ query: safe, regex: true })), safe).toBeUndefined()
		}
		for (const polynomial of [
			String.raw`\d*\d*\d*\d*\d*x`,
			".*.*.*x",
			String.raw`\d+\d+x`,
			String.raw`\d*,?\d*x`,
			String.raw`.*\d+$`,
			"[a-z]*[a-c]+!",
			"(?:x*)x*",
			"a.*?.*?b",
		]) {
			expect(grepPatternRefusal(grep({ query: polynomial, regex: true })), polynomial).toContain(
				"two repeats in a row that can match the same characters",
			)
		}
		for (const safe of [
			".*foo.*bar",
			String.raw`\w+\s+\w+`,
			String.raw`^\s*=\s*\d+`,
			"[a-z]*[0-9]*x",
			String.raw`\d{4}-\d{2}`,
			"a?a?a?b",
			String.raw`\[.*\]`,
		]) {
			expect(grepPatternRefusal(grep({ query: safe, regex: true })), safe).toBeUndefined()
		}
		expect(grepPatternRefusal(grep({ query: "([a", regex: true }))).toBe(
			"Invalid regular expression: /([a/: Unterminated character class. Fix the pattern, or search for the text as written without regex: true.",
		)
		expect(
			grepPatternRefusal(grep({ query: "x".repeat(MAX_GREP_PATTERN_LENGTH + 1), regex: true })),
		).toContain(`at most ${MAX_GREP_PATTERN_LENGTH} characters`)
	})

	it("refuses a file tool's path outside the directories it shares with the machine", () => {
		const call = (name: string, path?: string) => ({
			id: "f",
			name,
			arguments: path === undefined ? {} : { path },
		})
		for (const [name, path] of [
			["write", "/tmp/w.txt"],
			["read", "/etc/hostname"],
			["edit", "/etc/x"],
			["delete", "/tmp"],
			["ls", "/workspace/../etc"],
			["read", "/workspacex/a"],
			["find", "/tmp"],
		] as const) {
			expect(filePathRefusal(call(name, path)), `${name} ${path}`).toBe(
				`${path} is outside the directories the file tools share with the machine (/workspace, /mnt/session/outputs, /mnt/session/uploads, /mnt/skills, /mnt/artifacts, /mnt/memory). Use bash for other paths on the machine.`,
			)
		}
		for (const [name, path] of [
			["write", "/workspace/a.txt"],
			["read", "/workspace"],
			["write", "/mnt/session/outputs/r.md"],
			["read", "/mnt/session/uploads/b.bin"],
			["read", "/mnt/skills/s/SKILL.md"],
			["read", "/mnt/artifacts/a/x"],
			["edit", "/mnt/memory/notes/a.md"],
			["read", "/tmp/../workspace/a"],
			["ls", "/"],
			["ls", "/mnt"],
			["find", "/mnt/session"],
			["grep", undefined],
			["read", "relative.txt"],
			["bash", "/tmp"],
		] as const) {
			expect(filePathRefusal(call(name, path)), `${name} ${path}`).toBeUndefined()
		}
	})

	it("lets the file tools into the folders a runner gives the session, and no other", () => {
		const folders = ["/mnt/host/docs"]
		const call = (path: string) => ({ id: "f", name: "read", arguments: { path } })
		expect(filePathRefusal(call("/mnt/host/docs/a.md"), folders)).toBeUndefined()
		expect(inHostFolder(call("/mnt/host/docs/a.md"), folders)).toBe(true)
		expect(inHostFolder(call("../mnt/host/docs/a.md"), folders)).toBe(true)
		expect(inHostFolder(call("/workspace/a.md"), folders)).toBe(false)
		for (const path of ["/mnt/host/docs/../other/a", "/mnt/host/docsx/a", "/mnt/host/a"]) {
			expect(filePathRefusal(call(path), folders), path).toContain("/mnt/memory, /mnt/host/docs)")
		}
		expect(filePathRefusal(call("/mnt/host/docs/a.md"))).toContain("Use bash for other paths")
	})

	it("sends nothing to the workspace for a call whose turn was interrupted", async () => {
		const sent: Array<{ readonly name: string; readonly signal: AbortSignal | undefined }> = []
		const { tools } = workspaceExtension(
			[{ name: "write", description: "write", parameters: { type: "object", properties: {} } }],
			(call, signal) => {
				sent.push({ name: call.name, signal })
				return Promise.resolve({ content: [{ type: "text", text: "written" }], isError: false })
			},
		)
		const write = tools?.[0]
		if (write === undefined) {
			throw new Error("The write tool is missing.")
		}
		const api = { callId: "call-1" } as Parameters<typeof write.execute>[1]
		const interrupted = new AbortController()
		interrupted.abort()
		expect(
			await write.execute(
				{ path: "/workspace/a" },
				api,
				withAbortSignal(interrupted.signal, BACKGROUND_CONTEXT),
			),
		).toEqual({
			output: [{ type: "text", text: "The turn was interrupted before this call ran." }],
			isError: true,
		})
		expect(sent).toEqual([])

		const live = new AbortController()
		expect(
			await write.execute(
				{ path: "/workspace/a" },
				api,
				withAbortSignal(live.signal, BACKGROUND_CONTEXT),
			),
		).toEqual({ output: [{ type: "text", text: "written" }], isError: false })
		expect(sent.map(({ name }) => name)).toEqual(["write"])
		expect(sent[0]?.signal?.aborted).toBe(false)
		live.abort()
		expect(sent[0]?.signal?.aborted).toBe(true)
	})

	it("sends an image inline only as large as one stored tool result can hold", async () => {
		const { createPiTools } = await import("@cloudflare/computer/tools/pi-ai")
		const png = (size: number) => {
			const bytes = new Uint8Array(size)
			bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
			return bytes
		}
		const files = new Map([
			["/workspace/small.png", png(1000)],
			["/workspace/large.png", png(MAX_INLINE_IMAGE_BYTES + 1)],
		])
		const unused = () => Promise.reject(new Error("not used by read"))
		const { execute } = createPiTools({
			...WORKSPACE_TOOL_OPTIONS,
			workspace: {
				fs: {
					stat: (path: string) => {
						const bytes = files.get(path)
						return bytes === undefined
							? Promise.reject(new Error(`ENOENT: ${path}`))
							: Promise.resolve({
									size: bytes.byteLength,
									mtime: 0,
									mode: 0o644,
									isFile: true,
									isDirectory: false,
								})
					},
					readFile: (path: string, options?: { byteOffset?: number; byteLength?: number }) => {
						const bytes = files.get(path) ?? new Uint8Array()
						const start = options?.byteOffset ?? 0
						const end = options?.byteLength === undefined ? undefined : start + options.byteLength
						return Promise.resolve(new Blob([bytes.slice(start, end)]).stream())
					},
					writeFile: unused,
					mkdir: unused,
					rm: unused,
					find: unused,
					grep: unused,
					readdir: unused,
				},
			},
		})
		const read = (path: string) => execute({ id: "call_1", name: "read", arguments: { path } }, {})
		const small = await read("/workspace/small.png")
		expect(small.content.map(({ type }) => type)).toEqual(["text", "image"])
		const large = await read("/workspace/large.png")
		expect(large.content.map(({ type }) => type)).toEqual(["text"])
	})

	it("lets a machine reach the package registries only when its environment allows package managers", async () => {
		const limited = (allow_package_managers: boolean) =>
			allowedHostsOf({
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["example.com"],
					allow_mcp_servers: false,
					allow_package_managers,
				},
			})
		const reach = async (allowed: ReadonlyArray<string> | null, url: string) =>
			(
				await createMachineEgress({
					allowedHosts: () => allowed,
					fetch: () => Promise.resolve(new Response("ok")),
				})(new Request(url))
			).status
		expect(limited(false)).toEqual(["example.com"])
		expect(await reach(limited(true), "https://registry.npmjs.org/effect")).toBe(200)
		expect(await reach(limited(true), "https://example.com/")).toBe(200)
		expect(await reach(limited(false), "https://registry.npmjs.org/effect")).toBe(403)
		expect(await reach(limited(true), "https://example.org/")).toBe(403)
		expect(allowedHostsOf({ type: "cloud", networking: { type: "unrestricted" } })).toBeNull()
	})

	it("blocks local and private addresses unless the environment names the exact host", async () => {
		const forwarded: Array<string> = []
		let allowed: ReadonlyArray<string> | null = null
		const egress = createMachineEgress({
			allowedHosts: () => allowed,
			fetch: async (request) => {
				expect(request.redirect).toBe("manual")
				forwarded.push(request.url)
				return new Response("ok")
			},
		})
		for (const url of [
			"http://127.0.0.1:8080/",
			"http://localhost/",
			"http://service.localhost./",
			"http://169.254.169.254/",
			"http://10.0.0.5/",
			"http://[::1]/",
			"http://[::ffff:127.0.0.1]/",
		]) {
			const refused = await egress(new Request(url))
			expect(refused.status, url).toBe(403)
			expect(await refused.text()).toContain("local or private address")
		}
		expect(forwarded).toEqual([])
		expect((await egress(new Request("https://example.com/"))).status).toBe(200)

		allowed = ["127.0.0.1:8080"]
		expect((await egress(new Request("http://127.0.0.1:8080/"))).status).toBe(200)
		expect((await egress(new Request("http://127.0.0.1:9090/"))).status).toBe(403)
		expect(forwarded).toEqual(["https://example.com/", "http://127.0.0.1:8080/"])
	})

	it("reads an allowed host the way the MCP servers' check does, port included", async () => {
		const reach = async (allowed: ReadonlyArray<string>, url: string) =>
			(
				await createMachineEgress({
					allowedHosts: () => allowed,
					fetch: () => Promise.resolve(new Response("ok")),
				})(new Request(url))
			).status
		const ported = ["registry.example:8443"]
		expect(await reach(ported, "https://registry.example:8443/pkg")).toBe(200)
		expect(await reach(ported, "https://registry.example/pkg")).toBe(403)
		expect(await reach(["registry.example"], "https://registry.example:8443/pkg")).toBe(403)
		expect(await reach(["registry.example"], "https://REGISTRY.example/pkg")).toBe(200)
		for (const [host, url] of [
			["registry.example:8443", "https://registry.example:8443/pkg"],
			["registry.example", "https://registry.example:8443/pkg"],
		] as const) {
			const networking = {
				type: "limited" as const,
				allowed_hosts: [host],
				allow_mcp_servers: false,
				allow_package_managers: false,
			}
			expect(await reach([host], url)).toBe(
				mcpHostAllowed(networking, new URL(url).host) ? 200 : 403,
			)
		}
	})
})
