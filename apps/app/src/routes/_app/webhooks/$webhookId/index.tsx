import { createFileRoute } from "@tanstack/react-router"
import { WebhooksRoute } from "../../../../effect-ui/WebhooksRoute.tsx"

function WebhookEndpointRoute() {
	const { webhookId } = Route.useParams()
	return <WebhooksRoute route={{ _tag: "Endpoint", endpoint: webhookId }} />
}

export const Route = createFileRoute("/_app/webhooks/$webhookId/")({
	component: import.meta.env.MODE === "test" ? WebhookEndpointRoute : () => null,
})
