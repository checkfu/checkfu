import { createFileRoute } from "@tanstack/react-router"
import { NewAutomationPage } from "../../../pages/automation-form.tsx"
import { agentChoices, environmentChoices } from "../../../queries.ts"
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
		const fromSession = deps.fromSession
		const [, , seed] = await Promise.all([
			context.queryClient.ensureInfiniteQueryData(agentChoices),
			context.queryClient.ensureInfiniteQueryData(environmentChoices),
			fromSession === undefined
				? undefined
				: import("../../../session-schedule.ts").then(({ sessionScheduleQuery }) =>
						context.queryClient.fetchQuery(sessionScheduleQuery(fromSession)),
					),
		])
		return seed
	},
	component: NewAutomationRoute,
})

function NewAutomationRoute(): React.JSX.Element {
	const seed = Route.useLoaderData()
	return <NewAutomationPage key={seed?.sessionId ?? "new"} seed={seed} />
}
