import { queryOptions } from "@tanstack/react-query"
import { ApiError, apiRequest, checkfu } from "./api.ts"
import { automationQuery } from "./queries.ts"

export const incomingAutomationChoices = queryOptions({
	queryKey: ["automations", "deployment-choices"],
	queryFn: ({ signal }) =>
		apiRequest("deployments.list", { query: { limit: 100, order: "desc" }, signal }),
})

export const automationDetailQuery = (id: string) =>
	queryOptions({
		queryKey: automationQuery(id).queryKey,
		queryFn: async ({ signal }) => {
			try {
				return await checkfu.automations.retrieve(id, signal)
			} catch (error) {
				if (!(error instanceof ApiError) || error.status !== 404) {
					throw error
				}
				return apiRequest("deployments.retrieve", { path: { deployment_id: id }, signal })
			}
		},
	})
