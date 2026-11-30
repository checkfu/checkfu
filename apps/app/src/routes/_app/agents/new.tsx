import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { NewAgentPage } from "../../../pages/agents.tsx"

export const Route = createFileRoute("/_app/agents/new")({
	beforeLoad: openEffectScreen,
	component: import.meta.env.MODE === "test" ? NewAgentPage : () => null,
})
