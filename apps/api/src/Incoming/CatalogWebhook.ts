import { catalogByKind } from "@checkfu/integrations/catalog"
import { webhooks } from "@checkfu/integrations/webhooks"
import type { WebhookDefinition } from "@checkfu/integrations/webhooks"

const definitions: Readonly<Record<string, WebhookDefinition>> = webhooks

const manualWebhooks = new Map(
	catalogByKind.trigger.flatMap(({ id, capabilities }) => {
		const definition = definitions[id]
		return definition?.setup === "import" &&
			definition.handshake === undefined &&
			definition.fields.event !== undefined &&
			definition.fields.id !== undefined &&
			definition.verify.length > 0 &&
			definition.verify.every(
				(spec) =>
					spec.type !== "ed25519" &&
					spec.timestamp?.tolerance_seconds !== "host" &&
					spec.signed_content?.includes("{url}") !== true,
			) &&
			capabilities.some(({ surface, supported }) => surface === "webhook" && supported)
			? ([[id, definition]] as const)
			: []
	}),
)

export const catalogWebhook = (source: string): WebhookDefinition | undefined =>
	manualWebhooks.get(source)
