import * as Effect from "effect/Effect"
import { expect, it, vi } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { InboundChannels } from "../src/Incoming/InboundChannels.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { idIn, inWorld, openWorkspace } from "./helpers/ChannelWorld.ts"

it("lists a page of channels in setup, each with its agent's name, reading each agent once", async () => {
	const world = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	const data: Array<object> = []
	const list = () => Effect.succeed({ data, next: null })
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(InboundChannels, { list } as never),
				)
				const call = (method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, { method, path, body, headers: AUTH_HEADERS }),
						(answer) => Effect.promise(() => answer.json()),
					)
				for (const name of ["First agent", "Second agent"]) {
					const agent = yield* call("POST", "/v1/agents", { name, model: "gpt-4o-mini" })
					const end = data.length + 25
					while (data.length < end) {
						data.push({
							id: `inc_${String(data.length).padStart(24, "0")}`,
							type: "slack",
							agent_id: (agent as { readonly id: string }).id,
							environment_id: `env_${"0".repeat(24)}`,
							credential: null,
							path: `/v1/inbound/${data.length}`,
							receiver_url: `https://api.example.com/v1/inbound/${data.length}`,
							registration: { status: "pending" },
						})
					}
				}
				let reads = 0
				const { service } = world.tenantClient
				const { forTenant } = service
				vi.spyOn(service, "forTenant").mockImplementation((id) => {
					const tenant = forTenant(id)
					return {
						...tenant,
						getAgentV2: (agentId) =>
							Effect.suspend(() => {
								reads += 1
								return tenant.getAgentV2(agentId)
							}),
					}
				})
				const page = JSON.stringify(yield* call("GET", "/v1/inbound_channels"))
				expect(page.match(/First agent/gu)?.length).toBe(page.match(/Second agent/gu)?.length)
				expect(page).toContain("First agent")
				expect(reads).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("shows a pending channel's empty lists to its own workspace alone", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { call } = world
			const own = yield* openWorkspace(world, "Own")
			const other = yield* openWorkspace(world, "Other")
			const { type, agent_id, environment_id } = own.target
			const id = idIn(yield* own.make("/v1/inbound_channels", { type, agent_id, environment_id }))
			for (const list of ["conversations", "identities", "events"]) {
				const path = `/v1/inbound_channels/${id}/${list}`
				expect(yield* call("GET", path, undefined, own.workspace), list).toMatchObject({
					status: 200,
					body: { data: [], next_page: null },
				})
				expect((yield* call("GET", path, undefined, other.workspace)).status, list).toBe(404)
			}
			for (const [link, body] of [
				["identities", { sender: "U1", vault_ids: [other.vault] }],
				["pairing_codes", { vault_ids: [other.vault] }],
			] as const) {
				const path = `/v1/inbound_channels/${id}/${link}`
				expect((yield* call("POST", path, body, other.workspace)).status, link).toBe(404)
			}
		}),
	),
)
