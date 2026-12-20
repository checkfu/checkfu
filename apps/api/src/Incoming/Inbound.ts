import type {
	InboundBinding,
	InboundBindingInput,
	InboundSetup,
	RegisterInboundSubscriptionBody,
} from "@checkfu/sdk/Api"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"

export const MAX_INBOUND_BYTES = 64 * 1024

export interface InboundReply {
	readonly status: number
	readonly body: Schema.JsonObject
	readonly retry_at?: number
	readonly empty?: true
}

export type InboundBindingRecord = Omit<InboundBinding, "created_at" | "updated_at"> & {
	readonly created_at: number | null
	readonly updated_at: number | null
}

export interface InboundBindingRecordPage {
	readonly data: ReadonlyArray<InboundBindingRecord>
	readonly next_page: string | null
}

export type InboundRegistrationResult =
	| InboundBindingRecord
	| null
	| "refused"
	| "unavailable"
	| "uncertain"
export type InboundRevocation = {
	/** Whether this call revoked the binding or found it revoked; an object of an older release leaves it out. */
	readonly revoked?: "now" | "before"
	readonly subscription_cleanup?: "removed" | "uncertain"
}

export const INBOUND_REGISTRATION_ORIGIN_ENV = "CHECKFU_INBOUND_REGISTRATION_ORIGIN"

export type InboundMetadataPatch = Readonly<Record<string, string | null>> | null

interface InboundService {
	readonly list: (
		cursor?: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundBindingRecordPage>
	readonly get: (
		id: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundBindingRecord | null>
	readonly create: (
		id: string,
		input: InboundBindingInput,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<(InboundBindingRecord & { readonly signing_secret?: string }) | null>
	readonly update: (
		id: string,
		metadata: InboundMetadataPatch | undefined,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundBindingRecord | null | "invalid">
	readonly setup: (id: string, workspaceId?: WorkspaceId) => Effect.Effect<InboundSetup | null>
	readonly confirm: (
		id: string,
		token: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundBindingRecord | null>
	readonly setSigningSecret: (
		id: string,
		token: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundBindingRecord | null | "invalid" | "managed">
	readonly registerSubscription: (
		id: string,
		input: RegisterInboundSubscriptionBody,
		workspaceId: WorkspaceId,
	) => Effect.Effect<InboundRegistrationResult>
	readonly revoke: (
		id: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<InboundRevocation | null>
	readonly customVerificationHeaders?: (
		id: string,
		method?: "GET" | "POST",
	) => Effect.Effect<ReadonlyArray<string>>
	readonly challengeActivation?: (
		id: string,
		headers: Readonly<Record<string, string>>,
	) => Effect.Effect<InboundReply>
	readonly receive: (
		id: string,
		headers: Readonly<Record<string, string>>,
		body: Uint8Array,
	) => Effect.Effect<InboundReply>
}

export const Inbound = Context.Reference<InboundService | null>("@checkfu/api/Inbound", {
	defaultValue: () => null,
})

export const ChannelNetwork = Context.Reference<typeof fetch>(
	"@checkfu/api/Incoming/ChannelNetwork",
	{
		defaultValue: () => fetch,
	},
)
