import type { TurnToken } from "../Workspace/WorkspaceShapes.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Stream from "effect/Stream"
import type { PreviewPacket } from "./PiEventPreviews.ts"
import type * as Effect from "effect/Effect"
import type { PiHarnessCalls, PiTurnOutcome, PiTurnRequest } from "./PiTurn.ts"

export const TURN_CODE_UPDATE_STRATEGY = {
	mode: "deferred",
	maxDelay: "12 minutes",
} as const

type Calls = typeof PiHarnessCalls

export type PiHarnessShape = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"]>
} & {
	readonly watchPreviews: (conversation: string) => Stream.Stream<PreviewPacket>
	readonly runNativeWorkspaceTurn: (
		session: string,
		request: PiTurnRequest,
	) => Effect.Effect<PiTurnOutcome>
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
}

export class PiHarnessWorker extends Cloudflare.Worker<PiHarnessWorker, PiHarnessShape>()(
	"PiHarnessWorker",
) {}
