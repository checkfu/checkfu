import type { FetchResult } from "@checkfu/sdk/fetch"
import { apiRequest as request, withSignal } from "./api.ts"

export type JsonWebhook = FetchResult<"webhooks.retrieve">
export type JsonWebhookDelivery = FetchResult<"webhooks.deliveries.retrieve">

export const webhooks = {
	list: (page?: string, signal?: AbortSignal) =>
		request("webhooks.list", {
			query: { limit: 100, order: "desc", ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
	retrieve: (webhook_id: string, signal?: AbortSignal) =>
		request("webhooks.retrieve", { path: { webhook_id }, ...withSignal(signal) }),
	test: (webhook_id: string, signal?: AbortSignal) =>
		request("webhooks.test", { path: { webhook_id }, ...withSignal(signal) }),
	deliveries: (webhook_id: string, page?: string, signal?: AbortSignal) =>
		request("webhooks.deliveries.list", {
			path: { webhook_id },
			query: page === undefined ? {} : { page },
			...withSignal(signal),
		}),
	delivery: (webhook_id: string, delivery_id: string, signal?: AbortSignal) =>
		request("webhooks.deliveries.retrieve", {
			path: { webhook_id, delivery_id },
			...withSignal(signal),
		}),
}
