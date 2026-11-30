import { createFileRoute } from "@tanstack/react-router"
import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { WebhooksRoute } from "../../../effect-ui/WebhooksRoute.tsx"

export const Route = createFileRoute("/_app/webhooks/")({
	beforeLoad: openEffectScreen,
	component:
		import.meta.env.MODE === "test"
			? () => <WebhooksRoute route={{ _tag: "Directory" }} />
			: () => null,
})
