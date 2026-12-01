import { queryOptions } from "@tanstack/react-query"
import { apiRequest, checkfu } from "./api.ts"
import { automationQuery } from "./queries.ts"

export const incomingAutomationChoices = queryOptions({
	queryKey: ["automations", "choices"],
	queryFn: ({ signal }) =>
		apiRequest("automations.list", { query: { limit: 100, order: "desc" }, signal }),
})

export const automationDetailQuery = (id: string) =>
	queryOptions({
		queryKey: automationQuery(id).queryKey,
		queryFn: ({ signal }) => checkfu.automations.retrieve(id, signal),
	})
