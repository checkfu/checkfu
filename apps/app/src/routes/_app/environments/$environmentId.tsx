import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { EnvironmentPage } from "../../../pages/environments.tsx"
import { environmentQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/environments/$environmentId")({
	beforeLoad: openEffectScreen,
	loader:
		import.meta.env.MODE === "test"
			? ({ context, params }) =>
					context.queryClient.ensureQueryData(environmentQuery(params.environmentId))
			: () => undefined,
	component: import.meta.env.MODE === "test" ? EnvironmentPage : () => null,
})
