import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type { McpEventSubscriptionConfiguration } from "./AutomationTypes.ts"

export interface McpEventRegistrationService {
	readonly lease: (args: {
		readonly subscription_id: string
		readonly configuration: McpEventSubscriptionConfiguration
		readonly attempt: number
		readonly expected_remote_id: string | null
	}) => Effect.Effect<{
		readonly lease: { readonly remote_id: string; readonly refresh_before: number } | null
	}>
	readonly remove: (args: {
		readonly subscription_id: string
		readonly configuration: McpEventSubscriptionConfiguration
		readonly remote_id: string
	}) => Effect.Effect<{ readonly removed: boolean }>
}

export class McpEventRegistration extends Context.Service<
	McpEventRegistration,
	McpEventRegistrationService
>()("@checkfu/domain/McpEventRegistration") {
	static readonly toLayer = <E, R>(impl: Effect.Effect<McpEventRegistrationService, E, R>) =>
		Layer.effect(McpEventRegistration, impl)
}
