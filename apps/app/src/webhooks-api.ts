import {
	createFetchClient,
	operationUrl,
	webhooksDeliveriesList,
	webhooksDeliveriesRedeliver,
	webhooksDeliveriesRetrieve,
	webhooksList,
	webhooksRetrieve,
	webhooksRotateSecret,
	webhooksTest,
} from "@checkfu/sdk/fetch"
import type { FetchResult } from "@checkfu/sdk/fetch"
import {
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_RELOAD,
	DASHBOARD_SCOPE_REQUEST,
} from "../session-scope.ts"
import { apiRequest as request, withSignal } from "./api.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

export type JsonWebhook = FetchResult<"webhooks.retrieve">
export type JsonWebhookDelivery = FetchResult<"webhooks.deliveries.retrieve">

export const signedInForWebhookRotation = async (
	{ endpoint, scope }: { readonly endpoint: string; readonly scope: string },
	signal: AbortSignal,
): Promise<boolean> => {
	const response = await dashboardFetch(
		operationUrl(webhooksRotateSecret, { path: { webhook_id: endpoint } }),
		{
			method: "HEAD",
			headers: { [DASHBOARD_SCOPE_HEADER]: scope },
			signal,
		},
	)
	if (response.status === 409) {
		throw new Error(DASHBOARD_SCOPE_RELOAD)
	}
	if (!response.ok && response.status !== 401) {
		throw new Error(`Could not verify access to the signing secret (${response.status}).`)
	}
	return response.ok
}

export const readWebhookDetails = async (webhook_id: string, signal: AbortSignal) => {
	let scope: string | null = null
	const scoped = createFetchClient({
		headers: { [DASHBOARD_SCOPE_HEADER]: DASHBOARD_SCOPE_REQUEST },
		fetch: async (input, init) => {
			const response = await dashboardFetch(input, init)
			scope = response.headers.get(DASHBOARD_SCOPE_HEADER)
			return response
		},
	})
	const webhook = await scoped(webhooksRetrieve, { path: { webhook_id }, signal })
	return { webhook, scope }
}

export const webhooks = {
	list: (page?: string, signal?: AbortSignal) =>
		request(webhooksList, {
			query: { limit: 100, order: "desc", ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
	retrieve: (webhook_id: string, signal?: AbortSignal) =>
		request(webhooksRetrieve, { path: { webhook_id }, ...withSignal(signal) }),
	test: (webhook_id: string, signal?: AbortSignal) =>
		request(webhooksTest, { path: { webhook_id }, ...withSignal(signal) }),
	deliveries: (
		webhook_id: string,
		status: JsonWebhookDelivery["status"] | undefined,
		page?: string,
		signal?: AbortSignal,
	) =>
		request(webhooksDeliveriesList, {
			path: { webhook_id },
			query: {
				...(status === undefined ? {} : { status }),
				...(page === undefined ? {} : { page }),
			},
			...withSignal(signal),
		}),
	delivery: (webhook_id: string, delivery_id: string, signal?: AbortSignal) =>
		request(webhooksDeliveriesRetrieve, {
			path: { webhook_id, delivery_id },
			...withSignal(signal),
		}),
	redeliver: (webhook_id: string, delivery_id: string, signal?: AbortSignal) =>
		request(webhooksDeliveriesRedeliver, {
			path: { webhook_id, delivery_id },
			...withSignal(signal),
		}),
}
