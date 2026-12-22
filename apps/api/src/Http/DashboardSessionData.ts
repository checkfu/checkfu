import type { ApiCalls } from "../ApiCalls.ts"
import type { TenantStore } from "../Tenant/TenantStore.ts"

type SessionData =
	| typeof ApiCalls.dashboardSession.result.Type
	| ReturnType<TenantStore["getDashboard" | "listDashboards"]>

const disposable = (
	value: NonNullable<SessionData>,
): value is NonNullable<SessionData> & Disposable =>
	Symbol.dispose in value && typeof value[Symbol.dispose] === "function"

// These calls return data only. A stream or nested stub would need to keep its owner alive.
export const dashboardSessionData = <A extends SessionData>(value: A): A => {
	if (value === null || !disposable(value)) {
		return value
	}
	try {
		return structuredClone(value)
	} finally {
		value[Symbol.dispose]()
	}
}
