import { CheckfuFetchError, fetchClientFor } from "@checkfu/sdk/FetchClient"
import type {
	FetchClientOf,
	FetchInput,
	FetchResult,
	JsonOperationId as SdkJsonOperationId,
} from "@checkfu/sdk/FetchClient"
import { DASHBOARD_FETCH_ROUTES } from "./generated/FetchRoutes.ts"

type DashboardOperationId = (typeof DASHBOARD_FETCH_ROUTES)[number][0]

export const { createFetchClient, operationUrl } = fetchClientFor(DASHBOARD_FETCH_ROUTES)
export { CheckfuFetchError }
export type { FetchInput, FetchResult }
export type FetchClient = FetchClientOf<DashboardOperationId>
export type JsonOperationId = SdkJsonOperationId & DashboardOperationId
