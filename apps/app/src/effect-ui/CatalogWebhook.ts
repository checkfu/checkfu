import { catalogWebhookSetupOptions } from "@checkfu/api/Incoming/CatalogWebhookPolicy"
import { Effect, Schema } from "effect"
import { Query } from "effect/ui"
import { collectionError, CollectionError } from "./Collection.ts"
import { isSource } from "../incoming-setup-paths.ts"

export const catalogWebhookSource = (source: string | undefined) =>
	source !== undefined && source !== "schedule" && !isSource(source) ? source : undefined

export class ReadCatalogWebhook extends Query.Service<ReadCatalogWebhook>()(
	"dashboard/ReadCatalogWebhook",
	{
		args: { source: Schema.String },
		success: Schema.NullOr(
			Schema.Struct({
				name: Schema.String,
				requiresAccount: Schema.Boolean,
				events: Schema.Array(Schema.String),
				requires: Schema.optionalKey(Schema.String),
			}),
		),
		error: CollectionError,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ source }) =>
		Effect.tryPromise({
			try: async () =>
				(await import("@checkfu/integrations/webhook-setup")).webhookSetup(
					source,
					catalogWebhookSetupOptions,
				),
			catch: collectionError,
		}),
	)
}
