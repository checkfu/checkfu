import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { apiRequest as request, withSignal } from "./api.ts"

export const listModels = (
	search: string,
	harness?: AgentHarness,
	page?: string,
	signal?: AbortSignal,
) =>
	request("models.list", {
		query: {
			...(harness === undefined ? {} : { harness }),
			...(search === "" ? {} : { search }),
			...(page === undefined ? {} : { page }),
		},
		...withSignal(signal),
	})
