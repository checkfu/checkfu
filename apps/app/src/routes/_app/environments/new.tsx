import { createFileRoute } from "@tanstack/react-router"
import { NewEnvironmentRoute } from "../../../effect-ui/NewEnvironmentRoute.tsx"
import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"

export const Route = createFileRoute("/_app/environments/new")({
	beforeLoad: openEffectScreen,
	component: import.meta.env.MODE === "test" ? NewEnvironmentRoute : () => null,
})
