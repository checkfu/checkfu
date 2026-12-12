import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type { ListingStore } from "../Listing/ListingStore.ts"
import type { WebhookEventPublication } from "../Webhook/WebhookEvents.external.ts"

type ListingPage = ListingStore["Service"]["page"]

export interface PlatformSubscriptions {
	readonly capacityId: string
	readonly page: (request: Parameters<ListingPage>[1]) => ReturnType<ListingPage>
}

export const PlatformAutomationSubscriptions = Context.Reference<
	((event: WebhookEventPublication) => Effect.Effect<PlatformSubscriptions | null>) | null
>("Checkfu/PlatformAutomationSubscriptions", { defaultValue: () => null })
