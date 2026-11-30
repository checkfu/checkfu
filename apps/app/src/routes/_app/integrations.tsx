import { createFileRoute } from "@tanstack/react-router"
import { IntegrationsPage } from "../../pages/integrations.tsx"

export const Route = createFileRoute("/_app/integrations")({
	component: import.meta.env.MODE === "test" ? IntegrationsPage : () => null,
})
