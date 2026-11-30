import { createFileRoute } from "@tanstack/react-router"
import { WebhooksRoute } from "../../../../../effect-ui/WebhooksRoute.tsx"

function WebhookDeliveryRoute() {
	const { webhookId, deliveryId } = Route.useParams()
	return <WebhooksRoute route={{ _tag: "Delivery", endpoint: webhookId, delivery: deliveryId }} />
}

export const Route = createFileRoute("/_app/webhooks/$webhookId/deliveries/$deliveryId")({
	component: import.meta.env.MODE === "test" ? WebhookDeliveryRoute : () => null,
})
