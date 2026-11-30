import { createFileRoute } from "@tanstack/react-router"
import { CreateResourceRoute } from "../../../effect-ui/CreateResourceRoute.tsx"

export const Route = createFileRoute("/_app/memory-stores/new")({
	component:
		import.meta.env.MODE === "test"
			? () => <CreateResourceRoute kind="memory-stores" />
			: () => null,
})
