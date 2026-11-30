import { createFileRoute } from "@tanstack/react-router"
import { CreateResourceRoute } from "../../../effect-ui/CreateResourceRoute.tsx"

export const Route = createFileRoute("/_app/vaults/new")({
	component:
		import.meta.env.MODE === "test" ? () => <CreateResourceRoute kind="vaults" /> : () => null,
})
