import {
	sessionsArchive,
	sessionsEventsSend,
	sessionsOutputsHistory,
	sessionsResourcesUpdate,
	sessionsSelectRuntime,
	sessionsUpdate,
	sessionsUsageRequestsList,
	sessionsUsageRetrieve,
} from "@checkfu/sdk/fetch"
import type { SendSessionEventsBody } from "@checkfu/sdk/Api"
import { apiRequest as request, withSignal } from "./api.ts"

/** What the session page's panels and actions send. They load apart from the page, so `sessionDetails` keeps only what the page itself reads. */
export const sessionPanels = {
	rename: (session_id: string, title: string | null) =>
		request(sessionsUpdate, { path: { session_id }, body: { title } }),
	moveToVersion: (session_id: string, agent_version: number) =>
		request(sessionsUpdate, { path: { session_id }, body: { agent_version } }),
	archive: (session_id: string) => request(sessionsArchive, { path: { session_id } }),
	send: (session_id: string, body: SendSessionEventsBody, idempotencyKey: string) =>
		request(sessionsEventsSend, { path: { session_id }, body, idempotencyKey }),
	selectRuntime: (session_id: string, body: { readonly model: string }) =>
		request(sessionsSelectRuntime, { path: { session_id }, body }),
	rotateToken: (session_id: string, resource_id: string, token: string) =>
		request(sessionsResourcesUpdate, {
			path: { session_id, resource_id },
			body: { authorization_token: token },
		}),
	usage: (session_id: string, signal?: AbortSignal) =>
		request(sessionsUsageRetrieve, {
			path: { session_id },
			...withSignal(signal),
		}),
	usageRequests: (session_id: string, page?: string, signal?: AbortSignal) =>
		request(sessionsUsageRequestsList, {
			path: { session_id },
			query: { limit: 10, ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
	outputHistory: (session_id: string, page?: string, signal?: AbortSignal) =>
		request(sessionsOutputsHistory, {
			path: { session_id },
			query: { order: "desc", limit: 10, ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
}
