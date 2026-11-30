import { createFileRoute } from "@tanstack/react-router"
import { WebhooksRoute } from "../../../effect-ui/WebhooksRoute.tsx"

export const Route = createFileRoute("/_app/webhooks/")({
	component:
		import.meta.env.MODE === "test"
			? () => <WebhooksRoute route={{ _tag: "Directory" }} />
			: () => null,
})
