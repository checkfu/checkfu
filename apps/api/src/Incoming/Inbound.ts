import type {
	InboundBinding,
	InboundBindingInput,
	InboundBindingPage,
	InboundSetup,
} from "@checkfu/sdk/Api"
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type * as Schema from "effect/Schema"

export const MAX_INBOUND_BYTES = 64 * 1024

export interface InboundReply {
	readonly status: number
	readonly body: Schema.JsonObject
	readonly retry_at?: number
}

interface InboundService {
	readonly list: (cursor?: string) => Effect.Effect<InboundBindingPage>
	readonly create: (id: string, input: InboundBindingInput) => Effect.Effect<InboundBinding | null>
	readonly setup: (id: string) => Effect.Effect<InboundSetup | null>
	readonly confirm: (id: string, token: string) => Effect.Effect<boolean>
	readonly setSigningSecret: (id: string, token: string) => Effect.Effect<boolean | "invalid">
	readonly revoke: (id: string) => Effect.Effect<void>
	readonly receive: (
		id: string,
		headers: Readonly<Record<string, string>>,
		body: Uint8Array,
	) => Effect.Effect<InboundReply>
}

export const Inbound = Context.Reference<InboundService | null>("@checkfu/api/Inbound", {
	defaultValue: () => null,
})

export const DiscordNetwork = Context.Reference<typeof fetch>(
	"@checkfu/api/Incoming/DiscordNetwork",
	{
		defaultValue: () => fetch,
	},
)
