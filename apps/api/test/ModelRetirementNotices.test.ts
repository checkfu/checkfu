import { expect, it } from "@effect/vitest"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import type { ModelRetirement } from "@checkfu/pi/providers"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ModelRetirements } from "../src/Pi/PiCatalog.ts"
import { announceModelRetirements } from "../src/Webhooks/ModelRetirementNotices.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

const retiring = (retiresOn: string): ModelRetirement => ({
	provider: "anthropic",
	model: "claude-sonnet-5",
	replacedBy: "claude-sonnet-5-5",
	retiresOn,
})

it("tells each workspace which agents run on a model that retires in 30 or 7 days, once per notice", async () => {
	const published: Array<WebhookEventPublication> = []
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY, ANTHROPIC_API_KEY: "sk-anthropic-test" },
			webhookPublicationCompleted: (event) => {
				if (event.event_type === "model.retiring") {
					published.push(event)
				}
			},
		},
	)
	const announce = (retirement: ModelRetirement) =>
		announceModelRetirements.pipe(Effect.provideService(ModelRetirements, [retirement]))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <Body>(method: string, path: string, body?: unknown) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						expect(res.status).toBeLessThan(300)
						return (yield* Effect.promise(() => res.json())) as Body
					})
				const agent = (name: string, model: unknown) =>
					call<{ readonly id: string }>("POST", "/v1/agents", { name, model })
				const named = yield* agent("Named", "anthropic/claude-sonnet-5")
				const backup = yield* agent("Backup", {
					id: "claude-opus-5-5",
					fallbacks: [{ id: "claude-sonnet-5" }],
				})
				yield* call("POST", "/v1/workspaces/ws_default", {
					default_model: { id: "claude-sonnet-5" },
					default_fast_model: { id: "claude-opus-5-5" },
				})
				const byWorkspace = yield* agent("By workspace", "workspace-default")
				yield* agent("Fast", "workspace-fast")
				yield* agent("Other", "claude-opus-5-5")
				const archived = yield* agent("Archived", "claude-sonnet-5")
				yield* call("POST", `/v1/agents/${archived.id}/archive`)
				const hook = yield* call<{ readonly id: string }>("POST", "/v1/webhooks", {
					url: "https://hooks.example.com/models",
					event_types: ["model.retiring"],
				})
				const announced = () =>
					published
						.splice(0)
						.map(({ resource_id, data }) => ({ id: resource_id, ...data }))
						.toSorted((a, b) => a.id.localeCompare(b.id))

				for (const days of [60, 20]) {
					yield* announce(retiring(inDays(days)))
					expect(announced()).toEqual([])
				}

				const retires_on = inDays(30)
				yield* announce(retiring(retires_on))
				const first = announced()
				expect(first).toEqual(
					[
						{
							id: named.id,
							model: "anthropic/claude-sonnet-5",
							retires_on,
							replaced_by: "anthropic/claude-sonnet-5-5",
						},
						{
							id: backup.id,
							model: "claude-sonnet-5",
							retires_on,
							replaced_by: "claude-sonnet-5-5",
						},
						{
							id: byWorkspace.id,
							model: "claude-sonnet-5",
							retires_on,
							replaced_by: "claude-sonnet-5-5",
						},
					].toSorted((a, b) => a.id.localeCompare(b.id)),
				)

				// The next day's job names the same notice again.
				yield* announce(retiring(inDays(29)))
				yield* announce(retiring(inDays(7)))
				const deliveries = yield* call<{
					readonly data: ReadonlyArray<{ readonly event_id: string }>
				}>("GET", `/v1/webhooks/${hook.id}/deliveries`)
				expect(deliveries.data.map(({ event_id }) => event_id).toSorted()).toEqual(
					[named.id, backup.id, byWorkspace.id]
						.flatMap((id) =>
							[30, 7].map((days) => `evt_model_retiring_${id}_anthropic_claude-sonnet-5_${days}`),
						)
						.toSorted(),
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
