import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { TurnExecutor } from "../../src/Harness/TurnExecutor.ts"
import type { TurnExecutorService } from "../../src/Harness/TurnExecutor.ts"
import { HarnessCallFailed } from "../../src/HarnessCall.ts"
import { SessionWorkspaces } from "../../src/Workspace/SessionWorkspaces.ts"
import type { SessionWorkspacesService } from "../../src/Workspace/SessionWorkspaces.ts"

const NO_WORKSPACES: SessionWorkspacesService = {
	prepareWorkspace: (_sessionId, _token, _repositories, _hosts, config) =>
		Effect.succeed({ ok: true, environment_config: config ?? null, machine_credentials: [] }),
	storeRepositoryToken: () => Effect.void,
	interruptWorkspace: () => Effect.void,
	checkpointWorkspace: () => Effect.void,
	listOutputs: () => Effect.succeed({ ok: true, files: [], skipped: [] }),
	readOutputs: () => Effect.succeed([]),
	discardWorkspace: () => Effect.void,
}

export const makeTurnExecutorLayer = (
	turns: Omit<TurnExecutorService, "pauseUsage" | "answerCall" | "eraseConversation"> &
		Partial<Pick<TurnExecutorService, "pauseUsage" | "answerCall" | "eraseConversation">>,
	workspaces: SessionWorkspacesService = NO_WORKSPACES,
) =>
	Layer.mergeAll(
		Layer.succeed(TurnExecutor, {
			pauseUsage: () =>
				Effect.fail(new HarnessCallFailed({ cause: "No turn of this harness pauses" })),
			answerCall: () => Effect.succeed("gone" as const),
			eraseConversation: () => Effect.void,
			...turns,
		}),
		Layer.succeed(SessionWorkspaces, workspaces),
	)
