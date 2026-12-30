import { serve } from "@emulators/core"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

const fixture = {
	config: "apps/api/test/workerd/ScheduleArmingFixture.stack.ts",
	stack: "ScheduleArmingFixture",
	worker: "ScheduleArmingFixture",
}

const start = (signal: AbortSignal, stage?: string, oauthProviderUrl?: string) =>
	startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
		fixture,
		signal,
		waitForApply: true,
		...(oauthProviderUrl === undefined ? {} : { oauthProviderUrl }),
	})

const rejectAlarm = async (baseUrl: string, signal: AbortSignal) => {
	const response = await fetch(`${baseUrl}/invalid`, { method: "POST", signal })
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ rejected: true })
}

const expectOneFiring = async (baseUrl: string, signal: AbortSignal) => {
	await expect
		.poll(
			async () => {
				const response = await fetch(`${baseUrl}/count`, { signal })
				const body: unknown = await response.json()
				return { status: response.status, body }
			},
			{ timeout: 35_000 },
		)
		.toEqual({ status: 200, body: { runs: 1 } })
	const cancelled = await fetch(`${baseUrl}/cancel`, { method: "POST", signal })
	expect(cancelled.status).toBe(200)
	expect(await cancelled.json()).toEqual({ outcome: "AlreadyExecuted" })
}

it(
	"rolls back a failed scheduled callback and leaves its name available after restart",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		let worker = await start(signal)
		try {
			await rejectAlarm(worker.baseUrl, signal)
			const stage = worker.stage
			await worker.crash()
			worker = await start(signal, stage)
			const missing = await fetch(`${worker.baseUrl}/cancel`, { method: "POST", signal })
			expect(missing.status).toBe(200)
			expect(await missing.json()).toEqual({ outcome: "NotScheduled" })
			const valid = await fetch(`${worker.baseUrl}/arm`, { method: "POST", signal })
			expect(valid.status).toBe(202)
			await valid.json()
			await expectOneFiring(worker.baseUrl, signal)
		} finally {
			await worker.stop()
		}
	},
)

it(
	"preserves the earlier alarm across a failed replacement and Worker restart",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		let worker = await start(signal)
		try {
			const original = await fetch(`${worker.baseUrl}/arm-deferred`, { method: "POST", signal })
			expect(original.status).toBe(202)
			const { at } = (await original.json()) as { readonly at: number }
			await rejectAlarm(worker.baseUrl, signal)
			const stage = worker.stage
			await worker.crash()
			expect(Date.now()).toBeLessThan(at)
			worker = await start(signal, stage)
			await expectOneFiring(worker.baseUrl, signal)
		} finally {
			await worker.stop()
		}
	},
)

it(
	"reconciles an MCP lease and replays a signed callback across Worker restarts",
	{ timeout: 900_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const calls: Array<Schema.JsonObject> = []
		const bindings = new Map<string, string>()
		const withhold = Promise.withResolvers<void>()
		let callbackSecret: string | undefined
		const decodeObject = Schema.decodeUnknownSync(Schema.JsonObject)
		const provider = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (
					request.method !== "POST" ||
					request.headers.get("authorization") !== "Bearer fixture-custody" ||
					request.headers.get("mcp-protocol-version") !== "2026-07-28"
				) {
					return new Response(null, { status: 401 })
				}
				const body = decodeObject(await request.json())
				const params = decodeObject(body.params)
				const delivery = decodeObject(params.delivery)
				const tuple = JSON.stringify([params.name, params.arguments, delivery.url])
				calls.push(body)
				if (body.method === "events/unsubscribe") {
					bindings.delete(tuple)
					return Response.json({ jsonrpc: "2.0", id: body.id, result: {} })
				}
				if (body.method !== "events/subscribe") {
					return new Response(null, { status: 400 })
				}
				const id = bindings.get(tuple) ?? `lease-${bindings.size + 1}`
				if (typeof delivery.secret !== "string" || !delivery.secret.startsWith("whsec_")) {
					return new Response(null, { status: 400 })
				}
				callbackSecret = delivery.secret
				bindings.set(tuple, id)
				if (calls.length === 1) {
					await withhold.promise
				}
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						id,
						refreshBefore: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
						cursor: null,
						truncated: false,
					},
				})
			},
		})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			if (!provider.listening) {
				await once(provider, "listening")
			}
			const address = provider.address()
			if (address === null || typeof address === "string") {
				throw new Error("The MCP fixture did not bind a port.")
			}
			const upstream = `http://127.0.0.1:${address.port}`
			worker = await start(signal, undefined, upstream)
			const call = (path: string, method = "GET") =>
				fetch(`${worker?.baseUrl}/mcp/${path}`, { method, signal })
			const decodeState = Schema.decodeUnknownSync(
				Schema.Struct({
					status: Schema.String,
					attempt: Schema.Int,
					cleanup: Schema.String,
					lease: Schema.NullOr(
						Schema.Struct({ remote_id: Schema.String, refresh_before: Schema.Int }),
					),
				}),
			)
			const state = async () => decodeState(await (await call("state")).json())
			expect((await call("configure", "POST")).status).toBe(202)
			await expect.poll(() => calls.length, { timeout: 30_000 }).toBe(1)
			expect(await state()).toMatchObject({ status: "requesting", attempt: 1, lease: null })
			const stage = worker.stage
			await worker.crash()
			withhold.resolve()
			worker = await start(signal, stage, upstream)
			await expect.poll(state, { timeout: 100_000 }).toMatchObject({
				status: "active",
				attempt: 2,
				lease: { remote_id: "lease-1" },
			})
			expect(calls.map(({ method }) => method)).toEqual(["events/subscribe", "events/subscribe"])
			expect(calls[0]?.params).toEqual(calls[1]?.params)
			expect([...bindings.values()]).toEqual(["lease-1"])

			if (callbackSecret === undefined) {
				throw new Error("The provider fixture did not receive the callback signing secret.")
			}
			const key = Buffer.from(callbackSecret.slice("whsec_".length), "base64")
			const callback = (eventId: string, path = "callback", valid = true) => {
				const timestamp = Math.floor(Date.now() / 1000)
				const body = JSON.stringify({
					eventId,
					name: "record.changed",
					timestamp: "2026-12-11T00:00:00Z",
					data: { record: "updated" },
					cursor: null,
				})
				const signature = createHmac("sha256", key)
					.update(`${eventId}.${timestamp}.${body}`)
					.digest("base64")
				return fetch(`${worker?.baseUrl}/mcp/${path}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"webhook-id": eventId,
						"webhook-timestamp": String(timestamp),
						"webhook-signature": valid ? `v1,${signature}` : "v1,invalid",
						"x-mcp-subscription-id": "lease-1",
					},
					body,
					signal,
				})
			}
			const runs = async () => {
				const body: unknown = await (await call("run-count")).json()
				return body
			}
			expect((await callback("delivery-one", "callback", false)).status).toBe(401)
			expect(await runs()).toEqual({ runs: 0 })
			const withheldCallback = callback("delivery-one", "callback-lost").catch(() => null)
			await expect.poll(runs, { timeout: 20_000 }).toEqual({ runs: 1 })
			await worker.crash()
			expect(await withheldCallback).toBeNull()
			worker = await start(signal, stage, upstream)

			const replay = await callback("delivery-one")
			expect(replay.status).toBe(200)
			expect(await replay.json()).toEqual({ run_id: "arun_auto_fixture_mcp_1" })
			expect(await runs()).toEqual({ runs: 1 })
			expect(calls.map(({ method }) => method)).toEqual(["events/subscribe", "events/subscribe"])

			expect((await call("revoke", "POST")).status).toBe(202)
			expect((await call("revoke", "POST")).status).toBe(202)
			await expect
				.poll(state, { timeout: 25_000 })
				.toMatchObject({ status: "revoked", cleanup: "removed" })
			expect(calls.map(({ method }) => method)).toEqual([
				"events/subscribe",
				"events/subscribe",
				"events/unsubscribe",
			])
			expect(calls[2]?.params).toMatchObject({
				delivery: {
					mode: "webhook",
					url: "https://callback.example.com/incoming/fixture-mcp-event",
				},
				name: "record.changed",
			})
			expect(bindings.size).toBe(0)
			expect((await callback("delivery-one")).status).toBe(404)
			expect((await callback("delivery-two")).status).toBe(404)
			expect(await runs()).toEqual({ runs: 1 })
			expect(calls).toHaveLength(3)
		} finally {
			withhold.resolve()
			try {
				await worker?.stop()
			} finally {
				await new Promise<void>((resolve) => {
					provider.close(() => resolve())
					provider.closeAllConnections()
				})
			}
		}
	},
)

it(
	"resumes an interrupted handler without another request to the object",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const deliveries: Array<string> = []
		const listener = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request) => {
				deliveries.push(new URL(request.url).pathname)
				return new Response(null, { status: 204 })
			},
		})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			if (!listener.listening) {
				await once(listener, "listening")
			}
			const address = listener.address()
			if (address === null || typeof address === "string") {
				throw new Error("Alarm listener did not bind a port")
			}
			worker = await start(signal, undefined, `http://127.0.0.1:${address.port}`)
			const response = await fetch(`${worker.baseUrl}/interrupt`, { method: "POST", signal })
			expect(response.status).toBe(202)
			await expect.poll(() => deliveries, { timeout: 35_000 }).toEqual(["/started", "/resumed"])
			await expectOneFiring(worker.baseUrl, signal)
		} finally {
			await worker?.stop()
			await new Promise<void>((resolve) => {
				listener.close(() => resolve())
				listener.closeAllConnections()
			})
		}
	},
)

it(
	"arms a schedule and a poll with the change that needs them, also while a poll runs",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const calls: Array<string> = []
		const edited = Promise.withResolvers<void>()
		const provider = createServer((request, response) => {
			calls.push(request.url ?? "")
			void (request.url === "/before" ? edited.promise : Promise.resolve()).then(() =>
				response.end(JSON.stringify({ items: [{ id: request.url }], cursor: request.url })),
			)
		}).listen(0, "127.0.0.1")
		await once(provider, "listening")
		const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }))(
			provider.address(),
		)
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start(signal, undefined, `http://127.0.0.1:${port}`)
			const url = `${worker.baseUrl}/polling`
			const poll = async (body: string) =>
				expect((await fetch(url, { method: "POST", body, signal })).status).toBe(202)
			await poll("before")
			await expect.poll(() => calls, { timeout: 95_000 }).toEqual(["/run", "/before"])
			await poll("after")
			edited.resolve()
			await expect
				.poll(() => calls, { timeout: 95_000 })
				.toEqual(["/run", "/before", "/after", "/after-run"])
		} finally {
			edited.resolve()
			await worker?.stop()
			provider.close()
		}
	},
)
