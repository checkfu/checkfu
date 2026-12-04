import type { AlternateSessionOptions, HarnessWorkspace } from "@checkfu/cloudflare-harnesses"
import type { durableSessionMcp } from "@checkfu/cloudflare-harnesses/mcp"
import * as Effect from "effect/Effect"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import type { SessionHostShape } from "./SessionHost.ts"

type Run = typeof Effect.runPromise
type McpOptions = Parameters<typeof durableSessionMcp>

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

export const mcpOver =
	(
		storage: McpOptions[0],
		host: Pick<
			SessionHostShape,
			"toolAuthorization" | "mcpList" | "mcpCall" | "mcpCancel" | "apiCall"
		>,
		credentialAccess: McpOptions[2],
		run: Run,
	): NonNullable<AlternateSessionOptions["createMcp"]> =>
	async (session, turn, tools) => {
		const { durableSessionMcp } = await import("@checkfu/cloudflare-harnesses/mcp")
		return durableSessionMcp(
			storage,
			(vault) => ({
				toolAuthorization: (credential) => run(host.toolAuthorization(vault, credential)),
				mcpList: (...args) => run(host.mcpList(vault, ...args)),
				mcpCall: (...args) => run(host.mcpCall(vault, ...args)),
				mcpCancel: (...args) => run(host.mcpCancel(vault, ...args)),
				apiCall: (...args) => run(host.apiCall(vault, ...args)),
			}),
			credentialAccess,
		)(session, turn, tools)
	}
