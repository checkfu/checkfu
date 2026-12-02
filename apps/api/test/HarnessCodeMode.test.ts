import type { WorkspaceModuleCallContext, WorkspaceRuntimeValue } from "@cloudflare/computer"
import { turnCalls } from "@checkfu/domain/Session/ToolEventBounds"
import { expect, it, vi } from "vitest"
import { withHarnessCodeMode } from "../src/Harness/HarnessCodeMode.ts"
import type { HarnessToolOutcome } from "../src/Harness/HarnessTools.ts"
import { makeHarnessToolActions } from "../src/Harness/ToolActions.ts"
import type { HarnessTurnRequest } from "../src/Harness/TurnContract.ts"

const { runScript } = vi.hoisted(() => ({
	runScript:
		vi.fn<
			(invoke: (name: string) => Promise<WorkspaceRuntimeValue | undefined>) => Promise<string>
		>(),
}))

type Invoke = (
	args: ReadonlyArray<WorkspaceRuntimeValue>,
	context: Pick<WorkspaceModuleCallContext, "callId" | "execution" | "signal">,
) => Promise<WorkspaceRuntimeValue | undefined>
type Backend = { readonly modules: { readonly "codemode:checkfu": { readonly invoke: Invoke } } }

vi.mock("@cloudflare/computer/backends/codemode", () => ({
	CodemodeBackend: class {
		readonly options: Backend
		constructor(options: Backend) {
			this.options = options
		}
	},
}))

vi.mock("@cloudflare/computer", () => ({
	isWorkspaceError: (error: unknown) => error === missing,
	Workspace: class {
		readonly runtime
		constructor({ backends: [backend] }: { readonly backends: readonly [{ options: Backend }] }) {
			this.runtime = {
				getExec: () => Promise.reject(missing),
				exec: (
					_source: string,
					{ id, metadata }: { id: string; metadata: Readonly<Record<string, string>> },
				) => ({
					result: async () => {
						const value = await runScript((name) =>
							backend.options.modules["codemode:checkfu"].invoke([name, {}], {
								execution: { id, metadata },
								callId: "lookup",
								signal: new AbortController().signal,
							}),
						)
						return { exitCode: 0, stdout: "", stderr: "", value: { value, store: {} } }
					},
					[Symbol.dispose]: () => undefined,
				}),
			}
		}
	},
}))

const missing = { code: "ENOENT" }
const request: HarnessTurnRequest = {
	harness: "custom",
	operationId: "turn:1",
	turn: 1,
	provider: "custom",
	modelId: "fixture",
	system: null,
	text: "Read the report.",
	unpublishedOperationIds: [],
}
const report = {
	name: "report",
	description: "Read the report.",
	parameters: { type: "object" },
} as const
const storageOf = (state = new Map<string, unknown>()) => ({
	kv: {
		get: <T>(key: string) => state.get(key) as T | undefined,
		put: (key: string, value: unknown) => {
			state.set(key, value)
		},
	},
	transactionSync: <A>(perform: () => A) => perform(),
	sync: async () => {},
})
const output = (text: string) => ({
	kind: "result",
	result: { content: [{ type: "text", text }], isError: false },
})

const makeFixture = (
	result: HarnessToolOutcome,
	options: { readonly allowed?: boolean; readonly data?: Map<string, unknown> } = {},
) => {
	const data = options.data ?? new Map<string, unknown>()
	const storage = storageOf(data)
	const calls = turnCalls()
	const actions = makeHarnessToolActions(
		storage,
		() => false,
		() => calls,
	)
	const execute = vi.fn(async () =>
		result.kind === "result"
			? { ...result.result, ...(result.truncated === true ? { truncated: true as const } : {}) }
			: { content: [], isError: true },
	)
	const call = vi.fn<ReturnType<typeof withHarnessCodeMode>["call"]>(
		(request, call, signal, visibility) =>
			result.kind === "paused"
				? Promise.resolve(result)
				: actions.invoke(
						request,
						call,
						{ name: report.name, server: "fixture", awaits: null, execute },
						signal,
						visibility,
					),
	)
	const list = async () => [report]
	const host = withHarnessCodeMode({
		host: {
			list,
			listConnectors: list,
			listAutomaticallyAllowed: async () => (options.allowed === false ? [] : [report]),
			call,
		},
		storage: storage as Parameters<typeof withHarnessCodeMode>[0]["storage"],
		actions,
		readRequest: (operationId) => (operationId === request.operationId ? request : undefined),
		loader: () => ({
			load: () => {
				throw new Error("Expected the deterministic executor.")
			},
		}),
	})
	const run = (id: string) =>
		host.call(
			request,
			{ id, name: "codemode", arguments: { code: "return await tools.report({})" } },
			new AbortController().signal,
		)
	return { call, data, execute, run }
}

it.each([
	{ label: "text failure", isError: true, expected: "caught: Report unavailable." },
	{
		label: "structured failure",
		isError: true,
		structuredOutput: { status: "unavailable" },
		expected: "caught: Report unavailable.",
	},
	{
		label: "structured spill failure",
		isError: true,
		structuredOutput: { status: "ready" },
		text: "The tool result files could not be saved in the workspace.",
		truncated: true,
		expected:
			"caught: The tool result files could not be saved in the workspace.\n[Tool result truncated.]",
	},
	{
		label: "structured success",
		isError: false,
		structuredOutput: { status: "ready" },
		expected: 'continued: {"status":"ready"}',
	},
	{ label: "false", isError: false, structuredOutput: false, expected: "continued: false" },
	{ label: "zero", isError: false, structuredOutput: 0, expected: "continued: 0" },
	{ label: "null", isError: false, structuredOutput: null, expected: "continued: null" },
] as const)("preserves $label at the script boundary", async (scenario) => {
	let data: Map<string, unknown>
	let replayData: Map<string, unknown> | undefined
	runScript.mockImplementation(async (invoke) => {
		try {
			return "continued: " + JSON.stringify(await invoke("report"))
		} catch (error) {
			return "caught: " + (error as Error).message
		} finally {
			replayData = structuredClone(data)
		}
	})
	const result: HarnessToolOutcome = {
		kind: "result",
		result: {
			content: [{ type: "text", text: "text" in scenario ? scenario.text : "Report unavailable." }],
			isError: scenario.isError,
			...("structuredOutput" in scenario ? { structuredOutput: scenario.structuredOutput } : {}),
		},
		...("truncated" in scenario ? { truncated: scenario.truncated } : {}),
	}
	const first = makeFixture(result)
	data = first.data
	expect(await first.run("script")).toMatchObject(output(scenario.expected))
	expect(first.execute).toHaveBeenCalledOnce()
	if (replayData === undefined) {
		throw new Error("Expected a persisted action before the script completed.")
	}
	const reopened = makeFixture(result, { data: replayData })
	data = reopened.data
	expect(await reopened.run("script")).toMatchObject(output(scenario.expected))
	expect(reopened.call).toHaveBeenCalledOnce()
	expect(reopened.execute).not.toHaveBeenCalled()
})

it.each([false, true])("refuses tools that need approval (offered: %s)", async (allowed) => {
	runScript.mockImplementation(async (invoke) => {
		await expect(invoke("report")).rejects.toThrow(
			"Scripts can only call tools allowed without approval.",
		)
		return "refused"
	})
	const fixture = makeFixture(
		{
			kind: "paused",
			action: {
				tool_use_id: "approval",
				awaits: "confirmation",
				name: "report",
				mcp_server_name: "fixture",
				input: {},
			},
		},
		{ allowed },
	)
	expect(await fixture.run("script")).toMatchObject(output("refused"))
	expect(fixture.call).toHaveBeenCalledTimes(allowed ? 1 : 0)
	expect(fixture.execute).not.toHaveBeenCalled()
})
