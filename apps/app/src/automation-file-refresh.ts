import type { QueryClient } from "@tanstack/react-query"
import { ApiError } from "./api.ts"
import { fileQuery } from "./queries.ts"
import type { AutomationDraft } from "./automation-draft.ts"

export const refreshMissingFiles = async (
	error: unknown,
	draft: AutomationDraft,
	queryClient: QueryClient,
) => {
	if (error instanceof ApiError && error.status === 404) {
		await Promise.all(
			draft.context.resources.flatMap((resource) =>
				resource.type === "file"
					? [
							queryClient.invalidateQueries({
								queryKey: fileQuery(resource.fileId).queryKey,
								exact: true,
							}),
						]
					: [],
			),
		)
	}
}
