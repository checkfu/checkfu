import { createFetchClient } from "./dashboard-fetch.ts"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_REQUEST,
} from "../session-scope.ts"
import { ApiError } from "./api.ts"

export const scopedDashboardClient = (scope: string) =>
	createFetchClient({ headers: { [DASHBOARD_SCOPE_HEADER]: scope } })

export const readDashboardScope = async (signal: AbortSignal): Promise<string> => {
	const response = await fetch("/auth/session", {
		headers: { [DASHBOARD_SCOPE_HEADER]: DASHBOARD_SCOPE_REQUEST },
		signal,
	})
	const scope = response.headers.get(DASHBOARD_SCOPE_HEADER)
	if (!response.ok || scope === null || scope === "") {
		throw new ApiError(
			response.ok ? 503 : response.status,
			null,
			"Could not verify Dashboard access.",
		)
	}
	return scope
}

export const dashboardScopeChanged = (error: unknown): boolean =>
	error instanceof ApiError && error.type === DASHBOARD_SCOPE_CHANGED
