import { modelsList, modelsRetrieve } from "@checkfu/sdk/fetch"
import { apiRequest as request, withSignal } from "./api.ts"

export const listModels = (search: string, page?: string, signal?: AbortSignal) =>
	request(modelsList, {
		query: {
			...(search === "" ? {} : { search }),
			...(page === undefined ? {} : { page }),
		},
		...withSignal(signal),
	})

export const readModel = (id: string, signal: AbortSignal) =>
	request(modelsRetrieve, { path: { model_id: id }, signal })
