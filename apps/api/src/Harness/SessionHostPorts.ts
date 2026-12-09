import type {
	AlternateSessionOptions,
	HarnessWorkspace,
	HarnessWorkspaceNative,
} from "@checkfu/harnesses"
import type { durableSessionMcp } from "@checkfu/harnesses/mcp"
import type { WorkspaceRuntimeLoader } from "@cloudflare/computer"
import * as Effect from "effect/Effect"
import type {
	NativeWorkspaceOperation,
	NativeWorkspaceOutcome,
} from "../Workspace/NativeWorkspace.ts"
import { WORKING_DIRECTORY } from "../Workspace/WorkspacePolicy.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import type { SessionHostShape } from "./SessionHost.ts"
import { makeMcpNetwork } from "../Connection/McpDestination.ts"
import {
	isSessionAutomationAddress,
	SESSION_AUTOMATION_MCP_MAX_BODY,
	SESSION_AUTOMATION_MCP_URL,
} from "../Workflow/SessionAutomationConnector.ts"
import type { SessionAutomationMcpReply } from "../Workflow/SessionAutomationConnector.ts"

type Run = typeof Effect.runPromise
type McpOptions = Parameters<typeof durableSessionMcp>

type SessionAutomationMcp = (
	session: string,
	turn: number,
	body: string,
	signal: AbortSignal,
) => Promise<SessionAutomationMcpReply>

const sessionMcpNetwork =
	(
		network: typeof fetch,
		session: string,
		admittedTurn: () => number,
		followUps: SessionAutomationMcp,
	): typeof fetch =>
	async (input, init) => {
		const url = typeof input === "object" && "url" in input ? input.url : String(input)
		if (!isSessionAutomationAddress(url)) {
			return network(input, init)
		}
		if (new URL(url).href !== SESSION_AUTOMATION_MCP_URL) {
			return new Response(null, { status: 404 })
		}
		const request = new Request(input, init)
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { allow: "POST" } })
		}
		const body = await request.text()
		if (new TextEncoder().encode(body).length > SESSION_AUTOMATION_MCP_MAX_BODY) {
			return new Response(null, { status: 413 })
		}
		const reply = await followUps(session, admittedTurn(), body, request.signal)
		return new Response(reply.body, {
			status: reply.status,
			headers: { "content-type": "application/json" },
		})
	}

export const CODEMODE_LOADER = "CODEMODE_LOADER"

const isWorkspaceLoader = (value: unknown): value is WorkspaceRuntimeLoader =>
	typeof value === "object" && value !== null && "load" in value && typeof value.load === "function"

export const workspaceScriptLoader = (env: unknown): WorkspaceRuntimeLoader => {
	if (typeof env === "object" && env !== null && CODEMODE_LOADER in env) {
		const binding = env[CODEMODE_LOADER]
		if (isWorkspaceLoader(binding)) {
			return binding
		}
	}
	throw new Error("The Code Mode Worker Loader is unavailable.")
}

const NATIVE_WORKSPACE_TASK_BASE = 100_000

const unexpectedNativeWorkspaceOutcome = (): never => {
	throw new Error("Unexpected native workspace operation response.")
}

const createNativeWorkspacePort = (
	session: string,
	activeTurn: () => number,
	host: Pick<SessionHostShape, "runNativeWorkspaceOperation" | "stopHarnessWorkspaceTask">,
	run: Run,
): HarnessWorkspaceNative => {
	let nextTaskId = NATIVE_WORKSPACE_TASK_BASE
	const invokeOptional = async (
		op: NativeWorkspaceOperation,
		signal?: AbortSignal,
	): Promise<NativeWorkspaceOutcome | null> => {
		const turn = activeTurn()
		nextTaskId += 1
		const taskId = nextTaskId
		return run(
			host
				.runNativeWorkspaceOperation(session, op, { turn }, taskId)
				.pipe(
					Effect.onInterrupt(() =>
						Effect.ignore(host.stopHarnessWorkspaceTask(session, { turn }, taskId)),
					),
				),
			{ signal },
		)
	}
	const invoke = async (
		op: NativeWorkspaceOperation,
		signal?: AbortSignal,
	): Promise<NativeWorkspaceOutcome> => {
		const outcome = await invokeOptional(op, signal)
		if (outcome === null) {
			throw new Error("This turn has ended; the workspace no longer accepts its calls.")
		}
		return outcome
	}

	return {
		cwd: WORKING_DIRECTORY,
		fs: {
			root: WORKING_DIRECTORY,
			stat: async (path, signal) => {
				const res = await invoke({ op: "stat", path }, signal)
				return res.op === "stat" ? res.stat : unexpectedNativeWorkspaceOutcome()
			},
			lstat: async (path, signal) => {
				const res = await invoke({ op: "lstat", path }, signal)
				return res.op === "lstat" ? res.stat : unexpectedNativeWorkspaceOutcome()
			},
			readBytes: async (path, signal) => {
				const res = await invoke({ op: "readBytes", path }, signal)
				return res.op === "readBytes" ? res.bytes : unexpectedNativeWorkspaceOutcome()
			},
			writeBytes: async (path, content, signal) => {
				const res = await invoke({ op: "writeBytes", path, content }, signal)
				if (res.op !== "writeBytes") {
					unexpectedNativeWorkspaceOutcome()
				}
			},
			deleteFile: async (path, signal) => {
				const res = await invoke({ op: "deleteFile", path }, signal)
				if (res.op !== "deleteFile") {
					unexpectedNativeWorkspaceOutcome()
				}
			},
			listDir: async (path, signal) => {
				const res = await invoke({ op: "listDir", path }, signal)
				return res.op === "listDir" ? res.entries : unexpectedNativeWorkspaceOutcome()
			},
		},
		shell: {
			defaultTimeoutMs: 120_000,
			maxTimeoutMs: 600_000,
			exec: async (request) => {
				const res = await invoke(
					{
						op: "shellExec",
						command: request.command,
						cwd: request.cwd,
						timeoutMs: request.timeoutMs,
						...(request.env === undefined ? {} : { env: request.env }),
						...(request.stdin === undefined ? {} : { stdin: request.stdin }),
					},
					request.signal,
				)
				return res.op === "shellExec" ? res.result : unexpectedNativeWorkspaceOutcome()
			},
		},
		skills: {
			list: async (signal) => {
				const res = await invokeOptional({ op: "listSkills" }, signal)
				if (res === null) {
					return []
				}
				return res.op === "listSkills" ? res.skills : unexpectedNativeWorkspaceOutcome()
			},
			get: async (name, signal) => {
				const res = await invokeOptional({ op: "getSkill", name }, signal)
				if (res === null) {
					return undefined
				}
				return res.op === "getSkill" ? res.skill : unexpectedNativeWorkspaceOutcome()
			},
		},
		web: {
			fetch: async ({ url }, signal) => {
				const res = await invoke({ op: "webFetch", url }, signal)
				return res.op === "webFetch" ? res.response : unexpectedNativeWorkspaceOutcome()
			},
		},
	}
}

export const workspaceOver =
	(
		host: Pick<
			SessionHostShape,
			| "enterHarnessWorkspace"
			| "runHarnessWorkspaceTool"
			| "runNativeWorkspaceOperation"
			| "stopHarnessWorkspaceTask"
			| "saveToolResultFiles"
		>,
		run: Run,
	): ((session: string) => HarnessWorkspace) =>
	(session) => {
		let currentTurn = 1
		return {
			declarations: workspaceToolDeclarations,
			enter: (turn) => {
				currentTurn = turn
				return run(host.enterHarnessWorkspace(session, { turn }))
			},
			call: (turn, call, taskId, signal) =>
				run(
					host
						.runHarnessWorkspaceTool(session, call, { turn }, taskId)
						.pipe(
							Effect.onInterrupt(() =>
								Effect.ignore(host.stopHarnessWorkspaceTask(session, { turn }, taskId)),
							),
						),
					{ signal },
				),
			saveToolResultFiles: (turn, files, taskId, signal) =>
				run(host.saveToolResultFiles(session, files, { turn }, taskId), { signal }),
			native: createNativeWorkspacePort(session, () => currentTurn, host, run),
		}
	}

export const guardedSessionMcp =
	(
		storage: McpOptions[0],
		vault: McpOptions[1],
		authorize: McpOptions[2],
		allowLoopback: boolean,
		followUps: SessionAutomationMcp,
	): ReturnType<typeof durableSessionMcp> =>
	async (session, admittedTurn, agentTools) => {
		const { makeSessionMcp, vaultsOver } = await import("@checkfu/harnesses/mcp")
		return makeSessionMcp({
			kv: {
				get: (key) => storage.kv.get(key),
				put: (key, value) => storage.kv.put(key, value),
			},
			vaults: vaultsOver(vault, session, authorize),
			admittedTurn,
			agentTools,
			fetch: sessionMcpNetwork(
				makeMcpNetwork(fetch, allowLoopback),
				session,
				admittedTurn,
				followUps,
			),
		})
	}

export const mcpOver = (
	storage: McpOptions[0],
	host: Pick<
		SessionHostShape,
		"toolAuthorization" | "mcpList" | "mcpCall" | "mcpCancel" | "apiCall"
	>,
	credentialAccess: McpOptions[2],
	run: Run,
	allowLoopback: boolean,
	followUps: SessionAutomationMcp,
): NonNullable<AlternateSessionOptions["createMcp"]> =>
	guardedSessionMcp(
		storage,
		(vault) => ({
			toolAuthorization: (credential) => run(host.toolAuthorization(vault, credential)),
			mcpList: (...args) => run(host.mcpList(vault, ...args)),
			mcpCall: (...args) => run(host.mcpCall(vault, ...args)),
			mcpCancel: (...args) => run(host.mcpCancel(vault, ...args)),
			apiCall: (...args) => run(host.apiCall(vault, ...args)),
		}),
		credentialAccess,
		allowLoopback,
		followUps,
	)
