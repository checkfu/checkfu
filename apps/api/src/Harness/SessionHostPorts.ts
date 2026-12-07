import type { AlternateSessionOptions, HarnessWorkspace } from "@checkfu/harnesses"
import type { durableSessionMcp } from "@checkfu/harnesses/mcp"
import type { WorkspaceRuntimeLoader } from "@cloudflare/computer"
import * as Effect from "effect/Effect"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import type { SessionHostShape } from "./SessionHost.ts"
import { makeMcpNetwork } from "../Connection/McpDestination.ts"

type Run = typeof Effect.runPromise
type McpOptions = Parameters<typeof durableSessionMcp>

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

export const workspaceOver =
	(
		host: Pick<
			SessionHostShape,
			| "enterHarnessWorkspace"
			| "runHarnessWorkspaceTool"
			| "stopHarnessWorkspaceTask"
			| "saveToolResultFiles"
		>,
		run: Run,
	): ((session: string) => HarnessWorkspace) =>
	(session) => ({
		declarations: workspaceToolDeclarations,
		enter: (turn) => run(host.enterHarnessWorkspace(session, { turn })),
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
	})

export const guardedSessionMcp =
	(
		storage: McpOptions[0],
		vault: McpOptions[1],
		authorize: McpOptions[2],
		allowLoopback: boolean,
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
			fetch: makeMcpNetwork(fetch, allowLoopback),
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
	)
