import { generateKeyPairSync, sign } from "node:crypto"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { DiscordNetwork, Inbound } from "../src/Incoming/Inbound.ts"
import { InboundObjectsLive } from "../src/Incoming/InboundObjects.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import { makePiDurableTestLayer, sendRequest, TEST_API_KEY } from "./helpers/ApiHarness.ts"

const callbackHost = Effect.gen(function* () {
	const storage = makeMemoryObjectStorage()
	const alarm = yield* Ref.make<number | null>(null)
	const mutex = yield* Semaphore.make(1)
	const scope = yield* Scope.Scope
	const runtime = yield* RuntimeContext
	const callbacks = storageCallbacks(storage, {
		set: (at) => Ref.set(alarm, at),
		get: Ref.get(alarm),
	})
	const state = ObjectState.of({
		storage,
		exclusive: mutex.withPermits(1),
		waitUntil: (effect) => Effect.asVoid(Effect.forkDetach(effect)),
	})
	return {
		storage,
		fire: callbacks.fire,
		layer: Layer.succeed(ObjectHost, {
			declare: (_name, implementation) =>
				Effect.map(
					implementation.pipe(
						Effect.provide(callbacks.callbacks),
						Effect.provideService(ObjectState, state),
						Effect.provideService(RuntimeContext, runtime),
						Effect.provideService(Scope.Scope, scope),
					),
					(methods) => ({ getByName: () => methods as Stub }),
				),
		}),
	}
})

it(
	"edits a signed Discord reply while approval is pending and again when the workflow finishes",
	{ timeout: 90_000 },
	async () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		const platform = InMemory.make({ now: () => now })
		const { layer, closeAll } = makePiDurableTestLayer(
			() => Promise.reject(new Error("The approval workflow should not start a model.")),
			{ platform: platform.layer },
		)
		const messages: Array<{ readonly path: string; readonly content: string }> = []
		const discord: typeof fetch = async (input, init) => {
			const outgoing = new Request(input, init)
			const path = new URL(outgoing.url).pathname
			const body = (await outgoing.json()) as { readonly content: string }
			expect(outgoing.method).toBe("PATCH")
			expect(body).toMatchObject({ allowed_mentions: { parse: [] } })
			messages.push({ path, content: body.content })
			return new Response(null, { status: 200 })
		}
		const test = Effect.gen(function* () {
			const host = yield* callbackHost
			const inboundContext = yield* Layer.build(
				InboundObjectsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(DiscordNetwork, discord),
						Layer.succeed(InboundSecrets, {
							seal: (id, value) => Effect.succeed(`${id}/${value}`),
							open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
						}),
					]),
				),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(Inbound, Context.get(inboundContext, Inbound)),
			)
			const request = <A>(
				method: string,
				path: string,
				body?: unknown,
				headers: Record<string, string> = {},
			) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, {
						method,
						path,
						headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
						...(body === undefined ? {} : { body }),
					})
					return {
						status: response.status,
						body: (yield* Effect.promise(() => response.json())) as A,
					}
				})
			const created = <A extends { readonly id: string }>(path: string, body: unknown) =>
				request<A>("POST", path, body, { "idempotency-key": `discord-approval-${path}` }).pipe(
					Effect.map(({ status, body }) => {
						expect(status, JSON.stringify(body)).toBe(201)
						return body
					}),
				)
			const { id: agent } = yield* created("/v1/agents", { name: "Reviewer", model: "gpt-4o-mini" })
			const { id: environment_id } = yield* created("/v1/environments", { name: "Review" })
			const { id: automation_id } = yield* created("/v1/automations", {
				name: "Review assignments",
				agent,
				environment_id,
				initial_events: [{ type: "user.message", content: [{ type: "text", text: "Review." }] }],
				start: "review",
				nodes: {
					review: {
						type: "approve",
						message: "Review the assignment.",
						then: { approved: "done", declined: null, timed_out: null },
					},
					done: { type: "end", result: "Assignment approved." },
				},
			})
			const { publicKey, privateKey } = generateKeyPairSync("ed25519")
			const createdAt = now
			const releasedBinding = {
				type: "discord",
				automation_id,
				application_id: "123",
				guild_id: "456",
				channel_id: "789",
				public_key: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex"),
			}
			const binding = yield* created<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				releasedBinding,
			)
			const bindingUrl = `/v1/inbound_bindings/${binding.id}`
			const stamp = DateTime.formatIso(DateTime.makeUnsafe(createdAt))
			const bindingResource = {
				id: binding.id,
				type: "discord",
				automation_id,
				path: binding.path,
				metadata: {},
			}
			expect(yield* request("GET", bindingUrl)).toEqual({
				status: 200,
				body: { ...bindingResource, created_at: stamp, updated_at: stamp },
			})
			// Released bindings stored the input directly, before workspace metadata or timestamps.
			yield* host.storage.put(`binding:${binding.id}`, releasedBinding)
			expect(yield* request("GET", "/v1/inbound_bindings")).toEqual({
				status: 200,
				body: {
					data: [{ ...bindingResource, created_at: null, updated_at: null }],
					next_page: null,
				},
			})
			expect(yield* request("GET", bindingUrl)).toEqual({
				status: 200,
				body: { ...bindingResource, created_at: null, updated_at: null },
			})

			const summary = yield* request("GET", `/v1/automations/${automation_id}`)
			expect(summary).toMatchObject({
				status: 200,
				body: { triggers: { manual: true, incoming: [{ id: binding.id, type: "discord" }] } },
			})
			const command = {
				type: 2,
				id: "987",
				application_id: "123",
				guild_id: "456",
				channel_id: "789",
				token: "approval_fixture_token",
				data: { name: "checkfu", type: 1 },
			}
			const timestamp = String(Math.floor(now / 1000))
			const ack = yield* request("POST", binding.path, command, {
				"x-signature-timestamp": timestamp,
				"x-signature-ed25519": sign(
					null,
					Buffer.from(timestamp + JSON.stringify(command)),
					privateKey,
				).toString("hex"),
			})
			expect(ack).toEqual({ status: 200, body: { type: 5, data: { flags: 64 } } })
			const advance = Effect.gen(function* () {
				now += 3001
				yield* host.fire
				yield* platform.control.drain
			})
			const advanceToReplies = (count: number) =>
				advance.pipe(
					Effect.repeat({
						schedule: Schedule.spaced("100 millis"),
						times: 40,
						until: () => messages.length === count,
					}),
				)
			const expectedPath = "/api/v10/webhooks/123/approval_fixture_token/messages/@original"
			yield* advanceToReplies(1)
			expect(messages).toEqual([
				{
					path: expectedPath,
					content:
						"Approval required. Open Workflow approvals in Checkfu.\n\nReview the assignment.",
				},
			])
			const pending = yield* request<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"GET",
				`/v1/automation_runs?automation_id=${automation_id}&wait_kind=approval`,
			)
			const review = pending.body.data[0]
			if (review === undefined) {
				throw new Error("The approval is missing from the inbox.")
			}
			expect(
				(yield* request("POST", `/v1/automation_runs/${review.id}/approval`, {
					node: "review",
					resolution: "approved",
				})).status,
			).toBe(200)
			yield* advanceToReplies(2)
			expect(messages[1]).toEqual({ path: expectedPath, content: "Assignment approved." })
			const delivery = yield* request("GET", `/v1/automation_runs/${review.id}/delivery`)
			expect(delivery.body).toMatchObject({ source: "discord", event: "checkfu" })
			expect(JSON.stringify(delivery.body)).not.toContain(command.token)

			const updated = yield* request("POST", bindingUrl, { metadata: { team: "core" } })
			expect(updated).toEqual({
				status: 200,
				body: {
					...bindingResource,
					metadata: { team: "core" },
					created_at: null,
					updated_at: DateTime.formatIso(DateTime.makeUnsafe(now)),
				},
			})

			expect(
				(yield* request("POST", bindingUrl, {
					metadata: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "v"])),
				})).status,
			).toBe(400)
			expect(yield* request("DELETE", bindingUrl)).toEqual({
				status: 200,
				body: { id: binding.id, type: "inbound_binding_deleted" },
			})
			expect((yield* request("DELETE", bindingUrl)).status).toBe(200)
			expect((yield* request("GET", bindingUrl)).status).toBe(404)
		})
		try {
			await Effect.runPromise(
				Effect.clockWith((clock) =>
					test.pipe(
						Effect.provideService(Clock.Clock, {
							currentTimeMillisUnsafe: () => now,
							currentTimeMillis: Effect.sync(() => now),
							currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
							monotonicTimeNanos: clock.monotonicTimeNanos,
							sleep: (duration) => clock.sleep(duration),
						}),
					),
				).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
