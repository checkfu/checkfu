import type { AgentGitIdentity, EnvironmentBuild, EnvironmentConfig } from "@checkfu/sdk/Schemas"
import type { RunVerification, RunVerifyStep } from "@checkfu/pi/session-protocol"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { HarnessCallFailed } from "../HarnessCall.ts"
import type { WorkspaceEdit } from "./WorkspaceEdit.ts"
import type { OutputBytes, OutputRead, OutputsListing } from "./SessionOutputs.ts"
import type {
	MachineStatus,
	ProcessAnswer,
	ProcessCall,
	RepositoryMount,
	TurnToken,
	WorkspacePreparation,
	WorkspaceRestore,
} from "./WorkspaceShapes.ts"
import type { PreparedSession } from "./WorkspaceStorageProxy.ts"

export interface SessionWorkspacesService {
	/** What the session's machine is doing, read without waking it. */
	readonly machineStatus?: (id: string) => Effect.Effect<MachineStatus, HarnessCallFailed>
	readonly environmentBuild?: (
		id: string,
		config: EnvironmentConfig,
		action: "read" | "rebuild",
	) => Effect.Effect<EnvironmentBuild, HarnessCallFailed>
	readonly prepareWorkspace: (
		sessionId: string,
		token: TurnToken,
		repositories: ReadonlyArray<RepositoryMount>,
		config: EnvironmentConfig | null,
		environmentId: string,
		gitIdentity: AgentGitIdentity | undefined,
		session?: PreparedSession,
	) => Effect.Effect<WorkspacePreparation, HarnessCallFailed>
	readonly storeRepositoryToken: (
		sessionId: string,
		resourceId: string,
		token: string,
		replace: boolean,
	) => Effect.Effect<void, HarnessCallFailed>
	readonly interruptWorkspace: (
		sessionId: string,
		token: TurnToken,
	) => Effect.Effect<void, HarnessCallFailed>
	readonly checkpointWorkspace: (
		sessionId: string,
		token: TurnToken,
	) => Effect.Effect<void, HarnessCallFailed>
	/** Runs a run's verify step in the machine the turn left, before the turn ends. */
	readonly verifyWorkspace: (
		sessionId: string,
		token: TurnToken,
		step: RunVerifyStep,
	) => Effect.Effect<RunVerification, HarnessCallFailed>
	/** Changes a file of the workspace under the turn's fence and saves it as a commit; a refusal says why. */
	readonly editWorkspaceFile: (
		sessionId: string,
		token: TurnToken,
		edit: WorkspaceEdit,
	) => Effect.Effect<string | undefined, HarnessCallFailed>
	/** Lists, starts, reads or stops the background processes of the session's machine. */
	readonly workspaceProcess: (
		sessionId: string,
		token: TurnToken,
		call: ProcessCall,
	) => Effect.Effect<ProcessAnswer, HarnessCallFailed>
	/** Puts the saved workspace back to an earlier commit, recorded against `turn`. */
	readonly restoreWorkspace: (
		sessionId: string,
		commitId: string,
		turn: number,
	) => Effect.Effect<WorkspaceRestore, HarnessCallFailed>
	readonly listOutputs: (
		sessionId: string,
		turn: number,
	) => Effect.Effect<OutputsListing | null, HarnessCallFailed>
	readonly readOutputs: (
		sessionId: string,
		turn: number,
		files: ReadonlyArray<OutputRead>,
	) => Effect.Effect<ReadonlyArray<OutputBytes> | null, HarnessCallFailed>
	readonly discardWorkspace: (sessionId: string) => Effect.Effect<void, HarnessCallFailed>
}

export class SessionWorkspaces extends Context.Service<
	SessionWorkspaces,
	SessionWorkspacesService
>()("@checkfu/api/SessionWorkspaces") {}
