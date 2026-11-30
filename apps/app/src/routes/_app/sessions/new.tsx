import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import type * as React from "react"
import { useSuspenseQuery } from "@tanstack/react-query"
import { createFileRoute } from "@tanstack/react-router"
import { NewSessionPage } from "../../../pages/new-session.tsx"
import { agentChoices, agentQuery, environmentChoices, present } from "../../../queries.ts"

type AgentPin = { readonly agent: string; readonly agent_version: number }
type SessionSearch = { readonly file?: string } & (
	| AgentPin
	| { readonly agent?: undefined; readonly agent_version?: undefined }
)

const sessionSearch = ({
	file,
	agent,
	agent_version: version,
}: {
	readonly file?: unknown
	readonly agent?: unknown
	readonly agent_version?: unknown
}): SessionSearch => {
	const attachment = typeof file === "string" && file !== "" ? { file } : {}
	if (agent === undefined && version === undefined) {
		return attachment
	}
	if (
		typeof agent !== "string" ||
		agent === "" ||
		typeof version !== "number" ||
		!Number.isSafeInteger(version) ||
		version < 1
	) {
		throw new Error("Choose an agent and a positive version number.")
	}
	return { ...attachment, agent, agent_version: version }
}

export const Route = createFileRoute("/_app/sessions/new")({
	beforeLoad: openEffectScreen,
	validateSearch: sessionSearch,
	loaderDeps: ({ search }) => ({ agent: search.agent, version: search.agent_version }),
	loader:
		import.meta.env.MODE === "test"
			? ({ context, deps }) =>
					Promise.all([
						context.queryClient.ensureInfiniteQueryData(agentChoices),
						context.queryClient.ensureInfiniteQueryData(environmentChoices),
						deps.agent === undefined
							? undefined
							: context.queryClient.ensureQueryData(agentQuery(deps.agent, deps.version)),
					])
			: () => undefined,
	component: import.meta.env.MODE === "test" ? NewSessionRoute : () => null,
})

function NewSessionRoute(): React.JSX.Element {
	const search = Route.useSearch()
	return search.agent === undefined ? (
		<NewSessionPage fileId={search.file} />
	) : (
		<PinnedSessionRoute key={`${search.agent}:${search.agent_version}`} search={search} />
	)
}

function PinnedSessionRoute({
	search,
}: {
	readonly search: AgentPin & { readonly file?: string }
}) {
	const agent = present(useSuspenseQuery(agentQuery(search.agent, search.agent_version)))
	return <NewSessionPage fileId={search.file} initialAgent={agent} />
}
