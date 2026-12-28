import assert from "node:assert/strict"
import * as Schema from "effect/Schema"
import { SessionId, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, it, expect } from "vitest"
import { AUTH_HEADERS, TEST_API_KEY, apiAt, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"

let model: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "ok" }))
	worker = await startAlchemyDev(model.baseUrl, "http://127.0.0.1:1", undefined, {
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}, 420_000)
afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await model?.close()
	}
}, 60_000)

const { apiJson } = apiAt(() => worker.baseUrl)
const workspace = async (signal: AbortSignal) => {
	const created = await apiJson<{ id: string }>("/v1/workspaces", {
		method: "POST",
		body: { name: "Session requests" },
		signal,
	})
	expect(created.status).toBe(201)
	return ({
		method,
		path,
		headers,
		body,
	}: {
		method: string
		path: string
		headers?: Record<string, string>
		body?: unknown
	}) =>
		fetch(worker.baseUrl + path, {
			signal,
			method,
			headers: {
				"content-type": "application/json",
				[WORKSPACE_HEADER]: created.body.id,
				...headers,
			},
			body: JSON.stringify(body),
		})
}

type Send = Awaited<ReturnType<typeof workspace>>

const create = async <T = { id: string }>(send: Send, path: string, body: unknown) => {
	const response = await send({ method: "POST", path, body, headers: AUTH_HEADERS })
	expect(response.status).toBe(201)
	return (await response.json()) as T
}

const createIdleSession = async (send: Send) => {
	const agent = await create(send, "/v1/agents", { name: "Agent", model: TEST_MODEL })
	const environment = await create(send, "/v1/environments", { name: "Env" })
	return create<{ id: string; environment_id: string }>(send, "/v1/sessions", {
		agent: agent.id,
		environment_id: environment.id,
	})
}

const sendAndSettle = async (send: Send, id: string, text: string, turn: number) => {
	const path = `/v1/sessions/${id}`
	const sent = await send({
		method: "POST",
		path: path + "/events",
		headers: AUTH_HEADERS,
		body: { events: [userMessage(text)] },
	})
	expect(sent.status).toBe(200)
	await expect
		.poll(
			async () => {
				const response = await send({ method: "GET", path, headers: AUTH_HEADERS })
				expect(response.status).toBe(200)
				return Schema.decodeUnknownSync(Schema.Struct({ turn: Schema.Int, status: Schema.String }))(
					await response.json(),
				)
			},
			{ timeout: 30_000 },
		)
		.toMatchObject({ turn, status: "idle" })
}

it(
	"keeps nonexistent sessions out of reads, archives, and listing pages",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const active = await createIdleSession(send)
		const archived = await createIdleSession(send)
		const call = (method: string, path: string) => send({ method, path, headers: AUTH_HEADERS })
		expect((await call("POST", `/v1/sessions/${archived.id}/archive`)).status).toBe(200)
		const id = SessionId.make("sess_never_created")
		const path = `/v1/sessions/${id}`

		for (const suffix of [
			"",
			"/events",
			"/events/stream",
			"/outputs",
			"/outputs/history",
			"/resources",
		]) {
			const response = await call("GET", path + suffix)
			expect(response.status, suffix || "session").toBe(404)
		}
		expect((await call("POST", `${path}/archive`)).status).toBe(404)

		for (const includeArchived of [false, true]) {
			const seen: Array<string> = []
			let page: string | null = null
			do {
				const query = new URLSearchParams({
					limit: "1",
					include_archived: String(includeArchived),
					...(page === null ? {} : { page }),
				})
				const listed = await call("GET", `/v1/sessions?${query}`)
				expect(listed.status).toBe(200)
				const decoded = (await listed.json()) as {
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}
				seen.push(...decoded.data.map(({ id }) => id))
				page = decoded.next_page
			} while (page !== null)
			expect(seen.toSorted()).toEqual(
				(includeArchived ? [active.id, archived.id] : [active.id]).toSorted(),
			)
		}
	},
)
it(
	"returns 404 for missing sessions and preserves keyed session creation and version pinning",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		for (const path of [
			"/v1/sessions/sess_does_not_exist_404",
			"/v1/sessions/sess_does_not_exist_404/events",
			"/v1/sessions/sess_does_not_exist_404/events/stream",
		]) {
			const missingRes = await send({
				method: "GET",
				path,
				headers: AUTH_HEADERS,
			})
			expect(missingRes.status).toBe(404)
		}

		const agent = await create(send, "/v1/agents", {
			name: "Keyed",
			model: TEST_MODEL,
		})
		const environment = await create(send, "/v1/environments", { name: "Keyed" })
		const keyedCreate = (key: string, messages: ReadonlyArray<string>, title = "Keyed") =>
			send({
				method: "POST",
				path: "/v1/sessions",
				headers: { ...AUTH_HEADERS, "idempotency-key": key },
				body: {
					agent: agent.id,
					environment_id: environment.id,
					title,
					initial_events: messages.map((text) => ({
						type: "user.message",
						content: [{ type: "text", text }],
					})),
				},
			})

		for (const [index, messages] of [[], ["one"], ["first", "second"]].entries()) {
			const key = `keyed-retry-${index}`
			const first = await keyedCreate(key, messages)
			expect(first.status).toBe(201)
			const body = (await first.json()) as {
				id: string
				status: string
				turn: number
				title: string
			}
			expect(body).toMatchObject({
				id: expect.stringMatching(/^sess_/) as unknown,
				title: "Keyed",
				status: messages.length === 0 ? "idle" : "running",
				turn: messages.length === 0 ? 0 : 1,
			})
			expect((await keyedCreate(key, messages, "Different title")).status).toBe(409)
			expect((await keyedCreate(key, [...messages, "extra"])).status).toBe(409)
			const retried = await keyedCreate(key, messages)
			expect(retried.status).toBe(201)
			expect(await retried.json()).toEqual(body)

			const listed = await send({
				method: "GET",
				path: `/v1/sessions/${body.id}/events`,
				headers: AUTH_HEADERS,
			})
			expect(listed.status).toBe(200)
			const events = (await listed.json()) as {
				data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
			}
			expect(
				events.data
					.filter(({ type }) => type === "user.message")
					.map(({ content }) => content?.[0]?.text),
			).toEqual(messages)
		}

		// Rejects session creation after environment deletion or agent archival
		const env2 = await create(send, "/v1/environments", { name: "Ephemeral" })
		expect(
			(
				await send({
					method: "DELETE",
					path: `/v1/environments/${env2.id}`,
					headers: AUTH_HEADERS,
				})
			).status,
		).toBe(200)
		expect(
			(
				await send({
					method: "POST",
					path: "/v1/sessions",
					headers: AUTH_HEADERS,
					body: { agent: agent.id, environment_id: env2.id },
				})
			).status,
		).toBe(404)

		// Pins agent version on session creation across subsequent updates
		expect(
			(
				await send({
					method: "POST",
					path: `/v1/agents/${agent.id}`,
					headers: AUTH_HEADERS,
					body: { version: 1, name: "Keyed v2", system: "Updated system" },
				})
			).status,
		).toBe(200)
		const v2SessRes = await send({
			method: "POST",
			path: "/v1/sessions",
			headers: AUTH_HEADERS,
			body: { agent: agent.id, environment_id: environment.id },
		})
		expect(v2SessRes.status).toBe(201)
		const v2Sess = (await v2SessRes.json()) as {
			id: string
			agent: { id: string; version: number }
		}
		expect(v2Sess.agent).toMatchObject({ id: agent.id, version: 2 })

		expect(
			(
				await send({
					method: "POST",
					path: `/v1/agents/${agent.id}`,
					headers: AUTH_HEADERS,
					body: { version: 2, name: "Keyed v3" },
				})
			).status,
		).toBe(200)
		const stillV2 = await send({
			method: "GET",
			path: `/v1/sessions/${v2Sess.id}`,
			headers: AUTH_HEADERS,
		})
		expect(stillV2.status).toBe(200)
		expect(await stillV2.json()).toMatchObject({
			id: v2Sess.id,
			agent: { id: agent.id, version: 2 },
		})

		expect(
			(
				await send({
					method: "POST",
					path: `/v1/agents/${agent.id}/archive`,
					headers: AUTH_HEADERS,
				})
			).status,
		).toBe(200)
		expect(
			(
				await send({
					method: "POST",
					path: "/v1/sessions",
					headers: AUTH_HEADERS,
					body: { agent: agent.id, environment_id: environment.id },
				})
			).status,
		).toBe(409)
	},
)
it(
	"filters and paginates session events by type, order, and created_at bounds",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const session = await createIdleSession(send)
		const path = `/v1/sessions/${session.id}/events`
		await sendAndSettle(send, session.id, "first turn", 1)
		await sendAndSettle(send, session.id, "second turn", 2)

		const page = (query: string) =>
			send({
				method: "GET",
				path: `${path}?${query}`,
				headers: AUTH_HEADERS,
			})
		const decodePage = Schema.decodeUnknownSync(
			Schema.Struct({
				data: Schema.Array(
					Schema.Struct({
						id: Schema.String,
						seq: Schema.Int,
						type: Schema.String,
						created_at: Schema.String,
						processed_at: Schema.NullOr(Schema.String),
					}),
				),
				next_page: Schema.NullOr(Schema.String),
			}),
		)
		const readPage = async (query: string) => {
			const res = await page(query)
			expect(res.status).toBe(200)
			return decodePage(await res.json())
		}
		const firstPage = await readPage("limit=1&types=user.message")
		expect(firstPage.data).toHaveLength(1)
		expect(firstPage.next_page).not.toBeNull()
		const secondPage = await readPage(`limit=1&types=user.message&page=${firstPage.next_page}`)
		expect(secondPage.data).toHaveLength(1)
		expect(secondPage.next_page).toBeNull()
		const first = firstPage.data[0]
		const second = secondPage.data[0]
		assert.ok(first && second)
		expect(second.seq).toBeGreaterThan(first.seq)

		const reversePage = await readPage("types[]=user.message&order=desc&limit=10")
		expect(reversePage.data.map((e) => e.seq)).toEqual([second.seq, first.seq])

		const idlePage = await readPage("types=session.status_idle&limit=10")
		expect(idlePage.data).toHaveLength(2)
		const t1 = idlePage.data[0]?.processed_at
		const t2 = idlePage.data[1]?.processed_at
		assert.ok(t1 && t2)
		const bounded = await readPage(
			new URLSearchParams({
				types: "session.status_idle",
				"created_at[gte]": t1,
				"created_at[lte]": t2,
			}).toString(),
		)
		expect(bounded.data.map((e) => e.id)).toEqual(idlePage.data.map((e) => e.id))
		expect((await page("created_at%5Bgt%5D=not-a-date")).status).toBe(400)
	},
)
it(
	"rejects cursor and limit parameters that are not plain non-negative integers",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const session = await createIdleSession(send)
		for (const query of ["page=1e2", "page=0x10", "page=%20", "limit=5.0", "limit=1e1"]) {
			const res = await send({
				method: "GET",
				path: `/v1/sessions/${session.id}/events?${query}`,
				headers: AUTH_HEADERS,
			})
			expect({ query, status: res.status }).toEqual({ query, status: 400 })
		}
		const plain = await send({
			method: "GET",
			path: `/v1/sessions/${session.id}/events?page=0&limit=10`,
			headers: AUTH_HEADERS,
		})
		expect(plain.status).toBe(200)
	},
)
it(
	"rejects request body fields the published schema does not declare",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const session = await createIdleSession(send)
		const agent = { name: "Assistant", model: TEST_MODEL }
		const cases: ReadonlyArray<readonly [path: string, body: unknown, diagnostic: string]> = [
			["/v1/agents", { ...agent, nmae: "Assistant" }, 'Unknown field "nmae". Did you mean "name"?'],
			[
				"/v1/agents",
				{ ...agent, sytem: "Be brief." },
				'Unknown field "sytem". Did you mean "system"?',
			],
			[
				"/v1/agents",
				{ ...agent, model: { id: TEST_MODEL, speed: "fast" } },
				'Unknown field "speed". Expected one of "id", "fallbacks", "effort", "provider_credential_id".\n  at model.speed',
			],
			[
				"/v1/environments",
				{ name: "default", confg: {} },
				'Unknown field "confg". Did you mean "config"?',
			],
			[
				"/v1/sessions",
				{ agent: "agent_any", environment_id: session.environment_id, titel: "x" },
				'Unknown field "titel". Did you mean "title"?',
			],
			[
				`/v1/sessions/${session.id}/events`,
				{ events: [{ type: "user.interrupt", reason: "stop" }] },
				'Unknown field "reason". Expected one of "id", "type", "actor".\n  at events[0].reason',
			],
		]
		for (const [path, body, diagnostic] of cases) {
			const res = await send({
				method: "POST",
				path,
				headers: AUTH_HEADERS,
				body,
			})
			const envelope = (await res.json()) as {
				request_id: string
				error: { type: string; message: string }
			}
			expect({ path, status: res.status, type: envelope.error.type }).toEqual({
				path,
				status: 400,
				type: "invalid_request_error",
			})
			expect(envelope.request_id).toBeTruthy()
			expect(envelope.error.message).toBe(diagnostic)
		}

		const declared = await send({
			method: "POST",
			path: "/v1/agents",
			headers: AUTH_HEADERS,
			body: { ...agent, system: "Be brief." },
		})
		expect(declared.status).toBe(201)
	},
)
it(
	"accepts a full-size batch of non-ASCII user messages",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const session = await createIdleSession(send)
		const text = "漢".repeat(16_384)
		const res = await send({
			method: "POST",
			path: `/v1/sessions/${session.id}/events`,
			headers: AUTH_HEADERS,
			body: {
				events: Array.from({ length: 4 }, () => ({
					type: "user.message",
					content: [{ type: "text", text }],
				})),
			},
		})
		expect(res.status).toBe(200)
	},
)
it(
	"sets Cache-Control: no-store on protected responses without altering /health",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const send = await workspace(signal)

		const apiKeyHeaders = { "x-api-key": TEST_API_KEY }

		const healthRes = await send({ method: "GET", path: "/health" })
		expect(healthRes.status).toBe(200)
		expect(healthRes.headers.get("cache-control")).toBeNull()

		const agentRes = await send({
			method: "POST",
			path: "/v1/agents",
			headers: apiKeyHeaders,
			body: { name: "Cache Test Agent", model: TEST_MODEL },
		})
		expect(agentRes.headers.get("cache-control")).toBe("no-store")
		const agent = (await agentRes.json()) as { id: string }

		const getAgentRes = await send({
			method: "GET",
			path: `/v1/agents/${agent.id}`,
			headers: apiKeyHeaders,
		})
		expect(getAgentRes.status).toBe(200)
		expect(getAgentRes.headers.get("cache-control")).toBe("no-store")

		const envRes = await send({
			method: "POST",
			path: "/v1/environments",
			headers: apiKeyHeaders,
			body: { name: "Cache Test Env" },
		})
		const env = (await envRes.json()) as { id: string }

		const getEnvRes = await send({
			method: "GET",
			path: `/v1/environments/${env.id}`,
			headers: apiKeyHeaders,
		})
		expect(getEnvRes.status).toBe(200)
		expect(getEnvRes.headers.get("cache-control")).toBe("no-store")

		const sessRes = await send({
			method: "POST",
			path: "/v1/sessions",
			headers: apiKeyHeaders,
			body: { agent: agent.id, environment_id: env.id },
		})
		const session = (await sessRes.json()) as { id: string }

		const getSessRes = await send({
			method: "GET",
			path: `/v1/sessions/${session.id}`,
			headers: apiKeyHeaders,
		})
		expect(getSessRes.status).toBe(200)
		expect(getSessRes.headers.get("cache-control")).toBe("no-store")

		const listEventsRes = await send({
			method: "GET",
			path: `/v1/sessions/${session.id}/events`,
			headers: apiKeyHeaders,
		})
		expect(listEventsRes.status).toBe(200)
		expect(listEventsRes.headers.get("cache-control")).toBe("no-store")

		const streamRes = await send({
			method: "GET",
			path: `/v1/sessions/${session.id}/events/stream`,
			headers: apiKeyHeaders,
		})
		expect(streamRes.status).toBe(200)
		expect(streamRes.headers.get("cache-control")).toContain("no-store")
		await streamRes.body?.cancel()
	},
)
