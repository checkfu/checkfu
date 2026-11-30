import { createFileRoute } from "@tanstack/react-router"
import { automationDetailQuery } from "../../../incoming-automation.ts"
import { AutomationPage } from "../../../pages/automations.tsx"
import { automationRunsQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/automations/$automationId")({
	loader:
		import.meta.env.MODE === "test"
			? ({ context, params }) =>
					Promise.all([
						context.queryClient.ensureQueryData(automationDetailQuery(params.automationId)),
						context.queryClient.ensureInfiniteQueryData(automationRunsQuery(params.automationId)),
					])
			: () => undefined,
	component: import.meta.env.MODE === "test" ? AutomationPage : () => null,
})
