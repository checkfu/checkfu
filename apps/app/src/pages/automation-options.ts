import { shortId } from "@checkfu/ui/format"
import { useInfiniteQuery, useQuery } from "@tanstack/react-query"
import type { AutomationDraft } from "../automation-draft.ts"
import { choicesOf } from "../option-picker.tsx"
import type { Choices } from "../option-picker.tsx"
import { agentChoices, agentQuery, environmentChoices } from "../queries.ts"
import { selection } from "../selection.ts"

interface Option {
	readonly id: string
	readonly label: string
}

const withCurrent = (choices: Choices<Option>, current: string, noun: string): Choices<Option> =>
	current === "" || choices.items.some((option) => option.id === current)
		? choices
		: {
				...choices,
				items: [{ id: current, label: `Current ${noun} (${shortId(current)})` }, ...choices.items],
			}

export function useAutomationOptions(
	draft: AutomationDraft,
	saved?: { readonly agentId: string; readonly environmentId: string },
) {
	const agentList = useInfiniteQuery(agentChoices)
	const environmentList = useInfiniteQuery(environmentChoices)
	const agents = choicesOf({
		data: agentList.data ?? { pages: [] },
		error: agentList.error,
		hasNextPage: agentList.hasNextPage,
		fetchNextPage: agentList.fetchNextPage,
		isFetchingNextPage: agentList.isPending || agentList.isFetchingNextPage,
	})
	const environments = choicesOf({
		data: environmentList.data ?? { pages: [] },
		error: environmentList.error,
		hasNextPage: environmentList.hasNextPage,
		fetchNextPage: environmentList.fetchNextPage,
		isFetchingNextPage: environmentList.isPending || environmentList.isFetchingNextPage,
	})
	const agentOptions = withCurrent(
		{
			...agents,
			items: agents.items.map((agent) => ({
				id: agent.id,
				label: `${agent.name} (${agent.model.id})`,
			})),
		},
		saved?.agentId ?? "",
		"agent",
	)
	const environmentOptions = withCurrent(
		{
			...environments,
			items: environments.items.map((environment) => ({
				id: environment.id,
				label: environment.name,
			})),
		},
		saved?.environmentId ?? "",
		"environment",
	)
	const agent =
		draft.agentId === "" ? { id: "", gone: false } : selection(agentOptions.items, draft.agentId)
	const environment =
		draft.environmentId === ""
			? { id: "", gone: false }
			: selection(environmentOptions.items, draft.environmentId)
	const pin = draft.agentPin?.id === agent.id ? draft.agentPin : undefined
	const selectedAgent = useQuery({
		...agentQuery(agent.id, pin?.version),
		enabled: agent.id !== "",
	})
	const shown = selectedAgent.data
	const displayedAgents =
		shown === undefined
			? agentOptions
			: {
					...agentOptions,
					items: agentOptions.items.map((option) =>
						option.id === shown.id
							? { ...option, label: `${shown.name} (${shown.model.id})` }
							: option,
					),
				}
	return { agentOptions: displayedAgents, environmentOptions, agent, environment, selectedAgent }
}
