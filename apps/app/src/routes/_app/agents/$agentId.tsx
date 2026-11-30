import { openEffectScreen } from "../../../effect-ui/legacy-handoff.ts"
import { createFileRoute } from "@tanstack/react-router"
import { AgentPage } from "../../../pages/agents.tsx"
import { agentQuery } from "../../../queries.ts"

interface AgentSearch {
	readonly version?: number
}

const agentSearch = ({ version }: { readonly version?: unknown }): AgentSearch => {
	if (version === undefined) {
		return {}
	}
	if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
		throw new Error("Agent version must be a positive integer.")
	}
	return { version }
}

export const Route = createFileRoute("/_app/agents/$agentId")({
	beforeLoad: openEffectScreen,
	validateSearch: agentSearch,
	loaderDeps: ({ search }) => ({ version: search.version }),
	loader:
		import.meta.env.MODE === "test"
			? ({ context, params, deps }) =>
					context.queryClient.ensureQueryData(agentQuery(params.agentId, deps.version))
			: () => undefined,
	component: import.meta.env.MODE === "test" ? AgentPage : () => null,
})
