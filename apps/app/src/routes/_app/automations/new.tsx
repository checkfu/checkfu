import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { NewAutomationPage } from "../../../pages/automation-form.tsx"
import { agentChoices, environmentChoices } from "../../../queries.ts"
import type * as React from "react"
import type { SessionScheduleSeed } from "../../../session-schedule.ts"

export const Route = createFileRoute("/_app/automations/new")({
	beforeLoad: openEffectScreen,
	validateSearch: (search: {
		readonly from_session?: unknown
	}): { readonly from_session?: string } =>
		typeof search.from_session === "string" && search.from_session !== ""
			? { from_session: search.from_session }
			: {},
	loaderDeps: ({ search }) => ({ fromSession: search.from_session }),
	loader: async ({ context, deps }): Promise<SessionScheduleSeed | undefined> => {
		if (import.meta.env.MODE !== "test") {
			return undefined
		}
		const { fromSession } = deps
		const [, , seed] = await Promise.all([
			context.queryClient.ensureInfiniteQueryData(agentChoices),
			context.queryClient.ensureInfiniteQueryData(environmentChoices),
			fromSession === undefined
				? undefined
				: import("../../../session-schedule.ts").then(({ loadSessionSchedule }) =>
						loadSessionSchedule(fromSession),
					),
		])
		return seed
	},
	component: import.meta.env.MODE === "test" ? NewAutomationRoute : () => null,
})

function NewAutomationRoute(): React.JSX.Element {
	const seed = Route.useLoaderData()
	return <NewAutomationPage key={seed?.sessionId ?? "new"} seed={seed} />
}
