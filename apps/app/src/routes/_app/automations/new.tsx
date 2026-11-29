import { createFileRoute } from "@tanstack/react-router"
import { NewAutomationPage } from "../../../pages/automations.tsx"
import { agentChoices, environmentChoices } from "../../../queries.ts"
import { sessionScheduleQuery } from "../../../session-schedule.ts"
import type * as React from "react"

export const Route = createFileRoute("/_app/automations/new")({
	validateSearch: (search: {
		readonly from_session?: unknown
	}): { readonly from_session?: string } =>
		typeof search.from_session === "string" && search.from_session !== ""
			? { from_session: search.from_session }
			: {},
	loaderDeps: ({ search }) => ({ fromSession: search.from_session }),
	loader: async ({ context, deps }) => {
		const [, , seed] = await Promise.all([
			context.queryClient.ensureInfiniteQueryData(agentChoices),
			context.queryClient.ensureInfiniteQueryData(environmentChoices),
			deps.fromSession === undefined
				? undefined
				: context.queryClient.fetchQuery(sessionScheduleQuery(deps.fromSession)),
		])
		return seed
	},
	component: NewAutomationRoute,
})

function NewAutomationRoute(): React.JSX.Element {
	const seed = Route.useLoaderData()
	return <NewAutomationPage key={seed?.sessionId ?? "new"} seed={seed} />
}
