import { createFileRoute } from "@tanstack/react-router"
import { openEffectScreen } from "../../effect-ui/legacy-handoff.ts"
import { IntegrationsPage } from "../../pages/integrations.tsx"

export const Route = createFileRoute("/_app/integrations")({
	beforeLoad: openEffectScreen,
	component: import.meta.env.MODE === "test" ? IntegrationsPage : () => null,
})
