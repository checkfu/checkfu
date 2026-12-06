import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { SessionHostWorker } from "../../src/Harness/SessionHost.ts"

const unexpectedCall = () => new Error("Unexpected Pi harness call in workflow acceptance.")
const unavailable = () => Effect.die(unexpectedCall())

export default SessionHostWorker.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE }, workersDev: false },
	Effect.succeed(
		SessionHostWorker.of({
			startMcpAuthorization: unavailable,
			stageMcpAuthorization: unavailable,
			confirmMcpAuthorization: unavailable,
			mcpAuthorizationStatus: unavailable,
			listProviderCredentials: unavailable,
			getProviderCredential: unavailable,
			createProviderCredential: unavailable,
			updateProviderCredential: unavailable,
			deleteProviderCredential: unavailable,
			dispatchJudgment: unavailable,
			cloudflareDecisionAvailable: () => Effect.succeed(false),
			dispatchCloudflareDecision: unavailable,
			recoverTurn: unavailable,
			closeUnsubmittedTurn: unavailable,
			runTurn: unavailable,
			modelAcceptsImages: unavailable,
			abortTurn: unavailable,
			eraseConversation: unavailable,
			listOutputs: unavailable,
			readOutputs: unavailable,
			pauseUsage: unavailable,
			answerCall: unavailable,
			customToolFaults: unavailable,
			importOpenApi: unavailable,
			prepareWorkspace: unavailable,
			storeRepositoryToken: unavailable,
			interruptWorkspace: unavailable,
			checkpointWorkspace: unavailable,
			discardWorkspace: unavailable,
			putSecret: unavailable,
			putOAuthSecret: unavailable,
			oauthSummary: unavailable,
			eraseSecret: unavailable,
			sealVault: unavailable,
			readSkill: unavailable,
			toolAuthorization: unavailable,
			mcpList: unavailable,
			publicMcpList: unavailable,
			mcpCall: unavailable,
			mcpCancel: unavailable,
			apiCall: unavailable,
			watchPreviews: () => Stream.die(unexpectedCall()),
			enterHarnessWorkspace: unavailable,
			runHarnessWorkspaceTool: unavailable,
			stopHarnessWorkspaceTask: unavailable,
			saveToolResultFiles: unavailable,
			rewrapVaultSecrets: unavailable,
			rewrapWorkspaceTokens: unavailable,
		}),
	),
)
