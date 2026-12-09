import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Domain from "@alchemy.run/domain"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { expect, it } from "vitest"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { WebhookId } from "../src/Webhook/Webhook.id.ts"
import {
	WebhookEndpoint,
	WebhookEndpointRetained,
} from "../src/Webhook/WebhookEndpoint.aggregate.ts"
import { WebhookListing } from "../src/Webhook/WebhookListing.projection.ts"
import { WebhookSubscriptionHistory } from "../src/Webhook/WebhookSubscriptionHistory.view.ts"
import { Webhooks, WebhooksHandlersLive } from "../src/Webhooks.model.ts"

const workspaceId = WorkspaceId.make("ws_0123456789abcdef0123456789abcdef")
const neighbor = WorkspaceId.make("ws_fedcba9876543210fedcba9876543210")
const endpointId = WebhookId.make("whe_0123456789abcdef0123456789abcdef")
const createdAt = Date.parse("2026-01-01T00:00:00.000Z")
const updatedAt = Date.parse("2026-01-02T00:00:00.000Z")
const snapshot = {
	status: "active",
	workspace_id: workspaceId,
	url: "https://hooks.example.com/events",
	description: "Retained endpoint",
	event_types: "session.outputs_recorded",
	definition_revision: 8,
	secret_revision: 4,
	secret_salt: "current",
	previous_secret_revision: 3,
	previous_secret_salt: "previous",
	previous_secret_expires_at: updatedAt + 90_000,
	failure_window_started_at: 0,
	last_failure_at: 0,
	consecutive_failures: 0,
	created_at: createdAt,
	updated_at: updatedAt,
} as const

const listing = ListingStore.memory
const domain = Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(listing)), {
	legacyData: false,
}).pipe(Layer.provide(Domain.InMemory), Layer.provideMerge(listing))

it("imports an endpoint once, preserves its listing order and starts history at the verified snapshot", async () => {
	await Effect.runPromise(
		Effect.gen(function* () {
			const endpoints = yield* WebhookEndpoint
			const subscriptions = yield* WebhookSubscriptionHistory
			const ref = WebhookEndpoint.ref(endpointId)
			const listing = yield* ListingStore
			const progress = yield* WebhookListing.Progress
			const at = DateTime.makeUnsafe(updatedAt + 1000)
			const original = new WebhookEndpointRetained({ endpoint: snapshot })
			const retained = endpoints.import(endpointId, [{ event: original, at }], {
				commandId: "legacy-cutover-fixture",
				expectedVersion: 0,
			})
			const imported = yield* retained
			expect(imported.version).toBe(1)
			expect(yield* retained).toEqual(imported)
			yield* progress.caughtUp(imported)
			expect(yield* endpoints.get(endpointId)).toEqual(snapshot)
			expect(yield* listing.get("webhook", endpointId, workspaceId)).toEqual({
				id: endpointId,
				created_at: createdAt,
			})
			expect(yield* listing.get("webhook", endpointId, neighbor)).toBeNull()
			expect(Option.getOrNull(yield* subscriptions.get(ref, { atLeast: imported }))).toMatchObject({
				active: true,
				definition_revision: 8,
				event_types: snapshot.event_types,
			})

			expect(
				(yield* subscriptions.list(ref, { where: { occurred_at: { lte: updatedAt - 1 } } }))
					.entries,
			).toEqual([])
			expect((yield* subscriptions.list(ref)).entries).toMatchObject([
				{ event: { occurred_at: updatedAt, active: true } },
			])

			const replacement = new WebhookEndpointRetained({
				endpoint: { ...snapshot, workspace_id: neighbor, event_types: "session.created" },
			})
			const conflict = yield* Effect.result(
				endpoints.import(endpointId, [replacement], {
					expectedVersion: 0,
					commandId: "replacement",
				}),
			)
			expect(conflict).toMatchObject({ _tag: "Failure", failure: { _tag: "UnexpectedVersion" } })
			const appended = yield* endpoints.import(endpointId, [replacement], {
				expectedVersion: 1,
				commandId: "raw-append-at-later-version",
			})
			yield* progress.caughtUp(appended)
			expect(yield* endpoints.get(endpointId)).toEqual(snapshot)
			expect(yield* listing.get("webhook", endpointId, neighbor)).toBeNull()
			expect(Option.getOrNull(yield* subscriptions.get(ref))).toMatchObject({
				event_types: snapshot.event_types,
			})
		}).pipe(Effect.provide([domain, RuntimeContext.phantom])),
	)
})

it("rejects a retained endpoint with an invalid lifecycle or insecure URL", () => {
	expect(() => new WebhookEndpointRetained({ endpoint: { ...snapshot, status: "" } })).toThrow()
	expect(
		() =>
			new WebhookEndpointRetained({ endpoint: { ...snapshot, url: "http://hooks.example.com" } }),
	).toThrow()
	expect(
		() => new WebhookEndpointRetained({ endpoint: { ...snapshot, previous_secret_revision: 4 } }),
	).toThrow()
})
