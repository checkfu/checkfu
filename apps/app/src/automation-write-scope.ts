import type { FetchClient } from "@checkfu/sdk/fetch"
import { ApiError, isAcceptedReceipt, isSignedOut } from "./api.ts"
import {
	dashboardScopeChanged as automationScopeChanged,
	readDashboardScope,
	scopedDashboardClient as scopedAutomationClient,
} from "./dashboard-write-scope.ts"

export { automationScopeChanged, scopedAutomationClient }
export { readDashboardScope as readAutomationScope }

export const attemptAutomationWrite = async <A>(
	priorScope: string | null,
	signal: AbortSignal,
	write: (client: FetchClient) => Promise<A>,
	{ keepScopeAfterSignOut = false }: { readonly keepScopeAfterSignOut?: boolean } = {},
) => {
	let scope = priorScope
	try {
		scope ??= await readDashboardScope(signal)
		return { _tag: "Saved", value: await write(scopedAutomationClient(scope)), scope } as const
	} catch (error) {
		const uncertain =
			priorScope !== null ||
			automationScopeChanged(error) ||
			isAcceptedReceipt(error) ||
			(keepScopeAfterSignOut && isSignedOut(error)) ||
			!(error instanceof ApiError) ||
			error.status >= 500
		return { _tag: "Failed", error, scope: uncertain ? scope : null } as const
	}
}
