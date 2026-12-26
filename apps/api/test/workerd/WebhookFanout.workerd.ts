import { writeFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import {
	AUDIT_RECORD_RETENTION_MS,
	IDEMPOTENCY_KEY_RETENTION_MS,
	TENANT_RETENTION_CONTINUATION_DELAY_MS,
	WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
} from "../../src/Tenant/TenantStore.ts"
import type {
	TenantUsageSeriesResult,
	TenantWebhookCreateResult,
	TenantWebhookEndpointRecord,
	TenantWebhookMutationResult,
} from "../../src/Tenant/TenantStore.ts"
import { WEBHOOK_MAX_STORED_DELIVERIES } from "../../src/Webhooks/WebhookDeliveryEngine.ts"
import { WEBHOOK_FANOUT_PAGE_SIZE } from "../../src/Webhooks/WebhookEventsLive.ts"
import { WEBHOOK_EGRESS_TARGET_HEADER } from "../../src/Webhooks/WebhookEgressConfig.ts"
import { STANDARD_WEBHOOK_HEADERS } from "../../src/Webhooks/WebhookSigning.ts"
import type {
	DedupInspection,
	DedupRow,
	FanoutStatus,
	RetentionAuditVerifyResult,
	RetentionInspection,
} from "./WebhookFanoutFixture.ts"
import {
	TEST_CUSTOM_PROVIDER_ID,
	sha256Hex,
	parseResponseJson,
	webhookFanoutFixture,
	startAlchemyDev,
	apiAt,
} from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const decodeEnvelope = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String, data: Schema.Unknown })),
)

const pauseMs = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms)
	})

const dedupIdsFor = (rows: ReadonlyArray<DedupRow>, webhookId?: string): ReadonlyArray<string> =>
	rows.flatMap((row) =>
		webhookId === undefined || row.webhook_id === webhookId ? [row.outcome_id] : [],
	)

it("retries one failed enqueue after the durable fan-out scan completes", async () => {
	const unusedProvider = "http://127.0.0.1:1"
	const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: webhookFanoutFixture,
	})
	const send = async (path: string) => {
		const response = await fetch(`${worker.baseUrl}${path}`, { method: "POST" })
		expect(response.status, await response.text()).toBe(200)
	}
	const status = async () => {
		const response = await fetch(`${worker.baseUrl}/status`)
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return parseResponseJson<FanoutStatus>("GET", "/status", response.status, raw)
	}
	try {
		await send("/publish")
		await expect
			.poll(
				async () => {
					const observed = await status()
					return [observed.jobs.map(({ callback }) => callback), observed.deliveries.length]
				},
				{ timeout: 15_000 },
			)
			.toEqual([["retrySubscriber"], WEBHOOK_FANOUT_PAGE_SIZE * 2])
		const pending = await status()
		expect(
			pending.deliveries.some(({ webhookId }) => webhookId === pending.retrySubscriberId),
		).toBe(false)
		expect(
			pending.deliveries.every((delivery) => delivery.eventType === "automation_run.succeeded"),
		).toBe(true)
		const legacy = decodeEnvelope(pending.deliveries[0]?.payload)
		expect(legacy.data).toEqual({
			type: "automation_run.succeeded",
			id: "arun_auto_fanout_retry_fixture_1",
			automation_id: "auto_fanout_retry_fixture",
		})
		await send("/release")
		await expect.poll(status, { timeout: 15_000 }).toMatchObject({ jobs: [] })
		const settled = await status()
		const retried = settled.attempts.filter(
			({ webhookId }) => webhookId === settled.retrySubscriberId,
		)
		expect(retried).toHaveLength(2)
		expect(retried[1]).toEqual(retried[0])
		expect(retried[0]?.eventType).toBe("automation_run.succeeded")
		const canonical = decodeEnvelope(retried[0]?.payload)
		expect(canonical.id).toBe(legacy.id)
		expect(canonical.data).toEqual({
			type: "automation_run.succeeded",
			id: "arun_auto_fanout_retry_fixture_1",
			automation_id: "auto_fanout_retry_fixture",
		})
		expect(
			settled.attempts.filter(({ webhookId }) => webhookId !== settled.retrySubscriberId),
		).toEqual(pending.deliveries)
		expect(settled.deliveries).toEqual([...pending.deliveries, retried[0]])
		await send("/publish")
		await expect.poll(status, { timeout: 15_000 }).toMatchObject({ jobs: [] })
		const replay = await status()
		expect(replay.attempts.slice(settled.attempts.length)).toEqual(
			expect.arrayContaining([...settled.deliveries]),
		)
		expect(replay.attempts).toHaveLength(settled.attempts.length + settled.subscriberCount)
		expect(replay.deliveries).toEqual(settled.deliveries)
	} finally {
		await worker.stop()
	}
}, 240_000)

it("fans a single event out across three subscriber pages in Durable Objects", async () => {
	interface Delivery {
		readonly id: string
		readonly webhook_id: string
		readonly event_id: string
		readonly event_type: string
		readonly status: string
	}
	const received: Array<{ readonly target: string; readonly body: string }> = []
	const receiver = createServer((request, response) => {
		const target = request.headers[WEBHOOK_EGRESS_TARGET_HEADER]
		if (request.method !== "POST" || request.url !== "/egress" || typeof target !== "string") {
			response.writeHead(400).end()
			return
		}
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			received.push({ target, body })
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ kind: "response", status: 204 }))
		})
	})
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			receiver.once("error", rejectListen)
			receiver.listen(0, "127.0.0.1", resolveListen)
		})
		const address = receiver.address()
		if (address === null || typeof address === "string") {
			throw new Error("The local webhook receiver has no port.")
		}
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
		})
		try {
			const { apiJson } = apiAt(() => worker.baseUrl)
			const register = async (label: string, eventType: string) => {
				const url = `https://receiver.example.test/${label}`
				const { status, body } = await apiJson<{ readonly id: string }>("/v1/webhooks", {
					method: "POST",
					body: { url, event_types: [eventType] },
				})
				expect(status).toBe(201)
				return { id: body.id, url }
			}
			const deliveriesFor = async (id: string) => {
				const page = await apiJson<{ readonly data: ReadonlyArray<Delivery> }>(
					`/v1/webhooks/${id}/deliveries`,
				)
				expect(page.status).toBe(200)
				return page.body.data
			}
			const nonmatching = await register("nonmatching", "agent.archived")
			const matching: Array<Awaited<ReturnType<typeof register>>> = []
			for (let index = 0; index < WEBHOOK_FANOUT_PAGE_SIZE * 2 + 1; index++) {
				matching.push(await register(`subscriber-${index}`, "agent.created"))
			}
			const send = () =>
				apiJson<{ readonly id: string }>("/v1/agents", {
					method: "POST",
					headers: { "idempotency-key": "three-webhook-subscriber-pages" },
					body: {
						name: "Webhook continuations",
						model: `${TEST_CUSTOM_PROVIDER_ID}/custom-model-v1`,
					},
				})
			const agent = await send()
			expect(agent.status).toBe(201)
			const eventId = `evt_agent_${agent.body.id}_1`
			const late = await register("late", "agent.created")
			const readDeliveries = () => Promise.all(matching.map(({ id }) => deliveriesFor(id)))
			await expect
				.poll(
					async () => {
						const pages = await readDeliveries()
						return pages.flat().filter(({ status }) => status === "succeeded").length
					},
					{ timeout: 15_000 },
				)
				.toBe(matching.length)
			const pages = await readDeliveries()
			expect(
				pages.map((page) =>
					page.map(({ id, webhook_id, event_id, event_type, status }) => [
						id,
						webhook_id,
						event_id,
						event_type,
						status,
					]),
				),
			).toEqual(
				matching.map(({ id }) => [
					[
						`wdel_${sha256Hex(`wdel:${id}:${eventId}`).slice(0, 24)}`,
						id,
						eventId,
						"agent.created",
						"succeeded",
					],
				]),
			)
			const replay = await send()
			expect(replay.status).toBe(201)
			expect(replay.body.id).toBe(agent.body.id)
			expect(await readDeliveries()).toEqual(pages)
			expect(await deliveriesFor(nonmatching.id)).toEqual([])
			expect(await deliveriesFor(late.id)).toEqual([])
			expect(received.map(({ target }) => target).sort()).toEqual(
				matching.map(({ url }) => url).sort(),
			)
			for (const { body } of received) {
				const payload: unknown = JSON.parse(body)
				expect(payload).toMatchObject({
					type: "event",
					id: eventId,
					data: { type: "agent.created", id: agent.body.id },
				})
			}
		} finally {
			await worker.stop()
		}
	} finally {
		receiver.closeAllConnections()
		await new Promise<void>((resolveClose) => {
			receiver.close(() => resolveClose())
		})
	}
}, 240_000)

it("reopens a persisted webhook retry in the same native stage", async () => {
	interface Delivery {
		readonly id: string
		readonly event_id: string
		readonly status: string
		readonly attempt_count: number
		readonly next_attempt_at: string | null
		readonly last_attempt_at: string | null
		readonly last_http_status: number | null
		readonly last_outcome: string | null
	}
	const target = "https://receiver.example.test/retry"
	const attempts: Array<{ readonly at: number; readonly body: string }> = []
	const receiver = createServer((request, response) => {
		if (
			request.method !== "POST" ||
			request.url !== "/egress" ||
			request.headers[WEBHOOK_EGRESS_TARGET_HEADER] !== target
		) {
			response.writeHead(400).end()
			return
		}
		const at = performance.now()
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			attempts.push({ at, body })
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ kind: "response", status: attempts.length === 1 ? 503 : 204 }))
		})
	})
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			receiver.once("error", rejectListen)
			receiver.listen(0, "127.0.0.1", resolveListen)
		})
		const address = receiver.address()
		if (address === null || typeof address === "string") {
			throw new Error("The local webhook receiver has no port.")
		}
		const unusedProvider = "http://127.0.0.1:1"
		const options = {
			webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
		}
		let worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, options)
		try {
			const { apiJson } = apiAt(() => worker.baseUrl)
			const webhook = await apiJson<{ readonly id: string }>("/v1/webhooks", {
				method: "POST",
				body: { url: target, event_types: ["agent.created"] },
			})
			expect(webhook.status).toBe(201)
			const agent = await apiJson<{ readonly id: string }>("/v1/agents", {
				method: "POST",
				headers: { "idempotency-key": "webhook-receiver-retry" },
				body: {
					name: "Delivery retries",
					model: `${TEST_CUSTOM_PROVIDER_ID}/custom-model-v1`,
				},
			})
			expect(agent.status).toBe(201)
			const event_id = `evt_agent_${agent.body.id}_1`
			const id = `wdel_${sha256Hex(`wdel:${webhook.body.id}:${event_id}`).slice(0, 24)}`
			const deliveries = async () => {
				const page = await apiJson<{ readonly data: ReadonlyArray<Delivery> }>(
					`/v1/webhooks/${webhook.body.id}/deliveries`,
				)
				expect(page.status).toBe(200)
				return page.body.data
			}
			await expect.poll(deliveries, { timeout: 30_000 }).toMatchObject([
				{
					id,
					event_id,
					attempt_count: 1,
					status: "pending",
					last_http_status: 503,
					last_outcome: "http_5xx",
				},
			])
			const pending = (await deliveries())[0]
			if (!pending?.last_attempt_at || !pending.next_attempt_at) {
				throw new Error("Expected the attempt time and its durable retry time.")
			}
			const delay = Date.parse(pending.next_attempt_at) - Date.parse(pending.last_attempt_at)
			expect(delay).toBeGreaterThanOrEqual(27_000)
			expect(delay).toBeLessThanOrEqual(33_000)
			const stage = worker.stage
			await worker.halt()
			expect(attempts).toHaveLength(1)
			worker = await startAlchemyDev(unusedProvider, unusedProvider, stage, options)
			expect(worker.stage).toBe(stage)
			await expect.poll(deliveries, { timeout: 60_000 }).toMatchObject([
				{
					id,
					event_id,
					attempt_count: 2,
					status: "succeeded",
					last_http_status: 204,
					last_outcome: "http_2xx",
					next_attempt_at: null,
				},
			])
			expect(attempts).toHaveLength(2)
			const [first, retry] = attempts
			if (first === undefined || retry === undefined) {
				throw new Error("Expected an initial delivery and one retry.")
			}
			expect(retry.at - first.at).toBeGreaterThanOrEqual(25_000)
			expect(retry.body).toBe(first.body)
		} finally {
			await worker.stop()
		}
	} finally {
		receiver.closeAllConnections()
		await new Promise<void>((resolveClose) => {
			receiver.close(() => resolveClose())
		})
	}
}, 360_000)

it("isolates failed dead-letter deliveries from succeeded FIFO eviction and supports redeliver in Durable Objects", async () => {
	interface Delivery {
		readonly id: string
		readonly webhook_id: string
		readonly event_id: string
		readonly event_type: string
		readonly status: string
		readonly attempt_count: number
		readonly next_attempt_at: string | null
		readonly last_http_status: number | null
		readonly last_outcome: string | null
	}
	interface DeliveryPage {
		readonly data: ReadonlyArray<Delivery>
		readonly next_page: string | null
	}
	const target = "https://receiver.example.test/dead-letter"
	let egressMode: "invalid_destination" | "ok" = "invalid_destination"
	const received: Array<{ readonly webhookIdHeader: string | null; readonly body: string }> = []
	const receiver = createServer((request, response) => {
		if (
			request.method !== "POST" ||
			request.url !== "/egress" ||
			request.headers[WEBHOOK_EGRESS_TARGET_HEADER] !== target
		) {
			response.writeHead(400).end()
			return
		}
		const header = request.headers[STANDARD_WEBHOOK_HEADERS.id]
		const webhookIdHeader = typeof header === "string" ? header : null
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			received.push({ webhookIdHeader, body })
			response.writeHead(200, { "content-type": "application/json" })
			response.end(
				JSON.stringify(
					egressMode === "invalid_destination"
						? { kind: "invalid_destination", message: "Destination rejected by egress policy." }
						: { kind: "response", status: 204 },
				),
			)
		})
	})
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			receiver.once("error", rejectListen)
			receiver.listen(0, "127.0.0.1", resolveListen)
		})
		const address = receiver.address()
		if (address === null || typeof address === "string") {
			throw new Error("The local webhook receiver has no port.")
		}
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
		})
		try {
			const { apiFetch, apiJson } = apiAt(() => worker.baseUrl)
			const webhook = await apiJson<{ readonly id: string; readonly status: string }>(
				"/v1/webhooks",
				{
					method: "POST",
					body: { url: target, event_types: ["agent.created"] },
				},
			)
			expect(webhook.status).toBe(201)
			const webhookId = webhook.body.id
			const sendTest = async () => {
				const created = await apiJson<Delivery>(`/v1/webhooks/${webhookId}/test`, {
					method: "POST",
				})
				expect(created.status).toBe(201)
				return created.body
			}
			const getDelivery = (deliveryId: string) =>
				apiJson<Delivery>(`/v1/webhooks/${webhookId}/deliveries/${deliveryId}`)
			const listAllDeliveries = async () => {
				const all: Array<Delivery> = []
				let page: string | null = null
				do {
					const query = new URLSearchParams({ limit: "100" })
					if (page !== null) {
						query.set("page", page)
					}
					const res = await apiJson<DeliveryPage>(
						`/v1/webhooks/${webhookId}/deliveries?${query.toString()}`,
					)
					expect(res.status).toBe(200)
					all.push(...res.body.data)
					page = res.body.next_page
				} while (page !== null)
				return all
			}

			const failedFirst = await sendTest()
			await pauseMs(2)
			const failedSecond = await sendTest()
			await expect
				.poll(
					async () => {
						const [first, second] = await Promise.all([
							getDelivery(failedFirst.id),
							getDelivery(failedSecond.id),
						])
						return [first.body, second.body]
					},
					{ timeout: 20_000 },
				)
				.toMatchObject([
					{
						id: failedFirst.id,
						status: "failed",
						attempt_count: 1,
						last_outcome: "invalid_destination",
						next_attempt_at: null,
					},
					{
						id: failedSecond.id,
						status: "failed",
						attempt_count: 1,
						last_outcome: "invalid_destination",
						next_attempt_at: null,
					},
				])
			const endpointAfterFailures = await apiJson<{ readonly status: string }>(
				`/v1/webhooks/${webhookId}`,
			)
			expect(endpointAfterFailures.status).toBe(200)
			expect(endpointAfterFailures.body.status).toBe("active")

			egressMode = "ok"
			const floodCount = WEBHOOK_MAX_STORED_DELIVERIES + 12
			const firstOk = await sendTest()
			await pauseMs(2)
			const remainingBulk = floodCount - 2
			const chunkSize = 16
			for (let offset = 0; offset < remainingBulk; offset += chunkSize) {
				const size = Math.min(chunkSize, remainingBulk - offset)
				await Promise.all(Array.from({ length: size }, () => sendTest()))
			}
			await pauseMs(2)
			const lastOk = await sendTest()

			await expect
				.poll(
					async () => {
						const [evictedRes, latestRes] = await Promise.all([
							apiFetch(`/v1/webhooks/${webhookId}/deliveries/${firstOk.id}`),
							getDelivery(lastOk.id),
						])
						await evictedRes.text()
						return {
							receivedCount: received.length,
							evictedStatus: evictedRes.status,
							latestStatus: latestRes.body.status,
						}
					},
					{ timeout: 120_000 },
				)
				.toEqual({
					receivedCount: 2 + floodCount,
					evictedStatus: 404,
					latestStatus: "succeeded",
				})

			const [storedFirst, storedSecond] = await Promise.all([
				getDelivery(failedFirst.id),
				getDelivery(failedSecond.id),
			])
			expect(storedFirst.status).toBe(200)
			expect(storedFirst.body).toMatchObject({
				id: failedFirst.id,
				event_id: failedFirst.event_id,
				status: "failed",
				last_outcome: "invalid_destination",
			})
			expect(storedSecond.status).toBe(200)
			expect(storedSecond.body).toMatchObject({
				id: failedSecond.id,
				event_id: failedSecond.event_id,
				status: "failed",
			})

			const allAfterFlood = await listAllDeliveries()
			expect(allAfterFlood).toHaveLength(WEBHOOK_MAX_STORED_DELIVERIES + 2)
			expect(new Set(allAfterFlood.map(({ id }) => id)).size).toBe(allAfterFlood.length)
			expect(allAfterFlood.every(({ status }) => status !== "pending")).toBe(true)
			expect(allAfterFlood.filter(({ status }) => status === "failed").map(({ id }) => id)).toEqual(
				[failedSecond.id, failedFirst.id],
			)
			expect(allAfterFlood.filter(({ status }) => status === "succeeded")).toHaveLength(
				WEBHOOK_MAX_STORED_DELIVERIES,
			)
			expect(allAfterFlood.some(({ id }) => id === firstOk.id)).toBe(false)
			expect(allAfterFlood.some(({ id }) => id === lastOk.id)).toBe(true)

			const redeliverRes = await apiJson<Delivery>(
				`/v1/webhooks/${webhookId}/deliveries/${failedFirst.id}/redeliver`,
				{ method: "POST" },
			)
			expect(redeliverRes.status).toBe(201)
			const replayedId = redeliverRes.body.id
			expect(replayedId).not.toBe(failedFirst.id)
			expect(redeliverRes.body.event_id).toBe(failedFirst.event_id)

			await expect
				.poll(async () => (await getDelivery(replayedId)).body, { timeout: 20_000 })
				.toMatchObject({
					id: replayedId,
					event_id: failedFirst.event_id,
					status: "succeeded",
					last_http_status: 204,
					last_outcome: "http_2xx",
					next_attempt_at: null,
				})
			const matchingReceived = received.filter(
				({ webhookIdHeader }) => webhookIdHeader === failedFirst.event_id,
			)
			expect(matchingReceived).toHaveLength(2)
			expect(matchingReceived[1]?.body).toBe(matchingReceived[0]?.body)

			const allAfterReplay = await listAllDeliveries()
			expect(allAfterReplay).toHaveLength(WEBHOOK_MAX_STORED_DELIVERIES + 2)
			expect(new Set(allAfterReplay.map(({ id }) => id)).size).toBe(allAfterReplay.length)
			expect(allAfterReplay.some(({ id }) => id === failedFirst.id)).toBe(true)
			expect(allAfterReplay.some(({ id }) => id === replayedId)).toBe(true)

			const deleted = await apiJson<{ readonly id: string; readonly type: string }>(
				`/v1/webhooks/${webhookId}`,
				{ method: "DELETE" },
			)
			expect(deleted.status).toBe(200)
			expect(deleted.body).toEqual({ id: webhookId, type: "webhook_deleted" })
			const afterDelete = await apiFetch(`/v1/webhooks/${webhookId}/deliveries`)
			await afterDelete.text()
			expect(afterDelete.status).toBe(404)
		} finally {
			await worker.stop()
		}
	} finally {
		receiver.closeAllConnections()
		await new Promise<void>((resolveClose) => {
			receiver.close(() => resolveClose())
		})
	}
}, 240_000)

it("tells another webhook once, through the real objects, that a redirect turned one off", async () => {
	const moved = "https://receiver.example.test/moved"
	const heard: Array<string> = []
	const receiver = createServer((request, response) => {
		const target = request.headers[WEBHOOK_EGRESS_TARGET_HEADER]
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			if (target !== moved) {
				heard.push(body)
			}
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ kind: "response", status: target === moved ? 302 : 204 }))
		})
	})
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			receiver.once("error", rejectListen)
			receiver.listen(0, "127.0.0.1", resolveListen)
		})
		const address = receiver.address()
		if (address === null || typeof address === "string") {
			throw new Error("The local webhook receiver has no port.")
		}
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
		})
		try {
			const { apiJson } = apiAt(() => worker.baseUrl)
			const register = async (url: string, eventType: string) => {
				const created = await apiJson<{ readonly id: string }>("/v1/webhooks", {
					method: "POST",
					body: { url, event_types: [eventType] },
				})
				expect(created.status).toBe(201)
				return created.body.id
			}
			const listener = await register("https://receiver.example.test/listener", "*")
			const redirected = await register(moved, "webhook.disabled")
			const tested = await apiJson(`/v1/webhooks/${redirected}/test`, { method: "POST" })
			expect(tested.status).toBe(201)
			await expect.poll(() => heard.length, { timeout: 30_000 }).toBeGreaterThan(0)
			await pauseMs(2000)
			expect(heard.map((body) => decodeEnvelope(body).data)).toEqual([
				{ type: "webhook.disabled", id: redirected, reason: "redirect" },
			])
			const statusOf = async (id: string) =>
				(await apiJson<{ readonly status: string }>(`/v1/webhooks/${id}`)).body.status
			expect(await statusOf(redirected)).toBe("disabled_redirect")
			expect(await statusOf(listener)).toBe("active")
			const audit = await apiJson<{
				readonly data: ReadonlyArray<{ readonly resource_id: string }>
			}>("/v1/audit?action=webhook.disabled")
			expect(audit.body.data.map(({ resource_id }) => resource_id)).toEqual([redirected])
		} finally {
			await worker.stop()
		}
	} finally {
		receiver.closeAllConnections()
		await new Promise<void>((resolveClose) => {
			receiver.close(() => resolveClose())
		})
	}
}, 240_000)

it("bounds webhook_outcome_dedup with 14d TTL pruning, late-outcome guard, delete cleanup, and restart durability on TenantDO SQLite", async () => {
	const unusedProvider = "http://127.0.0.1:1"
	const dayMs = 24 * 60 * 60 * 1000
	const t0 = Date.UTC(2026, 11, 1, 0, 0, 0)
	let worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: webhookFanoutFixture,
	})
	const post = async <T>(path: string, payload: unknown): Promise<T> => {
		const response = await fetch(`${worker.baseUrl}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		})
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return parseResponseJson<T>("POST", path, response.status, raw)
	}
	const inspect = async (): Promise<DedupInspection> => {
		const response = await fetch(`${worker.baseUrl}/dedup/inspect`)
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return parseResponseJson<DedupInspection>("GET", "/dedup/inspect", response.status, raw)
	}
	const createWebhook = (id: string, at: number) =>
		post<TenantWebhookCreateResult>("/dedup/create", {
			id,
			workspace_id: "ws_default",
			url: `https://receiver.example.test/${id}`,
			description: id,
			event_types: "agent.created",
			secret_salt: "0123456789abcdef0123456789abcdef",
			now_ms: at,
		})
	const recordOutcome = (input: {
		readonly id: string
		readonly outcome_id: string
		readonly definition_revision: number
		readonly outcome: "delivered" | "redirect" | "failed"
		readonly observed_at: number
		readonly now_ms: number
	}) => post<TenantWebhookEndpointRecord | null>("/dedup/outcome", input)

	try {
		expect(WEBHOOK_OUTCOME_DEDUP_RETENTION_MS).toBe(14 * dayMs)

		// 1. Verify append-only migration v14 and covering index query plans on real workerd DO SQLite.
		const initial = await inspect()
		expect(initial.schemaVersion).toBeGreaterThanOrEqual(14)
		expect(initial.indexes).toContain("webhook_outcome_dedup_recorded_at_idx")
		expect(initial.pruneQueryPlan.join("\n")).toMatch(
			/COVERING INDEX webhook_outcome_dedup_recorded_at_idx/u,
		)
		expect(initial.deleteQueryPlan.join("\n")).toMatch(/webhook_outcome_dedup/u)
		expect(initial.deleteQueryPlan.join("\n")).not.toMatch(/SCAN webhook_outcome_dedup\b/u)
		expect(initial.count).toBe(0)

		for (const id of ["wh_alpha", "wh_beta", "wh_gamma"]) {
			expect((await createWebhook(id, t0)).ok).toBe(true)
		}

		// 2. Active outcomes are deduplicated; stale revisions and paused/disabled endpoints do not pollute dedup rows.
		const alphaFirst = await recordOutcome({
			id: "wh_alpha",
			outcome_id: "out_a1",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 100,
			now_ms: t0 + 100,
		})
		expect(alphaFirst?.consecutive_failures).toBe(1)
		const alphaSecond = await recordOutcome({
			id: "wh_alpha",
			outcome_id: "out_a2",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 200,
			now_ms: t0 + 200,
		})
		expect(alphaSecond?.consecutive_failures).toBe(2)
		const alphaReplay = await recordOutcome({
			id: "wh_alpha",
			outcome_id: "out_a1",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 250,
			now_ms: t0 + 250,
		})
		expect(alphaReplay?.consecutive_failures).toBe(2)
		const alphaStaleRev = await recordOutcome({
			id: "wh_alpha",
			outcome_id: "out_a_stale_rev",
			definition_revision: 99,
			outcome: "failed",
			observed_at: t0 + 260,
			now_ms: t0 + 260,
		})
		expect(alphaStaleRev?.consecutive_failures).toBe(2)

		expect(
			(
				await post<TenantWebhookMutationResult>("/dedup/pause", {
					id: "wh_gamma",
					workspace_id: "ws_default",
					now_ms: t0 + 10,
				})
			).ok,
		).toBe(true)
		await recordOutcome({
			id: "wh_gamma",
			outcome_id: "out_g_while_paused",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 20,
			now_ms: t0 + 20,
		})
		const resumedGamma = await post<TenantWebhookMutationResult>("/dedup/resume", {
			id: "wh_gamma",
			workspace_id: "ws_default",
			now_ms: t0 + 30,
		})
		expect(resumedGamma.ok).toBe(true)
		await recordOutcome({
			id: "wh_gamma",
			outcome_id: "out_g_stale_after_resume",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 40,
			now_ms: t0 + 40,
		})
		const gammaRedirect = await recordOutcome({
			id: "wh_gamma",
			outcome_id: "out_g_redirect",
			definition_revision: 2,
			outcome: "redirect",
			observed_at: t0,
			now_ms: t0,
		})
		expect(gammaRedirect?.status).toBe("disabled_redirect")
		await recordOutcome({
			id: "wh_gamma",
			outcome_id: "out_g_after_disabled",
			definition_revision: 2,
			outcome: "failed",
			observed_at: t0 + 50,
			now_ms: t0 + 50,
		})

		const betaFirst = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b1",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 300,
			now_ms: t0 + 300,
		})
		expect(betaFirst?.consecutive_failures).toBe(1)

		const beforeDelete = await inspect()
		expect(dedupIdsFor(beforeDelete.rows, "wh_alpha")).toEqual(["out_a1", "out_a2"])
		expect(dedupIdsFor(beforeDelete.rows, "wh_beta")).toEqual(["out_b1"])
		expect(dedupIdsFor(beforeDelete.rows, "wh_gamma")).toEqual(["out_g_redirect"])

		// 3. Deleting wh_alpha atomically removes its dedup rows; late outcomes cannot re-orphan rows.
		expect(
			(
				await post<TenantWebhookMutationResult>("/dedup/delete", {
					id: "wh_alpha",
					workspace_id: "ws_default",
					now_ms: t0 + 400,
				})
			).ok,
		).toBe(true)
		const afterDelete = await inspect()
		expect(dedupIdsFor(afterDelete.rows, "wh_alpha")).toEqual([])
		expect(dedupIdsFor(afterDelete.rows, "wh_beta")).toEqual(["out_b1"])
		expect(dedupIdsFor(afterDelete.rows, "wh_gamma")).toEqual(["out_g_redirect"])

		const lateAlpha = await recordOutcome({
			id: "wh_alpha",
			outcome_id: "out_a_late_after_delete",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 500,
			now_ms: t0 + 500,
		})
		expect(lateAlpha?.status).toBe("deleted")
		expect(dedupIdsFor((await inspect()).rows, "wh_alpha")).toEqual([])

		const betaReplay = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b1",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 600,
			now_ms: t0 + 600,
		})
		expect(betaReplay?.consecutive_failures).toBe(1)

		// 4. Exact 14-day boundary retains rows at recorded_at === cutoff; >14d prunes globally across endpoints.
		await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b_clear",
			definition_revision: 1,
			outcome: "delivered",
			observed_at: t0 + 1000,
			now_ms: t0 + 1000,
		})
		await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b_mid",
			definition_revision: 1,
			outcome: "failed",
			observed_at: t0 + 10 * dayMs,
			now_ms: t0 + 10 * dayMs,
		})
		await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b_boundary",
			definition_revision: 1,
			outcome: "delivered",
			observed_at: t0 + 10 * dayMs + 1000,
			now_ms: t0 + WEBHOOK_OUTCOME_DEDUP_RETENTION_MS,
		})
		expect(dedupIdsFor((await inspect()).rows)).toEqual([
			"out_g_redirect",
			"out_b1",
			"out_b_clear",
			"out_b_mid",
			"out_b_boundary",
		])

		const freshAt = t0 + WEBHOOK_OUTCOME_DEDUP_RETENTION_MS + 2000
		const betaFresh = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_b_fresh",
			definition_revision: 1,
			outcome: "failed",
			observed_at: freshAt,
			now_ms: freshAt,
		})
		expect(betaFresh?.consecutive_failures).toBe(1)
		expect(dedupIdsFor((await inspect()).rows)).toEqual([
			"out_b_mid",
			"out_b_boundary",
			"out_b_fresh",
		])
		expect(
			(
				await recordOutcome({
					id: "wh_beta",
					outcome_id: "out_b_fresh",
					definition_revision: 1,
					outcome: "failed",
					observed_at: freshAt + 500,
					now_ms: freshAt + 500,
				})
			)?.consecutive_failures,
		).toBe(1)

		// 5. Bounded batch pruning drains a 520-row expired backlog in two bounded transactions (500 + 20).
		const seededRows = Array.from({ length: 520 }, (_, index) => ({
			webhook_id: "wh_legacy_backlog",
			outcome_id: `seed_${String(index).padStart(3, "0")}`,
			recorded_at: t0 - 10_000 + index,
		}))
		expect(await post<{ readonly inserted: number }>("/dedup/seed", { rows: seededRows })).toEqual({
			inserted: 520,
		})
		const afterFirstBatch = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_batch_1",
			definition_revision: 1,
			outcome: "failed",
			observed_at: freshAt + 1000,
			now_ms: freshAt + 1000,
		})
		expect(afterFirstBatch?.consecutive_failures).toBe(2)
		const midDrain = await inspect()
		expect(midDrain.count).toBe(24)
		expect(dedupIdsFor(midDrain.rows, "wh_legacy_backlog")).toEqual(
			Array.from({ length: 20 }, (_, index) => `seed_${String(500 + index).padStart(3, "0")}`),
		)

		const afterSecondBatch = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_batch_2",
			definition_revision: 1,
			outcome: "failed",
			observed_at: freshAt + 2000,
			now_ms: freshAt + 2000,
		})
		expect(afterSecondBatch?.consecutive_failures).toBe(3)
		const drained = await inspect()
		expect(dedupIdsFor(drained.rows, "wh_legacy_backlog")).toEqual([])
		expect(dedupIdsFor(drained.rows)).toEqual([
			"out_b_mid",
			"out_b_boundary",
			"out_b_fresh",
			"out_batch_1",
			"out_batch_2",
		])

		// 6. Halt and reopen the same workerd stage to verify persisted index and dedup state across restart.
		const stage = worker.stage
		await worker.halt()
		worker = await startAlchemyDev(unusedProvider, unusedProvider, stage, {
			fixture: webhookFanoutFixture,
		})
		const reopened = await inspect()
		expect(reopened.schemaVersion).toBeGreaterThanOrEqual(14)
		expect(reopened.indexes).toContain("webhook_outcome_dedup_recorded_at_idx")
		expect(dedupIdsFor(reopened.rows)).toEqual([
			"out_b_mid",
			"out_b_boundary",
			"out_b_fresh",
			"out_batch_1",
			"out_batch_2",
		])
		const postRestartReplay = await recordOutcome({
			id: "wh_beta",
			outcome_id: "out_batch_2",
			definition_revision: 1,
			outcome: "failed",
			observed_at: freshAt + 3000,
			now_ms: freshAt + 3000,
		})
		expect(postRestartReplay?.consecutive_failures).toBe(3)
		expect((await inspect()).count).toBe(5)
	} finally {
		await worker.stop()
	}
}, 240_000)

it("enforces migration v16, 30-day audit retention with checkpointed /audit/verify continuity, bounded paging, SQLite GROUP BY /usage/series, and auxiliary pruning on real TenantDO SQLite", async () => {
	const unusedProvider = "http://127.0.0.1:1"
	const dayMs = 24 * 60 * 60 * 1000
	const t0 = Date.UTC(2026, 9, 1, 0, 0, 0)
	const workspaceId = "ws_workerd_retention"
	let worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: webhookFanoutFixture,
	})
	const getJson = async <T>(path: string): Promise<T> => {
		const response = await fetch(`${worker.baseUrl}${path}`)
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return parseResponseJson<T>("GET", path, response.status, raw)
	}
	const postJson = async <T>(path: string, payload: unknown): Promise<T> => {
		const response = await fetch(`${worker.baseUrl}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(payload),
		})
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return parseResponseJson<T>("POST", path, response.status, raw)
	}
	const inspect = () =>
		getJson<RetentionInspection>(`/retention/inspect?workspace_id=${workspaceId}`)
	const verifyAudit = () =>
		getJson<RetentionAuditVerifyResult>(`/retention/verify?workspace_id=${workspaceId}`)

	try {
		expect(AUDIT_RECORD_RETENTION_MS).toBe(30 * dayMs)

		// 1. Verify migration v16 indexes and index-backed query plans on real workerd DO SQLite.
		const initial = await inspect()
		expect(initial.schemaVersion).toBeGreaterThanOrEqual(16)
		for (const idx of [
			"audit_records_by_occurred_at",
			"idempotency_keys_created_at_idx",
			"budget_spend_dedup_recorded_at_idx",
			"listing_deleted_updated_idx",
			"session_listing_memory_by_session_idx",
			"session_listing_vaults_by_session_idx",
			"webhook_sub_history_occurred_at_idx",
		]) {
			expect(initial.indexes).toContain(idx)
		}
		expect(initial.queryPlans.auditByOccurredAt.join("\n")).toMatch(
			/COVERING INDEX audit_records_by_occurred_at/u,
		)
		expect(initial.queryPlans.idempotencyPrune.join("\n")).toMatch(
			/COVERING INDEX idempotency_keys_created_at_idx/u,
		)
		expect(initial.queryPlans.budgetDedupPrune.join("\n")).toMatch(
			/COVERING INDEX budget_spend_dedup_recorded_at_idx/u,
		)
		expect(initial.queryPlans.listingTombstonePrune.join("\n")).toMatch(
			/INDEX listing_deleted_updated_idx/u,
		)
		expect(initial.queryPlans.webhookHistoryPrune.join("\n")).toMatch(
			/COVERING INDEX webhook_sub_history_occurred_at_idx/u,
		)

		// 2. Seed 520 expired + 15 retained audit rows, 540 usage rows, and auxiliary rows.
		await postJson("/retention/seed", {
			workspace_id: workspaceId,
			t0,
			expired_audit_count: 520,
			retained_audit_count: 15,
			usage_count: 540,
		})

		// 3. Verify /audit/verify walks bounded pages (never single unbounded read of all 535 rows).
		const seeded = await inspect()
		const beforePruneVerify = await verifyAudit()
		expect(beforePruneVerify).toMatchObject({
			valid: true,
			checked_records: 535,
			head_sequence: 535,
			first_invalid_sequence: null,
		})
		expect(beforePruneVerify.pageCalls).toBeGreaterThanOrEqual(3)
		expect(beforePruneVerify.maxPageSize).toBeLessThanOrEqual(250)

		// 4. Verify SQLite GROUP BY /usage/series returns exact daily/hourly buckets on real DO SQLite.
		const daySeries = await postJson<TenantUsageSeriesResult>("/retention/usage-series", {
			workspace_id: workspaceId,
			granularity: "day",
		})
		expect(daySeries.totals.requests).toBe(540)
		expect(daySeries.buckets).toHaveLength(3)
		expect(daySeries.buckets.map((b) => b.bucket_start_ms)).toEqual([
			t0,
			t0 + dayMs,
			t0 + 2 * dayMs,
		])
		expect(daySeries.buckets.reduce((sum, b) => sum + b.requests, 0)).toBe(540)
		expect(daySeries.buckets.reduce((sum, b) => sum + b.cost_micro_usd, 0)).toBe(
			daySeries.totals.cost_micro_usd,
		)

		const hourSeries = await postJson<TenantUsageSeriesResult>("/retention/usage-series", {
			workspace_id: workspaceId,
			granularity: "hour",
			agent_id: "agnt_a",
			from_ms: t0,
			to_ms: t0 + dayMs - 1,
		})
		expect(hourSeries.buckets).toHaveLength(2)
		expect(hourSeries.buckets.map((b) => b.bucket_start_ms)).toEqual([t0, t0 + 2 * 3_600_000])
		expect(hourSeries.totals.requests).toBe(90)

		// 5. Run retention alarm at t0 + 40d: Pass 1 hits 500-row audit batch limit -> short continuation (+5s).
		const runAt = t0 + 40 * dayMs
		const pass1 = await postJson<{ readonly executed: number; readonly nextDueAt: number | null }>(
			"/retention/alarm",
			{ now_ms: runAt },
		)
		expect(pass1.executed).toBe(1)
		expect(pass1.nextDueAt).toBe(runAt + TENANT_RETENTION_CONTINUATION_DELAY_MS)
		const midState = await inspect()
		expect(midState.head.pruned_through_sequence).toBe(500)
		expect(midState.counts.audit_records).toBe(35)

		// Pass 2 drains the remaining 20 expired audit rows and comes back when the fresh key expires.
		const pass2At = runAt + TENANT_RETENTION_CONTINUATION_DELAY_MS
		const pass2 = await postJson<{ readonly executed: number; readonly nextDueAt: number | null }>(
			"/retention/alarm",
			{ now_ms: pass2At },
		)
		expect(pass2.executed).toBe(1)
		expect(pass2.nextDueAt).toBe(runAt - 60_000 + IDEMPOTENCY_KEY_RETENTION_MS + 1)

		const afterPrune = await inspect()
		for (const { storageProbe } of [initial, seeded, afterPrune]) {
			expect(storageProbe.raw).toBeGreaterThan(0)
			expect(storageProbe.wrapped).toBe(storageProbe.raw)
			expect(storageProbe.level).toBe("critical")
			expect(storageProbe.statements).toBe(2)
			expect(storageProbe.reads).toBeLessThanOrEqual(20)
		}
		expect(seeded.storageProbe.raw).toBeGreaterThan(initial.storageProbe.raw)
		if (process.env.CHECKFU_STORAGE_MEASUREMENTS !== undefined) {
			writeFileSync(
				process.env.CHECKFU_STORAGE_MEASUREMENTS,
				JSON.stringify([initial, seeded, afterPrune].map((snapshot) => snapshot.storageProbe)),
			)
		}
		expect(afterPrune.head.sequence).toBe(535)
		expect(afterPrune.head.pruned_through_sequence).toBe(520)
		expect(afterPrune.head.pruned_head_hash.length).toBeGreaterThan(0)
		expect(afterPrune.counts).toEqual({
			audit_records: 15,
			idempotency_keys: 1,
			budget_spend_dedup: 1,
			listing_deleted: 1,
			listing_live: 1,
			session_listing_memory: 1,
			webhook_subscription_history_live: 1,
			webhook_subscription_history_deleted: 0,
		})
		expect(afterPrune.liveWebhookAtFuture).toEqual({
			active: true,
			event_types: "agent.updated",
		})

		// 6. /audit/verify returns valid: true using checkpointed anchor hash, and still detects tampering!
		const verifiedAfterPrune = await verifyAudit()
		expect(verifiedAfterPrune).toMatchObject({
			valid: true,
			checked_records: 15,
			head_sequence: 535,
			first_invalid_sequence: null,
			reason: null,
		})

		await postJson("/retention/tamper", {
			workspace_id: workspaceId,
			sequence: 525,
			action: "tampered.action",
		})
		const verifiedTampered = await verifyAudit()
		expect(verifiedTampered).toMatchObject({
			valid: false,
			first_invalid_sequence: 525,
		})
		await postJson("/retention/tamper", {
			workspace_id: workspaceId,
			sequence: 525,
			action: "agent.updated",
		})

		// 7. Halt & reopen stage to confirm checkpointed audit chain persists across DO restart.
		const stage = worker.stage
		await worker.halt()
		worker = await startAlchemyDev(unusedProvider, unusedProvider, stage, {
			fixture: webhookFanoutFixture,
		})
		const reopenedVerify = await verifyAudit()
		expect(reopenedVerify).toMatchObject({
			valid: true,
			checked_records: 15,
			head_sequence: 535,
			first_invalid_sequence: null,
		})
	} finally {
		await worker.stop()
	}
}, 240_000)

it("exports a turn through custody and retries with the same trace IDs", async () => {
	const attempts: Array<{ body: string; key: unknown }> = []
	const receiver = createServer((request, response) => {
		let body = ""
		request.setEncoding("utf8")
		request.on("data", (chunk: string) => {
			body += chunk
		})
		request.on("end", () => {
			attempts.push({ body, key: request.headers["x-api-key"] })
			response.writeHead(200, { "content-type": "application/json" })
			response.end(JSON.stringify({ kind: "response", status: attempts.length === 2 ? 503 : 200 }))
		})
	})
	try {
		await new Promise<void>((resolve) => {
			receiver.listen(0, "127.0.0.1", resolve)
		})
		const address = receiver.address()
		if (address === null || typeof address === "string") {
			throw new Error("Missing port")
		}
		const { worker, agentId, environmentId, fakeOpenAI, fakeGitHub } = await startPiSessionStack({
			webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
		})
		try {
			const { apiJson, createSession, replyAfterTurn } = piSessionHelpers({
				baseUrl: () => worker.baseUrl,
				agentId: () => agentId,
				environmentId: () => environmentId,
			})
			const config = await apiJson<{ id: string }>("/v1/otel_exporters", {
				method: "POST",
				body: {
					name: "traces",
					endpoint: "https://receiver.example.test/traces",
					enabled: true,
					protocol: "otlp_http_json",
					headers: { "x-api-key": "private-key" },
					sample_rate: 1,
				},
			})
			expect(config.status, JSON.stringify(config.body)).toBe(201)
			expect(JSON.stringify(config.body)).not.toContain("private-key")
			const target = "/v1/otel_exporters/" + config.body.id
			const probe = await apiJson(target + "/test", { method: "POST" })
			expect(probe.body).toMatchObject({ status: "delivered" })
			expect(attempts[0]?.body).toContain("checkfu.test")
			const session = await createSession()
			await replyAfterTurn(session.id, "Private prompt", 1)
			const deadline = Date.now() + 60_000
			while (attempts.length < 3 && Date.now() < deadline) {
				await pauseMs(250)
			}
			expect(attempts).toHaveLength(3)
			expect(attempts.map((a) => a.key)).toEqual(["private-key", "private-key", "private-key"])
			expect(attempts[1]?.body).toContain(`chat ${TEST_MODEL}`)
			expect(attempts[1]?.body).not.toContain("Private prompt")
			expect(attempts[1]?.body).toBe(attempts[2]?.body)
			await expect
				.poll(async () => (await apiJson(target)).body)
				.toMatchObject({ last_delivery: { status: "delivered", attempt: 2 } })
		} finally {
			await worker.stop()
			await fakeOpenAI.close()
			await fakeGitHub.close()
		}
	} finally {
		receiver.close()
	}
}, 300_000)

const startDeletionWorker = (stage?: string) =>
	startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
		fixture: webhookFanoutFixture,
	})
it(
	"replays a persisted workspace deletion page after the previous attempt lost its reply",
	{ timeout: 300_000 },
	async () => {
		let worker = await startDeletionWorker()
		try {
			const response = await fetch(`${worker.baseUrl}/delete/schedule`, { method: "POST" })
			const payload =
				'{"workspace_id":"ws_legacy","phase":"runs","after":{"id":"arun_cursor","created_at":100},"step":7}'
			expect(await response.json()).toEqual({
				callback: "workspaceDeletion",
				id: "deletion",
				payload,
				progress: 7,
			})
			const attempts = async () => {
				const res = await fetch(`${worker.baseUrl}/delete/attempts`)
				return parseResponseJson<Array<string>>(
					"GET",
					"/delete/attempts",
					res.status,
					await res.text(),
				)
			}
			await expect.poll(attempts, { timeout: 10_000 }).toEqual([payload])
			const { stage } = worker
			await worker.crash()
			worker = await startDeletionWorker(stage)
			await attempts()
			await expect
				.poll(attempts, { timeout: 15_000 })
				.toEqual([
					payload,
					payload,
					'{"workspace_id":"ws_legacy","phase":"records","after":null,"step":8}',
				])
		} finally {
			await worker.stop()
		}
	},
)

it(
	"restarts a failing workspace deletion once when two deletes arrive together",
	{ timeout: 300_000 },
	async () => {
		const worker = await startDeletionWorker()
		try {
			const send = (path: string) => fetch(`${worker.baseUrl}${path}`, { method: "POST" })
			const pages = async () => {
				const res = await fetch(`${worker.baseUrl}/delete/waiting-attempts`)
				const attempts = parseResponseJson<Array<string>>(
					"GET",
					"/delete/waiting-attempts",
					res.status,
					await res.text(),
				)
				return attempts.map((attempt) => {
					const { phase, step } = JSON.parse(attempt) as { phase: string; step: number }
					return `${phase} ${step}`
				})
			}
			expect((await send("/delete/twice")).status).toBe(200)
			// The failures wait 2, 4, 8 and then 16 seconds.
			const failing = ["runs 0", "sessions 1", "sessions 1", "sessions 1", "sessions 1"]
			await expect.poll(pages, { timeout: 30_000 }).toEqual(failing)
			expect((await send("/delete/twice-repaired")).status).toBe(200)
			const restarted = [...failing, "runs 2", "sessions 3"]
			await expect.poll(pages, { timeout: 8000 }).toEqual(restarted)
			await pauseMs(20_000)
			expect(await pages()).toEqual(restarted)
		} finally {
			await worker.stop()
		}
	},
)

it(
	"keeps healthy webhook delivery independent across pages and workspaces during retry bursts",
	{ timeout: 360_000 },
	async () => {
		type Delivery = {
			readonly event_id: string
			readonly status: string
			readonly attempt_count: number
			readonly created_at: string
			readonly completed_at: string | null
			readonly next_attempt_at: string | null
		}
		type Problem = "fast" | "timeout" | "throttled" | "unavailable"
		type Attempt = { target: string; event: string; at: number; problem: Problem }
		let problem: Problem = "fast"
		const attempts: Array<Attempt> = []
		const receiver = createServer((request, response) => {
			const target = request.headers[WEBHOOK_EGRESS_TARGET_HEADER]
			if (typeof target !== "string") {
				response.writeHead(400).end()
				return
			}
			let body = ""
			request.setEncoding("utf8")
			request.on("data", (chunk: string) => {
				body += chunk
			})
			request.on("end", () => {
				const event = decodeEnvelope(body).id
				const first = !attempts.some((a) => a.target === target && a.event === event)
				const fault: Problem =
					first && target.endsWith(problem === "throttled" ? "/0/late" : "/0/early")
						? problem
						: "fast"
				attempts.push({ target, event, at: Date.now(), problem: fault })
				const reply = () => {
					response.writeHead(200, { "content-type": "application/json" })
					response.end(
						JSON.stringify(
							fault === "timeout"
								? { kind: "timeout" }
								: {
										kind: "response",
										status: fault === "throttled" ? 429 : fault === "unavailable" ? 503 : 204,
									},
						),
					)
				}
				if (fault === "fast") {
					reply()
				} else {
					setTimeout(reply, 2000)
				}
			})
		})
		try {
			await new Promise<void>((resolve, reject) => {
				receiver.once("error", reject)
				receiver.listen(0, "127.0.0.1", resolve)
			})
			const address = receiver.address()
			if (!address || typeof address === "string") {
				throw new Error("Missing local receiver")
			}
			const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				webhookEgressUrl: `http://127.0.0.1:${address.port}/egress`,
			})
			try {
				const { apiJson } = apiAt(() => worker.baseUrl)
				const setups = await Promise.all(
					[0, 1].map(async (workspace) => {
						const ws = await apiJson<{ id: string }>("/v1/workspaces", {
							method: "POST",
							body: { name: `Isolation ${workspace}` },
						})
						expect(ws.status).toBe(201)
						const headers = { [WORKSPACE_HEADER]: ws.body.id }
						const register = async (label: string, event = "agent.created") => {
							const url = `https://receiver.example.test/${workspace}/${label}`
							const webhook = await apiJson<{ id: string }>("/v1/webhooks", {
								method: "POST",
								headers,
								body: { url, event_types: [event] },
							})
							expect(webhook.status).toBe(201)
							const deliveries = async () => {
								const list = await apiJson<{ data: Array<Delivery> }>(
									`/v1/webhooks/${webhook.body.id}/deliveries`,
									{ headers },
								)
								expect(list.status).toBe(200)
								return list.body.data
							}
							return { url, deliveries }
						}
						const healthy = await register("healthy")
						const early = await register("early")
						for (let i = 2; i < WEBHOOK_FANOUT_PAGE_SIZE; i++) {
							await register(String(i), "agent.archived")
						}
						const late = await register("late")
						return { headers, healthy, early, late }
					}),
				)
				const results: Array<{
					workspace: number
					mode: Problem
					enqueue: number
					first: number
					overdue: number
					completion: number
				}> = []
				const retries: Array<{ event: string; target: string; due: number }> = []
				const starts: Array<number> = []
				const retryDelay: Array<number> = []
				for (const mode of [
					"fast",
					"fast",
					"timeout",
					"throttled",
					"unavailable",
					"timeout",
					"throttled",
					"unavailable",
					"fast",
					"fast",
				] as const) {
					problem = mode
					const started = Date.now()
					starts.push(started)
					const events = await Promise.all(
						setups.map(async ({ headers }) => {
							const agent = await apiJson<{ id: string }>("/v1/agents", {
								method: "POST",
								headers,
								body: { name: "Burst", model: TEST_MODEL },
							})
							expect(agent.status).toBe(201)
							return `evt_agent_${agent.body.id}_1`
						}),
					)
					await expect
						.poll(() => attempts.filter((a) => events.includes(a.event)).length, {
							timeout: 15_000,
						})
						.toBe(6)
					await Promise.all(
						setups.map(async ({ healthy, early, late }, workspace) => {
							const event = events[workspace]
							const first = attempts.find((a) => a.target === healthy.url && a.event === event)
							let row: Delivery | undefined
							await expect
								.poll(
									async () => {
										row = (await healthy.deliveries()).find((r) => r.event_id === event)
										return row?.status
									},
									{ timeout: 15_000 },
								)
								.toBe("succeeded")
							if (!first || !row?.completed_at) {
								throw new Error("Missing delivery timestamps")
							}
							expect(row.attempt_count).toBe(1)
							const queued = Date.parse(row.created_at)
							results.push({
								workspace,
								mode,
								enqueue: queued - started,
								first: first.at - started,
								overdue: Math.max(0, first.at - queued),
								completion: Date.parse(row.completed_at) - started,
							})
							if (workspace === 0 && mode !== "fast") {
								const endpoint = mode === "throttled" ? late : early
								let pending: Delivery | undefined
								await expect
									.poll(
										async () => {
											pending = (await endpoint.deliveries()).find(
												(r) => r.event_id === event && r.attempt_count === 1,
											)
											return pending?.next_attempt_at
										},
										{ timeout: 15_000 },
									)
									.toBeTypeOf("string")
								if (!pending?.next_attempt_at) {
									throw new Error("Missing scheduled retry")
								}
								retries.push({
									target: endpoint.url,
									event: pending.event_id,
									due: Date.parse(pending.next_attempt_at),
								})
							}
						}),
					)
					await pauseMs(Math.max(0, started + 3500 - Date.now()))
				}
				await expect.poll(() => attempts.length, { timeout: 60_000 }).toBe(66)
				for (const retry of retries) {
					const dispatches = attempts.filter(
						(a) => a.event === retry.event && a.target === retry.target,
					)
					expect(dispatches).toHaveLength(2)
					expect(dispatches[1]?.problem).toBe("fast")
					const retryAt = dispatches[1]?.at
					if (retryAt === undefined) {
						throw new Error("No retry")
					}
					expect(retryAt).toBeGreaterThanOrEqual(retry.due)
					retryDelay.push(retryAt - retry.due)
				}
				for (const setup of setups) {
					for (const endpoint of [setup.healthy, setup.early, setup.late]) {
						await expect
							.poll(
								async () =>
									(await endpoint.deliveries()).filter((row) => row.status === "succeeded").length,
								{ timeout: 10_000 },
							)
							.toBe(10)
					}
				}
				const controls = results.slice(0, 4)
				const threshold = 2 * Math.max(...controls.map((r) => r.completion)) + 1000
				if (process.env.CHECKFU_WEBHOOK_MEASUREMENTS !== undefined) {
					writeFileSync(
						process.env.CHECKFU_WEBHOOK_MEASUREMENTS,
						JSON.stringify({
							starts,
							threshold,
							results,
							attempts: attempts.length,
							failures: retries.length,
							retryDelay,
						}),
					)
				}
				expect(attempts.filter((a) => a.problem !== "fast")).toHaveLength(6)
				expect(Math.max(...results.map((r) => r.completion))).toBeLessThanOrEqual(threshold)
			} finally {
				await worker.stop()
			}
		} finally {
			receiver.closeAllConnections()
			await new Promise<void>((resolve) => {
				receiver.close(() => resolve())
			})
		}
	},
)
