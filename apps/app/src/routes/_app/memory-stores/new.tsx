import { createFileRoute } from "@tanstack/react-router"
import { CreateResourceRoute } from "../../../effect-ui/CreateResourceRoute.tsx"
import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"

export const Route = createFileRoute("/_app/memory-stores/new")({
	beforeLoad: openEffectScreen,
	component:
		import.meta.env.MODE === "test"
			? () => <CreateResourceRoute kind="memory-stores" />
			: () => null,
})
