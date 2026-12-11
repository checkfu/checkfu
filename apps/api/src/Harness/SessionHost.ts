import type { ApiRequest } from "@checkfu/harnesses/openapi"
import type { McpEventRpcRequest, McpEventRpcResult } from "../Connection/McpEventRpc.ts"
import type { FixedRequestHeaders } from "../Connection/FixedRequestHeaders.ts"
import type * as Schema from "effect/Schema"
import type { Connection } from "../Connection/Connection.do.ts"
import type {
	ChannelImageDownload,
	ChannelImageRequest,
	ChannelImageSource,
} from "../Connection/VaultChannelFile.ts"
import type {
	VaultCatalogPollAnswer,
	VaultCatalogPollInput,
} from "../Connection/VaultCatalogPoll.ts"
import type { CustodyRewrapDirection, CustodyRewrapResult } from "../Connection/CustodyCipher.ts"
import type {
	NativeWorkspaceOperation,
	NativeWorkspaceOutcome,
} from "../Workspace/NativeWorkspace.ts"
import type { NativeStepRequest, NativeStepResult } from "@checkfu/harnesses/native-protocol"
import type { TurnToken } from "../Workspace/WorkspaceShapes.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Stream from "effect/Stream"
import type { PreviewPacket } from "@checkfu/harnesses/session-protocol"
import type * as Effect from "effect/Effect"
import type { SessionHostCalls } from "./SessionHostCalls.ts"
import type { McpListOutcome, VaultMcpRemote } from "@checkfu/harnesses/mcp"
import type { ToolResultFile } from "@checkfu/harnesses/workspace"

export { TURN_CODE_UPDATE_STRATEGY } from "../Compatibility.ts"

type Calls = typeof SessionHostCalls

type VaultRemote = Required<VaultMcpRemote>

type VaultToolCalls = {
	readonly [Method in keyof VaultRemote]: (
		vaultId: string,
		...args: Parameters<VaultRemote[Method]>
	) => Effect.Effect<Awaited<ReturnType<VaultRemote[Method]>>>
}

export type SessionHostShape = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"]>
} & VaultToolCalls & {
		readonly downloadChannelFile: (
			vaultId: string,
			callId: string,
			credentialId: string,
			authorization: string,
			source: ChannelImageSource,
			file: ChannelImageRequest,
		) => Effect.Effect<ChannelImageDownload>
		readonly apiCallWithFixedHeaders?: (
			vaultId: string,
			credentialId: string,
			request: ApiRequest,
			fixedHeaders: FixedRequestHeaders,
			callId: string,
			responseLimit?: number,
		) => Effect.Effect<Schema.Json>
		readonly mcpEventRpc?: (
			vaultId: string,
			credentialId: string,
			url: string,
			request: McpEventRpcRequest,
			callId: string,
			expectedAuthorization: string,
		) => Effect.Effect<McpEventRpcResult>
		readonly catalogPoll: (
			vaultId: string,
			credentialId: string,
			input: VaultCatalogPollInput,
			callId: string,
			expectedAuthorization?: string,
		) => Effect.Effect<VaultCatalogPollAnswer>
		readonly watchPreviews: (conversation: string) => Stream.Stream<PreviewPacket>
		readonly publicMcpList: (url: string) => Effect.Effect<McpListOutcome>
		readonly enterHarnessWorkspace: (session: string, token: TurnToken) => Effect.Effect<boolean>
		readonly runHarnessWorkspaceTool: (
			session: string,
			call: WorkspaceToolCall,
			token: TurnToken,
			taskId: number,
		) => Effect.Effect<WorkspaceToolResult>
		readonly runNativeWorkspaceOperation: (
			session: string,
			op: NativeWorkspaceOperation,
			token: TurnToken,
			taskId: number,
		) => Effect.Effect<NativeWorkspaceOutcome | null>
		readonly runColocatedNativeStep: (
			session: string,
			step: NativeStepRequest,
			token: TurnToken,
			receiptToken?: string,
			conversation?: string,
			stepId?: string,
		) => Effect.Effect<NativeStepResult | null>
		readonly reattachColocatedNativeStep: (
			session: string,
			stepId: string,
			token: TurnToken,
			conversation?: string,
		) => Effect.Effect<NativeStepResult | "missing" | null>
		readonly abortColocatedNativeStep: (
			session: string,
			stepId: string,
			token: TurnToken,
		) => Effect.Effect<void>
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
		readonly rewrapVaultSecrets: (
			vaultId: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyRewrapResult>
		readonly rewrapWorkspaceTokens: (
			sessionId: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyRewrapResult>
	}

export class SessionHostWorker extends Cloudflare.Worker<
	SessionHostWorker,
	SessionHostShape,
	Connection
>()("PiHarnessWorker") {}
