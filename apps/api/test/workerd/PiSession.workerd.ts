import { Checkfu } from "@checkfu/sdk"
import type { ListRunIndexResponse } from "@checkfu/sdk/Api"
import { MAX_ARTIFACT_PATH_LENGTH, MAX_SESSION_INITIAL_MESSAGES_BYTES } from "@checkfu/sdk/Limits"
import { Schema } from "effect"
import { crc32, deflateSync } from "node:zlib"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { request } from "node:http"
import type { IncomingMessage } from "node:http"
import { buffer, json } from "node:stream/consumers"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	WORKER_BUNDLE_SPECS,
	WORKER_LIMITS,
	describeEager,
	describeMeasured,
	evaluateAgainstBase,
	evaluateWorkerBudget,
	loadWorkerBaselines,
	CHUNK_CYCLE_HELP,
	chunksInImportCycles,
	measureBundle,
	toWorkerBaselineMetric,
} from "./BundleBudget.ts"
import type { FakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { authoredProjectJourney } from "./UserJourneys.ts"
import { asInitialEvents, mixedInitialMessagesAt } from "../helpers/SessionInitialMessages.ts"
import type { SessionResource } from "./WorkerdStack.ts"
import {
	REPO_ROOT,
	TEST_API_KEY,
	TEST_OPENAI_KEY,
	TEST_CUSTOM_PROVIDER_ID,
	TEST_CUSTOM_API_KEY,
	TEST_CUSTOM_HEADER_SECRET,
	TEST_GITHUB_TOKEN,
	AUTH_HEADERS,
	localR2,
	artifactBucketName,
	sleep,
	parseResponseJson,
	loggedAbout,
	stripAnsi,
	boundEnv,
	boundNames,
	userMessage,
	stageAlchemyDirectory,
	startAlchemyDev,
} from "./WorkerdStack.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"
import { TEST_MODEL, TEST_MODEL_PRICE, testModelCost } from "./TestModel.ts"

const startedSubagent = (output: string | undefined) =>
	/Started subagent ([A-Za-z0-9_]+)/u.exec(output ?? "")?.[1] ?? ""
const buildPrompt = (name: string) => `Run the build with ${name}.`
const processOf = (output: string | undefined) =>
	/background process (p[0-9a-f]{12})/u.exec(output ?? "")?.[1] ?? ""

const repliesOnlyOutputPath = (turn: string) => `/mnt/session/outputs/${turn}.txt`

const grepCall = (query: string, regex?: boolean) =>
	({
		kind: "tool_call",
		name: "grep",
		arguments: { path: "/workspace/src", query, ...(regex === undefined ? {} : { regex }) },
	}) as const
const matchedLines = (output: string) =>
	(
		JSON.parse(output) as { readonly matches: ReadonlyArray<{ readonly text: string }> }
	).matches.map(({ text }) => text)
interface EvalRunState {
	readonly id: string
	readonly status: string
	readonly summary: {
		readonly cases: number
		readonly passed: number
		readonly failed: number
		readonly input_tokens: number
		readonly cost_micro_usd: number
	}
	readonly results: ReadonlyArray<{
		readonly case_id: string
		readonly passed: boolean | null
		readonly text: string | null
		readonly session_id: string | null
		readonly cost_micro_usd: number | null
		readonly grades: ReadonlyArray<unknown> | null
	}>
}
interface BatchItemPage {
	readonly data: ReadonlyArray<{
		readonly index: number
		readonly status: string
		readonly session_id: string | null
	}>
	readonly next_page: string | null
	readonly visit: number
	readonly summary: {
		readonly started: number
		readonly running: number
		readonly done: number
		readonly failed: number
	}
}
const carefulAdder = (body: unknown) => JSON.stringify(body).includes("Add carefully.")
const pngChunk = (name: string, data: Buffer) => {
	const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)])
	bytes.writeUInt32BE(data.byteLength)
	bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
	return bytes
}
const largePng = () => {
	const header = Buffer.from([0, 0, 8, 0, 0, 0, 4, 0, 8, 2, 0, 0, 0])
	const pixels = Buffer.alloc(1024 * (1 + 2048 * 3))
	for (let y = 0; y < 1024; y++) {
		for (let x = 0; x < 2048; x++) {
			const offset = y * (1 + 2048 * 3) + 1 + x * 3
			pixels[offset] = x >> 3
			pixels[offset + 1] = y >> 2
		}
	}
	return Buffer.concat([
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
		pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(pixels, { level: 0 })),
		pngChunk("IEND", Buffer.alloc(0)),
	])
}
// Longer than a turn waits for a provider, so the first failure ends the turn.
const AN_HOUR = 3600
const bash = (command: string) =>
	({ kind: "tool_call", name: "bash", arguments: { command } }) as const

describe("PiSession real Durable Object under workerd", () => {
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let baseUrl: string
	let stage: string
	let stopWorker: (() => Promise<void>) | undefined
	let haltWorker: (() => Promise<void>) | undefined
	let workerLogs: ReadonlyArray<string> = []
	let workerStage: string
	let agentId: string
	let environmentId: string

	const {
		apiFetch,
		apiJson,
		pollResourceReady,
		createResource,
		createSession,
		waitForSession,
		listAllEvents,
		storedMemories,
		replyAfterTurn,
		outputsAt,
		uploadFile,
	} = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	beforeAll(async () => {
		const started = await startPiSessionStack({ waitForApply: true })
		fakeOpenAI = started.fakeOpenAI
		fakeGitHub = started.fakeGitHub
		baseUrl = started.worker.baseUrl
		stage = started.worker.stage
		stopWorker = started.worker.stop
		haltWorker = started.worker.halt
		workerLogs = started.worker.logs
		workerStage = started.worker.stage
		agentId = started.agentId
		environmentId = started.environmentId
	}, 660_000)

	afterAll(async () => {
		await stopWorker?.()
		await fakeOpenAI?.close()
		await fakeGitHub?.close()
	}, 30_000)

	it("keeps Dashboard session reads and file streams independent after cancellation", async () => {
		const loggedAt = workerLogs.length
		const app = stripAnsi(workerLogs.join("")).match(/\[App\] ready at (http:\/\/[^\s]+)/u)?.[1]
		if (app === undefined) {
			throw new Error("The Dashboard Worker did not become ready")
		}
		const port = new URL(app).port
		const host = `app-${port}.localhost:${port}`
		const dashboard = (path: string, method: string, cookie = "", body = "") =>
			new Promise<IncomingMessage>((resolve, reject) => {
				const sent = request(
					{
						hostname: "localhost",
						port,
						path,
						method,
						headers: {
							host,
							origin: "http://" + host,
							cookie,
							"content-type": "application/x-www-form-urlencoded",
						},
					},
					(response) => {
						clearTimeout(unanswered)
						resolve(response)
					},
				).once("error", reject)
				const unanswered = setTimeout(() => {
					sent.destroy(new Error(`The Dashboard did not answer ${method} ${path} in 20 s.`))
				}, 20_000)
				sent.end(body)
			})
		const opened = await dashboard(
			"/auth/sign-in",
			"POST",
			"",
			new URLSearchParams({ key: TEST_API_KEY }).toString(),
		)
		expect(opened.statusCode).toBe(204)
		opened.resume()
		const cookie = opened.headers["set-cookie"]?.[0]?.split(";")[0]
		if (!cookie) {
			throw new Error("Missing Dashboard session")
		}
		const get = (path: string) => dashboard(path, "GET", cookie)
		const session = await createSession()
		const path = "/v1/sessions/" + session.id
		try {
			for (let n = 0; n < 2; n++) {
				const current = await get("/auth/sessions")
				expect(current.statusCode).toBe(200)
				expect(await json(current)).toHaveProperty("sessions", expect.any(Array))
				const list = await get("/v1/sessions?limit=1")
				expect(list.statusCode).toBe(200)
				expect(await json(list)).toHaveProperty("data", expect.any(Array))
				const detail = await get(path)
				expect(await json(detail)).toMatchObject({ id: session.id })
				const live = await get(path + "/events/stream")
				expect(live.statusCode).toBe(200)
				live.destroy()
			}
			const content = Uint8Array.from({ length: 128_000 }, (_, index) => index % 256)
			const upload = await uploadFile("filename=download.bin", content)
			expect(upload.status).toBe(201)
			const { id } = (await upload.json()) as { id: string }
			const filePath = "/v1/files/" + id + "/content"
			const first = await get(filePath)
			expect(first.statusCode).toBe(200)
			first.destroy()
			const second = await get(filePath)
			expect(new Uint8Array(await buffer(second))).toEqual(content)
			expect((await apiJson("/v1/files/" + id, { method: "DELETE" })).status).toBe(200)
		} finally {
			const archived = await dashboard(path + "/archive", "POST", cookie)
			archived.resume()
			expect([200, 202]).toContain(archived.statusCode)
			const closed = await dashboard("/auth/sign-out", "POST", cookie)
			closed.resume()
			expect(closed.statusCode).toBe(204)
		}
		expect(
			stripAnsi(workerLogs.slice(loggedAt).join("")).includes(
				"An RPC result was not disposed properly",
			),
		).toBe(false)
	}, 60_000)

	it("fits a six MiB uploaded image to one turn and preserves its original bytes", async () => {
		const png = largePng()
		const uploaded = await uploadFile("filename=large.png", new Uint8Array(png))
		expect(uploaded.status, await uploaded.clone().text()).toBe(201)
		const file = (await uploaded.json()) as { id: string }
		const prompt = "Read the downscaled image."
		const session = await createSession()
		fakeOpenAI.setHandler(() => ({ kind: "reply", text: "Read it." }))
		const sent = await apiFetch(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.message",
						content: [
							{ type: "text", text: prompt },
							{ type: "image", source: { type: "file", file_id: file.id } },
						],
					},
				],
			},
		})
		expect(sent.status, await sent.text()).toBe(200)
		const request = await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === prompt)
		const encoded = JSON.stringify(request.body).match(/data:image\/jpeg;base64,([^"]+)/u)?.[1]
		expect(encoded).toBeDefined()
		expect(encoded?.length).toBeLessThan(1_500_000)
		const original = await apiFetch(`/v1/files/${file.id}/content`)
		expect(
			createHash("sha256")
				.update(new Uint8Array(await original.arrayBuffer()))
				.digest("hex"),
		).toBe(createHash("sha256").update(png).digest("hex"))
	}, 60_000)

	it("reads model image support on the harness Worker and sends exact image bytes", async () => {
		const png =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="
		const prompt = "Read the Workerd image boundary probe."
		const session = await createSession()
		fakeOpenAI.setHandler(() => ({ kind: "reply", text: "The image reached the model." }))
		const sent = await apiFetch(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.message",
						content: [
							{ type: "text", text: prompt },
							{ type: "image", source: { type: "base64", media_type: "image/png", data: png } },
						],
					},
				],
			},
		})
		expect(sent.status, await sent.text()).toBe(200)
		const request = await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === prompt)
		expect(JSON.stringify(request.body)).toContain(`data:image/png;base64,${png}`)
		await expect
			.poll(
				async () => {
					const events = await listAllEvents(session.id)
					return events
						.filter(({ type }) => type === "agent.message")
						.flatMap(({ content }) => content ?? [])
						.map(({ text }) => text)
				},
				{ timeout: 20_000 },
			)
			.toEqual(["The image reached the model."])
	}, 60_000)

	it(
		"takes a YAML project through installed npm clients and MCP without losing history or competing edits",
		{
			timeout: 120_000,
			tags: ["acceptance"],
		},
		async ({ task }) => {
			const deadline = Date.now() + 15_000
			let mcpUrl: string | undefined
			while (mcpUrl === undefined && Date.now() < deadline) {
				mcpUrl = stripAnsi(workerLogs.join("")).match(
					/\[McpWorker\] ready at (http:\/\/[^\s]+)/,
				)?.[1]
				if (mcpUrl === undefined) {
					await sleep(100)
				}
			}
			if (mcpUrl === undefined) {
				throw new Error("The MCP Worker did not become ready")
			}
			fakeOpenAI.setHandler((req) =>
				req.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "write",
							arguments: {
								path: "/mnt/session/outputs/report.csv",
								content: "region,total\nEMEA,4217\n",
							},
						}
					: { kind: "reply", text: "The report is ready." },
			)
			try {
				await authoredProjectJourney({
					baseUrl,
					mcpUrl: `${mcpUrl}/mcp`,
					apiKey: TEST_API_KEY,
				})
			} finally {
				fakeOpenAI.setHandler((req) => ({
					kind: "reply",
					text: `Echo: ${req.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
			}
		},
	)

	it.each(["rate limit", "provider unavailable", "truncated stream"] as const)(
		"preserves a queued follow-up after a %s and recovers without duplicate replies",
		async (failure) => {
			const session = await createSession()
			const first = `Fail this request: ${failure}`
			const followUp = `Recover this session: ${failure}`
			let release!: () => void
			const ready = new Promise<void>((resolve) => {
				release = resolve
			})
			fakeOpenAI.setHandler(async (request) => {
				if (request.lastUserText !== first) {
					return { kind: "reply", text: `Recovered: ${request.lastUserText}` }
				}
				await ready
				return failure === "truncated stream"
					? {
							kind: "reply",
							text: "Half an answer.",
							holdAfter: { splitAt: 4, release: Promise.reject(new Error("The stream was cut.")) },
						}
					: {
							kind: "http_error",
							status: failure === "rate limit" ? 429 : 503,
							message: failure,
							retryAfter: AN_HOUR,
						}
			})
			try {
				expect(
					(
						await apiJson(`/v1/sessions/${session.id}/events`, {
							method: "POST",
							body: { events: [userMessage(first)] },
						})
					).status,
				).toBe(200)
				await fakeOpenAI.waitForRequest((request) => request.lastUserText === first)
				expect(
					(
						await apiJson(`/v1/sessions/${session.id}/events`, {
							method: "POST",
							body: { events: [userMessage(followUp)] },
						})
					).status,
				).toBe(200)
				release()
				await waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === 2,
					60_000,
				)
				const events = await listAllEvents(session.id)
				expect(
					events
						.filter((event) => event.type === "user.message")
						.map((event) => event.content?.[0]?.text),
				).toEqual([first, followUp])
				expect(events.filter((event) => event.type === "session.error")).toHaveLength(1)
				expect(
					events
						.filter((event) => event.type === "agent.message")
						.map((event) => event.content?.[0]?.text),
				).toEqual([`Recovered: ${followUp}`])
				const starts = events.filter(({ type }) => type === "span.model_request_start")
				const ends = events.filter(({ type }) => type === "span.model_request_end")
				expect(starts).toHaveLength(2)
				expect(ends.map(({ start_event_id }) => start_event_id)).toEqual(starts.map(({ id }) => id))
				expect(new Set(events.map((event) => event.id)).size).toBe(events.length)
			} finally {
				release()
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
		90_000,
	)

	it("prices a session's requests from a refreshed price table in the bucket", async () => {
		// A model with price tiers keeps its catalog price, and TEST_MODEL has tiers.
		const model = "gpt-5.4-mini"
		const bucket = artifactBucketName(workerStage)
		const table = {
			source: "workerd-test",
			refreshed_at: "2026-12-19T00:00:00.000Z",
			prices: {
				openai: { [model]: { input: 5, output: 11, cache_read: 1, cache_write: 2 } },
			},
		}
		const stored = await localR2(
			baseUrl,
			"PUT",
			bucket,
			"prices/refreshed.json",
			JSON.stringify(table),
		)
		expect(stored.status).toBe(200)
		fakeOpenAI.setHandler((request) => ({ kind: "reply", text: `Echo: ${request.lastUserText}` }))
		try {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Priced from the refreshed table",
				model,
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const prompt = "Answer at the refreshed price."
			expect(await replyAfterTurn(session.id, prompt, 1)).toBe(`Echo: ${prompt}`)
			const requests = await apiJson<{
				readonly data: ReadonlyArray<{
					readonly pricing: {
						readonly type: string
						readonly source?: string
						readonly per_million_tokens?: { readonly input: number; readonly output: number }
					}
				}>
			}>(`/v1/sessions/${session.id}/usage/requests`)
			expect(requests.status).toBe(200)
			expect(requests.body.data[0]?.pricing).toMatchObject({
				type: "catalog",
				source: "workerd-test@2026-12-19T00:00:00.000Z",
				per_million_tokens: { input: 5, output: 11, cache_read: 1, cache_write: 2 },
			})
		} finally {
			await localR2(baseUrl, "DELETE", bucket, "prices/refreshed.json")
		}
	}, 120_000)

	it("reads a turn back as one trace with its model request's tokens (KIR-885)", async () => {
		fakeOpenAI.setHandler((request) => ({
			kind: "reply",
			text: `Echo: ${request.lastUserText}`,
			inputTokens: 17,
			outputTokens: 9,
		}))
		const session = await createSession()
		await replyAfterTurn(session.id, "Trace this turn.", 1)
		const spans = async () => {
			const trace = await apiJson<{
				readonly resourceSpans: ReadonlyArray<{
					readonly scopeSpans: ReadonlyArray<{
						readonly spans: ReadonlyArray<{
							readonly name: string
							readonly spanId: string
							readonly parentSpanId?: string
							readonly attributes: ReadonlyArray<unknown>
							readonly status: { readonly code: number }
						}>
					}>
				}>
			}>(`/v1/sessions/${session.id}/turns/1/trace`)
			expect(trace.status).toBe(200)
			return trace.body.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
		}
		// the request's receipt settles as the turn ends, so its span is read until it has
		await expect
			.poll(async () => (await spans()).map((span) => [span.name, span.status.code]), {
				timeout: 20_000,
			})
			.toEqual([
				["turn 1", 1],
				[`chat ${TEST_MODEL}`, 1],
			])
		const [turn, model] = await spans()
		expect(model?.parentSpanId).toBe(turn?.spanId)
		expect(model?.attributes).toContainEqual({
			key: "gen_ai.usage.input_tokens",
			value: { intValue: "17" },
		})
		expect(model?.attributes).toContainEqual({
			key: "gen_ai.usage.output_tokens",
			value: { intValue: "9" },
		})
	}, 120_000)

	it("retries a 503 that came before any output and answers once", async () => {
		const session = await createSession()
		const prompt = "Answer after one unavailable response."
		fakeOpenAI.setHandler((request) =>
			request.lastUserText === prompt &&
			fakeOpenAI.requests.filter(({ lastUserText }) => lastUserText === prompt).length === 1
				? { kind: "http_error", status: 503, message: "Service unavailable" }
				: {
						kind: "reply",
						text: `Echo: ${request.lastUserText}`,
						inputTokens: 17,
						outputTokens: 9,
					},
		)
		try {
			expect(await replyAfterTurn(session.id, prompt, 1)).toBe(`Echo: ${prompt}`)
			expect(
				fakeOpenAI.requests.filter(({ lastUserText }) => lastUserText === prompt),
			).toHaveLength(2)
			const events = await listAllEvents(session.id)
			expect(events.filter(({ type }) => type === "session.error")).toEqual([])
			expect(events.filter(({ type }) => type === "agent.message")).toHaveLength(1)
			expect(
				events.filter(({ type }) => type === "span.model_request_end").map((e) => e.model_usage),
			).toEqual([{ input_tokens: 17, output_tokens: 9 }])
			expect(events.findLast(({ type }) => type === "session.status_idle")?.stop_reason).toEqual({
				type: "end_turn",
			})
		} finally {
			fakeOpenAI.setHandler((req) => ({
				kind: "reply",
				text: `Echo: ${req.lastUserText}`,
				inputTokens: 17,
				outputTokens: 9,
			}))
			await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
		}
	}, 90_000)

	const answer = (sessionId: string, callId: string, text: string) =>
		apiJson(`/v1/sessions/${sessionId}/events`, {
			method: "POST",
			body: {
				events: [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: callId,
						content: [{ type: "text", text }],
					},
				],
			},
		})

	it(
		"publishes each completed workspace tool once across two custom-tool waits",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const prompt = "Write two notes and confirm each note's review."
			const name = "review_note"
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Note reviewer",
				model: TEST_MODEL,
				tools: [
					{
						type: "custom",
						name,
						description: "Ask the reviewer to confirm a note.",
						input_schema: {
							type: "object",
							properties: { index: { type: "integer" } },
							required: ["index"],
						},
					},
				],
			})
			fakeOpenAI.setHandler((request) => {
				if (request.lastUserText !== prompt) {
					return { kind: "reply", text: "Other turn." }
				}
				const step = request.toolOutputs.length
				if (step === 0 || step === 2) {
					const index = step / 2 + 1
					return {
						kind: "tool_call",
						name: "write",
						arguments: {
							path: `/workspace/note-${index}.txt`,
							content: `Verified note ${index}.`,
						},
					}
				}
				if (step === 1 || step === 3) {
					return { kind: "tool_call", name, arguments: { index: (step + 1) / 2 } }
				}
				return { kind: "reply", text: "Both reviews completed." }
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				initial_events: [userMessage(prompt)],
			})
			try {
				for (const count of [1, 2]) {
					let waiting: string | undefined
					await expect
						.poll(
							async () => {
								const events = await listAllEvents(session.id)
								const calls = events.filter((event) => event.type === "agent.custom_tool_use")
								waiting = calls.at(-1)?.tool_use_id
								return [
									calls.length,
									events.findLast((event) => event.type === "session.status_idle")?.stop_reason
										?.type,
								]
							},
							{ timeout: 30_000 },
						)
						.toEqual([count, "requires_action"])
					if (waiting === undefined) {
						throw new Error("Missing the parked tool call.")
					}
					expect((await answer(session.id, waiting, `Review confirmed ${count}.`)).status).toBe(200)
				}
				await expect
					.poll(
						async () =>
							(await listAllEvents(session.id)).findLast(
								(event) => event.type === "session.status_idle",
							)?.stop_reason?.type,
						{ timeout: 30_000 },
					)
					.toBe("end_turn")
				const events = await listAllEvents(session.id)
				const uses = events.filter((event) => event.type === "agent.tool_use")
				const results = events.filter((event) => event.type === "agent.tool_result")
				expect(uses.map((event) => event.name)).toEqual(["write", "write"])
				expect(new Set(uses.map((event) => event.tool_use_id)).size).toBe(2)
				expect(results.map((event) => event.tool_use_id)).toEqual(
					uses.map((event) => event.tool_use_id),
				)
				expect(
					fakeOpenAI.requests.filter((request) => request.lastUserText === prompt),
				).toHaveLength(5)
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
	)

	const messageAgent = (input: string, key?: string) =>
		apiJson<{
			readonly session_id: string
			readonly status: string
			readonly text: string | null
		}>(`/v1/agents/${agentId}/message`, {
			method: "POST",
			body: { input, ...(key === undefined ? {} : { key }), timeout_ms: 60_000 },
		})

	it(
		"answers a message to an agent in one call and continues the session its key holds",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const first = await messageAgent("Where is my parcel?", "parcel-thread")
			expect(first).toMatchObject({
				status: 200,
				body: { status: "completed", text: "Echo: Where is my parcel?" },
			})
			const second = await messageAgent("It was due Monday.", "parcel-thread")
			expect(second.body).toMatchObject({
				session_id: first.body.session_id,
				status: "completed",
				text: "Echo: It was due Monday.",
			})
			expect((await waitForSession(first.body.session_id, (state) => state.turn === 2)).turn).toBe(
				2,
			)
			const unkeyed = await messageAgent("A new question.")
			expect(unkeyed.body.session_id).not.toBe(first.body.session_id)
			await Promise.all(
				[first.body.session_id, unkeyed.body.session_id].map((id) =>
					apiJson(`/v1/sessions/${id}/archive`, { method: "POST" }),
				),
			)
		},
	)

	it(
		"marks the run that ended on a handoff tool answered by the person as handed off, and lists it apart",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const prompt = "Refund order 42."
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Refund desk",
				model: TEST_MODEL,
				tools: [
					{
						type: "custom",
						name: "escalate",
						description: "Hand the request to a person.",
						input_schema: { type: "object", properties: { reason: { type: "string" } } },
					},
				],
				handoff_tools: ["escalate"],
			})
			fakeOpenAI.setHandler((request) =>
				request.lastUserText === prompt && request.toolOutputs.length === 0
					? { kind: "tool_call", name: "escalate", arguments: { reason: "refund" } }
					: { kind: "reply", text: `Echo: ${request.lastUserText}` },
			)
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				initial_events: [userMessage(prompt)],
			})
			try {
				let waiting: string | undefined
				await expect
					.poll(
						async () => {
							waiting = (await listAllEvents(session.id)).findLast(
								(event) => event.type === "agent.custom_tool_use",
							)?.tool_use_id
							return waiting
						},
						{ timeout: 30_000 },
					)
					.toBeDefined()
				if (waiting === undefined) {
					throw new Error("Missing the parked handoff call.")
				}
				expect((await answer(session.id, waiting, "A person has the refund.")).status).toBe(200)
				await waitForSession(session.id, (state) => state.status === "idle" && state.turn === 1)
				expect(await replyAfterTurn(session.id, "Thanks.", 2)).toBe("Echo: Thanks.")
				const runs = async (query: string) =>
					(
						await apiJson<{
							readonly data: ReadonlyArray<{ readonly turn: number; readonly handed_off: boolean }>
						}>(`/v1/sessions/${session.id}/runs${query}`)
					).body.data.map(({ turn, handed_off }) => ({ turn, handed_off }))
				expect(await runs("")).toEqual([
					{ turn: 1, handed_off: true },
					{ turn: 2, handed_off: false },
				])
				expect(await runs("?handed_off=true")).toEqual([{ turn: 1, handed_off: true }])
				expect(await runs("?handed_off=false")).toEqual([{ turn: 2, handed_off: false }])
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
	)

	it(
		"runs an eval set against two agent versions on real sessions, grades each reply, and compares the runs",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Adder",
				model: TEST_MODEL,
				replies_only: true,
			})
			fakeOpenAI.setHandler((request) => {
				const n = Number(/What is (\d+) plus \1\?/u.exec(request.lastUserText)?.[1] ?? "0")
				return {
					kind: "reply",
					text: `${carefulAdder(request.body) || n % 2 === 0 ? n + n : n + n + 1}`,
					inputTokens: 20,
					outputTokens: 3,
				}
			})
			try {
				const set = await createResource<{ readonly id: string }>("/v1/eval_sets", {
					name: "Doubling",
					cases: [1, 2, 3, 4].map((n) => ({
						id: `sum-${n}`,
						input: `What is ${n} plus ${n}?`,
						expected: `${n + n}`,
					})),
					graders: [{ type: "exact_match" }],
				})
				const evalRun = async () => {
					const run = await createResource<{ readonly id: string }>("/v1/eval_runs", {
						eval_set_id: set.id,
						agent_id: agent.id,
						environment_id: environmentId,
					})
					const listed = await pollResourceReady<{
						readonly data: ReadonlyArray<{ readonly id: string; readonly status: string }>
					}>(
						`/v1/eval_sets/${set.id}/runs?limit=1`,
						(page) => page.data[0]?.id === run.id && page.data[0].status === "completed",
						60_000,
					)
					expect(listed.data[0]).toMatchObject({ summary: { cases: 4 } })
					return pollResourceReady<EvalRunState>(
						`/v1/eval_runs/${run.id}`,
						(state) => state.status === "completed",
						60_000,
					)
				}
				const settled = await evalRun()
				expect(settled.summary).toMatchObject({ cases: 4, passed: 2, failed: 2, input_tokens: 80 })
				expect(
					settled.results.map(({ case_id, passed, text }) => ({ case_id, passed, text })),
				).toEqual([
					{ case_id: "sum-1", passed: false, text: "3" },
					{ case_id: "sum-2", passed: true, text: "4" },
					{ case_id: "sum-3", passed: false, text: "7" },
					{ case_id: "sum-4", passed: true, text: "8" },
				])
				// Each case's session is priced from the requests it really made, unlike the in-memory harness.
				const priced = await pollResourceReady<EvalRunState>(
					`/v1/eval_runs/${settled.id}`,
					(state) => state.results.every(({ cost_micro_usd }) => (cost_micro_usd ?? 0) > 0),
					30_000,
				)
				expect(priced.summary.cost_micro_usd).toBe(
					priced.results.reduce((sum, { cost_micro_usd }) => sum + (cost_micro_usd ?? 0), 0),
				)
				type Totals = { readonly requests: number; readonly cost_micro_usd: number }
				type Usage = {
					readonly totals: Totals
					readonly groups: ReadonlyArray<Totals & { readonly key: string | null }>
				}
				// Each session hands its usage to the workspace from its outbox, a few seconds later.
				const usageAfter = (requests: number) =>
					pollResourceReady<Usage>(
						`/v1/usage?agent_id=${agent.id}&group_by=session`,
						({ totals }) => totals.requests >= requests,
						30_000,
					)
				const used = await usageAfter(4)
				expect(used.totals).toMatchObject({
					requests: 4,
					unpriced_requests: 0,
					input_tokens: 80,
					output_tokens: 12,
					cost_micro_usd: priced.summary.cost_micro_usd,
				})
				expect(new Map(used.groups.map((group) => [group.key, group.cost_micro_usd]))).toEqual(
					new Map(priced.results.map((result) => [result.session_id, result.cost_micro_usd])),
				)
				const caseSession = await apiJson<{ readonly metadata: Record<string, string> }>(
					`/v1/sessions/${settled.results[0]?.session_id}`,
				)
				expect(caseSession.body.metadata).toEqual({
					eval_run_id: settled.id,
					eval_case_id: "sum-1",
				})
				const revised = await apiJson<{ readonly version: number }>(`/v1/agents/${agent.id}`, {
					method: "POST",
					body: { version: 1, system: "Add carefully." },
				})
				expect(revised.body.version).toBe(2)
				const better = await evalRun()
				expect(better.summary).toMatchObject({ cases: 4, passed: 4, failed: 0 })
				const pricedBetter = await pollResourceReady<EvalRunState>(
					`/v1/eval_runs/${better.id}`,
					(state) => state.results.every(({ cost_micro_usd }) => (cost_micro_usd ?? 0) > 0),
					30_000,
				)
				expect((await usageAfter(8)).totals).toMatchObject({
					requests: 8,
					cost_micro_usd: priced.summary.cost_micro_usd + pricedBetter.summary.cost_micro_usd,
				})
				const compared = await apiJson<{
					readonly better: string
					readonly cases: ReadonlyArray<{
						readonly case_id: string
						readonly base_passed: boolean | null
						readonly other_passed: boolean | null
					}>
				}>(`/v1/eval_runs/${settled.id}/compare?with=${better.id}`)
				expect(compared.body.better).toBe("other")
				expect(compared.body.cases.find(({ case_id }) => case_id === "sum-3")).toEqual({
					case_id: "sum-3",
					base_passed: false,
					other_passed: true,
				})
				await Promise.all(
					[...settled.results, ...better.results].map(({ session_id }) =>
						apiJson(`/v1/sessions/${session_id}/archive`, { method: "POST" }),
					),
				)
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
			}
		},
	)

	it(
		"tries an instruction change on an eval run without saving a version, and suggests cases from an agent's own runs",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Trial adder",
				model: TEST_MODEL,
			})
			fakeOpenAI.setHandler((request) => {
				if (request.lastUserText.startsWith("Refund")) {
					return { kind: "http_error", status: 429, message: "rate limit", retryAfter: AN_HOUR }
				}
				const n = Number(/What is (\d+) plus \1\?/u.exec(request.lastUserText)?.[1] ?? "0")
				return {
					kind: "reply",
					text: `${carefulAdder(request.body) || n % 2 === 0 ? n + n : n + n + 1}`,
				}
			})
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			const say = async (turn: number, text: string) => {
				await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [userMessage(text)] },
				})
				await waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === turn,
					60_000,
				)
			}
			try {
				await say(1, "What is 2 plus 2?")
				await say(2, "What is 4 plus 4?")
				await say(3, "Refund order 12")
				type Suggestions = {
					readonly set: {
						readonly cases: ReadonlyArray<{ readonly input: string; readonly expected?: string }>
					} | null
					readonly sources: ReadonlyArray<{ readonly type: string; readonly turn: number }>
				}
				// The session hands each settled run to the workspace from its outbox, a few seconds later.
				await expect
					.poll(
						async () =>
							(await apiJson<Suggestions>(`/v1/agents/${agent.id}/eval_suggestions`)).body.set
								?.cases.length ?? 0,
						{ timeout: 30_000 },
					)
					.toBe(2)
				const suggested = await apiJson<Suggestions>(`/v1/agents/${agent.id}/eval_suggestions`)
				expect(suggested.body.set?.cases).toEqual([
					{ id: "failed-1", input: "Refund order 12" },
					{ id: "common-2", input: "What is 4 plus 4?", expected: "8" },
				])
				expect(suggested.body.sources.map(({ type, turn }) => [type, turn])).toEqual([
					["failed", 3],
					["common", 2],
				])

				const set = await createResource<{ readonly id: string }>("/v1/eval_sets", {
					name: "Odd sums",
					cases: [1, 3].map((n) => ({
						id: `sum-${n}`,
						input: `What is ${n} plus ${n}?`,
						expected: `${n + n}`,
					})),
					graders: [{ type: "exact_match" }],
				})
				const evalRun = async (system?: string) => {
					const run = await createResource<{ readonly id: string }>("/v1/eval_runs", {
						eval_set_id: set.id,
						agent_id: agent.id,
						environment_id: environmentId,
						...(system === undefined ? {} : { system }),
					})
					return pollResourceReady<EvalRunState & { readonly system: string | null }>(
						`/v1/eval_runs/${run.id}`,
						(state) => state.status === "completed",
						60_000,
					)
				}
				const plain = await evalRun()
				expect(plain).toMatchObject({ system: null, summary: { passed: 0 } })
				const trial = await evalRun("Add carefully.")
				expect(trial).toMatchObject({
					agent_version: 1,
					system: "Add carefully.",
					summary: { passed: 2 },
				})
				const kept = await apiJson<{ readonly version: number; readonly system: string | null }>(
					`/v1/agents/${agent.id}`,
				)
				expect(kept.body).toMatchObject({ version: 1, system: null })
				await Promise.all(
					[...plain.results, ...trial.results].map(({ session_id }) =>
						apiJson(`/v1/sessions/${session_id}/archive`, { method: "POST" }),
					),
				)
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
	)

	it(
		"keeps each eval set version in the workspace and grades JSON replies against a schema inside the Worker",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Labeler",
				model: TEST_MODEL,
				replies_only: true,
			})
			fakeOpenAI.setHandler((request) => ({
				kind: "reply",
				text: request.lastUserText.includes("cat") ? '{"kind":"cat"}' : "not json",
			}))
			try {
				const set = await createResource<{ readonly id: string }>("/v1/eval_sets", {
					name: "Labels",
					cases: [{ id: "cat", input: "Label the cat." }],
					graders: [
						{
							type: "json_schema",
							schema: {
								type: "object",
								properties: { kind: { type: "string" } },
								required: ["kind"],
							},
						},
					],
				})
				const grown = await apiJson<{ readonly version: number }>(`/v1/eval_sets/${set.id}`, {
					method: "POST",
					body: {
						cases: [
							{ id: "cat", input: "Label the cat." },
							{ id: "dog", input: "Label the dog." },
						],
					},
				})
				expect(grown.body.version).toBe(2)
				const first = await apiJson<{ readonly cases: ReadonlyArray<unknown> }>(
					`/v1/eval_sets/${set.id}?version=1`,
				)
				expect(first.body.cases).toHaveLength(1)
				const run = await createResource<{ readonly id: string }>("/v1/eval_runs", {
					eval_set_id: set.id,
					agent_id: agent.id,
					environment_id: environmentId,
				})
				const settled = await pollResourceReady<EvalRunState>(
					`/v1/eval_runs/${run.id}`,
					(state) => state.status === "completed",
					60_000,
				)
				expect(settled.results.map(({ case_id, passed }) => [case_id, passed])).toEqual([
					["cat", true],
					["dog", false],
				])
				expect(settled.results[1]?.grades).toEqual([
					{ type: "json_schema", passed: false, reason: "The reply is not valid JSON." },
				])
				const unusable = await apiJson("/v1/eval_sets", {
					method: "POST",
					body: {
						name: "Broken",
						cases: [{ id: "a", input: "x" }],
						graders: [{ type: "json_schema", schema: { $ref: "#/missing" } }],
					},
				})
				expect(unusable.status).toBe(400)
				await Promise.all(
					settled.results.map(({ session_id }) =>
						apiJson(`/v1/sessions/${session_id}/archive`, { method: "POST" }),
					),
				)
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
			}
		},
	)

	it(
		"grades eval replies with a script in the workflow code sandbox",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Brief replier",
				model: TEST_MODEL,
				replies_only: true,
			})
			fakeOpenAI.setHandler((request) => ({
				kind: "reply",
				text: request.lastUserText.includes("short") ? "Yes." : "Yes, and here is a long story.",
			}))
			try {
				const set = await createResource<{ readonly id: string }>("/v1/eval_sets", {
					name: "Brevity",
					cases: [
						{ id: "short", input: "Answer short." },
						{ id: "long", input: "Answer any way." },
					],
					graders: [
						{
							type: "code",
							script: 'return trigger.reply.length <= 10 || { passed: false, reason: "Too long." }',
						},
					],
				})
				const run = await createResource<{ readonly id: string }>("/v1/eval_runs", {
					eval_set_id: set.id,
					agent_id: agent.id,
					environment_id: environmentId,
				})
				const settled = await pollResourceReady<EvalRunState>(
					`/v1/eval_runs/${run.id}`,
					(state) => state.status === "completed",
					60_000,
				)
				expect(
					settled.results.map(({ case_id, passed, grades }) => ({ case_id, passed, grades })),
				).toEqual([
					{
						case_id: "short",
						passed: true,
						grades: [expect.objectContaining({ type: "code", passed: true })],
					},
					{
						case_id: "long",
						passed: false,
						grades: [{ type: "code", passed: false, reason: "Too long." }],
					},
				])
				await Promise.all(
					settled.results.map(({ session_id }) =>
						apiJson(`/v1/sessions/${session_id}/archive`, { method: "POST" }),
					),
				)
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
			}
		},
	)

	it(
		"opens a failure issue for an agent version on its third failed run and reopens it after it is resolved",
		{ timeout: 120_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Flaky desk",
				model: TEST_MODEL,
			})
			fakeOpenAI.setHandler((request) =>
				request.lastUserText.startsWith("Fail")
					? { kind: "http_error", status: 429, message: "rate limit", retryAfter: AN_HOUR }
					: { kind: "reply", text: `Echo: ${request.lastUserText}` },
			)
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
			})
			type Issue = {
				readonly id: string
				readonly agent_version: number
				readonly status: string
				readonly occurrences: number
				readonly example_runs: ReadonlyArray<{ readonly session_id: string }>
			}
			const issues = async () =>
				(await apiJson<{ readonly data: ReadonlyArray<Issue> }>(`/v1/issues?agent_id=${agent.id}`))
					.body.data
			const fail = async (turn: number) => {
				await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [userMessage(`Fail attempt ${turn}`)] },
				})
				await waitForSession(
					session.id,
					(state) => state.status === "idle" && state.turn === turn,
					60_000,
				)
			}
			try {
				await fail(1)
				await fail(2)
				await fail(3)
				// The session hands each settled run to the workspace from its outbox, a few seconds later.
				await expect
					.poll(
						async () => (await issues()).map(({ status, occurrences }) => [status, occurrences]),
						{
							timeout: 30_000,
						},
					)
					.toEqual([["open", 3]])
				const grouped = await apiJson<ListRunIndexResponse>(
					`/v1/runs?agent_id=${agent.id}&group_by=agent`,
				)
				expect(grouped.body.groups).toMatchObject([{ key: agent.id, runs: 3, failed: 3 }])
				const group = grouped.body.groups?.[0]
				expect(group?.p50_duration_ms).toBeTypeOf("number")
				expect(group?.p90_duration_ms).toBeTypeOf("number")
				const [opened] = await issues()
				expect(opened).toMatchObject({ agent_version: 1 })
				const single = await apiJson<Issue>(`/v1/issues/${opened?.id}`)
				expect(single.body.occurrences).toBe(opened?.occurrences)
				expect(single.body.example_runs).toEqual(opened?.example_runs)
				expect(opened?.example_runs.every(({ session_id }) => session_id === session.id)).toBe(true)
				const resolved = await apiJson<Issue>(`/v1/issues/${opened?.id}`, {
					method: "POST",
					body: { status: "resolved", resolution_note: "Raised the rate limit." },
				})
				expect(resolved.body.status).toBe("resolved")
				const unchanged = await apiJson<Issue>(`/v1/issues/${opened?.id}`, {
					method: "POST",
					body: { status: "resolved" },
				})
				expect(unchanged.body).toMatchObject({ resolution_note: "Raised the rate limit." })
				const cleared = await apiJson<Issue>(`/v1/issues/${opened?.id}`, {
					method: "POST",
					body: { status: "resolved", resolution_note: null },
				})
				expect(cleared.body).toMatchObject({ resolution_note: null })
				await fail(4)
				await expect
					.poll(
						async () => (await issues()).map(({ status, occurrences }) => [status, occurrences]),
						{
							timeout: 30_000,
						},
					)
					.toEqual([["open", 4]])
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
					inputTokens: 17,
					outputTokens: 9,
				}))
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
	)

	it(
		"records each provider request across a paused tool loop with its original pricing",
		{ timeout: 60_000, tags: ["acceptance"] },
		async () => {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Source reviewer",
				model: TEST_MODEL,
				tools: [
					{
						type: "custom",
						name: "source_status",
						description: "Read source status",
						input_schema: { type: "object", properties: {} },
					},
				],
			})
			const prompt = "Review the source status."
			const otherPrompt = "Check an unrelated Session while the source review is paused."
			fakeOpenAI.setHandler((request) => {
				if (request.lastUserText !== prompt) {
					return { kind: "reply", text: `Echo: ${request.lastUserText}` }
				}
				return request.toolOutputs.length === 0
					? { kind: "tool_call", name: "source_status", arguments: {} }
					: { kind: "reply", text: "The source is clean.", inputTokens: 21, outputTokens: 7 }
			})
			const before = fakeOpenAI.requests.length
			const session = await createResource<SessionResource>("/v1/sessions", {
				agent: agent.id,
				environment_id: environmentId,
				initial_events: [userMessage(prompt)],
			})
			try {
				await expect
					.poll(
						async () =>
							(await listAllEvents(session.id)).findLast(
								(event) => event.type === "session.status_idle",
							)?.stop_reason?.type,
						{ timeout: 20_000 },
					)
					.toBe("requires_action")
				const path = `/v1/sessions/${session.id}/usage`
				const first = await apiJson<{
					readonly requests_started: number
					readonly requests_settled: number
					readonly known_cost_micro_usd: number
				}>(path)
				expect(first.status).toBe(200)
				expect(first.body).toMatchObject({
					requests_started: 1,
					requests_settled: 1,
					known_cost_micro_usd: testModelCost(12, 6),
				})
				const unrelated = await createSession()
				try {
					expect(await replyAfterTurn(unrelated.id, otherPrompt, 1)).toBe(`Echo: ${otherPrompt}`)
				} finally {
					await apiJson(`/v1/sessions/${unrelated.id}/archive`, { method: "POST" })
				}
				const waiting = (await listAllEvents(session.id)).find(
					(event) => event.type === "agent.custom_tool_use",
				)
				if (waiting?.tool_use_id === undefined) {
					throw new Error("No pending source tool")
				}
				expect((await answer(session.id, waiting.tool_use_id, "Clean")).status).toBe(200)
				await expect
					.poll(
						async () =>
							(await listAllEvents(session.id)).findLast(
								(event) => event.type === "session.status_idle",
							)?.stop_reason?.type,
						{ timeout: 20_000 },
					)
					.toBe("end_turn")
				const total = await apiJson(path)
				expect(total.body).toMatchObject({
					requests_started: 2,
					requests_settled: 2,
					unpriced_requests: 0,
					unreported_usage_requests: 0,
					known_cost_micro_usd: testModelCost(12, 6) + testModelCost(21, 7),
					recorded_usage: { input_tokens: 33, output_tokens: 13 },
				})
				const requests = await apiJson<{
					readonly data: ReadonlyArray<{
						readonly id: string
						readonly turn: number
						readonly status: string
						readonly pricing: unknown
						readonly cost: unknown
					}>
					readonly next_page: string | null
				}>(path + "/requests?limit=1")
				const piPackage = "@earendil-works/pi-ai"
				const { workspaces } = Schema.decodeSync(
					Schema.fromJsonString(
						Schema.Struct({
							workspaces: Schema.Struct({ catalog: Schema.Struct({ [piPackage]: Schema.String }) }),
						}),
					),
				)(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))
				const pricing = {
					source: `${piPackage}@${workspaces.catalog[piPackage]}`,
					per_million_tokens: TEST_MODEL_PRICE,
				}
				expect(requests.body.data).toHaveLength(1)
				expect(requests.body.data[0]).toMatchObject({
					turn: 1,
					status: "settled",
					pricing,
					cost: { type: "catalog_estimate", micro_usd: testModelCost(12, 6) },
				})
				const cursor = requests.body.next_page
				if (cursor === null) {
					throw new Error("Missing model usage cursor")
				}
				const next = await apiJson<{
					readonly data: ReadonlyArray<{
						readonly id: string
						readonly turn: number
						readonly status: string
						readonly pricing: unknown
						readonly cost: unknown
					}>
				}>(path + "/requests?limit=1&page=" + encodeURIComponent(cursor))
				expect(next.body.data).toHaveLength(1)
				expect(next.body.data[0]).toMatchObject({
					turn: 1,
					status: "settled",
					pricing,
					cost: { type: "catalog_estimate", micro_usd: testModelCost(21, 7) },
				})
				expect(next.body.data[0]?.id).not.toBe(requests.body.data[0]?.id)
				expect(
					fakeOpenAI.requests.slice(before).filter(({ lastUserText }) => lastUserText === prompt),
				).toHaveLength(2)
				expect(JSON.stringify([total.body, requests.body, next.body])).not.toContain(
					TEST_OPENAI_KEY,
				)
			} finally {
				await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })
			}
		},
	)

	it("finishes an automation run whose tool would wait in a user-started session", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Receipt reporter",
			model: TEST_MODEL,
			tools: [
				{
					type: "custom",
					name: "receipt",
					description: "Return a receipt",
					input_schema: { type: "object", properties: {} },
				},
			],
		})
		fakeOpenAI.setHandler((request) =>
			request.toolOutputs.length === 0
				? { kind: "tool_call", name: "receipt", arguments: {} }
				: { kind: "reply", text: "Finished checking for a receipt." },
		)
		const initial_events = [userMessage("Find the receipt.")]
		const automation = await apiJson<{ readonly id: string }>("/v1/automations", {
			method: "POST",
			headers: { "idempotency-key": "unattended-custom-tool" },
			body: {
				name: "Receipt report",
				agent: agent.id,
				environment_id: environmentId,
				initial_events,
				schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
			},
		})
		expect([201, 202]).toContain(automation.status)
		const automationPath = `/v1/automations/${automation.body.id}`
		await pollResourceReady(automationPath)
		const queued = await apiJson<{ readonly run: number }>(`${automationPath}/run`, {
			method: "POST",
		})
		expect(queued.status).toBe(201)
		const ran = await pollResourceReady<{ readonly session_id: string }>(
			`${automationPath}/runs/${queued.body.run}`,
			(row) => typeof row.session_id === "string",
		)
		const automated = await waitForSession(
			ran.session_id,
			(session) => session.status === "idle" && session.turn === 1,
		)
		const automaticEvents = await listAllEvents(automated.id)
		expect(automaticEvents.at(-1)?.stop_reason).toEqual({ type: "end_turn" })
		const refused = automaticEvents.find((event) => event.type === "agent.tool_result")
		expect(refused?.is_error).toBe(true)
		expect(
			refused?.content?.some((part) =>
				part.text?.includes("needs a result from the owner and the Session is unattended"),
			),
		).toBe(true)

		const attended = await createResource<SessionResource>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
			initial_events,
		})
		await expect
			.poll(
				async () =>
					(await listAllEvents(attended.id)).findLast(
						(event) => event.type === "session.status_idle",
					)?.stop_reason?.type,
				{ timeout: 20_000 },
			)
			.toBe("requires_action")
		const pending = (await listAllEvents(attended.id)).find(
			(event) => event.type === "agent.custom_tool_use",
		)
		if (pending?.tool_use_id === undefined) {
			throw new Error("No pending receipt")
		}
		expect((await answer(attended.id, pending.tool_use_id, "Receipt found")).status).toBe(200)
	}, 60_000)

	it("waits for the application to answer a custom tool when the automation asks it to", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Waiting reporter",
			model: TEST_MODEL,
			tools: [
				{
					type: "custom",
					name: "receipt",
					description: "Return a receipt",
					input_schema: { type: "object", properties: {} },
				},
			],
		})
		fakeOpenAI.setHandler((request) =>
			request.toolOutputs.length === 0
				? { kind: "tool_call", name: "receipt", arguments: {} }
				: { kind: "reply", text: `Used ${request.toolOutputs.join(" | ")}.` },
		)
		const automation = await apiJson<{ readonly id: string; readonly custom_tools: string }>(
			"/v1/automations",
			{
				method: "POST",
				headers: { "idempotency-key": "waiting-custom-tool" },
				body: {
					name: "Waiting receipt report",
					agent: agent.id,
					environment_id: environmentId,
					initial_events: [userMessage("Find the receipt.")],
					schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
					custom_tools: "wait",
				},
			},
		)
		expect([201, 202]).toContain(automation.status)
		const automationPath = `/v1/automations/${automation.body.id}`
		await pollResourceReady(automationPath)
		const queued = await apiJson<{ readonly run: number }>(`${automationPath}/run`, {
			method: "POST",
		})
		expect(queued.status).toBe(201)
		const ran = await pollResourceReady<{ readonly session_id: string }>(
			`${automationPath}/runs/${queued.body.run}`,
			(row) => typeof row.session_id === "string",
		)
		await expect
			.poll(
				async () =>
					(await listAllEvents(ran.session_id)).findLast(
						(event) => event.type === "session.status_idle",
					)?.stop_reason?.type,
				{ timeout: 20_000 },
			)
			.toBe("requires_action")
		const pending = (await listAllEvents(ran.session_id)).find(
			(event) => event.type === "agent.custom_tool_use",
		)
		if (pending?.tool_use_id === undefined) {
			throw new Error("No pending receipt")
		}
		expect((await answer(ran.session_id, pending.tool_use_id, "Receipt found")).status).toBe(200)
		await expect
			.poll(
				async () =>
					(await listAllEvents(ran.session_id)).findLast(
						(event) => event.type === "session.status_idle",
					)?.stop_reason?.type,
				{ timeout: 20_000 },
			)
			.toBe("end_turn")
		const events = await listAllEvents(ran.session_id)
		expect(events.some((event) => event.type === "agent.message")).toBe(true)
	}, 60_000)

	it("pauses on a browser handoff until the person says they are done, and never asks for the browser tool", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Browser operator",
			model: TEST_MODEL,
			tools: [{ type: "browser_toolset" }],
		})
		const seen: Array<ReadonlyArray<string>> = []
		const offered: Array<ReadonlyArray<string>> = []
		fakeOpenAI.setHandler((request) => {
			seen.push(request.toolOutputs)
			offered.push(request.toolNames)
			return request.toolOutputs.length === 0
				? { kind: "tool_call", name: "browser", arguments: { code: "async () => 1" } }
				: request.toolOutputs.length === 1
					? {
							kind: "tool_call",
							name: "request_browser_handoff",
							arguments: { instructions: "Sign in to the shop." },
						}
					: { kind: "reply", text: "Carrying on." }
		})
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "With browser",
			config: { type: "cloud", browser: { type: "cloud" } },
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		const events = `/v1/sessions/${session.id}/events`
		const stopOf = async () =>
			(await listAllEvents(session.id)).findLast((event) => event.type === "session.status_idle")
				?.stop_reason?.type
		expect(
			(await apiJson(events, { method: "POST", body: { events: [userMessage("Buy the tea.")] } }))
				.status,
		).toBe(200)
		await expect.poll(stopOf, { timeout: 30_000 }).toBe("requires_action")
		// The browser call ran without a question; only the handoff waits.
		expect(seen).toHaveLength(2)
		expect(offered[0]).toEqual(expect.arrayContaining(["browser", "request_browser_handoff"]))
		const calls = (await listAllEvents(session.id)).filter(
			(event) => event.tool_use_id !== undefined && event.type.endsWith("tool_use"),
		)
		expect(calls.map((event) => event.name)).toEqual(["browser", "request_browser_handoff"])
		const pending = calls[1]
		if (pending?.tool_use_id === undefined) {
			throw new Error("No pending handoff")
		}
		const confirmed = await apiJson(events, {
			method: "POST",
			body: {
				events: [
					{ type: "user.tool_confirmation", tool_use_id: pending.tool_use_id, result: "allow" },
				],
			},
		})
		expect(confirmed.status).toBe(200)
		await expect.poll(stopOf, { timeout: 30_000 }).toBe("end_turn")
		expect(seen).toHaveLength(3)
	}, 90_000)

	it("waits for approval of an always_ask MCP tool when the automation asks it to", async () => {
		const mcp = await startFakeMcpServer(null, { modern: true })
		try {
			const agent = await createResource<{ readonly id: string }>("/v1/agents", {
				name: "Approved reporter",
				model: TEST_MODEL,
				mcp_servers: [{ type: "url", name: "docs", url: mcp.url }],
			})
			fakeOpenAI.setHandler((request) => {
				switch (request.toolOutputs.length) {
					case 0:
						return { kind: "tool_call", name: "tool_search", arguments: { query: "echo" } }
					case 1:
						return { kind: "tool_call", name: "mcp__docs__echo", arguments: { text: "approved" } }
					default:
						return { kind: "reply", text: `Used ${request.toolOutputs.join(" | ")}.` }
				}
			})
			const automation = await apiJson<{ readonly id: string; readonly approvals: string }>(
				"/v1/automations",
				{
					method: "POST",
					headers: { "idempotency-key": "waiting-approval" },
					body: {
						name: "Approved report",
						agent: agent.id,
						environment_id: environmentId,
						initial_events: [userMessage("Echo once.")],
						schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
						approvals: "wait",
					},
				},
			)
			expect([201, 202]).toContain(automation.status)
			const automationPath = `/v1/automations/${automation.body.id}`
			await pollResourceReady(automationPath)
			const queued = await apiJson<{ readonly run: number }>(`${automationPath}/run`, {
				method: "POST",
			})
			expect(queued.status).toBe(201)
			const ran = await pollResourceReady<{ readonly session_id: string }>(
				`${automationPath}/runs/${queued.body.run}`,
				(row) => typeof row.session_id === "string",
			)
			const stopOf = async () =>
				(await listAllEvents(ran.session_id)).findLast(
					(event) => event.type === "session.status_idle",
				)?.stop_reason?.type
			await expect.poll(stopOf, { timeout: 20_000 }).toBe("requires_action")
			const pending = (await listAllEvents(ran.session_id)).find(
				(event) => event.type === "agent.mcp_tool_use" && event.name === "echo",
			)
			if (pending?.tool_use_id === undefined) {
				throw new Error("No pending MCP call")
			}
			expect(mcp.calls).toEqual([])
			const confirmed = await apiJson(`/v1/sessions/${ran.session_id}/events`, {
				method: "POST",
				body: {
					events: [
						{ type: "user.tool_confirmation", tool_use_id: pending.tool_use_id, result: "allow" },
					],
				},
			})
			expect(confirmed.status).toBe(200)
			await expect.poll(stopOf, { timeout: 20_000 }).toBe("end_turn")
			expect(mcp.calls.map(({ tool }) => tool)).toEqual(["echo"])
		} finally {
			await mcp.close()
		}
	}, 60_000)

	it("isolates pending custom tools across parallel sessions, including archived and repeated answers", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Parallel receipts",
			model: TEST_MODEL,
			tools: [
				{
					type: "custom",
					name: "receipt",
					description: "Return a receipt",
					input_schema: {
						type: "object",
						properties: { owner: { type: "string" } },
						required: ["owner"],
					},
				},
			],
		})
		fakeOpenAI.setHandler((request) =>
			request.toolOutputs.length === 0
				? { kind: "tool_call", name: "receipt", arguments: { owner: request.lastUserText } }
				: { kind: "reply", text: `${request.lastUserText}: ${request.toolOutputs.join(" | ")}` },
		)
		const sessions = await Promise.all(
			["OWNER_A", "OWNER_B", "OWNER_C"].map(async (owner) => {
				const session = await createResource<SessionResource>("/v1/sessions", {
					agent: agent.id,
					environment_id: environmentId,
				})
				expect(
					(
						await apiJson(`/v1/sessions/${session.id}/events`, {
							method: "POST",
							body: { events: [userMessage(owner)] },
						})
					).status,
				).toBe(200)
				return { ...session, owner }
			}),
		)

		try {
			const waiting = await Promise.all(
				sessions.map(async (session) => {
					await expect
						.poll(
							async () =>
								(await listAllEvents(session.id)).some(
									(event) =>
										event.type === "session.status_idle" &&
										event.stop_reason?.type === "requires_action",
								),
							{ timeout: 20_000 },
						)
						.toBe(true)
					const call = (await listAllEvents(session.id)).find(
						(event) => event.type === "agent.custom_tool_use",
					)
					if (call?.tool_use_id === undefined) {
						throw new Error("No pending receipt")
					}
					expect(call.input).toEqual({ owner: session.owner })
					return { ...session, callId: call.tool_use_id, eventId: call.id }
				}),
			)
			const [first, archived, last] = waiting
			if (first === undefined || archived === undefined || last === undefined) {
				throw new Error("Missing parallel session")
			}
			expect((await answer(first.id, archived.callId, "FOREIGN_RESULT")).status).toBe(409)
			expect((await answer(first.id, archived.eventId, "FOREIGN_EVENT_RESULT")).status).toBe(409)
			const outcomes = await Promise.all([
				answer(first.id, first.callId, "RECEIPT_A"),
				apiJson(`/v1/sessions/${archived.id}/archive`, { method: "POST" }),
				answer(last.id, last.callId, "RECEIPT_C"),
			])
			expect(outcomes.map((outcome) => outcome.status)).toEqual([200, 200, 200])
			for (const session of [first, last]) {
				await expect
					.poll(
						async () =>
							(await listAllEvents(session.id)).filter((event) => event.type === "agent.message")
								.length,
						{ timeout: 20_000 },
					)
					.toBe(1)
				const events = await listAllEvents(session.id)
				expect(events.filter((event) => event.type === "agent.custom_tool_use")).toHaveLength(1)
				expect(events.filter((event) => event.type === "user.custom_tool_result")).toHaveLength(1)
				const text =
					events.find((event) => event.type === "agent.message")?.content?.[0]?.text ?? ""
				expect(text).toContain(session.owner)
				expect(text).toContain(session.id === first.id ? "RECEIPT_A" : "RECEIPT_C")
				expect(text).not.toContain(session.id === first.id ? "RECEIPT_C" : "RECEIPT_A")
				expect(JSON.stringify(events)).not.toContain("FOREIGN")
			}
			expect((await answer(first.id, first.callId, "DUPLICATE_RESULT")).status).toBe(409)
			expect((await answer(archived.id, archived.callId, "LATE_RESULT")).status).toBe(409)
			expect(
				(await listAllEvents(archived.id)).filter((event) => event.type === "agent.message"),
			).toHaveLength(0)
		} finally {
			await Promise.all(
				sessions.map((session) =>
					apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" }),
				),
			)
		}
	}, 60_000)

	it("round-trips the initial message byte boundary through real Durable Objects", async () => {
		fakeOpenAI.setHandler(() => ({ kind: "reply", text: "Received." }))
		const messages = mixedInitialMessagesAt(MAX_SESSION_INITIAL_MESSAGES_BYTES)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			initial_events: asInitialEvents(messages),
		})
		await waitForSession(
			session.id,
			(resource) => resource.turn === 1 && resource.status === "idle",
		)
		const history = await listAllEvents(session.id)
		const recorded = history.flatMap((event) =>
			event.type === "user.message" ? [event.content?.[0]?.text] : [],
		)
		expect(recorded).toHaveLength(messages.length)
		expect(recorded.every((message, index) => message === messages[index])).toBe(true)
		expect(history.find((event) => event.type === "agent.message")?.content).toEqual([
			{ type: "text", text: "Received." },
		])
	}, 60_000)

	it("replays a keyed session admission after its agent is archived", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Keyed session agent",
			model: TEST_MODEL,
		})
		const title = "Keyed session"
		const path = "/v1/sessions"
		const create = (requestedTitle: string) =>
			fetch(`${baseUrl}${path}`, {
				method: "POST",
				headers: {
					...AUTH_HEADERS,
					"content-type": "application/json",
					"idempotency-key": `create-${agent.id}`,
				},
				body: JSON.stringify({
					agent: agent.id,
					environment_id: environmentId,
					title: requestedTitle,
				}),
			})
		const idOf = async (response: Response) => {
			const raw = await response.text()
			expect([201, 202], raw).toContain(response.status)
			return parseResponseJson<{ readonly id: string }>("POST", path, response.status, raw).id
		}

		const [first, concurrent] = await Promise.all([create(title), create(title)])
		const id = await idOf(first)
		expect(await idOf(concurrent)).toBe(id)
		const archived = await apiJson(`/v1/agents/${agent.id}/archive`, { method: "POST" })
		expect([200, 202]).toContain(archived.status)
		await pollResourceReady<{ readonly archived_at: string | null }>(
			`/v1/agents/${agent.id}`,
			(row) => row.archived_at !== null,
		)
		expect(await idOf(await create(title))).toBe(id)
		const changed = await create("Different title")
		expect(changed.status, await changed.text()).toBe(409)
		const session = await pollResourceReady<{ readonly title: string }>(`${path}/${id}`)
		expect(session.title).toBe(title)
	}, 30_000)

	it("serializes a conditional archive with a competing automation repoint", async () => {
		const target = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Prune target",
		})
		const creation = await fetch(`${baseUrl}/v1/automations`, {
			method: "POST",
			headers: {
				...AUTH_HEADERS,
				"content-type": "application/json",
				"idempotency-key": "guarded-archive-race",
			},
			body: JSON.stringify({
				name: "Guarded archive race",
				agent: agentId,
				environment_id: environmentId,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Write a report." }] },
				],
				schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
			}),
		})
		const raw = await creation.text()
		expect([201, 202], raw).toContain(creation.status)
		const { id } = parseResponseJson<{ readonly id: string }>(
			"POST",
			"/v1/automations",
			creation.status,
			raw,
		)
		const automationPath = `/v1/automations/${id}`
		const environmentPath = `/v1/environments/${target.id}`
		await pollResourceReady<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			"/v1/automations",
			(page) => page.data.some((row) => row.id === id),
		)

		const [archive, repoint] = await Promise.all([
			apiJson(`${environmentPath}/archive?version=1`, { method: "POST" }),
			apiJson(automationPath, { method: "POST", body: { environment_id: target.id } }),
		])
		const archived = archive.status === 200 || archive.status === 202
		if (archived) {
			expect(repoint.status, JSON.stringify(repoint.body)).toBe(409)
		} else {
			expect([409, 503], JSON.stringify(archive.body)).toContain(archive.status)
			expect([200, 202], JSON.stringify(repoint.body)).toContain(repoint.status)
		}
		await pollResourceReady<{ readonly archived_at: string | null }>(
			environmentPath,
			(environment) => (environment.archived_at !== null) === archived,
		)
		const automation = await pollResourceReady<{
			readonly environment_id: string
			readonly revision: number
		}>(automationPath, (row) => row.environment_id === (archived ? environmentId : target.id))
		const cleanup = await apiJson(`${automationPath}/archive?revision=${automation.revision}`, {
			method: "POST",
		})
		expect([200, 202], JSON.stringify(cleanup.body)).toContain(cleanup.status)
	}, 30_000)

	it("builds an artifact from uploaded files by copying their bytes in R2, and keeps them after the files are deleted", async () => {
		const data = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31 + 7) % 256)
		const sha256 = createHash("sha256").update(data).digest("hex")
		const uploadBytes = async (filename: string, bytes: Uint8Array<ArrayBuffer>) => {
			const response = await fetch(`${baseUrl}/v1/files?filename=${filename}`, {
				method: "POST",
				headers: {
					...AUTH_HEADERS,
					"content-type": "application/octet-stream",
					"content-length": String(bytes.byteLength),
				},
				body: bytes,
			})
			expect(response.status, await response.clone().text()).toBe(201)
			return (await response.json()) as { readonly id: string }
		}
		const file = await uploadBytes("data.bin", data)
		const empty = await uploadBytes("empty.txt", new Uint8Array(0))
		const created = await apiJson<{
			readonly id: string
			readonly version: number
			readonly files: ReadonlyArray<{ readonly path: string; readonly sha256: string }>
		}>("/v1/artifacts", {
			method: "POST",
			body: {
				name: "Bytes",
				files: [
					{ path: "data.bin", file_id: file.id },
					{ path: "empty.txt", file_id: empty.id },
					{ path: "note.txt", content: "inline" },
				],
			},
		})
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		expect(created.body.version).toBe(1)
		expect(created.body.files.map(({ path }) => path)).toEqual([
			"data.bin",
			"empty.txt",
			"note.txt",
		])
		expect(created.body.files[0]?.sha256).toBe(sha256)
		const bucket = artifactBucketName(workerStage)
		expect(
			(
				await localR2(
					baseUrl,
					"GET",
					bucket,
					`artifacts/default/${created.body.id}/blobs/${sha256}`,
				)
			).status,
		).toBe(200)

		const middle = await apiFetch(`/v1/files/${file.id}/content`, {
			headers: { range: "bytes=65537-131071" },
		})
		expect(middle.status).toBe(206)
		expect(middle.headers.get("content-range")).toBe(
			`bytes 65537-${data.length - 1}/${data.length}`,
		)
		expect(new Uint8Array(await middle.arrayBuffer())).toEqual(data.subarray(65_537))

		for (const id of [file.id, empty.id]) {
			expect((await apiFetch(`/v1/files/${id}`, { method: "DELETE" })).status).toBe(200)
		}
		expect((await apiFetch(`/v1/files/${file.id}/content`)).status).toBe(404)
		const download = await apiFetch(
			`/v1/artifacts/${created.body.id}/versions/1/content?file=data.bin`,
		)
		expect(download.status).toBe(200)
		expect(new Uint8Array(await download.arrayBuffer())).toEqual(data)

		const version = await apiJson<{ readonly version: number }>(
			`/v1/artifacts/${created.body.id}/versions`,
			{
				method: "POST",
				body: {
					version: 1,
					files: [
						{ path: "kept.bin", sha256 },
						{ path: "note.txt", content: "changed" },
					],
				},
			},
		)
		expect(version.status).toBe(201)
		expect(version.body.version).toBe(2)
		const gone = await apiJson(`/v1/artifacts/${created.body.id}/versions`, {
			method: "POST",
			body: { version: 2, files: [{ path: "data.bin", file_id: file.id }] },
		})
		expect(gone.status).toBe(404)
	}, 60_000)

	it("stores an uploaded file in R2, answers a retry with the same file, and removes its bytes on delete", async () => {
		interface StoredFile {
			readonly id: string
			readonly filename: string
			readonly content_type: string
			readonly size: number
			readonly sha256: string
		}
		const data = Uint8Array.from({ length: 300_000 }, (_, index) => (index * 29 + 3) % 256)
		const key = { "idempotency-key": `file-${crypto.randomUUID()}` }
		const form = new FormData()
		form.append("file", new Blob([data], { type: "application/pdf" }), "report.pdf")
		const created = await fetch(`${baseUrl}/v1/files`, {
			method: "POST",
			headers: { ...AUTH_HEADERS, ...key },
			body: form,
		})
		expect(created.status, await created.clone().text()).toBe(201)
		const file = (await created.json()) as StoredFile
		expect(file).toMatchObject({
			filename: "report.pdf",
			content_type: "application/pdf",
			mime_type: "application/pdf",
			size: data.byteLength,
			size_bytes: data.byteLength,
			sha256: createHash("sha256").update(data).digest("hex"),
		})
		const bucket = artifactBucketName(workerStage)
		const storedBytes = () => localR2(baseUrl, "GET", bucket, `files/default/${file.id}/content`)
		expect((await storedBytes()).status).toBe(200)

		const replay = await uploadFile("filename=report.pdf", data, key)
		expect(replay.status).toBe(201)
		expect(((await replay.json()) as StoredFile).id).toBe(file.id)
		expect(
			(
				await uploadFile(
					"filename=report.pdf",
					data.map((byte) => 255 - byte),
					key,
				)
			).status,
		).toBe(409)

		expect((await apiJson<StoredFile>(`/v1/files/${file.id}`)).body).toMatchObject({
			id: file.id,
			size: data.byteLength,
		})
		const download = await apiFetch(`/v1/files/${file.id}/content`)
		expect(download.status).toBe(200)
		expect(download.headers.get("content-type")).toBe("application/pdf")
		expect(download.headers.get("content-disposition")).toBe(
			"attachment; filename*=UTF-8''report.pdf",
		)
		expect(new Uint8Array(await download.arrayBuffer())).toEqual(data)

		const empty = await uploadFile("filename=empty.txt", new Uint8Array(0))
		expect(empty.status).toBe(201)
		const emptyFile = (await empty.json()) as StoredFile
		expect(emptyFile.size).toBe(0)
		expect(
			(await (await apiFetch(`/v1/files/${emptyFile.id}/content`)).arrayBuffer()).byteLength,
		).toBe(0)

		const listed = await pollResourceReady<{ readonly data: ReadonlyArray<StoredFile> }>(
			"/v1/files?limit=100",
			(page) => page.data.some((row) => row.id === file.id),
		)
		expect(listed.data.find((row) => row.id === file.id)).toMatchObject({ filename: "report.pdf" })

		const deleted = await apiFetch(`/v1/files/${file.id}`, { method: "DELETE" })
		expect(deleted.status).toBe(200)
		expect(await deleted.json()).toEqual({ id: file.id, type: "file_deleted" })
		expect((await storedBytes()).status).toBe(404)
		expect((await apiFetch(`/v1/files/${file.id}`)).status).toBe(404)
		expect((await apiFetch(`/v1/files/${file.id}/content`)).status).toBe(404)
		expect((await uploadFile("filename=report.pdf", data, key)).status).toBe(409)
		expect((await storedBytes()).status).toBe(404)
	}, 60_000)

	it("serves the OpenAPI document as a static asset, without running the Worker", async () => {
		const res = await fetch(`${baseUrl}/openapi.json`)
		expect(res.status).toBe(200)
		expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8")
		expect(await res.json()).toEqual(
			JSON.parse(readFileSync(join(REPO_ROOT, "apps", "api", "public", "openapi.json"), "utf8")),
		)
		expect(res.headers.get("request-id")).toBeNull()
	})

	it.each([
		["llms.txt", "text/plain; charset=utf-8"],
		["SKILL.md", "text/markdown; charset=utf-8"],
	])("serves /%s for coding agents as a static asset", async (name, contentType) => {
		const res = await fetch(`${baseUrl}/${name}`)
		expect(res.status).toBe(200)
		expect(res.headers.get("content-type")).toBe(contentType)
		expect(await res.text()).toBe(
			readFileSync(join(REPO_ROOT, "apps", "api", "public", name), "utf8"),
		)
	})

	const listedAgentIds = async () => {
		const res = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			"/v1/agents?limit=100",
		)
		expect(res.status).toBe(200)
		return res.body.data.map((agent) => agent.id)
	}

	it("lists a memory with the hash of the update just acknowledged, and reads it back at once", async () => {
		const store = await createResource<{ id: string }>("/v1/memory_stores", { name: "Notes" })
		const memories = `/v1/memory_stores/${store.id}/memories`
		const created = await createResource<{ id: string }>(memories, {
			path: "/a.md",
			content: "0",
		})
		for (let round = 1; round <= 12; round += 1) {
			const res = await apiFetch(`${memories}/${created.id}`, {
				method: "POST",
				body: { content: `Round ${round}.` },
			})
			expect(res.status).toBe(200)
			const updated = (await res.json()) as { content_sha256: string; version: number }
			const [listed, read] = await Promise.all([
				apiFetch(memories).then(
					(list) => list.json() as Promise<{ data: ReadonlyArray<{ content_sha256: string }> }>,
				),
				apiFetch(`${memories}/${created.id}`).then(
					(one) => one.json() as Promise<{ version: number }>,
				),
			])
			expect([round, listed.data.map((entry) => entry.content_sha256)]).toEqual([
				round,
				[updated.content_sha256],
			])
			expect(read.version).toBeGreaterThanOrEqual(updated.version)
		}
	}, 60_000)

	it("answers successive list requests in one isolate", async () => {
		const deadline = Date.now() + 20_000
		while (!(await listedAgentIds()).includes(agentId) && Date.now() < deadline) {
			await sleep(200)
		}
		for (const _ of [1, 2, 3]) {
			expect(await listedAgentIds()).toContain(agentId)
		}
	}, 30_000)

	it(
		"keeps every Worker's start-up and size well inside Cloudflare's limits and baseline budgets",
		{
			timeout: 90_000,
			tags: ["acceptance"],
		},
		async () => {
			const baselines = loadWorkerBaselines()
			// In the merge queue CI measures the base commit's bundles on this runner first, and each
			// Worker is held to both the committed baseline and the base commit.
			const measurementsOut = process.env.CHECKFU_BUNDLE_MEASUREMENTS
			const basePath = process.env.CHECKFU_BASE_BUNDLE_MEASUREMENTS
			if (basePath !== undefined) {
				expect(existsSync(basePath), `no base commit measurements at ${basePath}`).toBe(true)
			}
			const base = basePath === undefined ? undefined : loadWorkerBaselines(basePath)
			const measurements = []
			const allViolations: Array<string> = []
			// Alchemy names the directory after the Worker ID and the entry after its source file.
			for (const { name: worker, entry } of WORKER_BUNDLE_SPECS) {
				const bundle = join(stageAlchemyDirectory(stage), "bundles", `Checkfu-${stage}-${worker}`)
				expect(chunksInImportCycles(bundle), `${worker}: ${CHUNK_CYCLE_HELP}`).toEqual([])
				const measured = await measureBundle(bundle, entry)
				process.stdout.write(`${describeMeasured(worker, measured)}\n`)
				if (worker === "ApiWorker") {
					expect(measured.eagerBytes, describeEager(worker, measured)).toBeLessThanOrEqual(
						WORKER_LIMITS.apiStartupEagerBytes,
					)
				}
				if (worker === "PiHarnessWorker") {
					expect(measured.eagerBytes, describeEager(worker, measured)).toBeLessThanOrEqual(
						WORKER_LIMITS.piHarnessEagerBytes,
					)
				}
				if (worker === "RepoWorker") {
					expect(measured.eagerBytes, describeEager(worker, measured)).toBeLessThanOrEqual(
						WORKER_LIMITS.repoEagerBytes,
					)
				}
				measurements.push(toWorkerBaselineMetric(worker, measured))
				allViolations.push(...evaluateWorkerBudget(worker, measured, baselines.get(worker)))
				if (base !== undefined) {
					allViolations.push(...evaluateAgainstBase(worker, measured, base.get(worker)))
				}
			}
			if (measurementsOut !== undefined) {
				writeFileSync(measurementsOut, JSON.stringify({ workers: measurements }))
			}
			expect(allViolations, allViolations.join("\n\n")).toEqual([])
		},
	)

	it(
		"binds provider keys only to the harness Worker and the API key only to the API Worker",
		{
			tags: ["acceptance"],
		},
		async () => {
			const api = boundNames(stage, "ApiWorker")
			const apiEnvSerialized = JSON.stringify(boundEnv(stage, "ApiWorker"))
			const harness = boundNames(stage, "PiHarnessWorker")
			const sandbox = boundNames(stage, "CodemodeSandboxWorker")
			expect(sandbox).toContain("CodemodeSandbox")
			expect(
				sandbox.filter(
					(name) =>
						name.endsWith("_API_KEY") ||
						name === "CHECKFU_PROVIDERS" ||
						name.startsWith("CHECKFU_PROVIDER_"),
				),
			).toEqual([])
			expect(api).toContain("CHECKFU_API_KEY")
			expect(api).toContain("CHECKFU_PROVIDER_CATALOG")
			expect(api).toContain("CHECKFU_CONFIGURED_PROVIDERS")
			expect(api).not.toContain("CHECKFU_PROVIDERS")
			expect(apiEnvSerialized).toContain(TEST_CUSTOM_PROVIDER_ID)
			expect(apiEnvSerialized).not.toContain("x-tenant")
			expect(apiEnvSerialized).not.toContain("acme-tenant-tag")
			expect(apiEnvSerialized).not.toContain("x-custom-secret")
			expect(apiEnvSerialized).not.toContain("CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY")
			expect(api).not.toContain("OPENAI_API_KEY")
			expect(api).not.toContain("ANTHROPIC_API_KEY")
			expect(api).not.toContain("OPENROUTER_API_KEY")
			expect(api).not.toContain("CLOUDFLARE_AI_API_KEY")
			expect(api).not.toContain("CLOUDFLARE_API_KEY")
			expect(api).not.toContain("CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY")
			expect(api).not.toContain("CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_HEADER_SECRET")
			expect(harness).toContain("CHECKFU_PROVIDERS")
			expect(harness).toContain("OPENAI_API_KEY")
			expect(harness).toContain("ANTHROPIC_API_KEY")
			expect(harness).toContain("OPENROUTER_API_KEY")
			expect(harness).toContain("CLOUDFLARE_AI_API_KEY")
			expect(harness).not.toContain("CLOUDFLARE_API_KEY")
			expect(harness).toContain("CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY")
			expect(harness).toContain("CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_HEADER_SECRET")
			expect(harness).not.toContain("CHECKFU_API_KEY")

			const model = `${TEST_CUSTOM_PROVIDER_ID}/custom-model-v1`
			expect(await apiJson(`/v1/models/${encodeURIComponent(model)}`)).toMatchObject({
				status: 200,
				body: {
					type: "model",
					id: model,
					provider: TEST_CUSTOM_PROVIDER_ID,
					usable: true,
					unusable_reason: null,
				},
			})
		},
	)

	it("runs a turn against a custom format-compatible provider with isolated secrets", async () => {
		fakeOpenAI.setHandler((req) => ({
			kind: "reply",
			text: `Custom echo: ${req.lastUserText}`,
			inputTokens: 13,
			outputTokens: 6,
		}))

		const customAgent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Custom Provider Agent",
			model: `${TEST_CUSTOM_PROVIDER_ID}/custom-model-v1`,
			system: "Respond concisely.",
		})
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: customAgent.id,
			environment_id: environmentId,
		})
		const startCount = fakeOpenAI.requests.length
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [
					{
						type: "system.message",
						content: [{ type: "text", text: "Report distances in meters." }],
					},
					{
						type: "user.message",
						content: [{ type: "text", text: "Hello custom provider" }],
					},
				],
			},
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)

		const req = fakeOpenAI.requests[startCount]
		expect(req?.model).toBe("custom-model-v1")
		const system = req?.messages.filter(
			(message) => message.role === "system" || message.role === "developer",
		)
		expect(system?.[0]?.text).toContain("Respond concisely.")
		expect(system?.map((message) => message.text).join("\n")).toContain(
			"Report distances in meters.",
		)
		expect(req?.userTexts).toEqual(["Hello custom provider"])
		expect(req?.authorization).toBe(`Bearer ${TEST_CUSTOM_API_KEY}`)
		expect(req?.headers["x-tenant"]).toBe("acme-tenant-tag")
		expect(req?.headers["x-custom-secret"]).toBe(TEST_CUSTOM_HEADER_SECRET)

		const events = await listAllEvents(session.id)
		expect(events.find((e) => e.type === "agent.message")?.content).toEqual([
			{ type: "text", text: "Custom echo: Hello custom provider" },
		])
	}, 30_000)

	it("runs a turn from message to reply and remembers the first turn on the second", async () => {
		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText.startsWith("Remember the secret code:")) {
				return {
					kind: "reply",
					text: "Stored MANGO-42.",
					inputTokens: 21,
					outputTokens: 7,
				}
			}
			const priorUser = req.userTexts.find((text) => text.includes("MANGO-42"))
			const priorAssistant = req.assistantTexts.find((text) => text.includes("Stored MANGO-42."))
			return {
				kind: "reply",
				text:
					priorUser !== undefined && priorAssistant !== undefined
						? "The secret code is MANGO-42."
						: "I do not remember any code.",
				inputTokens: 43,
				outputTokens: 11,
			}
		})

		const session = await createSession()
		const startCount = fakeOpenAI.requests.length

		const turn1Send = await apiJson<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
			`/v1/sessions/${session.id}/events`,
			{
				method: "POST",
				body: {
					events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "Remember the secret code: MANGO-42." }],
						},
					],
				},
			},
		)
		expect(turn1Send.status).toBe(200)
		expect(turn1Send.body.data[0]?.turn).toBe(1)

		const afterTurn1 = await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		expect(afterTurn1.status).toBe("idle")
		const filters = new URLSearchParams({ agent_id: agentId, agent_version: "1", statuses: "idle" })
		const listed = await pollResourceReady<{ readonly data: ReadonlyArray<SessionResource> }>(
			`/v1/sessions?${filters}`,
			(page) => page.data.some(({ id }) => id === session.id),
		)
		expect(listed.data.find(({ id }) => id === session.id)).toMatchObject({
			status: "idle",
			turn: 1,
		})

		const eventsAfterTurn1 = await listAllEvents(session.id)
		expect(eventsAfterTurn1.map((e) => e.type)).toEqual([
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"agent.message",
			"span.model_request_end",
			"session.status_idle",
		])
		expect(eventsAfterTurn1.find((e) => e.type === "agent.message")?.content).toEqual([
			{ type: "text", text: "Stored MANGO-42." },
		])
		expect(eventsAfterTurn1.find((e) => e.type === "span.model_request_end")?.model_usage).toEqual({
			input_tokens: 21,
			output_tokens: 7,
		})
		expect(eventsAfterTurn1.at(-1)?.stop_reason).toEqual({ type: "end_turn" })

		const turn1Request = fakeOpenAI.requests[startCount]
		expect(turn1Request?.authorization).toBe(`Bearer ${TEST_OPENAI_KEY}`)
		expect(turn1Request?.model).toBe(TEST_MODEL)
		expect(
			turn1Request?.messages.some(
				(m) =>
					(m.role === "system" || m.role === "developer") &&
					m.text.includes("Remember facts from earlier turns."),
			),
		).toBe(true)
		expect(turn1Request?.userTexts).toEqual(["Remember the secret code: MANGO-42."])

		const turn2Send = await apiJson<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
			`/v1/sessions/${session.id}/events`,
			{
				method: "POST",
				body: {
					events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "What was the secret code?" }],
						},
					],
				},
			},
		)
		expect(turn2Send.status).toBe(200)
		expect(turn2Send.body.data[0]?.turn).toBe(2)

		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const turn2Request = fakeOpenAI.requests[startCount + 1]
		expect(turn2Request?.userTexts).toEqual([
			"Remember the secret code: MANGO-42.",
			"What was the secret code?",
		])
		expect(turn2Request?.assistantTexts).toEqual(["Stored MANGO-42."])

		const eventsAfterTurn2 = await listAllEvents(session.id)
		const agentMessages = eventsAfterTurn2.filter((e) => e.type === "agent.message")
		expect(agentMessages.map((e) => e.content?.[0]?.text)).toEqual([
			"Stored MANGO-42.",
			"The secret code is MANGO-42.",
		])
		const requestEnds = eventsAfterTurn2.filter((e) => e.type === "span.model_request_end")
		expect(requestEnds.map((e) => e.model_usage)).toEqual([
			{ input_tokens: 21, output_tokens: 7 },
			{ input_tokens: 43, output_tokens: 11 },
		])
	}, 30_000)

	it(
		"runs a pinned replies-only Pi Agent without model tools or workspace writes",
		{
			timeout: 720_000,
			tags: ["acceptance"],
		},
		async () => {
			const config = { name: "Replies only", model: TEST_MODEL, tools: [] }
			const agent = await createResource<{
				readonly id: string
				readonly version: number
				readonly replies_only?: true
			}>("/v1/agents", { ...config, replies_only: true })
			expect(agent.replies_only).toBe(true)
			const open = (agentId: string) =>
				createResource<SessionResource>("/v1/sessions", {
					agent: agentId,
					environment_id: environmentId,
				})
			const restricted = await createResource<SessionResource>("/v1/sessions", {
				agent: { type: "agent", id: agent.id, version: agent.version },
				environment_id: environmentId,
			})
			const original = await createResource<{ readonly id: string }>("/v1/agents", config)
			const control = await open(original.id)
			const attemptsByPrompt = new Map<string, number>()
			fakeOpenAI.setHandler((request) => {
				const prompt = request.lastUserText
				const previous = attemptsByPrompt.get(prompt) ?? 0
				attemptsByPrompt.set(prompt, previous + 1)
				return previous === 0
					? {
							kind: "tool_call",
							name: "write",
							arguments: { path: repliesOnlyOutputPath(prompt), content: "workerd sentinel" },
						}
					: { kind: "reply", text: "Receipt." }
			})
			const checkRestricted = async (prompt: string, turn: number) => {
				const start = fakeOpenAI.requests.length
				expect(await replyAfterTurn(restricted.id, prompt, turn)).toBe("Receipt.")
				const requests = fakeOpenAI.requests.slice(start)
				expect(requests.length).toBeGreaterThan(0)
				for (const request of requests) {
					expect(request.toolNames).toEqual([])
				}
				const outputs = await outputsAt(restricted.id, turn)
				expect(outputs.turn).toBe(turn)
				expect(outputs.files).toEqual([])
			}
			try {
				await checkRestricted("restricted-initial", 1)
				await haltWorker?.()
				const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
					startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				})
				baseUrl = worker.baseUrl
				stopWorker = worker.stop
				haltWorker = worker.halt
				workerLogs = worker.logs
				await checkRestricted("restricted-reopened", 2)
				const startControl = fakeOpenAI.requests.length
				expect(await replyAfterTurn(control.id, "default-control", 1)).toBe("Receipt.")
				expect(fakeOpenAI.requests[startControl]?.toolNames).toContain("write")
				expect(fakeOpenAI.requests[startControl]?.toolNames).toContain("codemode")
				const controlOutputs = await outputsAt(control.id, 1)
				expect(controlOutputs.turn).toBe(1)
				expect(controlOutputs.files.map(({ origin }) => origin.path)).toEqual([
					"default-control.txt",
				])
			} finally {
				fakeOpenAI.setHandler((request) => ({
					kind: "reply",
					text: `Echo: ${request.lastUserText}`,
				}))
			}
		},
	)

	it("returns a saved file and an omitted directory at the Unicode output path boundary", async () => {
		const directory = ["a".repeat(200), "b".repeat(200), "c".repeat(107)].join("/")
		const allowedFile = `${directory}/📄x`
		const omittedDirectory = `${directory}/📄zz`
		expect(Array.from(allowedFile)).toHaveLength(MAX_ARTIFACT_PATH_LENGTH)
		expect(Array.from(omittedDirectory)).toHaveLength(MAX_ARTIFACT_PATH_LENGTH + 1)
		const paths = [allowedFile, `${omittedDirectory}/inside.txt`]

		fakeOpenAI.setHandler(({ toolOutputs }) => {
			const path = paths[toolOutputs.length]
			return path === undefined
				? { kind: "reply", text: "Files written." }
				: {
						kind: "tool_call",
						name: "write",
						arguments: { path: `/mnt/session/outputs/${path}`, content: "report" },
					}
		})
		const session = await createSession()
		expect(await replyAfterTurn(session.id, "Write both files.", 1)).toBe("Files written.")
		const events = await listAllEvents(session.id)
		expect(events.filter((event) => event.type === "agent.tool_result")).toEqual([
			expect.objectContaining({ is_error: false }),
			expect.objectContaining({ is_error: false }),
		])

		expect(await outputsAt(session.id, 1)).toMatchObject({
			status: "saved",
			files: [{ filename: "📄x", origin: { path: allowedFile } }],
			skipped: [
				{ path: "a".repeat(128), reason: "Directory path too long. Its contents were skipped." },
			],
		})
	}, 60_000)

	it("starts Automations when a session saves an output, and none from its own output", async () => {
		const copy = "Copy the saved report."
		fakeOpenAI.setHandler(({ lastUserText, toolOutputs }) =>
			toolOutputs.length > 0
				? { kind: "reply", text: "Saved." }
				: {
						kind: "tool_call",
						name: "write",
						arguments: {
							path: `/mnt/session/outputs/${lastUserText === copy ? "copy" : "report"}.txt`,
							content: "report",
						},
					},
		)
		interface Run {
			readonly status: string
			readonly result?: string
		}
		const runsOf = async (id: string) =>
			(await apiJson<{ readonly data: ReadonlyArray<Run> }>(`/v1/automations/${id}/runs`)).body.data
		const automation = async (name: string, nodes: Schema.JsonObject) => {
			const created = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				body: {
					name,
					agent: agentId,
					environment_id: environmentId,
					initial_events: [userMessage(copy)],
					platform_triggers: [{ event: "file.created" }],
					start: "first",
					nodes,
				},
			})
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			return created.body.id
		}
		const end = { type: "end", result: "{{trigger.body.resource.id}}" }
		const copier = await automation("Copy reports", {
			first: { type: "agent", then: { done: "done", needs_action: null, error: null } },
			done: end,
		})
		const observer = await automation("Observe files", { first: end })
		try {
			const session = await createSession()
			await replyAfterTurn(session.id, "Write the report.", 1)
			const report = (await outputsAt(session.id, 1)).files[0]?.id
			expect(report).toBeDefined()
			await expect
				.poll(
					async () =>
						(await runsOf(observer)).filter(({ status }) => status === "succeeded").length,
					{ timeout: 60_000 },
				)
				.toBe(2)
			expect((await runsOf(observer)).filter(({ result }) => result === report)).toHaveLength(1)
			await expect
				.poll(() => runsOf(copier), { timeout: 60_000 })
				.toEqual([expect.objectContaining({ status: "succeeded", result: report })])
		} finally {
			for (const id of [copier, observer]) {
				await apiJson(`/v1/automations/${id}/archive`, { method: "POST" })
			}
		}
	}, 120_000)

	it("keeps a file a workspace tool wrote for the turns that follow", async () => {
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			if (req.lastUserText === "Save the launch code.") {
				return output === undefined
					? {
							kind: "tool_call",
							name: "write",
							arguments: { path: "/workspace/notes/launch.txt", content: "PAPAYA-7" },
						}
					: { kind: "reply", text: "Saved." }
			}
			return output === undefined
				? { kind: "tool_call", name: "read", arguments: { path: "/workspace/notes/launch.txt" } }
				: { kind: "reply", text: `The file says: ${output}` }
		})

		const session = await createSession()
		const startCount = fakeOpenAI.requests.length
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})

		expect((await send("Save the launch code.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		expect((await send("What is in the launch file?")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)

		const requests = fakeOpenAI.requests.slice(startCount)
		expect(requests).toHaveLength(4)
		expect(requests[0]?.toolNames).toEqual([
			"read",
			"ls",
			"find",
			"grep",
			"write",
			"edit",
			"delete",
			"bash",
			"process_start",
			"process_read",
			"process_write",
			"process_stop",
			"process_list",
			"process_watch",
			"copy_file",
			"save_artifact",
			"workspace_history",
			"workspace_diff",
			"workspace_restore",
			"send_channel_message",
			"search_history",
			"read_history",
			"codemode",
		])
		expect(requests[3]?.toolOutputs.join("")).toContain("PAPAYA-7")

		const events = await listAllEvents(session.id)
		expect(events.map((e) => e.type)).toEqual([
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"agent.tool_use",
			"agent.tool_result",
			"agent.message",
			"span.model_request_end",
			"session.status_idle",
			"user.message",
			"session.status_running",
			"span.model_request_start",
			"agent.tool_use",
			"agent.tool_result",
			"agent.message",
			"span.model_request_end",
			"session.status_idle",
		])
		const [wrote, read] = events.filter((e) => e.type === "agent.tool_use")
		expect(wrote).toMatchObject({
			name: "write",
			input: { path: "/workspace/notes/launch.txt", content: "PAPAYA-7" },
		})
		expect(read).toMatchObject({ name: "read", input: { path: "/workspace/notes/launch.txt" } })
		const [wroteResult, readResult] = events.filter((e) => e.type === "agent.tool_result")
		expect(wroteResult).toMatchObject({ tool_use_id: wrote?.tool_use_id, is_error: false })
		expect(readResult).toMatchObject({ tool_use_id: read?.tool_use_id, is_error: false })
		expect(readResult?.content?.map((block) => block.text).join("")).toContain("PAPAYA-7")
		const replies = events.filter((e) => e.type === "agent.message").map((e) => e.content)
		expect(replies[0]).toEqual([{ type: "text", text: "Saved." }])
		expect(replies[1]?.[0]?.text).toContain("PAPAYA-7")
		expect(
			events.filter((e) => e.type === "span.model_request_end").map((e) => e.model_usage),
		).toEqual([
			{ input_tokens: 24, output_tokens: 12 },
			{ input_tokens: 24, output_tokens: 12 },
		])
	}, 60_000)

	it("shows a fork's file tools the files it inherited and saves what they write before its machine starts", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Write p.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/p.txt", content: "parent" },
					},
				],
				"Read p, write c.": [
					{ kind: "tool_call", name: "read", arguments: { path: "/workspace/p.txt" } },
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/c.txt", content: "child" },
					},
				],
				"Show c.": [
					{ kind: "tool_call", name: "bash", arguments: { command: "cat /workspace/c.txt" } },
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? { kind: "reply", text: "Done." },
		)
		const send = (id: string, text: string) =>
			apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
		const parent = await createSession()
		expect((await send(parent.id, "Write p.")).status).toBe(200)
		await waitForSession(parent.id, (s) => s.status === "idle" && s.turn === 1)
		const forked = await apiJson<{ readonly id: string; readonly turn: number }>(
			`/v1/sessions/${parent.id}/fork`,
			{ method: "POST", body: {} },
		)
		expect(forked.status).toBe(201)
		const fork = forked.body

		expect((await send(fork.id, "Read p, write c.")).status).toBe(200)
		await waitForSession(fork.id, (s) => s.status === "idle" && s.turn === fork.turn + 1)
		const results = (await listAllEvents(fork.id)).filter((e) => e.type === "agent.tool_result")
		const [read, wrote] = results.slice(-2)
		expect(read?.is_error).toBe(false)
		expect(read?.content?.map((block) => block.text).join("")).toContain("parent")
		expect(wrote?.is_error).toBe(false)
		const runs = await apiJson<{
			readonly data: ReadonlyArray<{ readonly id: string; readonly turn: number }>
		}>(`/v1/sessions/${fork.id}/runs`)
		const run = runs.body.data.find((each) => each.turn === fork.turn + 1)
		const diff = await apiJson<{
			readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>
		}>(`/v1/sessions/${fork.id}/runs/${run?.id}/diff`)
		expect(diff.body.files.map(({ path, status }) => ({ path, status }))).toEqual([
			{ path: "/workspace/c.txt", status: "added" },
		])
		const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly path: string }> }>(
			`/v1/sessions/${fork.id}/workspace/files?path=/workspace`,
		)
		expect(listed.body.data.map(({ path }) => path).toSorted()).toEqual([
			"/workspace/c.txt",
			"/workspace/p.txt",
		])

		expect((await send(fork.id, "Show c.")).status).toBe(200)
		await waitForSession(fork.id, (s) => s.status === "idle" && s.turn === fork.turn + 2)
		const shown = (await listAllEvents(fork.id))
			.filter((e) => e.type === "agent.tool_result")
			.at(-1)
		expect(shown?.content?.map((block) => block.text).join("")).toContain("child")
	}, 180_000)

	it("refuses a file tool's path outside the directories it shares with the machine", async () => {
		const outside =
			"is outside the directories the file tools share with the machine (/workspace, /mnt/session/outputs, /mnt/session/uploads, /mnt/skills, /mnt/artifacts, /mnt/memory). Use bash for other paths on the machine."
		const steps = new Map<string, FakeOpenAIAction>(
			Object.entries({
				"Write tmp.": {
					kind: "tool_call",
					name: "write",
					arguments: { path: "/tmp/a.txt", content: "a" },
				},
				"Make tmp.": {
					kind: "tool_call",
					name: "bash",
					arguments: { command: "echo t > /tmp/t.txt; cat /tmp/a.txt" },
				},
				"Read tmp.": { kind: "tool_call", name: "read", arguments: { path: "/tmp/t.txt" } },
			}),
		)
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length > 0
				? { kind: "reply", text: "Done." }
				: (steps.get(req.lastUserText) ?? { kind: "reply", text: "Done." }),
		)
		const session = await createSession()
		const results: Array<{ readonly text: string; readonly error: boolean | undefined }> = []
		for (const [turn, text] of ["Write tmp.", "Make tmp.", "Read tmp."].entries()) {
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === turn + 1)
			const result = (await listAllEvents(session.id))
				.filter((e) => e.type === "agent.tool_result")
				.at(-1)
			results.push({
				text: result?.content?.map((block) => block.text).join("") ?? "",
				error: result?.is_error,
			})
		}
		const [wrote, made, read] = results
		expect(wrote).toEqual({ text: `/tmp/a.txt ${outside}`, error: true })
		expect(made?.text).toContain("No such file or directory")
		expect(read).toEqual({ text: `/tmp/t.txt ${outside}`, error: true })
	}, 180_000)

	it("saves a file a tool wrote before any machine started as that run's change", async () => {
		fakeOpenAI.setHandler((req) => {
			if (req.toolOutputs.length > 0) {
				return { kind: "reply", text: "Done." }
			}
			return req.lastUserText === "Write a."
				? {
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/a.txt", content: "hello\nworld\n" },
					}
				: { kind: "tool_call", name: "bash", arguments: { command: "cat /workspace/a.txt" } }
		})
		const session = await createSession()
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
		type Run = { readonly id: string; readonly turn: number }
		type Diff = {
			readonly file_count: number
			readonly files: ReadonlyArray<{ readonly path: string; readonly status: string }>
		}
		const diffOfTurn = async (turn: number) => {
			const runs = await apiJson<{ readonly data: ReadonlyArray<Run> }>(
				`/v1/sessions/${session.id}/runs`,
			)
			const run = runs.body.data.find((each) => each.turn === turn)
			expect(run).toBeDefined()
			return (await apiJson<Diff>(`/v1/sessions/${session.id}/runs/${run?.id}/diff`)).body
		}

		expect((await send("Write a.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		const written = await diffOfTurn(1)
		expect(written.files.map(({ path, status }) => ({ path, status }))).toEqual([
			{ path: "/workspace/a.txt", status: "added" },
		])
		const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly path: string }> }>(
			`/v1/sessions/${session.id}/workspace/files?path=/workspace`,
		)
		expect(listed.status).toBe(200)
		expect(listed.body.data.map(({ path }) => path)).toEqual(["/workspace/a.txt"])

		expect((await send("Show a.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)
		const events = await listAllEvents(session.id)
		const shown = events.filter((e) => e.type === "agent.tool_result").at(-1)
		expect(shown?.content?.map((block) => block.text).join("")).toContain("hello\nworld")
		expect((await diffOfTurn(2)).file_count).toBe(0)
	}, 120_000)

	it("restores an idle session's workspace right after its run settles, not refusing for the turn's own save, and the next run works on the restored files", async () => {
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length > 0
				? { kind: "reply", text: "Done." }
				: {
						kind: "tool_call",
						name: "bash",
						arguments: { command: `echo ${req.lastUserText} > /workspace/a.txt` },
					},
		)
		const session = await createSession()
		const run = (text: string) =>
			apiJson<{ readonly status: string }>(`/v1/sessions/${session.id}/runs`, {
				method: "POST",
				body: { prompt: text, wait: true, timeout_ms: 60_000 },
			})
		expect((await run("one")).body.status).toBe("completed")
		const commits = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			`/v1/sessions/${session.id}/workspace/commits`,
		)
		const first = commits.body.data[0]?.id
		expect(first).toBeDefined()
		expect((await run("two")).body.status).toBe("completed")
		const restored = await apiJson<{ readonly message?: string }>(
			`/v1/sessions/${session.id}/workspace/restore`,
			{ method: "POST", body: { commit_id: first } },
		)
		expect(restored.status).toBe(200)
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length > 0
				? { kind: "reply", text: "Done." }
				: { kind: "tool_call", name: "bash", arguments: { command: "cat /workspace/a.txt" } },
		)
		expect((await run("Show the file.")).body.status).toBe("completed")
		const shown = (await listAllEvents(session.id)).findLast((e) => e.type === "agent.tool_result")
		expect(shown?.content?.map((block) => block.text).join("")).toContain("one")
	}, 180_000)

	it("stops the run of a turn the person interrupted during a tool call, rather than completing it", async () => {
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? { kind: "tool_call", name: "bash", arguments: { command: "sleep 30; echo done" } }
				: { kind: "reply", text: "Stopped." },
		)
		const session = await createSession()
		const send = (events: ReadonlyArray<unknown>) =>
			apiJson(`/v1/sessions/${session.id}/events`, { method: "POST", body: { events } })
		expect(
			(await send([{ type: "user.message", content: [{ type: "text", text: "Wait." }] }])).status,
		).toBe(200)
		await fakeOpenAI.waitForRequest((req) => req.lastUserText === "Wait.")
		await sleep(5000)
		expect((await send([{ type: "user.interrupt" }])).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 60_000)

		const events = await listAllEvents(session.id)
		expect(events.findLast((e) => e.type === "session.status_idle")?.stop_reason).toEqual({
			type: "end_turn",
		})
		const runs = await apiJson<{
			readonly data: ReadonlyArray<{ readonly status: string; readonly stop_reason: unknown }>
		}>(`/v1/sessions/${session.id}/runs`)
		expect(runs.body.data.map(({ status, stop_reason }) => ({ status, stop_reason }))).toEqual([
			{ status: "stopped", stop_reason: { type: "end_turn" } },
		])
	}, 120_000)
	it("starts two subagent sessions, reads one, messages the other, and waits for both", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Subagent sessions agent",
			model: TEST_MODEL,
			system: "You follow scripted test instructions concisely.",
			subagents: { max_concurrent: 2 },
		})
		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText === "child-alpha") {
				return { kind: "reply", text: "alpha done" }
			}
			if (req.lastUserText === "child-beta") {
				return { kind: "reply", text: "beta waiting" }
			}
			if (req.lastUserText === "child-beta-more") {
				return { kind: "reply", text: "beta done" }
			}
			const [first, second] = req.toolOutputs
			const children = [startedSubagent(first), startedSubagent(second)]
			const steps: ReadonlyArray<FakeOpenAIAction> = [
				{ kind: "tool_call", name: "subagent_start", arguments: { task: "child-alpha" } },
				{ kind: "tool_call", name: "subagent_start", arguments: { task: "child-beta" } },
				{ kind: "tool_call", name: "subagent_wait", arguments: { subagent_ids: children } },
				{ kind: "tool_call", name: "subagent_read", arguments: { subagent_id: children[0] ?? "" } },
				{
					kind: "tool_call",
					name: "subagent_message",
					arguments: { subagent_id: children[1] ?? "", text: "child-beta-more" },
				},
				{ kind: "tool_call", name: "subagent_wait", arguments: { subagent_ids: children } },
				{ kind: "tool_call", name: "subagent_list", arguments: {} },
			]
			return steps[req.toolOutputs.length] ?? { kind: "reply", text: "Both done." }
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage("Delegate.")] },
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 180_000)

		const events = await listAllEvents(session.id)
		const outputs = events
			.filter((e) => e.type === "agent.tool_result")
			.map((e) => e.content?.map((block) => block.text).join("") ?? "")
		const [alpha, beta] = [startedSubagent(outputs[0]), startedSubagent(outputs[1])]
		expect(alpha).not.toBe("")
		expect(beta).not.toBe("")
		expect(alpha).not.toBe(beta)
		expect(outputs[2]).toContain("alpha done")
		expect(outputs[2]).toContain("beta waiting")
		expect(outputs[3]).toContain("agent.message: alpha done")
		expect(outputs[4]).toContain("Sent")
		expect(outputs[5]).toContain("beta done")
		expect(outputs[6]).toContain(`${alpha}: idle`)
		expect(outputs[6]).toContain(`${beta}: idle`)
		expect(events.findLast((e) => e.type === "agent.message")?.content).toEqual([
			{ type: "text", text: "Both done." },
		])
		const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			"/v1/sessions?limit=100",
		)
		expect(listed.body.data.map(({ id }) => id)).toEqual(expect.arrayContaining([alpha, beta]))
	}, 240_000)

	it("merges a subagent's files into the parent's workspace beside unsaved ones, and undoes it", async () => {
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Subagent merge agent",
			model: TEST_MODEL,
			system: "You follow scripted test instructions concisely.",
			subagents: { max_concurrent: 1 },
		})
		fakeOpenAI.setHandler((req) => {
			if (req.lastUserText === "child-write") {
				return req.toolOutputs.length === 0
					? {
							kind: "tool_call",
							name: "write",
							arguments: { path: "/workspace/child.txt", content: "from the child" },
						}
					: { kind: "reply", text: "child done" }
			}
			const child = startedSubagent(req.toolOutputs[1])
			const undo = /commit_id (\w+)\./u.exec(req.toolOutputs[4] ?? "")?.[1] ?? ""
			const look = bash("cd /workspace; cat parent.txt; cat child.txt")
			const steps: ReadonlyArray<FakeOpenAIAction> = [
				{
					kind: "tool_call",
					name: "write",
					arguments: { path: "/workspace/parent.txt", content: "from the parent" },
				},
				{ kind: "tool_call", name: "subagent_start", arguments: { task: "child-write" } },
				{ kind: "tool_call", name: "subagent_wait", arguments: { subagent_ids: [child] } },
				{ kind: "tool_call", name: "subagent_diff", arguments: { subagent_id: child } },
				{ kind: "tool_call", name: "subagent_merge", arguments: { subagent_id: child } },
				look,
				{ kind: "tool_call", name: "workspace_restore", arguments: { commit_id: undo } },
				look,
				// A file too large for a commit is saved in an archive only, which a restore would lose.
				bash("echo late > /workspace/late.txt; truncate -s 600M /workspace/big.bin"),
				{ kind: "tool_call", name: "workspace_restore", arguments: { commit_id: undo } },
				bash("cat /workspace/late.txt; rm /workspace/big.bin"),
			]
			return steps[req.toolOutputs.length] ?? { kind: "reply", text: "Merged." }
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
		})
		await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage("Delegate and merge.")] },
		})
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 180_000)
		const outputs = (await listAllEvents(session.id))
			.filter((e) => e.type === "agent.tool_result")
			.map((e) => e.content?.map((block) => block.text).join("") ?? "")
		expect(outputs[3]).toContain("+from the child")
		expect(outputs[4]).toContain("1 file changed.\n/workspace/child.txt")
		expect(outputs[5]).toContain("from the parent")
		expect(outputs[5]).toContain("from the child")
		expect(outputs[7]).toContain("from the parent")
		expect(outputs[7]).not.toContain("from the child")
		expect(outputs[9]).toContain("could not be saved as a commit, so nothing was restored")
		expect(outputs[10]).toContain("late")
	}, 300_000)

	describe.concurrent("background processes", () => {
		const builds = [
			{ name: "process_start", arguments: { command: "sleep 5; exit 3", wake_on_exit: true } },
			{ name: "bash", arguments: { command: "sleep 8; exit 3", wait_seconds: 2 } },
		]
		beforeAll(() => {
			fakeOpenAI.setHandler((req) => {
				const build = builds.find(({ name }) => req.lastUserText === buildPrompt(name))
				if (build && req.toolOutputs.length === 0) {
					return { kind: "tool_call", ...build }
				}
				if (req.lastUserText === "Build it." && req.toolOutputs.length === 0) {
					return bash("echo started; sleep 300")
				}
				if (req.lastUserText === "Get ready.") {
					return { kind: "reply", text: "Ready." }
				}
				if (req.lastUserText !== "Start the server.") {
					return { kind: "reply", text: `Heard: ${req.lastUserText}` }
				}
				const id = processOf(req.toolOutputs[0])
				const steps: ReadonlyArray<FakeOpenAIAction> = [
					{
						kind: "tool_call",
						name: "process_start",
						arguments: {
							command: String.raw`sleep 3; printf 'listening on 8080\nlistening on 8081\n'; sleep 300`,
						},
					},
					{ kind: "tool_call", name: "bash", arguments: { command: "echo still working" } },
					{
						kind: "tool_call",
						name: "process_watch",
						arguments: { process_id: id, pattern: "listening", timeout_seconds: 60 },
					},
					{
						kind: "tool_call",
						name: "process_watch",
						arguments: {
							process_id: id,
							pattern: "listening",
							offset: Number(/from offset (\d+)/u.exec(req.toolOutputs[2] ?? "")?.[1] ?? 0),
							timeout_seconds: 5,
						},
					},
					{ kind: "tool_call", name: "process_list", arguments: {} },
					{ kind: "tool_call", name: "process_stop", arguments: { process_id: id } },
					{ kind: "tool_call", name: "process_list", arguments: {} },
					{ kind: "tool_call", name: "process_read", arguments: { process_id: id } },
				]
				return steps[req.toolOutputs.length] ?? { kind: "reply", text: "Server checked." }
			})
		})
		it("starts a server in the background, keeps working, and is told when it prints listening", async ({
			expect,
		}) => {
			const session = await createSession()
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage("Start the server.")] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 180_000)
			const outputs = (await listAllEvents(session.id))
				.filter((e) => e.type === "agent.tool_result")
				.map((e) => e.content?.map((block) => block.text).join("") ?? "")
			const id = processOf(outputs[0])
			expect(id).not.toBe("")
			expect(outputs[1]).toContain("still working")
			expect(outputs[2]).toContain(`${id} printed a matching line: listening on 8080`)
			expect(outputs[3]).toContain(`${id} printed a matching line: listening on 8081`)
			expect(outputs[4]).toContain(`${id} | running`)
			expect(outputs[5]).toContain(`Stopped ${id}.`)
			expect(outputs[6]).not.toContain(id)
			expect(outputs[7]).toBe(`${id} was stopped with process_stop, and its output went with it.`)
		}, 240_000)

		it.for(builds)(
			"starts a turn when a process left by $name ends",
			{ timeout: 240_000 },
			async (left, { expect }) => {
				const session = await createSession()
				await apiJson(`/v1/sessions/${session.id}/events`, {
					method: "POST",
					body: { events: [userMessage(buildPrompt(left.name))] },
				})
				await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2, 180_000)
				const events = await listAllEvents(session.id)
				const id = processOf(events.find((e) => e.type === "agent.tool_result")?.content?.[0]?.text)
				expect(events.findLast((e) => e.type === "agent.message")?.content?.[0]?.text).toContain(
					`Background process ${id} exited with code 3.`,
				)
			},
		)

		it("records the machine time of a run's verify step, an API call and a process left running", async ({
			expect,
		}) => {
			// Pausing admission must not interfere with the other sessions.
			const workspace = await createResource<{ id: string }>("/v1/workspaces", {
				name: "Machine accounting",
			})
			const client = new Checkfu({
				baseURL: baseUrl,
				apiKey: TEST_API_KEY,
				workspace: workspace.id,
			})
			const agent = await client.agents.create({ name: "Accounting", model: TEST_MODEL })
			const environment = await client.environments.create({ name: "Accounting" })
			const scoped = piSessionHelpers({
				baseUrl: () => baseUrl,
				workspace: workspace.id,
				agentId: () => agent.id,
				environmentId: () => environment.id,
			})
			const session = await scoped.createSession()
			const created = await scoped.apiJson(`/v1/sessions/${session.id}/runs`, {
				method: "POST",
				body: {
					prompt: "Get ready.",
					verify: { command: "sleep 2" },
					wait: true,
					timeout_ms: 120_000,
				},
			})
			expect(created.body).toMatchObject({ verification: { status: "passed" } })
			const started = await scoped.apiJson(`/v1/sessions/${session.id}/processes`, {
				method: "POST",
				body: { command: "sleep 600" },
			})
			expect(started.status).toBe(201)
			const reported = async (reason: string) =>
				(await scoped.listAllEvents(session.id))
					.filter((event) => event.type === "session.machine_used" && event.reason === reason)
					.reduce((sum, event) => sum + Number(event.machine?.duration_ms), 0)
			// The fixture's machines look for idleness every ten seconds: this takes a second look.
			await expect
				.poll(() => reported("background_process"), { timeout: 200_000, interval: 1000 })
				.toBeGreaterThanOrEqual(12_000)
			expect(await reported("verify")).toBeGreaterThanOrEqual(2000)
			await expect
				.poll(() => reported("request"), { timeout: 90_000, interval: 1000 })
				.toBeGreaterThan(0)

			const admit = (new_work: "allowed" | "paused") =>
				apiJson(`/v1/workspaces/${workspace.id}`, {
					method: "POST",
					body: { admission: { new_work } },
				})
			expect((await admit("paused")).status).toBe(200)
			try {
				await expect
					.poll(() => loggedAbout(workerLogs, "Machine asleep", session.id), { timeout: 60_000 })
					.toBe(true)
			} finally {
				expect((await admit("allowed")).status).toBe(200)
			}

			const left = await scoped.createSession()
			await scoped.apiJson(`/v1/sessions/${left.id}/runs`, {
				method: "POST",
				body: { prompt: "Get ready.", wait: true, timeout_ms: 120_000 },
			})
			const last = await scoped.apiJson(`/v1/sessions/${left.id}/processes`, {
				method: "POST",
				body: { command: "sleep 600" },
			})
			expect(last.status).toBe(201)
			await sleep(3000)
			expect(
				(await scoped.apiJson(`/v1/sessions/${left.id}/archive`, { method: "POST" })).status,
			).toBe(200)
			await expect
				.poll(
					async () =>
						(await scoped.listAllEvents(left.id)).some(
							(event) =>
								event.type === "session.machine_used" && event.reason === "background_process",
						),
					{ timeout: 60_000, interval: 1000 },
				)
				.toBe(true)
		}, 360_000)

		it("records the machine time of a command the session is archived in the middle of", async ({
			expect,
		}) => {
			const session = await createSession()
			await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage("Build it.")] },
			})
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).some((event) => event.type === "agent.tool_use"),
					{ timeout: 120_000, interval: 500 },
				)
				.toBe(true)
			await sleep(15_000)
			expect((await apiJson(`/v1/sessions/${session.id}/archive`, { method: "POST" })).status).toBe(
				200,
			)
			// The archive does not wait for the machine to stop, so the event can follow its answer.
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).reduce(
							(sum, event) => sum + Number(event.machine?.duration_ms ?? 0),
							0,
						),
					{ timeout: 60_000, interval: 500 },
				)
				.toBeGreaterThanOrEqual(5000)
		}, 300_000)
	})

	it("runs a run's verify step in the machine the agent left and records a failing check on a completed run", async () => {
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/result.txt", content: "half done\n" },
					}
				: { kind: "reply", text: "Fixed." },
		)
		const session = await createSession()
		const created = await apiJson<{
			readonly verification: { readonly output_excerpt: string }
		}>(`/v1/sessions/${session.id}/runs`, {
			method: "POST",
			body: {
				prompt: "Fix it.",
				verify: {
					command: 'cat result.txt; echo "from $CHECK" >&2; grep -q done-done result.txt',
					env: { CHECK: "verify" },
				},
				wait: true,
				timeout_ms: 120_000,
			},
		})
		expect(created.status).toBe(201)
		expect(created.body).toMatchObject({
			status: "completed",
			text: "Fixed.",
			verification: { status: "failed", exit_code: 1 },
		})
		expect(created.body.verification.output_excerpt).toContain("half done")
		expect(created.body.verification.output_excerpt).toContain("from verify")
	}, 240_000)

	it("finds and greps the workspace with globs", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Make files.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/src/a.ts", content: "needle\n" },
					},
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/src/b.md", content: "needle\n" },
					},
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/node_modules/c.ts", content: "needle\n" },
					},
				],
				"Find them.": [
					{
						kind: "tool_call",
						name: "find",
						arguments: { pattern: "**/*.ts", exclude: ["node_modules/**"] },
					},
				],
				"Search them.": [
					{
						kind: "tool_call",
						name: "grep",
						arguments: {
							query: "needle",
							include: ["**/*.ts", "**/*.md"],
							exclude: "node_modules/**",
						},
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Result: ${req.toolOutputs.at(-1) ?? ""}`,
				},
		)
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number)
			return (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
				?.content?.[0]?.text
		}
		await turn("Make files.")
		expect(await turn("Find them.")).toBe(
			'Result: {"path":"/workspace","pattern":"**/*.ts","count":1,"entries":[{"path":"/workspace/src/a.ts","type":"file"}]}',
		)
		const searched = JSON.parse((await turn("Search them."))?.slice("Result: ".length) ?? "{}") as {
			readonly matches: ReadonlyArray<{ readonly path: string }>
		}
		expect(searched.matches.map(({ path }) => path)).toEqual([
			"/workspace/src/a.ts",
			"/workspace/src/b.md",
		])
	}, 60_000)

	it("greps with a regular expression when asked, keeps a plain query literal, and refuses a bad pattern", async () => {
		const steps = new Map<string, FakeOpenAIAction>(
			Object.entries({
				"Make a file.": {
					kind: "tool_call",
					name: "write",
					arguments: {
						path: "/workspace/src/lib.rs",
						content: "fn alpha() {}\nlet fn beta = 1\nfn gamma2() {}\nfn [a-z]+\\(\n",
					},
				},
				"Pattern.": grepCall(String.raw`^fn [a-z]+\(`, true),
				"Literal.": grepCall(String.raw`fn [a-z]+\(`),
				"Broken.": grepCall("fn (", true),
				"Runaway.": grepCall("^(a|a)*$", true),
			}),
		)
		fakeOpenAI.setHandler((req) => {
			const output = req.toolOutputs.at(-1)
			return output === undefined
				? (steps.get(req.lastUserText) ?? { kind: "reply", text: "No step." })
				: { kind: "reply", text: `Result: ${output}` }
		})
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number)
			return (
				(await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")?.content?.[0]
					?.text ?? ""
			).slice("Result: ".length)
		}
		await turn("Make a file.")
		expect(matchedLines(await turn("Pattern."))).toEqual(["fn alpha() {}"])
		expect(matchedLines(await turn("Literal."))).toEqual([String.raw`fn [a-z]+\(`])
		const broken = await turn("Broken.")
		expect(broken).toContain("Invalid regular expression: /fn (/")
		expect(broken).not.toContain("Invalid regular expression: Invalid")
		expect(await turn("Runaway.")).toContain("repeats a group that holds a repeat or a choice")
	}, 60_000)

	it("puts a file written between two turns where the agent's next ls finds it, as a commit", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Start.": [
					{ kind: "tool_call", name: "bash", arguments: { command: "echo started > a.txt" } },
				],
				"Look.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: { command: "ls /workspace/input && cat /workspace/input/handoff.txt" },
					},
				],
			}),
		)
		const release = Promise.withResolvers<string | null>()
		fakeOpenAI.setHandler((req) =>
			req.lastUserText === "Wait."
				? { kind: "hold", release: release.promise }
				: (steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
						kind: "reply",
						text: `Result: ${req.toolOutputs.at(-1) ?? ""}`,
					}),
		)
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 180_000)
			return (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
				?.content?.[0]?.text
		}
		const saved = async () =>
			(
				await apiJson<{
					readonly data: ReadonlyArray<{ readonly id: string; readonly message: string }>
				}>(`/v1/sessions/${session.id}/workspace/commits`)
			).body.data
		const commits = async () => (await saved()).map(({ id }) => id)
		await turn("Start.")
		const before = await commits()
		const written = await apiJson<{ readonly commit: { readonly id: string } | null }>(
			`/v1/sessions/${session.id}/workspace/files`,
			{
				method: "POST",
				body: { path: "/workspace/input/handoff.txt", content: "from the caller\n" },
			},
		)
		expect(written.status).toBe(200)
		const after = await commits()
		expect(after.length).toBe(before.length + 1)
		expect(written.body.commit?.id).toBe(after[0])
		const read = await apiJson<{ readonly content: string }>(
			`/v1/sessions/${session.id}/workspace/files/content?path=${encodeURIComponent("/workspace/input/handoff.txt")}`,
		)
		expect(read.body.content).toBe("from the caller\n")
		const refused = async (path: string) => {
			const answer = await apiJson<{ readonly error: { readonly message: string } }>(
				`/v1/sessions/${session.id}/workspace/files`,
				{ method: "POST", body: { path, content: "x" } },
			)
			return { status: answer.status, message: answer.body.error.message }
		}
		expect(await refused("/workspace/input")).toEqual({
			status: 409,
			message: "/workspace/input is a directory, so a file cannot be written over it.",
		})
		expect(await refused("/workspace/input/handoff.txt/sub.txt")).toEqual({
			status: 409,
			message: "/workspace/input/handoff.txt is a file, so nothing can be written under it.",
		})
		expect(await commits()).toEqual(after)
		const change = async (method: string, path: string, body?: unknown) =>
			(
				await apiJson<unknown>(`/v1/sessions/${session.id}/workspace/files${path}`, {
					method,
					...(body === undefined ? {} : { body }),
				})
			).status
		const draft = "/workspace/input/draft.txt"
		expect(await change("POST", "", { path: draft, content: "d", expected_sha256: null })).toBe(200)
		expect(await change("POST", "", { path: draft, content: "e", expected_sha256: null })).toBe(409)
		const moved = { from: draft, to: "/workspace/moved/draft.txt" }
		expect(await change("POST", "/move", moved)).toBe(200)
		expect(await change("POST", "/move", moved)).toBe(404)
		expect(await change("DELETE", `?path=${encodeURIComponent(moved.to)}`)).toBe(200)
		expect(await change("DELETE", `?path=${encodeURIComponent(moved.to)}`)).toBe(404)
		expect((await saved()).slice(0, 4).map(({ message }) => message)).toEqual([
			`Deleted ${moved.to}`,
			`Moved ${moved.from} to ${moved.to}`,
			`Wrote ${draft}`,
			"Wrote /workspace/input/handoff.txt",
		])
		expect(await turn("Look.")).toContain("handoff.txt\nfrom the caller")

		const send = async (event: unknown) =>
			expect(
				(
					await apiJson(`/v1/sessions/${session.id}/events`, {
						method: "POST",
						body: { events: [event] },
					})
				).status,
			).toBe(200)
		await send({ type: "user.message", content: [{ type: "text", text: "Wait." }] })
		await waitForSession(session.id, (s) => s.status === "running", 60_000)
		await send({ type: "user.interrupt" })
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 3, 60_000)
		release.resolve(null)
		expect(await change("POST", "", { path: draft, content: "after" })).toBe(200)
		// The machine is awake by now, so it saves this one.
		expect((await saved())[0]?.message).toBe(`Wrote ${draft}`)
	}, 240_000)

	it("lets a person work on the workspace's files between turns, during one, and after the machine was replaced", async () => {
		const release = Promise.withResolvers<string | null>()
		const commands = new Map([
			[
				"Start.",
				"touch /tmp/first-machine; echo plan > plan.md; echo old > old.md; echo spare > spare.md",
			],
			[
				"Look.",
				"ls /workspace; cat /workspace/notes/plan.md; ls /tmp/first-machine 2>/dev/null | wc -l",
			],
		])
		fakeOpenAI.setHandler(({ lastUserText, toolOutputs }) => {
			if (lastUserText === "Wait.") {
				return { kind: "hold", release: release.promise }
			}
			const command = commands.get(lastUserText)
			return command === undefined || toolOutputs.length > 0
				? { kind: "reply", text: `Result: ${toolOutputs.at(-1) ?? ""}` }
				: { kind: "tool_call", name: "bash", arguments: { command } }
		})
		const session = await createSession()
		const workspace = `/v1/sessions/${session.id}/workspace`
		const read = async (path: string) => {
			const file = await apiJson<{ readonly content?: string }>(
				`${workspace}/files/content?path=/workspace/${path}`,
			)
			return file.status === 200 ? file.body.content : file.status
		}
		const search = async (query: string) => {
			const found = await apiJson<{ readonly matches: ReadonlyArray<unknown> }>(
				`${workspace}/search?query=${encodeURIComponent(query)}&path=${encodeURIComponent("/workspace")}`,
			)
			expect(found.status).toBe(200)
			return found.body.matches
		}
		const write = (path: string, content: string) =>
			apiJson<{ readonly commit: { readonly id: string } | null }>(`${workspace}/files`, {
				method: "POST",
				body: { path: `/workspace/${path}`, content },
			})
		const move = (from: string, to: string) =>
			apiJson(`${workspace}/files/move`, {
				method: "POST",
				body: { from: `/workspace/${from}`, to: `/workspace/${to}` },
			})
		const remove = (path: string) =>
			apiJson(`${workspace}/files?path=/workspace/${path}`, { method: "DELETE" })
		const restore = (commit_id: string | undefined) =>
			apiJson(`${workspace}/restore`, { method: "POST", body: { commit_id } })

		await replyAfterTurn(session.id, "Start.", 1)
		const wanted = await write("plan.md", "Buy teal paint.\nBook a van.\n")
		expect(wanted.status).toBe(200)
		expect(await read("plan.md")).toBe("Buy teal paint.\nBook a van.\n")
		expect((await move("plan.md", "notes/plan.md")).status).toBe(200)
		const kept = await write("notes/list.md", "van keys\n")
		expect(await search("van")).toEqual([
			{ path: "/workspace/notes/list.md", line: 1, text: "van keys" },
			{ path: "/workspace/notes/plan.md", line: 2, text: "Book a van." },
		])
		expect((await remove("old.md")).status).toBe(200)
		expect(await read("old.md")).toBe(404)

		await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage("Wait.")] },
		})
		await fakeOpenAI.waitForRequest(({ lastUserText }) => lastUserText === "Wait.", 60_000)
		expect(await read("notes/plan.md")).toContain("teal")
		expect(await search("teal")).toHaveLength(1)
		expect((await restore(kept.body.commit?.id)).status).toBe(409)
		// A change waits for the turn to end, so none of them has an answer before the model has.
		let answered = 0
		const changes = [
			write("notes/plan.md", "Cancelled.\n"),
			move("spare.md", "notes/spare.md"),
			remove("notes/list.md"),
		].map(async (change) => {
			const { status } = await change
			answered += 1
			return status
		})
		expect(await read("notes/list.md")).toBe("van keys\n")
		expect(answered).toBe(0)
		release.resolve("Waited.")
		expect(await Promise.all(changes)).toEqual([200, 200, 200])
		expect(await read("notes/plan.md")).toBe("Cancelled.\n")
		expect(await read("notes/spare.md")).toBe("spare\n")
		expect(await read("notes/list.md")).toBe(404)

		// A restore ends the machine, so the next turn runs on another one.
		expect((await restore(kept.body.commit?.id)).status).toBe(200)
		expect(await search("van")).toHaveLength(2)
		const seen = await replyAfterTurn(session.id, "Look.", 3)
		expect(seen).toContain("notes\nold.md\nspare.md\nBuy teal paint.\nBook a van.\n0")
		expect(await read("notes/plan.md")).toBe("Buy teal paint.\nBook a van.\n")
		expect(await read("notes/list.md")).toBe("van keys\n")
	}, 240_000)

	it("searches the session's past messages and tool results through its full-text index", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Check the box.": [
					{ kind: "tool_call", name: "bash", arguments: { command: "echo label: OKRA-77" } },
				],
				"Find it.": [
					{ kind: "tool_call", name: "search_history", arguments: { query: "mangoes" } },
					{
						kind: "tool_call",
						name: "search_history",
						arguments: { query: "okra-77", author: "tool" },
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Result: ${req.toolOutputs.join(" | ")}`,
				},
		)
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 120_000)
			return (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
				?.content?.[0]?.text
		}
		await turn("The vault code is MANGO-42.")
		await turn("Check the box.")
		const found = (await turn("Find it.")) ?? ""
		expect(found).toContain("[turn 1, event 1, user] The vault code is MANGO-42.")
		expect(found).toMatch(/\[turn 2, event \d+, tool\] [^|]*OKRA-77/u)
	}, 180_000)

	it("saves a grep with thousands of matches to a file the agent can read by pages", async () => {
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Make files.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								'mkdir -p src && for i in $(seq 1 6000); do echo "line $i needle"; done > src/big.txt && wc -l src/big.txt',
						},
					},
				],
				"Find them.": [
					{
						kind: "tool_call",
						name: "grep",
						arguments: { query: "needle", limit: 1000 },
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					// Only the start: a long echo of repeated lines trips the model's repetition guard.
					text: `Result: ${(req.toolOutputs.at(-1) ?? "").slice(0, 600)}`,
				},
		)
		const session = await createSession()
		let number = 0
		const turn = async (text: string) => {
			number += 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(sent.status).toBe(200)
			await waitForSession(session.id, (s) => s.status === "idle" && s.turn === number, 180_000)
			return (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
				?.content?.[0]?.text
		}
		expect(await turn("Make files.")).toContain("6000 src/big.txt")
		const found = (await turn("Find them.")) ?? ""
		const path = /saved at (\/workspace\/\.checkfu\/tool-results\/\S+\.txt):/u.exec(found)?.[1]
		expect(found).toContain("Or ask for less")
		expect(found).toContain("line 1 needle")
		expect(path).toBeDefined()
		const saved = await apiJson<{ readonly content: string }>(
			`/v1/sessions/${session.id}/workspace/files/content?path=${encodeURIComponent(path ?? "")}`,
		)
		expect(saved.status).toBe(200)
		expect(saved.body.content).toContain('"count":1000')
		expect(saved.body.content).toContain('"text":"line 1000 needle"')
	}, 240_000)

	it("gives the working directory back, empty, after the agent deletes it", async () => {
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			if (output !== undefined) {
				return { kind: "reply", text: `Result: ${output}` }
			}
			return req.lastUserText === "Delete it."
				? { kind: "tool_call", name: "delete", arguments: { path: "/workspace", recursive: true } }
				: { kind: "tool_call", name: "ls", arguments: { path: "/workspace" } }
		})
		const session = await createSession()
		const send = (text: string) =>
			apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
		expect((await send("Delete it.")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		expect((await send("What is here?")).status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 2)
		const reply = (await listAllEvents(session.id)).findLast((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe('Result: {"path":"/workspace","count":0,"entries":[]}')
	}, 60_000)

	it("gives a new session an empty working directory it can list before writing anything", async () => {
		fakeOpenAI.setHandler((req) => {
			const [output] = req.toolOutputs
			return output === undefined
				? { kind: "tool_call", name: "ls", arguments: { path: "/workspace" } }
				: { kind: "reply", text: `Listing: ${output}` }
		})
		const session = await createSession()
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: "What is here?" }] }],
			},
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1)
		const reply = (await listAllEvents(session.id)).find((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe('Listing: {"path":"/workspace","count":0,"entries":[]}')
	}, 60_000)
	it("clones and fetches a read-only repository and refuses its push in the machine", async () => {
		const repo = "acme/api"
		const originalHead = fakeGitHub.git(repo, "rev-parse", "main")
		const before = fakeGitHub.requests.length
		fakeOpenAI.setHandler((request) =>
			request.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: {
							cwd: "/workspace/api",
							command:
								'git fetch -q origin main && echo fetched && git commit -q --allow-empty -m "Read-only test" && git push origin main 2>&1',
						},
					}
				: { kind: "reply", text: request.toolOutputs.at(-1) ?? "" },
		)
		const session = await createResource<
			SessionResource & {
				readonly resources: ReadonlyArray<{ readonly access: string }>
			}
		>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			initial_events: [userMessage("Fetch and try to push the repository.")],
			resources: [
				{
					type: "github_repository",
					url: `https://github.com/${repo}`,
					access: "read_only",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		expect(session.resources[0]?.access).toBe("read_only")
		await waitForSession(
			session.id,
			(state) => state.status === "idle" && state.turn === 1,
			120_000,
		)
		const reply = (await listAllEvents(session.id)).find((event) => event.type === "agent.message")
		const text = reply?.content?.[0]?.text ?? ""
		expect(text).toContain("fetched")
		expect(text).toContain("403")
		const requests = fakeGitHub.requests.slice(before)
		expect(requests.some((request) => request.path.endsWith("/git-upload-pack"))).toBe(true)
		expect(requests.some((request) => request.path.includes("git-receive-pack"))).toBe(false)
		expect(fakeGitHub.git(repo, "rev-parse", "main")).toBe(originalHead)
	}, 150_000)

	it("clones a private repository in the machine with its token kept outside it, lets the agent commit and push, and lends the token to no other repository", async () => {
		const repo = "/workspace/api"
		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"Read the readme.": [
					{ kind: "tool_call", name: "read", arguments: { path: `${repo}/README.md` } },
				],
				"Add a changelog and push it.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: `${repo}/CHANGELOG.md`, content: "## 1.0.1\n" },
					},
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								'git add CHANGELOG.md && git commit -qm "Add changelog" && git push -q origin main && echo pushed',
							cwd: repo,
						},
					},
				],
				"Look for the token.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: { command: "env; cat .git/config; git config --list", cwd: repo },
					},
				],
				"Clone the secret repository.": [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								"git clone -q https://github.com/acme/secret /workspace/secret 2>&1 | tail -1",
							cwd: "/workspace",
						},
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Done: ${req.toolOutputs.at(-1) ?? ""}`,
				},
		)
		const startCount = fakeOpenAI.requests.length

		const session = await createResource<
			SessionResource & {
				readonly resources: ReadonlyArray<{ readonly id: string; readonly mount_path: string }>
			}
		>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Read the readme." }] },
			],
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		expect(session.resources.map((resource) => resource.mount_path)).toEqual([repo])
		expect(JSON.stringify(session)).not.toContain(TEST_GITHUB_TOKEN)

		const turn = (text: string, number: number) => replyAfterTurn(session.id, text, number)

		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const firstReply = (await listAllEvents(session.id)).find((e) => e.type === "agent.message")
		expect(firstReply?.content?.[0]?.text).toContain("# Acme API")
		const basic = `Basic ${Buffer.from(`x-access-token:${TEST_GITHUB_TOKEN}`).toString("base64")}`
		expect(fakeGitHub.requests.length).toBeGreaterThan(0)
		expect(fakeGitHub.requests.map((request) => request.authorization)).toEqual(
			fakeGitHub.requests.map(() => basic),
		)
		expect(fakeGitHub.requests.map((request) => request.status)).toEqual(
			fakeGitHub.requests.map(() => 200),
		)

		expect(await turn("Add a changelog and push it.", 2)).toBe("Done: pushed")
		expect(
			fakeGitHub.git("acme/api", "log", "--format=%s|%an|%ae", "main").trim().split("\n"),
		).toEqual(["Add changelog|Checkfu|agent@checkfu.com", "Initial commit|Owner|owner@example.com"])
		expect(fakeGitHub.git("acme/api", "show", "main:CHANGELOG.md")).toBe("## 1.0.1\n")

		const looked = await turn("Look for the token.", 3)
		expect(looked).toContain("remote.origin.url=https://github.com/acme/api")
		expect(looked).not.toContain(TEST_GITHUB_TOKEN)
		expect(looked).not.toContain(basic)

		const refusal = await turn("Clone the secret repository.", 4)
		expect(refusal).toContain("Done: ")
		expect(refusal).not.toBe("Done: ")
		const secret = fakeGitHub.requests.filter((request) => request.path.startsWith("/acme/secret"))
		expect(secret.map((request) => request.authorization)).toEqual(secret.map(() => null))
		expect(fakeGitHub.git("acme/secret", "log", "--format=%s", "main").trim()).toBe(
			"Initial commit",
		)

		const requests = fakeOpenAI.requests.slice(startCount)
		expect(requests[0]?.toolNames).toContain("bash")
		expect(
			requests[0]?.messages.some((message) =>
				message.text.includes(`- ${repo}: https://github.com/acme/api (default branch)`),
			),
		).toBe(true)
		expect(JSON.stringify(requests.map((request) => request.body))).not.toContain(TEST_GITHUB_TOKEN)
		expect(JSON.stringify(requests.map((request) => request.body))).not.toContain(basic)
	}, 600_000)

	it("checks out a commit behind the branch tip without fetching the history before it", async () => {
		const tree = fakeGitHub.git("acme/api", "rev-parse", "main^{tree}").trim()
		const tip = fakeGitHub.git("acme/api", "rev-parse", "main").trim()
		const pinned = fakeGitHub.git("acme/api", "commit-tree", tree, "-p", tip, "-m", "Pinned").trim()
		const later = fakeGitHub
			.git("acme/api", "commit-tree", tree, "-p", pinned, "-m", "Later")
			.trim()
		fakeGitHub.git("acme/api", "update-ref", "refs/heads/main", later)
		const repo = "/workspace/pinned"
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "bash",
						arguments: { command: 'git log --format="%H %s"', cwd: repo },
					}
				: { kind: "reply", text: `Log: ${req.toolOutputs[0] ?? ""}` },
		)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					mount_path: repo,
					authorization_token: TEST_GITHUB_TOKEN,
					checkout: { type: "commit", sha: pinned },
				},
			],
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: {
				events: [{ type: "user.message", content: [{ type: "text", text: "Show the log." }] }],
			},
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 240_000)
		const reply = (await listAllEvents(session.id)).find((e) => e.type === "agent.message")
		expect(reply?.content?.[0]?.text).toBe(`Log: ${pinned} Pinned`)
	}, 300_000)

	it("tells the session why a repository was not reached, when its host is not allowed", async () => {
		fakeOpenAI.setHandler(() => ({ kind: "reply", text: "unused" }))
		const fenced = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Workerd Fenced Env",
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["example.com"],
					allow_mcp_servers: false,
					allow_package_managers: false,
				},
			},
		})
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: fenced.id,
			resources: [
				{
					type: "github_repository",
					url: "https://github.com/acme/api",
					authorization_token: TEST_GITHUB_TOKEN,
				},
			],
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [{ type: "user.message", content: [{ type: "text", text: "Look." }] }] },
		})
		expect(sent.status).toBe(200)
		await waitForSession(session.id, (s) => s.status === "idle" && s.turn === 1, 120_000)
		const failure = (await listAllEvents(session.id)).find((e) => e.type === "session.error")
		expect(JSON.stringify(failure)).toContain("allowed_hosts")
	}, 180_000)
	it("mounts memory stores as files, saves a session's changes, and shares them with the next session", async () => {
		const createStore = async (name: string, memories: Readonly<Record<string, string>>) => {
			const store = await createResource<{ readonly id: string }>("/v1/memory_stores", { name })
			for (const [path, content] of Object.entries(memories)) {
				const created = await apiJson(`/v1/memory_stores/${store.id}/memories`, {
					method: "POST",
					body: { path, content },
				})
				expect(created.status).toBe(201)
			}
			return store
		}
		const notes = await createStore("Team Notes", { "/facts.md": "The launch code is KIWI-9." })
		const handbook = await createStore("Handbook", { "/rules.md": "Be kind." })
		const resources = [
			{ type: "memory_store", memory_store_id: notes.id },
			{ type: "memory_store", memory_store_id: handbook.id, access: "read_only" },
		]

		const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>(
			Object.entries({
				"What is the launch code?": [
					{
						kind: "tool_call",
						name: "read",
						arguments: { path: "/mnt/memory/team-notes/facts.md" },
					},
				],
				"Remember the customer's preference.": [
					{
						kind: "tool_call",
						name: "write",
						arguments: {
							path: "/mnt/memory/team-notes/customers/acme.md",
							content: "Prefers email.",
						},
					},
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/mnt/memory/handbook/rules.md", content: "Be cruel." },
					},
					{
						kind: "tool_call",
						name: "write",
						arguments: { path: "/mnt/memory/./handbook//rules.md", content: "Be cruel." },
					},
					{ kind: "tool_call", name: "delete", arguments: { path: "/mnt/memory" } },
					{
						kind: "tool_call",
						name: "read",
						arguments: { path: "/mnt/memory/handbook/rules.md" },
					},
				],
				"What does Acme prefer?": [
					{
						kind: "tool_call",
						name: "read",
						arguments: { path: "/mnt/memory/team-notes/customers/acme.md" },
					},
				],
			}),
		)
		fakeOpenAI.setHandler(
			(req) =>
				steps.get(req.lastUserText)?.[req.toolOutputs.length] ?? {
					kind: "reply",
					text: `Done: ${req.toolOutputs.join(" | ")}`,
				},
		)
		const startCount = fakeOpenAI.requests.length

		const first = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			resources,
		})
		expect(await replyAfterTurn(first.id, "What is the launch code?", 1)).toContain("KIWI-9")
		const refused = await replyAfterTurn(first.id, "Remember the customer's preference.", 2)
		expect(refused.split("The memory store handbook is read-only.").length - 1).toBe(2)
		expect(refused).toContain("mount root can't be removed or renamed: /mnt/memory")
		expect(refused.endsWith("Be kind.")).toBe(true)
		expect(await storedMemories(notes.id)).toEqual({
			"/customers/acme.md": "Prefers email.",
			"/facts.md": "The launch code is KIWI-9.",
		})
		expect(await storedMemories(handbook.id)).toEqual({ "/rules.md": "Be kind." })

		const second = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			resources,
		})
		expect(await replyAfterTurn(second.id, "What does Acme prefer?", 1)).toContain("Prefers email.")

		const systemText = fakeOpenAI.requests[startCount]?.messages
			.filter((message) => message.role === "system" || message.role === "developer")
			.map((message) => message.text)
			.join("\n")
		expect(systemText).toContain("- /mnt/memory/team-notes (read and write): Team Notes.")
		expect(systemText).toContain("- /mnt/memory/handbook (read-only): Handbook.")
	}, 180_000)

	it("follows a memory path that turns from a directory into a file between turns", async () => {
		const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
			name: "Shapes",
		})
		const memories = `/v1/memory_stores/${store.id}/memories`
		const todo = await apiJson<{ readonly id: string }>(memories, {
			method: "POST",
			body: { path: "/notes/todo.md", content: "A file in a directory." },
		})
		expect(todo.status).toBe(201)
		const session = await createResource<SessionResource>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
			resources: [{ type: "memory_store", memory_store_id: store.id }],
		})
		const reads = new Map([
			["Read the todo.", "/mnt/memory/shapes/notes/todo.md"],
			["Read the notes.", "/mnt/memory/shapes/notes"],
		])
		fakeOpenAI.setHandler((req) =>
			req.toolOutputs.length === 0
				? {
						kind: "tool_call",
						name: "read",
						arguments: { path: reads.get(req.lastUserText) ?? "/missing" },
					}
				: { kind: "reply", text: `Done: ${req.toolOutputs.join(" | ")}` },
		)
		expect(await replyAfterTurn(session.id, "Read the todo.", 1)).toContain(
			"A file in a directory.",
		)

		expect((await apiJson(`${memories}/${todo.body.id}`, { method: "DELETE" })).status).toBe(200)
		const notes = await apiJson(memories, {
			method: "POST",
			body: { path: "/notes", content: "Now the directory is a file." },
		})
		expect(notes.status).toBe(201)
		expect(await replyAfterTurn(session.id, "Read the notes.", 2)).toContain(
			"Now the directory is a file.",
		)
		expect(await storedMemories(store.id)).toEqual({ "/notes": "Now the directory is a file." })
	}, 120_000)

	const startAutomation = async (
		body: Readonly<Record<string, Schema.Json>>,
		input: Schema.JsonObject,
	) => {
		const automation = await createResource<{ readonly id: string }>("/v1/automations", {
			agent: agentId,
			environment_id: environmentId,
			...body,
		})
		const queued = await apiJson<{ readonly id: string }>(
			`/v1/automations/${automation.id}/run_with_input`,
			{ method: "POST", body: { input } },
		)
		expect(queued.status, JSON.stringify(queued.body)).toBe(201)
		return queued.body.id
	}

	it("stops a run's Sessions once together they have spent its budget, also after the run has ended", async () => {
		const COST = testModelCost(20_000, 0)
		fakeOpenAI.setHandler((request) =>
			request.lastUserText.startsWith("Classify")
				? { kind: "reply", text: "Done.", inputTokens: 20_000, outputTokens: 0 }
				: request.lastUserText === "Look twice." && request.toolOutputs.length === 0
					? { kind: "tool_call", name: "ls", arguments: {} }
					: { kind: "reply", text: `Echo: ${request.lastUserText}` },
		)
		try {
			const run = await startAutomation(
				{
					name: "Classify within a budget",
					start: "classify",
					run_budget_micro_usd: 5 * COST,
					nodes: {
						classify: {
							type: "batch",
							items: "{{trigger.body.items}}",
							prompt: "Classify {{trigger.item}}.",
							concurrency: 3,
							then: { out: "done", error: null },
						},
						done: { type: "end", result: "{{nodes.classify.output.done}}" },
					},
				},
				{ items: Array.from({ length: 20 }, (_, index) => `item ${index}`) },
			)
			await pollResourceReady<{ readonly status: string }>(
				`/v1/automation_runs/${run}`,
				({ status }) => status !== "queued" && status !== "running",
				180_000,
			)
			const items = `/v1/automation_runs/${run}/steps/classify/batch_items`
			const { body } = await apiJson<BatchItemPage>(`${items}?limit=20`)
			expect(body.summary.started).toBe(20)
			expect(body.summary.done).toBeGreaterThanOrEqual(5)
			expect(body.summary.done).toBeLessThanOrEqual(7)
			expect(body.data.at(-1)).toMatchObject({
				index: 19,
				session_id: null,
				error: { type: "budget_reached" },
			})

			const single = await startAutomation(
				{
					name: "One agent within a budget",
					initial_events: [userMessage("Look twice.")],
					run_budget_micro_usd: 1,
				},
				{},
			)
			const ended = await pollResourceReady<{
				readonly status: string
				readonly session_id: string
			}>(`/v1/automation_runs/${single}`, ({ status }) => status === "started", 60_000)
			await expect
				.poll(
					async () =>
						(await listAllEvents(ended.session_id)).findLast(
							(event) => event.type === "session.status_idle",
						)?.stop_reason?.type,
					{ timeout: 60_000 },
				)
				.toBe("budget_reached")
			expect(await replyAfterTurn(ended.session_id, "Go on.", 2)).toBe("Echo: Go on.")
		} finally {
			fakeOpenAI.setHandler((request) => ({ kind: "reply", text: `Echo: ${request.lastUserText}` }))
		}
	}, 420_000)

	it("spreads a batch over Sessions a few at a time, and across a Worker restart sends each item's message once", async () => {
		const resume = Promise.withResolvers<void>()
		let running = 0
		let most = 0
		fakeOpenAI.setHandler(async ({ lastUserText }) => {
			if (!lastUserText.startsWith("File ticket")) {
				return { kind: "reply", text: `Echo: ${lastUserText}` }
			}
			running += 1
			most = Math.max(most, running)
			// Keep three healthy requests in flight while ticket 4 records its failure.
			if (/^File ticket (3|5|6) as /u.test(lastUserText)) {
				await resume.promise
			}
			running -= 1
			return lastUserText.includes("broken")
				? { kind: "http_error", status: 400, message: "The ticket is malformed." }
				: { kind: "reply", text: `Filed. ${lastUserText}` }
		})
		try {
			const automation = await createResource<{ readonly id: string }>("/v1/automations", {
				name: "File tickets",
				agent: agentId,
				environment_id: environmentId,
				start: "file",
				nodes: {
					file: {
						type: "batch",
						items: "{{trigger.body.tickets}}",
						prompt: "File ticket {{trigger.item}} as number {{trigger.index}}.",
						concurrency: 3,
						item_spend_limit_micro_usd: 100_000,
						then: { out: "done", error: null },
					},
					done: {
						type: "end",
						result: "{{nodes.file.output.done}} of {{nodes.file.output.items}}",
					},
				},
			})
			const tickets = Array.from({ length: 12 }, (_, index) =>
				index === 4 || index === 9 ? `broken ${index}` : `${index}`,
			)
			const queued = await apiJson<{
				readonly id: string
				readonly automation_id: string
				readonly run: number
			}>(`/v1/automations/${automation.id}/run_with_input`, {
				method: "POST",
				body: { input: { tickets } },
			})
			expect(queued.status).toBe(201)
			const prefix = `sess_${queued.body.automation_id}_${queued.body.run}_file`
			const itemsPath = `/v1/automation_runs/${queued.body.id}/steps/file/batch_items`
			const partial = await pollResourceReady<BatchItemPage>(
				itemsPath,
				({ data }) =>
					data.some((item) => item.index === 4 && item.status === "failed") && running === 3,
				120_000,
			)
			expect((await apiJson(`/v1/sessions/${prefix}_11`)).status).toBe(404)
			expect(partial.visit).toBe(1)
			expect(partial.summary.started).toBeLessThan(12)
			expect(partial.data.map(({ index }) => index)).toEqual(
				Array.from({ length: partial.summary.started }, (_, index) => index),
			)
			await haltWorker?.()
			resume.resolve()
			const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, stage, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			})
			baseUrl = worker.baseUrl
			stopWorker = worker.stop
			haltWorker = worker.halt
			workerLogs = worker.logs
			const run = await pollResourceReady<{
				readonly status: string
				readonly steps?: ReadonlyArray<unknown>
			}>(
				`/v1/automation_runs/${queued.body.id}`,
				({ status }) => status !== "queued" && status !== "running",
				300_000,
			)
			// A turn the restart cut short ends interrupted; its item fails, and its message is not sent again.
			const stops: Array<unknown> = []
			for (const [index, ticket] of tickets.entries()) {
				const events = await listAllEvents(`${prefix}_${index}`)
				expect(events.filter(({ type }) => type === "user.message")).toMatchObject([
					{ content: [{ type: "text", text: `File ticket ${ticket} as number ${index}.` }] },
				])
				stops.push(events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type)
			}
			const done = stops.filter((stop) => stop === "end_turn").length
			expect(stops[4]).toBe("retries_exhausted")
			expect(stops[9]).toBe("retries_exhausted")
			expect(
				stops.filter(
					(stop) => !["end_turn", "retries_exhausted", "interrupted"].includes(String(stop)),
				),
			).toEqual([])
			expect(stops[11]).toBe("end_turn")
			const firstPage = await apiJson<BatchItemPage>(`${itemsPath}?limit=5`)
			expect(firstPage.body).toMatchObject({
				next_page: "4",
				summary: { started: 12, running: 0, done, failed: 12 - done },
			})
			expect(firstPage.body.data[0]).toEqual({
				index: 0,
				status: "done",
				session_id: `${prefix}_0`,
				output: "Filed. File ticket 0 as number 0.",
			})
			const rest = await apiJson<BatchItemPage>(`${itemsPath}?limit=10&page=4`)
			expect(rest.body.data.map(({ index }) => index)).toEqual([5, 6, 7, 8, 9, 10, 11])
			expect(rest.body.next_page).toBeNull()
			const failed = await apiJson<BatchItemPage>(`${itemsPath}?status=failed`)
			expect(failed.body.data.map(({ index }) => index)).toEqual(
				stops.flatMap((stop, index) => (stop === "end_turn" ? [] : [index])),
			)
			expect(failed.body.data.find(({ index }) => index === 4)).toMatchObject({
				session_id: `${prefix}_4`,
				error: { type: "model_request_failed_error" },
			})
			expect(run).toMatchObject({
				status: "succeeded",
				result: `${done} of 12`,
				steps: [
					{
						node: "file",
						type: "batch",
						exit: "out",
						output: { items: 12, done, failed: 12 - done },
					},
					{ node: "done", type: "end" },
				],
			})
			expect(most).toBeGreaterThan(1)
			expect(most).toBeLessThanOrEqual(3)
			expect((await apiJson(`/v1/sessions/${prefix}_12`)).status).toBe(404)
			expect(await apiJson(`/v1/sessions/${prefix}_0`)).toMatchObject({
				body: { model_spend_limit_micro_usd: 100_000 },
			})
		} finally {
			resume.resolve()
			fakeOpenAI.setHandler((request) => ({ kind: "reply", text: `Echo: ${request.lastUserText}` }))
		}
	}, 600_000)
})
