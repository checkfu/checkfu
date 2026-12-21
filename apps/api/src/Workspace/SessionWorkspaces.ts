import type {
	AgentGitIdentity,
	EnvironmentBuild,
	EnvironmentServiceStatus,
	EnvironmentConfig,
} from "@checkfu/sdk/Schemas"
import type { RunVerification, RunVerifyStep } from "@checkfu/pi/session-protocol"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { HarnessCallFailed } from "../HarnessCall.ts"
import type { OutputBytes, OutputRead, OutputsListing } from "./SessionOutputs.ts"
import type {
	RepositoryMount,
	TurnToken,
	WorkspacePreparation,
	WorkspaceRestore,
} from "./WorkspaceShapes.ts"

export interface SessionWorkspacesService {
	readonly sealTraceHeaders?: (
		workspace: string,
		id: string,
		endpoint: string,
		headers: Readonly<Record<string, string>>,
	) => Effect.Effect<string | null, HarnessCallFailed>
	readonly sendTrace?: (
		workspace: string,
		id: string,
		endpoint: string,
		sealed: string,
		body: string,
	) => Effect.Effect<number | null, HarnessCallFailed>
	readonly serviceStatus?: (
		id: string,
	) => Effect.Effect<ReadonlyArray<EnvironmentServiceStatus>, HarnessCallFailed>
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
		gitIdentity?: AgentGitIdentity,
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
	/** Writes a file into the workspace under the turn's fence and saves it as a commit; a refusal says why. */
	readonly writeWorkspaceFile: (
		sessionId: string,
		token: TurnToken,
		path: string,
		content: Uint8Array,
	) => Effect.Effect<string | undefined, HarnessCallFailed>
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
