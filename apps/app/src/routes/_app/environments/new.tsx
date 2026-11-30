import { createFileRoute } from "@tanstack/react-router"
import { NewEnvironmentRoute } from "../../../effect-ui/NewEnvironmentRoute.tsx"

export const Route = createFileRoute("/_app/environments/new")({
	component: import.meta.env.MODE === "test" ? NewEnvironmentRoute : () => null,
})
