import { modelsList } from "@checkfu/sdk/fetch"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { apiRequest as request, withSignal } from "./api.ts"

export const listModels = (
	search: string,
	harness?: AgentHarness,
	page?: string,
	signal?: AbortSignal,
) =>
	request(modelsList, {
		query: {
			...(harness === undefined ? {} : { harness }),
			...(search === "" ? {} : { search }),
			...(page === undefined ? {} : { page }),
		},
		...withSignal(signal),
	})
