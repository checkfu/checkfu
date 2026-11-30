import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { AutomationPage } from "../../../pages/automations.tsx"
import { automationQuery, automationRunsQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/automations/$automationId")({
	beforeLoad: openEffectScreen,
	loader:
		import.meta.env.MODE === "test"
			? ({ context, params }) =>
					Promise.all([
						context.queryClient.ensureQueryData(automationQuery(params.automationId)),
						context.queryClient.ensureInfiniteQueryData(automationRunsQuery(params.automationId)),
					])
			: () => undefined,
	component: import.meta.env.MODE === "test" ? AutomationPage : () => null,
})
