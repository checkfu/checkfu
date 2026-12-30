import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { SendSessionEventsResponse } from "@checkfu/sdk/Api"
import { expect } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { SessionResource, SessionEventItem } from "./WorkerdStack.ts"
import {
	TEST_GITHUB_TOKEN,
	AUTH_HEADERS,
	sleep,
	parseResponseJson,
	startAlchemyDev,
	apiAt,
} from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

export interface SavedOutputs {
	readonly turn: number
	readonly status: string
	readonly files: ReadonlyArray<{
		readonly id: string
		readonly size: number
		readonly sha256: string
		readonly content_type: string
		readonly origin: { readonly path: string; readonly turn: number }
	}>
	readonly skipped: ReadonlyArray<{ readonly path: string; readonly reason: string }>
}

export const savedPaths = (saved: SavedOutputs) => saved.files.map((file) => file.origin.path)

export const historyMessages = (events: ReadonlyArray<SessionEventItem>) =>
	events.flatMap(({ type, content }) =>
		type === "user.message" || type === "agent.message" ? [{ type, content }] : [],
	)

export const piSessionHelpers = (at: {
	readonly baseUrl: () => string
	readonly agentId: () => string
	readonly environmentId: () => string
	readonly workspace?: string
}) => {
	const scope = at.workspace === undefined ? undefined : { [WORKSPACE_HEADER]: at.workspace }
	const { apiFetch, apiJson } = apiAt(at.baseUrl, scope)

	const pollResourceReady = async <T>(
		resourcePath: string,
		predicate?: (resource: T) => boolean,
		timeoutMs = 15_000,
		signal?: AbortSignal,
	): Promise<T> => {
		const deadline = Date.now() + timeoutMs
		let retriedReset = false
		let lastStatus = 0
		let lastRaw = ""
		while (Date.now() < deadline) {
			signal?.throwIfAborted()
			let res: Response
			try {
				res = await apiFetch(resourcePath, { signal })
				lastRaw = await res.text()
			} catch (error) {
				signal?.throwIfAborted()
				const cause = error instanceof TypeError ? error.cause : undefined
				if (
					retriedReset ||
					!(cause instanceof Error) ||
					!("code" in cause) ||
					(cause.code !== "ECONNRESET" && cause.code !== "UND_ERR_SOCKET")
				) {
					throw error
				}
				retriedReset = true
				continue
			}
			lastStatus = res.status
			if (res.status === 200) {
				const parsed = parseResponseJson<T>("GET", resourcePath, res.status, lastRaw)
				if (predicate === undefined || predicate(parsed)) {
					return parsed
				}
			} else if (res.status !== 404 && res.status !== 503) {
				throw new Error(`GET ${resourcePath} failed (status=${res.status}): ${lastRaw}`)
			}
			await sleep(100)
		}
		throw new Error(`Timed out waiting for ${resourcePath} (lastStatus=${lastStatus}): ${lastRaw}`)
	}

	/** The session a delivered run starts, read from the run once its workflow reaches an agent step. */
	const runSession = async (runId: string, timeoutMs = 30_000, signal?: AbortSignal) => {
		const run = await pollResourceReady<{ readonly session_id: string | null }>(
			`/v1/automation_runs/${runId}`,
			(resource) => resource.session_id !== null,
			timeoutMs,
			signal,
		)
		if (run.session_id === null) {
			throw new Error(`Run ${runId} started no session.`)
		}
		return run.session_id
	}

	const createResource = async <T extends { readonly id: string }>(
		collectionPath: string,
		body: unknown,
		options?: { readonly retryTransient503?: boolean; readonly timeoutMs?: number },
	): Promise<T> => {
		const maxAttempts = options?.retryTransient503 === true ? 10 : 1
		let lastError = ""
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			const res = await apiFetch(collectionPath, {
				method: "POST",
				body,
			})
			const raw = await res.text()
			if (res.status === 201) {
				return parseResponseJson<T>("POST", collectionPath, res.status, raw)
			}
			if (res.status === 202) {
				const pending = parseResponseJson<{ readonly id?: unknown }>(
					"POST",
					collectionPath,
					res.status,
					raw,
				)
				if (typeof pending.id !== "string" || pending.id.length === 0) {
					throw new Error(`POST ${collectionPath} returned 202 without id: ${raw}`)
				}
				return pollResourceReady<T>(
					`${collectionPath}/${encodeURIComponent(pending.id)}`,
					undefined,
					options?.timeoutMs,
				)
			}
			lastError = `POST ${collectionPath} failed (status=${res.status}): ${raw}`
			if (res.status === 503 && attempt + 1 < maxAttempts) {
				await sleep(200)
				continue
			}
			throw new Error(lastError)
		}
		throw new Error(lastError)
	}

	const createSession = (): Promise<SessionResource> =>
		createResource<SessionResource>("/v1/sessions", {
			agent: at.agentId(),
			environment_id: at.environmentId(),
		})

	const waitForSession = (
		sessionId: string,
		predicate: (session: SessionResource) => boolean,
		timeoutMs = 20_000,
		signal?: AbortSignal,
	): Promise<SessionResource> =>
		pollResourceReady<SessionResource>(
			`/v1/sessions/${encodeURIComponent(sessionId)}`,
			predicate,
			timeoutMs,
			signal,
		)

	const allPages = async <Item>(
		path: string,
		query = new URLSearchParams(),
	): Promise<ReadonlyArray<Item>> => {
		const items: Array<Item> = []
		const visited = new Set<string>()
		for (;;) {
			const location = query.size > 0 ? `${path}?${query}` : path
			const response = await apiJson<{
				readonly data: ReadonlyArray<Item>
				readonly next_page: string | null
			}>(location)
			expect(response.status, `GET ${location}`).toBe(200)
			items.push(...response.body.data)
			const next = response.body.next_page
			if (next === null) {
				return items
			}
			if (typeof next !== "string" || next.length === 0 || visited.has(next)) {
				throw new Error(`Invalid continuation from GET ${location}.`)
			}
			visited.add(next)
			query.set("page", next)
		}
	}

	const listAllEvents = (sessionId: string) =>
		allPages<SessionEventItem>(
			`/v1/sessions/${sessionId}/events`,
			new URLSearchParams({ limit: "100" }),
		)

	const storedMemories = async (storeId: string): Promise<Record<string, string>> => {
		const path = `/v1/memory_stores/${storeId}/memories`
		const listed = await allPages<{ readonly id: string; readonly path: string }>(path)
		const contents: Record<string, string> = {}
		for (const entry of listed) {
			const location = `${path}/${entry.id}`
			const memory = await apiJson<{ readonly content: string }>(location)
			expect(memory.status, `GET ${location}`).toBe(200)
			contents[entry.path] = memory.body.content
		}
		return contents
	}

	const replyAfterTurn = async (sessionId: string, text: string, number: number) => {
		const path = `/v1/sessions/${sessionId}/events`
		const sent = await apiJson<typeof SendSessionEventsResponse.Encoded>(path, {
			method: "POST",
			body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
		})
		expect(sent.status).toBe(200)
		const event = sent.body.data[0]
		if (event?.type !== "user.message" || event.turn !== number) {
			throw new Error(`Expected a user message receipt for Session ${sessionId} turn ${number}.`)
		}
		await waitForSession(sessionId, (s) => s.status === "idle" && s.turn === number, 240_000)
		let reply: string | undefined
		await expect
			.poll(
				async () => {
					const query = new URLSearchParams({ order: "desc", limit: "100" })
					for (const type of ["session.status_idle", "agent.message", "user.message"]) {
						query.append("types[]", type)
					}
					let finished = false
					let lastMessage: SessionEventItem | undefined
					for (;;) {
						const page = await apiJson<{
							readonly data: ReadonlyArray<SessionEventItem>
							readonly next_page: string | null
						}>(`${path}?${query}`)
						expect(page.status).toBe(200)
						for (const recorded of page.body.data) {
							if (recorded.id === event.id) {
								if (!finished) {
									return undefined
								}
								reply = lastMessage?.content?.[0]?.text ?? ""
								return reply
							}
							if (recorded.type === "session.status_idle" && recorded.turn === number) {
								finished ||= recorded.stop_reason?.type !== "requires_action"
							}
							if (finished && recorded.type === "agent.message") {
								lastMessage ??= recorded
							}
						}
						if (page.body.next_page === null) {
							return undefined
						}
						query.set("page", page.body.next_page)
					}
				},
				{ timeout: 20_000, message: `Wait for Session ${sessionId} turn ${number} in history` },
			)
			.toBeTypeOf("string")
		return reply ?? ""
	}

	const outputsAt = async (sessionId: string, turn: number): Promise<SavedOutputs> => {
		const deadline = Date.now() + 30_000
		for (;;) {
			const current = await apiJson<SavedOutputs>(`/v1/sessions/${sessionId}/outputs`)
			expect(current.status).toBe(200)
			if (current.body.turn >= turn || Date.now() > deadline) {
				return current.body
			}
			await sleep(100)
		}
	}
	const fileBytes = async (fileId: string) => {
		const response = await apiFetch(`/v1/files/${fileId}/content`)
		expect(response.status).toBe(200)
		return Buffer.from(await response.arrayBuffer())
	}

	const uploadFile = (
		query: string,
		bytes: Uint8Array<ArrayBuffer>,
		headers: Record<string, string> = {},
	) =>
		fetch(`${at.baseUrl()}/v1/files?${query}`, {
			method: "POST",
			headers: {
				...AUTH_HEADERS,
				...scope,
				"content-type": "application/octet-stream",
				"content-length": String(bytes.byteLength),
				...headers,
			},
			body: bytes,
		})

	return {
		apiFetch,
		apiJson,
		pollResourceReady,
		runSession,
		createResource,
		createSession,
		waitForSession,
		listAllEvents,
		storedMemories,
		replyAfterTurn,
		outputsAt,
		fileBytes,
		uploadFile,
	}
}

export const PI_WORKER_STARTUP_TIMEOUT_MS = 600_000

export const startPiSessionStack = async (options?: {
	readonly waitForApply?: boolean
	readonly webhookEgressUrl?: string
	readonly signal?: AbortSignal
	readonly logs?: Array<string>
}) => {
	const cleanup: Array<() => Promise<void>> = []
	try {
		const fakeOpenAI = await startFakeOpenAIResponsesServer((req) => ({
			kind: "reply",
			text: `Echo: ${req.lastUserText}`,
			inputTokens: 17,
			outputTokens: 9,
		}))
		cleanup.push(() => fakeOpenAI.close())
		const fakeGitHub = await startFakeGitHubServer([
			{ name: "acme/api", files: { "README.md": "# Acme API\n" }, token: TEST_GITHUB_TOKEN },
			{ name: "acme/secret", files: { "KEYS.md": "do not read\n" }, token: "ghp_another_token" },
		])
		cleanup.push(() => fakeGitHub.close())
		const worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, undefined, {
			startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			...options,
		})
		cleanup.push(() => worker.stop())
		const { createResource } = piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => "",
			environmentId: () => "",
		})
		const agent = await createResource<{ readonly id: string }>(
			"/v1/agents",
			{
				name: "Workerd Test Agent",
				model: TEST_MODEL,
				system: "Remember facts from earlier turns.",
			},
			{ retryTransient503: true },
		)
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Workerd Test Env",
		})
		return { fakeOpenAI, fakeGitHub, worker, agentId: agent.id, environmentId: environment.id }
	} catch (error) {
		await Promise.allSettled(cleanup.reverse().map(async (stop) => stop()))
		throw error
	}
}
