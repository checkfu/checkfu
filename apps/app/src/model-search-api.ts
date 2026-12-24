import { modelsList } from "@checkfu/sdk/fetch"
import { apiRequest as request, withSignal } from "./api.ts"

export const listModels = (search: string, page?: string, signal?: AbortSignal) =>
	request(modelsList, {
		query: {
			...(search === "" ? {} : { search }),
			...(page === undefined ? {} : { page }),
		},
		...withSignal(signal),
	})
