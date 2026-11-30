import { queryOptions } from "@tanstack/react-query"
import { apiRequest, retrieveAutomationDetail } from "./api.ts"
import { automationQuery } from "./queries.ts"

export const incomingAutomationChoices = queryOptions({
	queryKey: ["automations", "deployment-choices"],
	queryFn: ({ signal }) =>
		apiRequest("deployments.list", { query: { limit: 100, order: "desc" }, signal }),
})

export const automationDetailQuery = (id: string) =>
	queryOptions({
		queryKey: automationQuery(id).queryKey,
		queryFn: ({ signal }) => retrieveAutomationDetail(id, signal),
	})
