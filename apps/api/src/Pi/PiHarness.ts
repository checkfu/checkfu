import type { Connection } from "../Connection/Connection.do.ts"
import type { TurnToken } from "../Workspace/WorkspaceShapes.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Stream from "effect/Stream"
import type { PreviewPacket } from "../Harness/TurnPreviews.ts"
import type * as Effect from "effect/Effect"
import type { PiHarnessCalls } from "./PiTurn.ts"
import type { VaultMcpRemote } from "./PiMcpSession.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"

export const TURN_CODE_UPDATE_STRATEGY = {
	mode: "deferred",
	maxDelay: "12 minutes",
} as const

type Calls = typeof PiHarnessCalls

type VaultRemote = Required<VaultMcpRemote>

type VaultCalls = {
	readonly [Method in keyof VaultRemote]: (
		vaultId: string,
		...args: Parameters<VaultRemote[Method]>
	) => Effect.Effect<Awaited<ReturnType<VaultRemote[Method]>>>
}

export type PiHarnessShape = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"]>
} & VaultCalls & {
		readonly watchPreviews: (conversation: string) => Stream.Stream<PreviewPacket>
		readonly enterHarnessWorkspace: (session: string, token: TurnToken) => Effect.Effect<boolean>
		readonly runHarnessWorkspaceTool: (
			session: string,
			call: WorkspaceToolCall,
			token: TurnToken,
			taskId: number,
		) => Effect.Effect<WorkspaceToolResult>
		readonly stopHarnessWorkspaceTask: (
			session: string,
			token: TurnToken,
			taskId: number,
		) => Effect.Effect<void>
		readonly saveToolResultFiles: (
			session: string,
			files: ReadonlyArray<ToolResultFile>,
			token: TurnToken,
			taskId: number,
		) => Effect.Effect<boolean>
	}

export class PiHarnessWorker extends Cloudflare.Worker<
	PiHarnessWorker,
	PiHarnessShape,
	Connection
>()("PiHarnessWorker") {}
