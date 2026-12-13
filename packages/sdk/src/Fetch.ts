import { fetchClientFor } from "./FetchClient.ts"
import { SDK_FETCH_ROUTES } from "./generated/FetchBindings.ts"

export { CheckfuFetchError } from "./FetchClient.ts"
export type {
	CheckfuFetchErrorDetails,
	FetchClient,
	FetchClientOptions,
	FetchInput,
	FetchInputArgs,
	FetchResult,
	JsonOperationId,
	OperationId,
	UrlInput,
	UrlInputArgs,
} from "./FetchClient.ts"

const client = fetchClientFor(SDK_FETCH_ROUTES)

export const createFetchClient = client.createFetchClient
export const operationUrl = client.operationUrl
