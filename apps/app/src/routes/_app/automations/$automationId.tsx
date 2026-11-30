import { createFileRoute } from "@tanstack/react-router"
import { automationDetailQuery } from "../../../incoming-automation.ts"
import { AutomationPage } from "../../../pages/automations.tsx"
import { automationRunsQuery } from "../../../queries.ts"

export const Route = createFileRoute("/_app/automations/$automationId")({
	codeSplitGroupings: [["loader", "component"]],
	loader: ({ context, params }) =>
		Promise.all([
			context.queryClient.ensureQueryData(automationDetailQuery(params.automationId)),
			context.queryClient.ensureInfiniteQueryData(automationRunsQuery(params.automationId)),
		]),
	component: AutomationPage,
})
