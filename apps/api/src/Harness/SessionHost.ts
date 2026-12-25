import type { ApiRequest } from "@checkfu/pi/openapi"
import type { CallerPublicKey } from "../Connection/CallerSigning.ts"
import type { ToolUrlAnswer, ToolUrlCall } from "../Connection/ToolUrlCall.ts"
import type { McpEventRpcRequest, McpEventRpcResult } from "../Connection/McpEventRpc.ts"
import type { FixedRequestHeaders } from "../Connection/FixedRequestHeaders.ts"
import type * as Schema from "effect/Schema"
import type { Connection } from "../Connection/Connection.do.ts"
import type {
	ChannelImageDownload,
	ChannelFileRequest,
	ChannelImageSource,
} from "../Connection/VaultChannelFile.ts"
import type {
	VaultCatalogPollAnswer,
	VaultCatalogPollInput,
} from "../Connection/VaultCatalogPoll.ts"
import type { CustodyRewrapDirection, CustodyRewrapResult } from "../Connection/CustodyCipher.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type * as Stream from "effect/Stream"
import type { PreviewPacket } from "@checkfu/pi/session-protocol"
import type * as Effect from "effect/Effect"
import type { TraceTransport } from "../Webhooks/TraceTransport.ts"
import type { SessionHostCalls } from "./SessionHostCalls.ts"
import type { McpListOutcome, VaultMcpRemote } from "@checkfu/pi/mcp"

/** @public */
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
			file: ChannelFileRequest,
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
		readonly callerPublicKeys: () => Effect.Effect<ReadonlyArray<CallerPublicKey>>
		readonly callToolUrl: (call: ToolUrlCall) => Effect.Effect<ToolUrlAnswer>
		readonly rewrapVaultSecrets: (
			vaultId: string,
			direction: CustodyRewrapDirection,
		) => Effect.Effect<CustodyRewrapResult>
		readonly rewrapTraceHeaders: TraceTransport["Service"]["rewrapTraceHeaders"]
		readonly relayWorkspaceEgress: (sessionId: string, request: Request) => Effect.Effect<Response>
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
