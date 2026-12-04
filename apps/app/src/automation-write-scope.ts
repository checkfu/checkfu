import { createFetchClient } from "@checkfu/sdk/fetch"
import type { FetchClient } from "@checkfu/sdk/fetch"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_REQUEST,
} from "../session-scope.ts"
import { ApiError, isAcceptedReceipt } from "./api.ts"

export const scopedAutomationClient = (scope: string) =>
	createFetchClient({ headers: { [DASHBOARD_SCOPE_HEADER]: scope } })

export const readAutomationScope = async (signal: AbortSignal): Promise<string> => {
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

export const automationScopeChanged = (error: unknown): boolean =>
	error instanceof ApiError && error.type === DASHBOARD_SCOPE_CHANGED

export const attemptAutomationWrite = async <A>(
	priorScope: string | null,
	signal: AbortSignal,
	write: (client: FetchClient) => Promise<A>,
) => {
	let scope = priorScope
	try {
		scope ??= await readAutomationScope(signal)
		return { _tag: "Saved", value: await write(scopedAutomationClient(scope)), scope } as const
	} catch (error) {
		const uncertain =
			priorScope !== null ||
			automationScopeChanged(error) ||
			isAcceptedReceipt(error) ||
			!(error instanceof ApiError) ||
			error.status >= 500
		return { _tag: "Failed", error, scope: uncertain ? scope : null } as const
	}
}
