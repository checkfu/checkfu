import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { afterEach, vi } from "vitest"
import { SandboxError } from "../src/Sandbox/Sandboxes.ts"
import { PROCESS_TIMES_SCRIPT } from "../src/Workspace/ProcessTools.ts"
import { makeWorkspaceHarness } from "./SessionWorkspaceHarness.ts"

vi.mock("@cloudflare/computer", async () => ({
	Workspace: (await import("./SessionWorkspaceHarness.ts")).SqliteMockWorkspace,
	PASSTHROUGH_WALK_LIMIT: 1000,
}))

const BEGAN = 1_800_000_000_000
const HOUR = 60 * 60_000

/** A session with stored files and an awake machine at a self-hosted runner. */
const sessionAtRunner = async (sessionId: string, takesRunner: () => Promise<boolean>) => {
	const runner = {
		online: false,
		removed: 0,
		tried: 0,
		/** What a save of the machine waits for before it hands its archive over. */
		packing: async () => {},
		/** What the look at its processes waits for, before a machine is put to sleep. */
		looking: async () => {},
	}
	const harness = makeWorkspaceHarness(sessionId, {
		selfHosted: {
			open: () =>
				Effect.succeed({
					incarnation: "1",
					exec: (command: string | ReadonlyArray<string>) =>
						Effect.promise(async () => {
							const script = typeof command === "string" ? command : (command[2] ?? "")
							if (script.includes("tar -c")) {
								await runner.packing()
								return { exitCode: 0, stdout: "1\n", stderr: "" }
							}
							if (script === PROCESS_TIMES_SCRIPT) {
								await runner.looking()
							}
							return { exitCode: 0, stdout: "", stderr: "0" }
						}),
					readFile: () => Effect.succeed(new Uint8Array([1, 2, 3])),
					readTextFile: () => Effect.succeed(""),
					writeFile: () => Effect.void,
				}),
			remove: () =>
				Effect.suspend(() => {
					runner.tried += 1
					if (!runner.online) {
						return Effect.fail(new SandboxError({ message: "No runner is polling." }))
					}
					runner.removed += 1
					return Effect.void
				}),
		},
		api: {
			artifactMounts: async () => [],
			memoryMounts: async () => [],
			newWorkPaused: async () => false,
			reportMachineTime: async () => undefined,
			environmentTakesRunner: takesRunner,
		},
	})
	harness.kv.set("environment-config", {
		turn: 1,
		config: { type: "self_hosted" },
		environment_id: "env_1",
	})
	const workspace = await harness.boot()
	const written = await Effect.runPromise(
		workspace.runTool(
			{
				id: "call_1",
				name: "write",
				arguments: { path: "/mnt/session/outputs/report.txt", content: "the report" },
			},
			{ turn: 1 },
			1,
		),
	)
	expect(written.isError).toBe(false)
	harness.kv.set("machine", { phase: "awake", incarnation: "1", notice: false })
	harness.kv.set("token:rsrc_1", "a repository token")
	expect(harness.filledTables()).toContain("vfs_nodes")
	return {
		runner,
		harness,
		workspace,
		discard: () => Effect.runPromiseExit(workspace.discard(sessionId)),
		[Symbol.dispose]: () => harness[Symbol.dispose](),
	}
}

afterEach(() => {
	vi.useRealTimers()
})

describe("erasing a session whose machine is at a self-hosted runner", () => {
	it("erases what is stored and gives the machine up once its environment takes no runner again", async () => {
		using session = await sessionAtRunner("sess_no_runner_again", async () => false)
		expect(await session.discard()).toMatchObject({ _tag: "Success" })
		expect(session.harness.filledTables()).toEqual([])
		expect([...session.harness.kv.keys()]).toEqual(["discarded"])
		expect(session.runner.tried).toBe(0)
	})

	it.each([
		["the runner is offline", async () => true],
		[
			"its environment could not be read",
			async () => {
				throw new Error("The API did not answer.")
			},
		],
	])("erases what is stored and keeps trying to remove the machine while %s", async (_, takes) => {
		using session = await sessionAtRunner("sess_runner_offline", takes)
		expect(await session.discard()).toMatchObject({ _tag: "Failure" })
		expect(session.runner.tried).toBe(1)
		expect(session.harness.filledTables()).toEqual([])
		expect(session.harness.kv.has("token:rsrc_1")).toBe(false)
		expect(session.harness.kv.get("machine")).toMatchObject({ phase: "awake" })

		session.runner.online = true
		expect(await session.discard()).toMatchObject({ _tag: "Success" })
		expect(session.runner.removed).toBe(1)
		expect([...session.harness.kv.keys()]).toEqual(["discarded"])
	})

	it.each(["packing", "looking"] as const)(
		"keeps out what a sleep that was %s when the erase began would save",
		async (step) => {
			vi.useFakeTimers({ toFake: ["Date"], now: BEGAN })
			using session = await sessionAtRunner(`sess_${step}`, async () => true)
			const { harness, runner, workspace } = session
			const reached = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			await Effect.runPromise(
				workspace.runTool(
					{ id: "call_2", name: "bash", arguments: { command: "true" } },
					{ turn: 1 },
					2,
				),
			)
			runner[step] = async () => {
				reached.resolve()
				await release.promise
			}
			vi.setSystemTime(BEGAN + HOUR)
			const slept = harness.runAlarms()
			await reached.promise
			const discarded = session.discard()
			if (step === "looking") {
				expect(await discarded).toMatchObject({ _tag: "Failure" })
			}
			release.resolve()
			await slept
			expect(await discarded).toMatchObject({ _tag: "Failure" })
			expect(harness.filledTables()).toEqual([])
		},
	)
})
