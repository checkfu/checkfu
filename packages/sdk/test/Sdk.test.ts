import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { isUint8Array } from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import {
	AgentResource,
	CreateSessionBody,
	RequestValidation,
	SessionResource,
	SessionEventPreview,
	SessionStatusRunningEvent,
} from "../src/Api.ts"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_SESSION_BODY_BYTES,
	MAX_SESSION_INITIAL_MESSAGES_BYTES,
} from "../src/Limits.ts"
import {
	ArtifactId,
	AutomationId,
	MAX_SESSION_INITIAL_EVENTS,
	PublicationAddress,
	isSinglePathSegment,
} from "../src/Schemas.ts"
import { INTERNAL_EFFECT_RUNTIME } from "../src/Client.ts"
import {
	executePaginatedPromise,
	executeSseStreamPromise,
	executeUnaryPromise,
	makePromiseSdkRuntime,
} from "../src/PromiseRuntime.ts"
import { attachPendingReadiness } from "../src/Runtime.ts"
import { accumulateSessionEvent } from "../src/SessionEventPreview.ts"
import type { StreamSseOptions } from "../src/Sse.ts"
import {
	DEFAULT_API_URL,
	computeRetryDelayMs,
	makeAuthorizedHttpClient,
	parseRetryAfterMs,
} from "../src/Transport.ts"
import {
	APIConnectionError,
	APIConnectionTimeoutError,
	APIError,
	APIPromise,
	APIUserAbortError,
	AuthenticationError,
	BadRequestError,
	Checkfu,
	CheckfuApi,
	CheckfuClient,
	CheckfuConfigError,
	CheckfuError,
	ConflictError,
	EffectAgentsResource,
	EffectSessionsEventsResource,
	EventStream,
	EventStreamPromise,
	InternalServerError,
	NotFoundError,
	PaginationCursorCycleError,
	PayloadTooLargeError,
	PermissionDeniedError,
	RateLimitError,
	SDK_OPERATION_BINDINGS,
	ServiceUnavailableError,
	UnexpectedStatusError,
	UnprocessableEntityError,
	UnsupportedMediaTypeError,
	isAPIError,
	isPendingResource,
	normalizeApiUrl,
	resumeToolCalls,
	streamApiSse,
	streamSessionEvents,
} from "../src/index.ts"
import type {
	ApplicationToolStore,
	ApplicationToolRecord,
	BodyOf,
	JsonResultOf,
	JsonSessionEvent,
	Op,
	PendingArtifact,
	PendingArtifactVersion,
	ResultOf,
} from "../src/index.ts"

const retryAfterNow = Date.UTC(2026, 11, 2)

it.each(["-1", " -0.5 ", "-12", "-1e2"])(
	"falls back to backoff for negative Retry-After %s",
	(header) => {
		const hint = parseRetryAfterMs({ "retry-after": header }, retryAfterNow)
		expect(hint).toBeUndefined()
		expect(computeRetryDelayMs(0, hint, 1)).toBe(500)
	},
)

it("retains valid Retry-After delay forms and millisecond precedence", () => {
	const base = Date.UTC(1994, 10, 6, 8, 49, 36)
	for (const [value, delay] of [
		["0", 0],
		["0.5", 500],
		["1", 1000],
		["1000", 60_000],
		["Sun, 06 Nov 1994 08:49:35 GMT", 0],
		["Sun, 06 Nov 1994 08:49:37 GMT", 1000],
		["Sunday, 06-Nov-94 08:49:37 GMT", 1000],
	] as const) {
		expect(parseRetryAfterMs({ "retry-after": value }, base), value).toBe(delay)
	}
	expect(
		parseRetryAfterMs(
			{ "retry-after": "Sun Nov  6 08:49:37 1994" },
			new Date(1994, 10, 6, 8, 49, 36).getTime(),
		),
	).toBe(1000)
	expect(parseRetryAfterMs({ "retry-after": "someday" }, base)).toBeUndefined()
	expect(parseRetryAfterMs({ "retry-after-ms": "7.5", "retry-after": "1" }, base)).toBe(7.5)
	expect(parseRetryAfterMs({ "retry-after-ms": "999999", "retry-after": "0" }, base)).toBe(60_000)
	expect(parseRetryAfterMs({ "retry-after-ms": "-1", "retry-after": "0.5" }, base)).toBe(500)
	expect(
		parseRetryAfterMs(
			{ "retry-after-ms": "invalid", "retry-after": "Sun, 06 Nov 1994 08:49:37 GMT" },
			base,
		),
	).toBe(1000)
})

describe("stable JSON retry", () => {
	it.each(["promise", "effect"] as const)(
		"rejects an unencodable idempotency header before the %s transport can retry",
		async (facade) => {
			const attempts: Array<{ key: string | null; body: string }> = []
			let adapterCalls = 0
			const fetch: typeof globalThis.fetch = async (input, init) => {
				adapterCalls++
				const request = toWebRequest(input, init)
				attempts.push({ key: request.headers.get("idempotency-key"), body: await request.text() })
				if (attempts.length === 1) {
					throw new TypeError("The connection closed after sending the request.")
				}
				return jsonResponse(sampleAgent(), 201)
			}
			const config = { apiKey: "ck_test", baseUrl: "http://localhost:1337", fetch, maxRetries: 1 }
			const body = { name: "Stable key", model: "fixture-model" }
			const check = async (
				create: (options?: {
					idempotencyKey?: string
					headers?: Readonly<Record<string, string>>
				}) => Promise<void>,
			) => {
				for (const options of [
					{ idempotencyKey: "business-界" },
					{ idempotencyKey: "business\u007fkey" },
					{
						headers: { "IdEmPoTeNcY-kEy": "business\u0001key" },
						idempotencyKey: "valid-but-overridden",
					},
				]) {
					const result = create(options)
					await expect(result).rejects.toBeInstanceOf(BadRequestError)
					await expect(result).rejects.toThrow(
						/^Invalid idempotencyKey: must be valid text for an HTTP header\.$/,
					)
				}
				expect(adapterCalls).toBe(0)
				await create()
				expect(adapterCalls).toBe(2)
				expect(attempts[0]?.key).toMatch(/^sdk_[0-9a-f]{24}$/)
				expect(attempts[1]).toEqual(attempts[0])
				expect(attempts[0]?.body).toBe(JSON.stringify(body))
			}
			if (facade === "promise") {
				const client = new Checkfu(config)
				try {
					await check(async (options) => {
						await client.agents.create(body, options)
					})
				} finally {
					await client.close()
				}
			} else {
				const runtime = ManagedRuntime.make(CheckfuClient.layerFetch(config))
				try {
					await check((options) =>
						runtime.runPromise(
							Effect.asVoid(
								Effect.flatMap(CheckfuClient, (client) => client.agents.create(body, options)),
							),
						),
					)
				} finally {
					await runtime.dispose()
				}
			}
		},
	)

	it.each(["promise", "effect"] as const)(
		"replays an eligible unkeyed write with the original encoded body in %s",
		async (facade) => {
			const firstRequest = Promise.withResolvers<void>()
			const retry = Promise.withResolvers<void>()
			const original = {
				type: "webhook" as const,
				automation_id: AutomationId.make("aut_original"),
			}
			const draft = { ...original }
			const editedId = AutomationId.make("aut_edited")
			const writes: Array<{ readonly body: string; readonly key: string | null }> = []
			const id = "inb_000000000000000000000001"
			const receipt = {
				...original,
				id,
				path: `/v1/incoming/${id}`,
				signing_secret: "fixture",
			}
			const fetch: typeof globalThis.fetch = async (input, init) => {
				const request = toWebRequest(input, init)
				writes.push({ body: await request.text(), key: request.headers.get("idempotency-key") })
				if (writes.length === 1) {
					firstRequest.resolve()
					await retry.promise
					return jsonResponse(
						{
							type: "error",
							error: { type: "rate_limit_error", message: "Retry." },
							request_id: "req_retry",
						},
						429,
						{ "retry-after": "0" },
					)
				}
				return jsonResponse(
					{ ...receipt, automation_id: writes.length === 2 ? original.automation_id : editedId },
					201,
				)
			}
			const options = { apiKey: "ck_test", baseUrl: "http://localhost:1337", maxRetries: 1, fetch }
			const promise = new Checkfu(options)
			try {
				const run =
					facade === "promise"
						? () => promise.inboundBindings.create(draft).withResponse()
						: () =>
								Effect.runPromise(
									Effect.flatMap(CheckfuClient, (client) =>
										client.inboundBindings.create(draft, { withResponse: true }),
									).pipe(Effect.provide(CheckfuClient.layerFetch(options))),
								)
				const inFlight = run()
				await firstRequest.promise
				draft.automation_id = editedId
				retry.resolve()
				expect(await inFlight).toMatchObject({ data: receipt, status: 201 })
				expect(writes).toEqual(
					Array.from({ length: 2 }, () => ({ body: JSON.stringify(original), key: null })),
				)
				expect(await run()).toMatchObject({ data: { automation_id: "aut_edited" }, status: 201 })
				expect(writes[2]).toEqual({ body: JSON.stringify(draft), key: null })
			} finally {
				retry.resolve()
				await promise.close()
			}
		},
	)

	it("keeps private replay bytes when custom fetch edits the body after each send", async () => {
		const sent: Array<{ readonly key: string | null; readonly body: unknown }> = []
		const client = new Checkfu({
			apiKey: "ck_test",
			baseUrl: "http://localhost:1337",
			maxRetries: 2,
			fetch: async (input, init) => {
				const request = toWebRequest(input, init)
				sent.push({ key: request.headers.get("idempotency-key"), body: await request.json() })
				if (sent.length < 3) {
					const bytes = init?.body
					if (!isUint8Array(bytes)) {
						throw new Error("Expected the encoded request bytes.")
					}
					bytes.set(new TextEncoder().encode('{"name":"Modified","model":"fixture-model"}'))
					return jsonResponse({ error: { message: "Retry." } }, 503, { "retry-after-ms": "1" })
				}
				return jsonResponse(sampleAgent(), 201)
			},
		})
		const body = { name: "Original", model: "fixture-model" }
		try {
			await client.agents.create(body, { idempotencyKey: "stable-bytes" })
			expect(sent).toEqual(Array.from({ length: 3 }, () => ({ key: "stable-bytes", body })))
		} finally {
			await client.close()
		}
	})

	it("keeps the Promise Agent draft and explicit key stable across attempts", async () => {
		const firstRequest = Promise.withResolvers<void>()
		const retry = Promise.withResolvers<void>()
		const writes: Array<{ readonly key: string | null; readonly body: unknown }> = []
		const client = new Checkfu({
			apiKey: "ck_test",
			baseUrl: "http://localhost:1337",
			maxRetries: 1,
			fetch: async (input, init) => {
				const request = toWebRequest(input, init)
				writes.push({ key: request.headers.get("idempotency-key"), body: await request.json() })
				if (writes.length === 1) {
					firstRequest.resolve()
					await retry.promise
					return jsonResponse({ error: { message: "Retry." } }, 503, { "retry-after": "0" })
				}
				return jsonResponse(sampleAgent(), 201)
			},
		})
		const url = "https://TOOLS.example.test:443/mcp#client"
		const server = { type: "url" as const, name: "tools", url }
		const draft = {
			name: "Review v1",
			model: "fixture-model",
			description: "Original",
			mcp_servers: [server],
		}
		const original = {
			...draft,
			mcp_servers: [{ ...server }],
		}
		const creating = client.agents.create(draft, { idempotencyKey: "create-review" }).withResponse()
		try {
			await firstRequest.promise
			draft.name = "Review v2"
			draft.description = "Edited"
			server.url = "https://new.example.test/mcp"
			retry.resolve()
			expect((await creating).status).toBe(201)
			expect(writes).toEqual([
				{
					key: "create-review",
					body: original,
				},
				{
					key: "create-review",
					body: original,
				},
			])
		} finally {
			retry.resolve()
			await client.close()
		}
	})

	it.live("owns nested Effect event batches and takes a fresh snapshot on a new execution", () =>
		Effect.gen(function* () {
			const input = { type: "text" as const, text: "Original message" }
			const draft = { events: [{ type: "user.message" as const, content: [input] }] }
			const writes: Array<{ readonly key: string | null; readonly body: unknown }> = []
			const fetch: typeof globalThis.fetch = async (url, init) => {
				const request = toWebRequest(url, init)
				writes.push({ key: request.headers.get("idempotency-key"), body: await request.json() })
				if (writes.length === 1) {
					input.text = "Edited message"
					return jsonResponse({ error: { message: "Retry." } }, 503, { "retry-after": "0" })
				}
				return jsonResponse({ data: [] })
			}
			yield* Effect.gen(function* () {
				const client = yield* CheckfuClient
				const send = client.sessions.events.send("sess_test", draft)
				yield* send
				yield* send
			}).pipe(
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test",
						baseUrl: "http://localhost:1337",
						maxRetries: 1,
						fetch,
					}),
				),
			)
			const [first, replay, later] = writes
			const batch = (text: string) => ({
				events: [{ type: "user.message", content: [{ type: "text", text }] }],
			})
			expect(writes).toHaveLength(3)
			expect(first?.body).toEqual(batch("Original message"))
			expect(replay).toEqual(first)
			expect(first?.key).toBeTypeOf("string")
			expect(later?.key).toBeTypeOf("string")
			expect(later?.key).not.toBe(first?.key)
			expect(later?.body).toEqual(batch("Edited message"))
		}),
	)

	it.live("replays a validated credential-bearing write and omits absent fields", () =>
		Effect.gen(function* () {
			const token = "fixture-private-repo-token"
			const repository = {
				type: "github_repository" as const,
				url: "https://github.com/example/demo",
				authorization_token: token,
			}
			const draft = { agent: "agent_test", environment_id: "env_test", resources: [repository] }
			const checks: Array<{ readonly saved: boolean; readonly omitted: boolean }> = []
			const fetch: typeof globalThis.fetch = async (url, init) => {
				const request = toWebRequest(url, init)
				const body = (await request.json()) as {
					readonly resources?: ReadonlyArray<{
						readonly authorization_token?: string
						readonly access?: string
					}>
					readonly title?: string
				}
				const resource = body.resources?.[0]
				checks.push({
					saved: resource?.["authorization_token"] === token,
					omitted: resource !== undefined && !("access" in resource) && !("title" in body),
				})
				if (checks.length === 1) {
					repository.authorization_token = ""
					return jsonResponse({ error: { message: "Retry." } }, 503, { "retry-after": "0" })
				}
				return jsonResponse(sampleSession(), 201)
			}
			yield* Effect.gen(function* () {
				const client = yield* CheckfuClient
				yield* client.sessions.create(draft, { idempotencyKey: "initial" })
				const failure = yield* Effect.flip(client.sessions.create(draft, { idempotencyKey: "new" }))
				expect(failure._tag).toBe("BadRequestError")
			}).pipe(
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test",
						baseUrl: "http://localhost:1337",
						maxRetries: 1,
						fetch,
					}),
				),
			)
			expect(checks).toEqual([
				{ saved: true, omitted: true },
				{ saved: true, omitted: true },
			])
		}),
	)
	it.live("runs HTTP API client middleware on every attempt", () =>
		Effect.gen(function* () {
			const observed: Array<number> = []
			let attempts = 0
			const fetch: typeof globalThis.fetch = async () => {
				attempts += 1
				return attempts === 1
					? jsonResponse({ error: { message: "Retry." } }, 503, { "retry-after": "0" })
					: jsonResponse(sampleAgent(), 201)
			}
			const middleware = HttpApiMiddleware.layerClient(RequestValidation, ({ request, next }) =>
				Effect.map(next(request), (response) => {
					observed.push(response.status)
					const source = HttpClientResponse.toWeb(response)
					if (source._tag !== "Some") {
						throw new Error("Expected the fetch response.")
					}
					const web = source.value
					const headers = new Headers(web.headers)
					headers.set("request-id", "through-client-middleware")
					return HttpClientResponse.fromWeb(
						request,
						new Response(web.body, { status: web.status, headers }),
					)
				}),
			)
			const response = yield* Effect.gen(function* () {
				const client = yield* CheckfuClient
				return yield* client.agents.create(
					{ name: "Reviewed", model: "fixture-model" },
					{ withResponse: true },
				)
			}).pipe(
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test",
						baseUrl: "http://localhost:1337",
						maxRetries: 1,
						fetch,
					}).pipe(Layer.provide(middleware)),
				),
			)
			expect(observed).toEqual([503, 201])
			expect(response.requestId).toBe("through-client-middleware")
		}),
	)
})

const ISO_NOW = "2026-11-23T18:00:00.000Z"

const expectNotCallable =
	<Fn>(_fn: Fn) =>
	<Args extends ReadonlyArray<unknown>>(
		..._check: Fn extends (...args: Args) => void ? [never] : []
	): void => {}

const toWebRequest = (input: RequestInfo | URL, init?: RequestInit): Request =>
	new Request(input, init)

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"request-id": "req_test_123",
			...headers,
		},
	})

const apiErrorBody = (
	type:
		| "invalid_request_error"
		| "authentication_error"
		| "not_found_error"
		| "conflict_error"
		| "payload_too_large"
		| "unsupported_media_type"
		| "rate_limit_error"
		| "internal_error"
		| "service_unavailable",
	message: string,
	extra?: {
		readonly accepted?: ReadonlyArray<unknown>
		readonly failed_index?: number
		readonly unconfirmed_index?: number
	},
) => ({
	type: "error",
	error: { type, message },
	request_id: "req_err_456",
	...extra,
})

const sampleAgent = (overrides?: {
	readonly id?: string
	readonly version?: number
	readonly name?: string
	readonly archived_at?: string | null
}) => ({
	id: "agent_1",
	type: "agent" as const,
	metadata: {},
	harness: "pi" as const,
	mcp_servers: [],
	tools: [],
	version: 1,
	name: "Assistant",
	model: { id: "gpt-6.2-sol" },
	system: "Be concise.",
	description: null,
	created_at: ISO_NOW,
	updated_at: ISO_NOW,
	archived_at: null,
	...overrides,
})

const sampleAutomation = (overrides?: {
	readonly id?: string
	readonly status?: "active" | "paused" | "archived"
	readonly archived_at?: string | null
}) => ({
	id: "auto_1",
	type: "automation" as const,
	metadata: {},
	name: "Morning report",
	description: null,
	agent: { id: "agent_1", version: 1 },
	environment_id: "env_1",
	initial_events: [
		{ type: "user.message" as const, content: [{ type: "text" as const, text: "Report." }] },
	],
	schedule: { type: "cron" as const, expression: "0 9 * * *", timezone: "UTC" },
	status: "active" as const,
	pause_reason: null,
	revision: 1,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	run_count: 0,
	last_run_at: null,
	upcoming_runs_at: [],
	created_at: ISO_NOW,
	updated_at: ISO_NOW,
	archived_at: null,
	...overrides,
})

const sampleEnvironment = (overrides?: {
	readonly id?: string
	readonly version?: number
	readonly name?: string
	readonly archived_at?: string | null
}) => ({
	id: "env_1",
	type: "environment" as const,
	metadata: {},
	version: 1,
	name: "default",
	description: null,
	config: { type: "cloud" as const, networking: { type: "unrestricted" as const } },
	created_at: ISO_NOW,
	updated_at: ISO_NOW,
	archived_at: null,
	...overrides,
})

const sampleSession = (overrides?: {
	readonly id?: string
	readonly status?: "idle" | "running" | "terminated"
	readonly archived_at?: string | null
}) => ({
	id: "sess_1",
	type: "session" as const,
	mcp_server_credentials: [],
	machine_credentials: [],
	status: "idle" as const,
	agent: sampleAgent(),
	environment_id: "env_1",
	title: "Demo",
	resources: [],
	turn: 0,
	usage: { input_tokens: 0, output_tokens: 0 },
	created_at: ISO_NOW,
	updated_at: ISO_NOW,
	archived_at: null,
	...overrides,
})

const sampleArtifactFiles = [
	{ path: "index.html", sha256: "a".repeat(64), size: 14, content_type: "text/html" },
]

const sampleArtifact = (overrides?: { readonly id?: string; readonly version?: number }) => ({
	id: "art_1",
	type: "artifact" as const,
	name: "Report",
	version: 1,
	capabilities: {},
	made_from: null,
	file_count: 1,
	total_bytes: 14,
	files: sampleArtifactFiles,
	publication: null,
	created_at: ISO_NOW,
	updated_at: ISO_NOW,
	...overrides,
})

const sampleArtifactVersion = (overrides?: {
	readonly artifact_id?: string
	readonly version?: number
}) => ({
	type: "artifact_version" as const,
	artifact_id: "art_1",
	version: 1,
	capabilities: {},
	made_from: null,
	file_count: 1,
	total_bytes: 14,
	files: sampleArtifactFiles,
	publication: null,
	created_at: ISO_NOW,
	...overrides,
})

const sampleUserMessageEvent = (seq: number, text = `msg-${seq}`) => ({
	id: `evt_${seq}`,
	seq,
	type: "user.message",
	created_at: ISO_NOW,
	processed_at: ISO_NOW,
	content: [{ type: "text", text }],
})

const sampleArchivedEvent = (seq: number) => ({
	id: `evt_${seq}`,
	seq,
	type: "session.archived",
	created_at: ISO_NOW,
	processed_at: ISO_NOW,
})

const sseFrame = (event: { readonly seq: number; readonly type: string }) =>
	`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`

const trackAbortListeners = (signal: AbortSignal) => {
	const add = vi.spyOn(signal, "addEventListener")
	const remove = vi.spyOn(signal, "removeEventListener")
	return () => {
		const removed = new Set(
			remove.mock.calls.flatMap(([type, listener]) => (type === "abort" ? [listener] : [])),
		)
		return add.mock.calls.filter(([type, listener]) => type === "abort" && !removed.has(listener))
			.length
	}
}

const invalidateDuration = ({ value }: Duration.Duration) => {
	if (value._tag === "Millis") {
		value.millis = 0
	} else if (value._tag === "Nanos") {
		value.nanos = 0n
	}
}

const makeEffectLayer = (
	fetchImpl: typeof globalThis.fetch,
	config?: {
		readonly apiKey?: string
		readonly baseUrl?: string
		readonly maxRetries?: number
		readonly timeout?: number | null
		readonly defaultHeaders?: Readonly<Record<string, string | null | undefined>>
		readonly autoIdempotencyKey?: boolean
	},
) =>
	CheckfuClient.layerFetch({
		apiKey: config?.apiKey ?? "ck_test_key",
		baseUrl: config?.baseUrl ?? "http://localhost:1337",
		...(config?.maxRetries === undefined ? {} : { maxRetries: config.maxRetries }),
		...(config?.timeout === undefined ? {} : { timeout: config.timeout }),
		...(config?.defaultHeaders === undefined ? {} : { defaultHeaders: config.defaultHeaders }),
		...(config?.autoIdempotencyKey === undefined
			? {}
			: { autoIdempotencyKey: config.autoIdempotencyKey }),
		fetch: fetchImpl,
	})

it("decodes an unindexed text preview delta as the first block", () => {
	const delta = {
		type: "event_delta",
		event_id: "sevt_preview",
		delta: { type: "content_delta", content: { type: "text", text: "First" } },
	}
	const parse = Schema.decodeUnknownSync(SessionEventPreview)
	expect(parse(delta)).toEqual({
		...delta,
		delta: { ...delta.delta, index: 0 },
	})
	expect(parse({ ...delta, delta: { ...delta.delta, index: 2 } })).toMatchObject({
		delta: { index: 2 },
	})
})

it("drops an unfinished preview on interrupt or model error and keeps a committed reply", () => {
	const start = {
		type: "event_start",
		event: { type: "agent.message", id: "sevt_reply" },
	} as const
	const delta = {
		type: "event_delta",
		event_id: "sevt_reply",
		delta: { type: "content_delta", index: 0, content: { type: "text", text: "Draft" } },
	} as const
	const at = { created_at: "2026-01-01T00:00:00.000Z", processed_at: null }
	const interrupt = { ...at, type: "user.interrupt", id: "sevt_interrupt", seq: 2 } as const
	const error = {
		...at,
		type: "span.model_request_end",
		id: "sevt_span_end",
		seq: 3,
		model_request_start_id: "request",
		model_usage: { input_tokens: 1, output_tokens: 0 },
		is_error: true,
	} as const
	const reply = {
		...at,
		type: "agent.message",
		id: "sevt_reply",
		seq: 1,
		content: [{ type: "text", text: "Committed" }],
	} as const

	const preview = accumulateSessionEvent(accumulateSessionEvent(undefined, start), delta)
	expect(preview?.content[0]?.text).toBe("Draft")
	expect(accumulateSessionEvent(preview, interrupt)).toBeUndefined()
	expect(accumulateSessionEvent(preview, error)).toBeUndefined()
	const committed = accumulateSessionEvent(preview, reply)
	expect(committed?.content[0]?.text).toBe("Committed")
	expect(accumulateSessionEvent(committed, interrupt)).toBe(committed)
	expect(accumulateSessionEvent(committed, error)).toBe(committed)
	expect(accumulateSessionEvent(committed, delta)).toBe(committed)
})

describe("Resource responses", () => {
	it("documents the initial message budget and sends full-length messages in order", async () => {
		const { schema } = Schema.toJsonSchemaDocument(CreateSessionBody)
		const document = JSON.stringify(schema)
		expect(document).toContain(`"maxItems":${MAX_SESSION_INITIAL_EVENTS}`)
		expect(document).toContain(`${MAX_SESSION_INITIAL_MESSAGES_BYTES} UTF-8 bytes`)
		expect(document).toContain(`${MAX_SESSION_BODY_BYTES} UTF-8 bytes`)
		const messages = Array.from({ length: MAX_SESSION_INITIAL_EVENTS }, (_, index) =>
			`Message ${index} `.padEnd(MAX_MESSAGE_TEXT_LENGTH, "x"),
		)
		const initialEvents = (texts: ReadonlyArray<string>) =>
			texts.map((text) => ({
				type: "user.message" as const,
				content: [{ type: "text" as const, text }],
			}))
		const client = new Checkfu({
			apiKey: "ck_test_key",
			fetch: async (input, init) => {
				const request = toWebRequest(input, init)
				const body = (await request.json()) as CreateSessionBody
				const texts = (body.initial_events ?? []).map(({ content }) =>
					content.map(({ text }) => text).join("\n"),
				)
				const bytes = new TextEncoder().encode(JSON.stringify(texts)).byteLength
				if (bytes > MAX_SESSION_INITIAL_MESSAGES_BYTES) {
					return jsonResponse(
						{
							type: "error",
							request_id: "req_size",
							error: {
								type: "payload_too_large",
								message: "Initial messages exceed their byte limit.",
							},
						},
						413,
					)
				}
				expect(texts).toHaveLength(messages.length)
				expect(texts.every((text, index) => text === messages[index])).toBe(true)
				return jsonResponse(sampleSession(), 201)
			},
		})
		try {
			await expect(
				client.sessions.create({
					agent: "agent_1",
					environment_id: "env_1",
					initial_events: initialEvents(messages),
				}),
			).resolves.toMatchObject({ id: "sess_1" })
			const escaped = messages.map((text) => text.replaceAll("x", '"'))
			await expect(
				client.sessions.create({
					agent: "agent_1",
					environment_id: "env_1",
					initial_events: initialEvents(escaped),
				}),
			).rejects.toBeInstanceOf(PayloadTooLargeError)
		} finally {
			await client.close()
		}
	})
	it("requires the server and tool arrays and the session's credential bindings", () => {
		const { mcp_servers: _servers, ...withoutServers } = sampleAgent()
		const { tools: _tools, ...withoutTools } = sampleAgent()
		const { mcp_server_credentials: _credentials, ...withoutCredentials } = sampleSession()
		const readAgent = Schema.decodeUnknownSync(Schema.toCodecJson(AgentResource))
		const readSession = Schema.decodeUnknownSync(Schema.toCodecJson(SessionResource))
		expect(() => readAgent(withoutServers)).toThrow(/mcp_servers/u)
		expect(() => readAgent(withoutTools)).toThrow(/tools/u)
		expect(() => readSession(withoutCredentials)).toThrow(/mcp_server_credentials/u)
		const bound = [
			{ mcp_server_name: "docs", credential_id: "cred_1" },
			{ mcp_server_name: "files", credential_id: "cred_2", vault_id: "vlt_1" },
		]
		expect(
			readSession({ ...sampleSession(), mcp_server_credentials: bound }).mcp_server_credentials,
		).toEqual(bound)
	})
	it("requires the machine credential selection in a full Session response", () => {
		const { machine_credentials: _machine, ...missingSelection } = sampleSession()
		const readSession = Schema.decodeUnknownSync(Schema.toCodecJson(SessionResource))
		expect(() => readSession(missingSelection)).toThrow("machine_credentials")
		expect(readSession(sampleSession()).machine_credentials).toEqual([])
		const bound = [{ credential_id: "vcrd_1", vault_id: "vlt_1", env: "GH_TOKEN" }]
		expect(
			readSession({ ...sampleSession(), machine_credentials: bound }).machine_credentials,
		).toEqual(bound)
	})
	it("leaves out body fields set to undefined, as JSON does", async () => {
		const bodies: Array<unknown> = []
		const fetch: typeof globalThis.fetch = async (input, init) => {
			bodies.push(await toWebRequest(input, init).json())
			return jsonResponse(sampleSession(), 201)
		}
		const draft: BodyOf<Op<"sessions.create">> = {
			agent: { type: "agent", id: "agent_x", version: undefined },
			environment_id: "env_x",
			initial_events: undefined,
			title: null,
			resources: [
				{ type: "artifact", artifact_id: ArtifactId.make("art_left"), mount_path: undefined },
				{ type: "artifact", artifact_id: ArtifactId.make("art_right"), mount_path: "reports" },
			],
		}
		const client = new Checkfu({
			apiKey: "ck_test",
			baseUrl: "http://localhost:1337",
			maxRetries: 0,
			fetch,
		})
		try {
			await client.sessions.create({
				agent: "agent_x",
				environment_id: "env_x",
				initial_events: undefined,
				title: undefined,
			})
			await client.sessions.create(draft)
			await Effect.runPromise(
				Effect.gen(function* () {
					const sdk = yield* CheckfuClient
					yield* sdk.sessions.create(draft)
				}).pipe(Effect.provide(makeEffectLayer(fetch, { maxRetries: 0 }))),
			)
		} finally {
			await client.close()
		}
		const nested = {
			agent: { type: "agent", id: "agent_x" },
			environment_id: "env_x",
			title: null,
			resources: [
				{ type: "artifact", artifact_id: "art_left" },
				{ type: "artifact", artifact_id: "art_right", mount_path: "reports" },
			],
		}
		expect(bodies).toEqual([{ agent: "agent_x", environment_id: "env_x" }, nested, nested])
	})

	it("requires a turn number on a running status event", () => {
		const read = Schema.decodeUnknownSync(Schema.toCodecJson(SessionStatusRunningEvent))
		const event = {
			id: "evt_1",
			seq: 1,
			type: "session.status_running",
			created_at: ISO_NOW,
			processed_at: ISO_NOW,
		}
		expect(() => read(event)).toThrow(/turn/u)
		expect(read({ ...event, turn: 1 }).turn).toBe(1)
	})
})

describe("@checkfu/sdk", () => {
	describe("config & URL security", () => {
		it.effect("normalizes valid base URLs and rejects insecure or malformed URLs", () =>
			Effect.gen(function* () {
				expect(yield* normalizeApiUrl("http://localhost:1337/v1/")).toBe("http://localhost:1337")
				expect(yield* normalizeApiUrl("https://api.checkfu.dev/prefix/v1")).toBe(
					"https://api.checkfu.dev/prefix",
				)
				expect(
					yield* normalizeApiUrl("http://internal.example.test/v1", { allowInsecureHttp: true }),
				).toBe("http://internal.example.test")

				const emptyErr = yield* Effect.flip(normalizeApiUrl("   "))
				expect(emptyErr._tag).toBe("CheckfuConfigError")
				expect(emptyErr).toBeInstanceOf(CheckfuError)

				const insecureErr = yield* Effect.flip(normalizeApiUrl("http://api.checkfu.dev"))
				expect(insecureErr._tag).toBe("CheckfuConfigError")
				expect(insecureErr.message).toContain("insecure HTTP")

				const credsErr = yield* Effect.flip(normalizeApiUrl("https://user:pass@api.checkfu.dev"))
				expect(credsErr.message).toContain("credentials")

				const queryErr = yield* Effect.flip(normalizeApiUrl("https://api.checkfu.dev?foo=bar"))
				expect(queryErr.message).toContain("query")

				const schemeErr = yield* Effect.flip(normalizeApiUrl("ftp://api.checkfu.dev"))
				expect(schemeErr.message).toContain("Unsupported")
			}),
		)

		it.effect("resolves layerFromEnv using CHECKFU_API_KEY and CHECKFU_BASE_URL", () =>
			Effect.gen(function* () {
				const primary = yield* CheckfuClient
				expect(primary.baseUrl).toBe("https://base.checkfu.dev")
			}).pipe(
				Effect.provide(
					CheckfuClient.layerFromEnv().pipe(
						Layer.provide(
							Layer.mergeAll(
								FetchHttpClient.layer,
								SecureRandom.layerWebCrypto,
								ConfigProvider.layer(
									ConfigProvider.fromUnknown({
										CHECKFU_API_KEY: "ck_env_key",
										CHECKFU_BASE_URL: "https://base.checkfu.dev/v1",
									}),
								),
							),
						),
					),
				),
			),
		)

		it.effect("uses the default base URL when CHECKFU_BASE_URL is unset", () =>
			Effect.gen(function* () {
				const client = yield* CheckfuClient
				expect(client.baseUrl).toBe(DEFAULT_API_URL)
			}).pipe(
				Effect.provide(
					CheckfuClient.layerFromEnv().pipe(
						Layer.provide(
							Layer.mergeAll(
								FetchHttpClient.layer,
								SecureRandom.layerWebCrypto,
								ConfigProvider.layer(
									ConfigProvider.fromUnknown({
										CHECKFU_API_KEY: "ck_env_key",
									}),
								),
							),
						),
					),
				),
			),
		)

		it("validates Checkfu constructor config eagerly and normalizes baseUrl", () => {
			expect(() => new Checkfu({ apiKey: "   " })).toThrow(CheckfuConfigError)
			expect(() => new Checkfu({ apiKey: "ck_test", baseUrl: "invalid" })).toThrow(
				CheckfuConfigError,
			)
			expect(() => new Checkfu({ apiKey: "ck_test", maxRetries: -1 })).toThrow(CheckfuConfigError)
			expect(() => new Checkfu({ apiKey: "ck_test", timeout: 0 })).toThrow(CheckfuConfigError)

			const client = new Checkfu({
				apiKey: "ck_test",
				baseUrl: "https://api.checkfu.dev/v1/",
			})
			expect(client.baseUrl).toBe("https://api.checkfu.dev")
			void client.close()
		})
	})

	it.each([
		{
			name: "a self-link",
			transcript: [{ request: "10", received: 1, next: "10" }],
			cycle: true,
		},
		{
			name: "a cycle across two pages",
			transcript: [
				{ request: "10", received: 1, next: "11" },
				{ request: "11", received: 2, next: "10" },
			],
			cycle: true,
		},
		{
			name: "an ordinary last page",
			transcript: [
				{ request: null, received: 1, next: "11" },
				{ request: "11", received: 2, next: null },
			],
			cycle: false,
		},
	])(
		"keeps the same automatic pagination prefix for $name (cursor cycle)",
		async ({ transcript, cycle }) => {
			const fixture = () => {
				const requests: Array<string | null> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const token = new URL(toWebRequest(input, init).url).searchParams.get("page")
					const response = transcript[requests.length]
					requests.push(token)
					expect(token).toBe(response?.request)
					if (response === undefined) {
						throw new Error("The traversal requested an extra page.")
					}
					return jsonResponse({
						data: [sampleUserMessageEvent(response.received)],
						next_page: response.next,
					})
				}
				return { requests, fetch }
			}
			const expectedItems = transcript.map(({ received }) => received)
			const expectedRequests = transcript.map(({ request }) => request)
			const params = { page: transcript[0]?.request ?? undefined }

			for (const mode of ["pages", "items"] as const) {
				const promised = fixture()
				const client = new Checkfu({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch: promised.fetch,
				})
				const delivered: Array<number> = []
				try {
					const page = await client.sessions.events.list("sess_1", params)
					expect(page.data.map(({ seq }) => seq)).toEqual([expectedItems[0]])
					expect(promised.requests).toEqual([expectedRequests[0]])
					const consume = async () => {
						if (mode === "pages") {
							for await (const next of page.iterPages()) {
								delivered.push(...next.data.map(({ seq }) => seq))
							}
						} else {
							for await (const next of page) {
								delivered.push(next.seq)
							}
						}
					}
					if (cycle) {
						await expect(consume()).rejects.toBeInstanceOf(PaginationCursorCycleError)
					} else {
						await consume()
					}
					expect(delivered).toEqual(expectedItems)
					expect(promised.requests).toEqual(expectedRequests)
				} finally {
					await client.close()
				}

				const effected = fixture()
				const observed: Array<number> = []
				const outcome = await Effect.runPromise(
					Effect.gen(function* () {
						const effect = yield* CheckfuClient
						const stream =
							mode === "pages"
								? Stream.map(effect.sessions.events.listPages("sess_1", params), (page) =>
										page.data.map(({ seq }) => seq),
									)
								: Stream.map(effect.sessions.events.listStream("sess_1", params), ({ seq }) => [
										seq,
									])
						return yield* Effect.result(
							Stream.runForEach(stream, (seqs) =>
								Effect.sync(() => {
									observed.push(...seqs)
								}),
							),
						)
					}).pipe(Effect.provide(makeEffectLayer(effected.fetch))),
				)
				if (cycle) {
					expect(outcome._tag === "Failure" ? outcome.failure : null).toBeInstanceOf(
						PaginationCursorCycleError,
					)
				} else {
					expect(outcome._tag).toBe("Success")
				}
				expect(observed).toEqual(expectedItems)
				expect(effected.requests).toEqual(expectedRequests)
			}

			const early = fixture()
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: early.fetch,
			})
			try {
				const seen: Array<number> = []
				for await (const event of client.sessions.events.list("sess_1", params)) {
					seen.push(event.seq)
					break
				}
				expect(seen).toEqual([expectedItems[0]])
				expect(early.requests).toEqual([expectedRequests[0]])
			} finally {
				await client.close()
			}
			const earlyEffect = fixture()
			const first = await Effect.runPromise(
				Effect.flatMap(CheckfuClient, (effect) =>
					Stream.runCollect(Stream.take(effect.sessions.events.listStream("sess_1", params), 1)),
				).pipe(Effect.provide(makeEffectLayer(earlyEffect.fetch))),
			)
			expect(first.map(({ seq }) => seq)).toEqual([expectedItems[0]])
			expect(earlyEffect.requests).toEqual([expectedRequests[0]])
		},
	)

	describe("Effect-native CheckfuClient", () => {
		it.effect(
			"supports full resource operations, DateTime.Utc decoding, headers, and withResponse",
			() =>
				Effect.gen(function* () {
					const seen: Array<{
						readonly method: string
						readonly url: string
						readonly auth: string | null
						readonly custom: string | null
						readonly removed: string | null
						readonly idempotencyKey: string | null
					}> = []

					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						seen.push({
							method: req.method,
							url: req.url,
							auth: req.headers.get("authorization"),
							custom: req.headers.get("x-custom"),
							removed: req.headers.get("x-default-remove"),
							idempotencyKey: req.headers.get("idempotency-key"),
						})
						const url = new URL(req.url)
						if (req.method === "POST" && url.pathname === "/v1/agents") {
							return jsonResponse(sampleAgent(), 201)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_1") {
							return jsonResponse(sampleAgent())
						}
						if (req.method === "POST" && url.pathname === "/v1/agents/agent_1") {
							return jsonResponse(sampleAgent({ version: 2, name: "Renamed" }))
						}
						if (req.method === "POST" && url.pathname === "/v1/agents/agent_1/archive") {
							return jsonResponse(sampleAgent({ archived_at: ISO_NOW }))
						}
						if (req.method === "DELETE" && url.pathname === "/v1/environments/env_1") {
							return jsonResponse({ id: "env_1", type: "environment_deleted" })
						}
						if (req.method === "POST" && url.pathname === "/v1/sessions/sess_1/events") {
							return jsonResponse({
								data: [
									{
										type: "user.message",
										id: "evt_c1",
										processed_at: null,
										turn: 1,
										queued: false,
										content: [{ type: "text", text: "hi" }],
									},
									{ type: "user.interrupt", id: "evt_interrupt", processed_at: null },
								],
							})
						}
						return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const created = yield* client.agents.create(
							{ name: "Assistant", model: "gpt-6.2-sol" },
							{
								withResponse: true,
								headers: { "x-custom": "override", "x-default-remove": null },
							},
						)
						expect(created.status).toBe(201)
						expect(created.requestId).toBe("req_test_123")
						expect(isPendingResource(created.data)).toBe(false)
						if (!isPendingResource(created.data)) {
							expect(DateTime.isDateTime(created.data.created_at)).toBe(true)
							expect(DateTime.formatIso(created.data.created_at)).toBe(ISO_NOW)
						}
						expect(seen[0]?.auth).toBe("Bearer ck_test_key")
						expect(seen[0]?.custom).toBe("override")
						expect(seen[0]?.removed).toBeNull()
						expect(seen[0]?.idempotencyKey).toMatch(/^sdk_[0-9a-f]{24}$/)

						const retrieved = yield* client.agents.retrieve("agent_1")
						expect(retrieved.id).toBe("agent_1")

						const updated = yield* client.agents.update("agent_1", { version: 1, name: "Renamed" })
						expect(!isPendingResource(updated) && updated.version).toBe(2)

						const archived = yield* client.agents.archive("agent_1")
						expect(!isPendingResource(archived) && archived.archived_at !== null).toBe(true)

						const requestsBefore = seen.length
						expectNotCallable(client.agents.archive)<[number]>()
						expectNotCallable(client.agents.retrieve)<[]>()
						const looseAgents = client.agents as unknown as {
							archive(id: unknown): ReturnType<typeof client.agents.archive>
							retrieve(): ReturnType<typeof client.agents.retrieve>
						}
						const numericId = yield* Effect.flip(looseAgents.archive(123))
						const missingId = yield* Effect.flip(looseAgents.retrieve())
						expect([numericId._tag, missingId._tag]).toEqual(["BadRequestError", "BadRequestError"])
						expect(seen.length).toBe(requestsBefore)

						const deleted = yield* client.environments.delete("env_1")
						expect(deleted).toEqual({ id: "env_1", type: "environment_deleted" })

						const sent = yield* client.sessions.events.send(
							"sess_1",
							{
								events: [
									{ id: "evt_c1", type: "user.message", content: [{ type: "text", text: "hi" }] },
									{ type: "user.interrupt" },
								],
							},
							{ idempotencyKey: "explicit-key-1" },
						)
						expect(sent.data).toHaveLength(2)
						expect(sent.data[0]?.type).toBe("user.message")
						expect(sent.data[1]?.type).toBe("user.interrupt")
						expect(seen.at(-1)?.idempotencyKey).toBe("explicit-key-1")
					}).pipe(
						Effect.provide(
							makeEffectLayer(mockFetch, {
								defaultHeaders: { "x-custom": "default", "x-default-remove": "yes" },
							}),
						),
					)
				}),
		)

		it.effect(
			"maps all HTTP status codes to Data.TaggedError subclasses and preserves metadata",
			() =>
				Effect.gen(function* () {
					const cases = [
						{
							status: 400,
							body: apiErrorBody("invalid_request_error", "bad"),
							tag: "BadRequestError",
							cls: BadRequestError,
						},
						{
							status: 401,
							body: apiErrorBody("authentication_error", "unauth"),
							tag: "AuthenticationError",
							cls: AuthenticationError,
						},
						{
							status: 403,
							body: "forbidden",
							tag: "PermissionDeniedError",
							cls: PermissionDeniedError,
						},
						{
							status: 404,
							body: apiErrorBody("not_found_error", "missing"),
							tag: "NotFoundError",
							cls: NotFoundError,
						},
						{
							status: 409,
							body: apiErrorBody("conflict_error", "conflict"),
							tag: "ConflictError",
							cls: ConflictError,
						},
						{
							status: 413,
							body: apiErrorBody("payload_too_large", "too big"),
							tag: "PayloadTooLargeError",
							cls: PayloadTooLargeError,
						},
						{
							status: 415,
							body: apiErrorBody("unsupported_media_type", "bad ct"),
							tag: "UnsupportedMediaTypeError",
							cls: UnsupportedMediaTypeError,
						},
						{
							status: 429,
							body: apiErrorBody("rate_limit_error", "slow down", {
								accepted: [{ type: "user.interrupt", id: "evt_interrupt", processed_at: null }],
								failed_index: 1,
							}),
							tag: "RateLimitError",
							cls: RateLimitError,
						},
						{
							status: 500,
							body: apiErrorBody("internal_error", "boom"),
							tag: "InternalServerError",
							cls: InternalServerError,
						},
						{
							status: 503,
							body: apiErrorBody("service_unavailable", "down"),
							tag: "ServiceUnavailableError",
							cls: ServiceUnavailableError,
						},
						{
							status: 302,
							body: "",
							tag: "UnexpectedStatusError",
							cls: UnexpectedStatusError,
						},
					] as const

					for (const entry of cases) {
						const mockFetch = (async () =>
							typeof entry.body === "string"
								? new Response(entry.body, {
										status: entry.status,
										headers: { "request-id": "req_hdr_999" },
									})
								: jsonResponse(entry.body, entry.status)) as typeof globalThis.fetch

						const err = yield* Effect.gen(function* () {
							const client = yield* CheckfuClient
							return yield* Effect.flip(
								client.agents.create({ name: "A", model: "gpt-6.2-sol" }, { maxRetries: 0 }),
							)
						}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))

						expect(err._tag).toBe(entry.tag)
						expect(err).toBeInstanceOf(entry.cls)
						expect(err).toBeInstanceOf(APIError)
						expect(err).toBeInstanceOf(CheckfuError)
						if (err._tag === "RateLimitError") {
							expect(err.requestId).toBe("req_err_456")
							expect(err.requestID).toBe("req_err_456")
							expect(err.accepted).toEqual([
								{ type: "user.interrupt", id: "evt_interrupt", processed_at: null },
							])
							expect(err.failedIndex).toBe(1)
						}
					}
				}),
		)

		it.live(
			"retries 429/503 with Retry-After-Ms and reuses the same Idempotency-Key across attempts",
			() =>
				Effect.gen(function* () {
					const seenKeys: Array<string | null> = []
					let attempts = 0
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						seenKeys.push(req.headers.get("idempotency-key"))
						attempts += 1
						if (attempts === 1) {
							return jsonResponse(apiErrorBody("rate_limit_error", "rate limited"), 429, {
								"retry-after-ms": "1",
							})
						}
						if (attempts === 2) {
							return jsonResponse(apiErrorBody("service_unavailable", "retry me"), 503, {
								"retry-after-ms": "1",
							})
						}
						return jsonResponse(sampleAgent(), 201)
					}) as typeof globalThis.fetch

					const agent = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* client.agents.create({ name: "Assistant", model: "gpt-6.2-sol" })
					}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 2 })))

					expect(attempts).toBe(3)
					expect(seenKeys[0]).toBeTruthy()
					expect(seenKeys).toEqual([seenKeys[0], seenKeys[0], seenKeys[0]])
					expect(isPendingResource(agent)).toBe(false)
				}),
		)

		it.effect("respects x-should-retry: false and avoids unsafe 500 retries on update", () =>
			Effect.gen(function* () {
				let noRetryCalls = 0
				const noRetryFetch = (async () => {
					noRetryCalls += 1
					return jsonResponse(apiErrorBody("rate_limit_error", "no retry"), 429, {
						"x-should-retry": "false",
					})
				}) as typeof globalThis.fetch

				const err1 = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(client.agents.retrieve("agent_1"))
				}).pipe(Effect.provide(makeEffectLayer(noRetryFetch, { maxRetries: 3 })))
				expect(err1._tag).toBe("RateLimitError")
				expect(noRetryCalls).toBe(1)

				let update500Calls = 0
				const update500Fetch = (async () => {
					update500Calls += 1
					return jsonResponse(apiErrorBody("internal_error", "maybe committed"), 500)
				}) as typeof globalThis.fetch

				const err2 = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(client.agents.update("agent_1", { version: 1, name: "X" }))
				}).pipe(Effect.provide(makeEffectLayer(update500Fetch, { maxRetries: 3 })))
				expect(err2._tag).toBe("InternalServerError")
				expect(update500Calls).toBe(1)
			}),
		)

		it.live("resends a publish or an unpublish whose response was lost with the same key", () =>
			Effect.gen(function* () {
				const seen: Array<string> = []
				const guard = { if_current: PublicationAddress.make(`a1-${"a".repeat(25)}`) }
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					seen.push(
						`${req.method} ${url.pathname}${url.search} ${req.headers.get("idempotency-key") ?? ""}`,
					)
					if (seen.length === 3) {
						guard.if_current = PublicationAddress.make(`a2-${"b".repeat(25)}`)
					}
					return seen.length % 2 === 1
						? jsonResponse(apiErrorBody("internal_error", "maybe committed"), 500, {
								"retry-after-ms": "1",
							})
						: jsonResponse(sampleArtifact())
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					yield* client.artifacts.publish("art_1", { version: "latest" })
					yield* client.artifacts.unpublish("art_1", guard)
				}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 1 })))
				const [publish = "", publishRetry, unpublish = "", unpublishRetry] = seen
				expect(publish).toMatch(/^POST \/v1\/artifacts\/art_1\/publication \S+$/)
				expect(unpublish).toMatch(
					/^DELETE \/v1\/artifacts\/art_1\/publication\?if_current=a1-a{25} \S+$/,
				)
				expect([publishRetry, unpublishRetry]).toEqual([publish, unpublish])
				expect(publish.split(" ")[2]).not.toBe(unpublish.split(" ")[2])
			}),
		)

		it.live("does not resend a publish or an unpublish that may have landed without a key", () =>
			Effect.gen(function* () {
				const seen: Array<string> = []
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					seen.push(`${req.method} ${req.headers.get("idempotency-key") ?? "no key"}`)
					return jsonResponse(apiErrorBody("internal_error", "maybe committed"), 500, {
						"retry-after-ms": "1",
					})
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					yield* Effect.flip(client.artifacts.publish("art_1", {}))
					yield* Effect.flip(client.artifacts.unpublish("art_1"))
				}).pipe(
					Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 2, autoIdempotencyKey: false })),
				)
				expect(seen).toEqual(["POST no key", "DELETE no key"])
			}),
		)

		it.effect(
			"rejects invalid path segments client-side with BadRequestError without calling fetch",
			() =>
				Effect.gen(function* () {
					let calls = 0
					const mockFetch = (async () => {
						calls += 1
						return jsonResponse(sampleAgent())
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						for (const invalidId of ["../escape", "\uD83D", "\uDE42"]) {
							const agentError = yield* Effect.flip(client.agents.retrieve(invalidId))
							expect(agentError).toBeInstanceOf(BadRequestError)
							expect(agentError.message).toContain("Invalid agent_id:")
							const environmentError = yield* Effect.flip(client.environments.retrieve(invalidId))
							expect(environmentError).toBeInstanceOf(BadRequestError)
							expect(environmentError.message).toContain("Invalid environment_id:")
						}
					}).pipe(Effect.provide(makeEffectLayer(mockFetch)))

					expect(calls).toBe(0)
				}),
		)

		it("reports invalid resource IDs with the Promise SDK argument error before fetching", async () => {
			const fetch = vi.fn<typeof globalThis.fetch>(async () => jsonResponse(sampleAgent()))
			const client = new Checkfu({ apiKey: "ck_test_key", fetch })
			try {
				for (const id of ["../escape", "\uD83D", "\uDE42"]) {
					const agentRequest = client.agents.retrieve(id)
					await expect(agentRequest).rejects.toBeInstanceOf(BadRequestError)
					await expect(agentRequest).rejects.toThrow("Invalid agent_id:")
					const environmentRequest = client.environments.retrieve(id)
					await expect(environmentRequest).rejects.toBeInstanceOf(BadRequestError)
					await expect(environmentRequest).rejects.toThrow("Invalid environment_id:")
				}
				expect(fetch).not.toHaveBeenCalled()
			} finally {
				await client.close()
			}
		})

		it("rejects unpaired surrogates in the segment predicate", () => {
			for (const id of ["\uD83D", "\uDE42"]) {
				expect(isSinglePathSegment(id)).toBe(false)
			}
			for (const id of ["🙂", "\uFFFD"]) {
				expect(isSinglePathSegment(id)).toBe(true)
			}
		})

		it.each([
			["🙂", "%F0%9F%99%82"],
			["\uFFFD", "%EF%BF%BD"],
		])("preserves the well-formed resource ID %s in both SDK clients", async (id, encoded) => {
			const sent: Array<string> = []
			const fetch: typeof globalThis.fetch = async (input, init) => {
				const request = toWebRequest(input, init)
				sent.push(`${request.method} ${new URL(request.url).pathname}`)
				return jsonResponse(sampleAgent({ id }))
			}
			const promise = new Checkfu({ apiKey: "ck_test_key", fetch })
			try {
				const agent = await promise.agents.retrieve(id)
				expect(agent.id).toBe(id)
				expect(sent).toEqual([`GET /v1/agents/${encoded}`])
			} finally {
				await promise.close()
			}

			const agent = await Effect.gen(function* () {
				const client = yield* CheckfuClient
				return yield* client.agents.retrieve(id)
			}).pipe(Effect.provide(makeEffectLayer(fetch)), Effect.runPromise)
			expect(agent.id).toBe(id)
			expect(sent).toEqual([`GET /v1/agents/${encoded}`, `GET /v1/agents/${encoded}`])
		})

		it.live("enforces per-request timeouts as APIConnectionTimeoutError", () =>
			Effect.gen(function* () {
				const slowFetch = (async (_input: RequestInfo | URL, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("Aborted", "AbortError"))
						})
					})) as typeof globalThis.fetch

				const err = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(
						client.agents.retrieve("agent_1", undefined, { timeout: "20 millis", maxRetries: 0 }),
					)
				}).pipe(Effect.provide(makeEffectLayer(slowFetch)))

				expect(err._tag).toBe("APIConnectionTimeoutError")
				expect(err).toBeInstanceOf(APIConnectionTimeoutError)
			}),
		)

		it.effect.each(["pages", "items"] as const)(
			"retains pagination filters and request options for each Effect %s subscription",
			(mode) =>
				Effect.gen(function* () {
					const params = {
						page: "1",
						order: "asc" as "asc" | "desc",
						limit: 1,
						types: ["session.status_running"] as Array<JsonSessionEvent["type"]>,
					}
					const requests: Array<ReadonlyArray<readonly [string, string]>> = []
					const headers = { "x-request-label": "" }
					const sentHeaders: Array<string | null> = []
					const tuple: [number, number] = [0, 0]
					const object = { seconds: 0 }
					const options = {
						get headers() {
							return headers
						},
						timeout: mode === "pages" ? tuple : object,
					}
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const request = toWebRequest(input, init)
						const query = new URL(request.url).searchParams
						sentHeaders.push(request.headers.get("x-request-label"))
						requests.push(
							[...query.entries()].sort(
								([key, value], [otherKey, otherValue]) =>
									key.localeCompare(otherKey) || value.localeCompare(otherValue),
							),
						)
						if (query.get("page") === "10") {
							params.page = "20"
							params.order = "asc"
							params.limit = 3
							params.types.splice(0, 2, "agent.message")
							headers["x-request-label"] = "next subscription"
							tuple[0] = 0
							object.seconds = 0
							return jsonResponse({ data: [sampleUserMessageEvent(1)], next_page: "11" })
						}
						return jsonResponse({ data: [sampleUserMessageEvent(2)], next_page: null })
					}) as typeof globalThis.fetch
					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const stream =
							mode === "pages"
								? Stream.map(client.sessions.events.listPages("sess_1", params, options), (page) =>
										page.data.map((event) => event.seq),
									)
								: Stream.map(
										client.sessions.events.listStream("sess_1", params, options),
										(event) => [event.seq],
									)
						params.page = "10"
						params.order = "desc"
						params.limit = 2
						params.types.splice(0, 1, "user.message", "session.archived")
						headers["x-request-label"] = "first subscription"
						tuple[0] = 5
						object.seconds = 5
						expect(yield* Stream.runCollect(stream)).toEqual([[1], [2]])
						tuple[0] = 5
						object.seconds = 5
						expect(yield* Stream.runCollect(stream)).toEqual([[2]])
					}).pipe(Effect.provide(makeEffectLayer(mockFetch)))
					expect(sentHeaders).toEqual([
						"first subscription",
						"first subscription",
						"next subscription",
					])
					expect(requests).toEqual([
						[
							["limit", "2"],
							["order", "desc"],
							["page", "10"],
							["types", "session.archived"],
							["types", "user.message"],
						],
						[
							["limit", "2"],
							["order", "desc"],
							["page", "11"],
							["types", "session.archived"],
							["types", "user.message"],
						],
						[
							["limit", "3"],
							["order", "asc"],
							["page", "20"],
							["types", "agent.message"],
						],
					])
				}),
		)

		it.live(
			"preserves a known unary HTTP status across client styles when its diagnostics stall",
			() =>
				Effect.gen(function* () {
					let calls = 0
					const fetch: typeof globalThis.fetch = async () => {
						calls += 1
						return new Response(
							new ReadableStream<Uint8Array>({
								start(controller) {
									controller.enqueue(new TextEncoder().encode('{"error":'))
								},
							}),
							{
								status: 412,
								headers: { "request-id": "req_first", "x-request-id": "req_fallback" },
							},
						)
					}
					const promise = new Checkfu({
						apiKey: "ck_test",
						baseUrl: "http://localhost:1337",
						maxRetries: 1,
						fetch,
					})
					try {
						const failure = yield* Effect.promise(() =>
							promise.agents
								.retrieve("agent_1", undefined, { timeout: 250 })
								.catch((error: unknown) => error),
						)
						expect(failure).toBeInstanceOf(UnexpectedStatusError)
						expect(failure).toMatchObject({ status: 412, requestId: "req_first" })
					} finally {
						yield* Effect.promise(() => promise.close())
					}
					const failure = yield* Effect.gen(function* () {
						const sdk = yield* CheckfuClient
						return yield* Effect.flip(sdk.agents.retrieve("agent_1", undefined, { timeout: 250 }))
					}).pipe(Effect.provide(makeEffectLayer(fetch, { maxRetries: 1 })))
					expect(failure).toBeInstanceOf(UnexpectedStatusError)
					expect(failure).toMatchObject({ status: 412, requestId: "req_first" })
					expect(calls).toBe(2)
				}),
		)

		it("keeps unary deadlines for incomplete successes and honors caller abort after headers", async () => {
			for (const status of [200, 412]) {
				const controller = new AbortController()
				const bodyRead = Promise.withResolvers<void>()
				const sdk = new Checkfu({
					apiKey: "ck_test",
					baseUrl: "http://localhost:1337",
					maxRetries: 0,
					fetch: async () =>
						new Response(
							new ReadableStream<Uint8Array>(
								{
									pull() {
										bodyRead.resolve()
										return new Promise<void>(() => {})
									},
								},
								{ highWaterMark: 0 },
							),
							{
								status,
								headers: { "content-type": "application/json", "request-id": "req_received" },
							},
						),
				})
				try {
					const result = sdk.agents.retrieve("agent_1", undefined, {
						signal: controller.signal,
						timeout: status === 200 ? 150 : 2000,
					})
					if (status === 200) {
						await expect(result).rejects.toBeInstanceOf(APIConnectionTimeoutError)
					} else {
						const aborted = expect(result).rejects.toBeInstanceOf(APIUserAbortError)
						try {
							await bodyRead.promise
						} finally {
							controller.abort()
						}
						await aborted
					}
				} finally {
					await sdk.close()
				}
			}
		})

		it.each([429, 503])(
			"keeps HTTP %s without replaying a timed-out unkeyed write",
			async (status) => {
				let calls = 0
				const sdk = new Checkfu({
					apiKey: "ck_test",
					baseUrl: "http://localhost:1337",
					maxRetries: 1,
					autoIdempotencyKey: false,
					fetch: async () => {
						calls += 1
						return new Response(new ReadableStream<Uint8Array>(), {
							status,
							headers: {
								"request-id": "req_unkeyed",
								"x-should-retry": "true",
								"retry-after-ms": "1",
							},
						})
					},
				})
				try {
					await expect(
						sdk.agents.create(
							{ name: "Fixture", model: { id: "fixture-model" } },
							{ timeout: 150 },
						),
					).rejects.toMatchObject({ status, requestId: "req_unkeyed" })
					expect(calls).toBe(1)
				} finally {
					await sdk.close()
				}
			},
		)

		it("uses known unary HTTP status retry headers without carrying them across attempts", async () => {
			for (const next of ["no-retry", "success", "no-headers"] as const) {
				let calls = 0
				const sdk = new Checkfu({
					apiKey: "ck_test",
					baseUrl: "http://localhost:1337",
					maxRetries: 1,
					fetch: async () => {
						calls += 1
						if (calls === 1) {
							return new Response(new ReadableStream<Uint8Array>(), {
								status: 503,
								headers: {
									"x-request-id": "req_previous",
									"retry-after-ms": "1",
									...(next === "no-retry" ? { "x-should-retry": "false" } : {}),
								},
							})
						}
						return next === "success"
							? jsonResponse(sampleAgent())
							: new Promise<Response>(() => {})
					},
				})
				try {
					const read = sdk.agents.retrieve("agent_1", undefined, { timeout: 250 })
					if (next === "success") {
						await expect(read).resolves.toMatchObject({ id: sampleAgent().id })
					} else if (next === "no-retry") {
						await expect(read).rejects.toMatchObject({ status: 503, requestId: "req_previous" })
					} else {
						await expect(read).rejects.toBeInstanceOf(APIConnectionTimeoutError)
					}
					expect(calls).toBe(next === "no-retry" ? 1 : 2)
				} finally {
					await sdk.close()
				}
			}
		})

		it.effect("auto-paginates sessions.events.listStream and detects cursor cycles", () =>
			Effect.gen(function* () {
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = new URL(toWebRequest(input, init).url)
					const token = url.searchParams.get("page")
					if (url.pathname.includes("sess_stalled")) {
						return jsonResponse({
							data: [sampleUserMessageEvent(2)],
							next_page: "2",
						})
					}
					if (token === null) {
						return jsonResponse({
							data: [sampleUserMessageEvent(1), sampleUserMessageEvent(2)],
							next_page: "2",
						})
					}
					if (token === "2") {
						return jsonResponse({
							data: [sampleUserMessageEvent(3)],
							next_page: null,
						})
					}
					return jsonResponse({ data: [], next_page: null })
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const all = yield* Stream.runCollect(
						client.sessions.events.listStream("sess_1", { limit: 2 }),
					)
					expect(Array.from(all).map((e) => e.seq)).toEqual([1, 2, 3])

					const stalledErr = yield* Effect.flip(
						Stream.runDrain(client.sessions.events.listStream("sess_stalled", { page: "2" })),
					)
					expect(stalledErr._tag).toBe("PaginationCursorCycleError")
					expect(stalledErr).toBeInstanceOf(PaginationCursorCycleError)
					expect(stalledErr.message).toContain("cursor did not advance")
				}).pipe(Effect.provide(makeEffectLayer(mockFetch)))
			}),
		)

		it.live(
			"streams typed SessionEvents with reconnect deduplication and clean 204/archive stop",
			() =>
				Effect.gen(function* () {
					const lastEventIds: Array<string | null> = []
					let calls = 0
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						if (url.pathname.includes("sess_204")) {
							return new Response(null, { status: 204 })
						}
						lastEventIds.push(req.headers.get("last-event-id"))
						calls += 1
						if (calls === 1) {
							return new Response(sseFrame(sampleUserMessageEvent(1)), {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							})
						}
						return new Response(
							`${sseFrame(sampleUserMessageEvent(1))}${sseFrame(sampleUserMessageEvent(2))}${sseFrame(sampleArchivedEvent(3))}`,
							{
								status: 200,
								headers: { "content-type": "text/event-stream" },
							},
						)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const events = yield* Stream.runCollect(
							client.sessions.events.stream("sess_1", undefined, {
								baseReconnectDelayMs: 1,
							}),
						)
						const list = Array.from(events)
						expect(list.map((e) => e.seq)).toEqual([1, 2, 3])
						expect(DateTime.isDateTime(list[0]?.created_at)).toBe(true)
						expect(lastEventIds).toEqual([null, "1"])

						const empty = yield* Stream.runCollect(client.sessions.events.stream("sess_204"))
						expect(Array.from(empty)).toEqual([])
					}).pipe(Effect.provide(makeEffectLayer(mockFetch)))
				}),
		)

		it.live(
			"waitForPending resolves pending resources across projection lag and honors until",
			() =>
				Effect.gen(function* () {
					let polls = 0
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						if (req.method === "POST" && url.pathname === "/v1/agents") {
							return jsonResponse({ id: "agent_pending", type: "agent", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_pending") {
							polls += 1
							if (polls === 1) {
								return jsonResponse(apiErrorBody("service_unavailable", "projection warming"), 503)
							}
							if (polls === 2) {
								return jsonResponse(sampleAgent({ id: "agent_pending", version: 1 }))
							}
							return jsonResponse(sampleAgent({ id: "agent_pending", version: 2 }))
						}
						return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const created = yield* client.agents.create({ name: "Assistant", model: "gpt-6.2-sol" })
						expect(isPendingResource(created)).toBe(true)

						const ready = yield* client.waitForPending(created, {
							initialDelay: "1 millis",
							maxDelay: "5 millis",
							timeout: "2 seconds",
							until: (a) => a.version >= 2,
							requestOptions: { maxRetries: 0 },
						})
						expect(ready.id).toBe("agent_pending")
						expect(ready.version).toBe(2)
						expect(polls).toBe(3)

						const passthrough = yield* client.waitForPending(ready)
						expect(passthrough).toBe(ready)
						expect(polls).toBe(3)
					}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))
				}),
		)

		it.live(
			"waitForPending resolves a pending artifact and reads a pending version at its committed number",
			() =>
				Effect.gen(function* () {
					const reads: Array<string> = []
					let artifactPolls = 0
					let versionPolls = 0
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						if (req.method === "POST" && url.pathname === "/v1/artifacts") {
							return jsonResponse({ id: "art_pending", type: "artifact", pending: true }, 202)
						}
						if (req.method === "POST" && url.pathname === "/v1/artifacts/art_pending/versions") {
							return jsonResponse(
								{ id: "art_pending", type: "artifact_version", version: 2, pending: true },
								202,
							)
						}
						reads.push(url.pathname)
						if (req.method === "GET" && url.pathname === "/v1/artifacts/art_pending") {
							artifactPolls += 1
							return artifactPolls === 1
								? jsonResponse(apiErrorBody("service_unavailable", "projection warming"), 503)
								: jsonResponse(sampleArtifact({ id: "art_pending" }))
						}
						if (req.method === "GET" && url.pathname === "/v1/artifacts/art_pending/versions/2") {
							versionPolls += 1
							return versionPolls === 1
								? jsonResponse(apiErrorBody("not_found_error", "not yet"), 404)
								: jsonResponse(sampleArtifactVersion({ artifact_id: "art_pending", version: 2 }))
						}
						return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
					}) as typeof globalThis.fetch
					const pollOpts = {
						initialDelay: "1 millis" as const,
						maxDelay: "2 millis" as const,
						timeout: "2 seconds" as const,
						requestOptions: { maxRetries: 0 },
					}

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const created = yield* client.artifacts.create({
							name: "Report",
							files: [{ path: "index.html", content: "<h1>Hello</h1>" }],
						})
						expect(isPendingResource(created)).toBe(true)
						const artifact = yield* client.waitForPending(created, pollOpts)
						expect(artifact.id).toBe("art_pending")
						expect(artifactPolls).toBe(2)

						const added = yield* client.artifacts.versions.create("art_pending", {
							version: 1,
							files: [{ path: "index.html", content: "<h1>Again</h1>" }],
						})
						expect(isPendingResource(added) && added.version).toBe(2)
						const version = yield* client.waitForPending(added, pollOpts)
						expect(version.version).toBe(2)
						expect(versionPolls).toBe(2)

						const copied = yield* client.waitForPending({ ...added }, pollOpts)
						expect(copied.version).toBe(2)
					}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))

					artifactPolls = 0
					versionPolls = 0
					yield* Effect.promise(async () => {
						const promiseClient = new Checkfu({
							apiKey: "ck_test_key",
							baseUrl: "http://localhost:1337",
							maxRetries: 0,
							fetch: mockFetch,
						})
						try {
							const created = await promiseClient.artifacts.create({
								name: "Report",
								files: [{ path: "index.html", content: "<h1>Hello</h1>" }],
							})
							const artifact = await promiseClient.waitForPending(created, pollOpts)
							expect(artifact.created_at).toBe(ISO_NOW)
							const added = await promiseClient.artifacts.versions.create("art_pending", {
								version: 1,
								files: [{ path: "index.html", content: "<h1>Again</h1>" }],
							})
							const version = await promiseClient.waitForPending(added, pollOpts)
							expect(version.version).toBe(2)
							expect(version.created_at).toBe(ISO_NOW)
						} finally {
							await promiseClient.close()
						}
					})
					expect(new Set(reads)).toEqual(
						new Set(["/v1/artifacts/art_pending", "/v1/artifacts/art_pending/versions/2"]),
					)
				}),
		)

		it.live("waitForPending settles a credential archive only once its secret is erased", () =>
			Effect.gen(function* () {
				let polls = 0
				const credential = {
					id: "vcrd_archived",
					type: "vault_credential",
					metadata: {},
					vault_id: "vlt_1",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
					display_name: null,
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: ISO_NOW,
				}
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (
						req.method === "POST" &&
						url.pathname === "/v1/vaults/vlt_1/credentials/vcrd_archived/archive"
					) {
						return jsonResponse(
							{ id: "vcrd_archived", type: "vault_credential", vault_id: "vlt_1", pending: true },
							202,
						)
					}
					if (
						req.method === "GET" &&
						url.pathname === "/v1/vaults/vlt_1/credentials/vcrd_archived"
					) {
						polls += 1
						return jsonResponse({ ...credential, custody: polls === 1 ? "erasing" : "erased" })
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const archived = yield* client.vaults.credentials.archive("vlt_1", "vcrd_archived")
					expect(isPendingResource(archived)).toBe(true)
					const ready = yield* client.waitForPending(archived, {
						initialDelay: "1 millis",
						maxDelay: "2 millis",
						timeout: "2 seconds",
						requestOptions: { maxRetries: 0 },
					})
					expect(ready.custody).toBe("erased")
					expect(polls).toBe(2)
				}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))
			}),
		)

		it.live("waitForPending settles a vault archive only once every custody count is 0", () =>
			Effect.gen(function* () {
				let polls = 0
				const vault = {
					id: "vlt_archived",
					type: "vault",
					metadata: {},
					display_name: "Ops",
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: ISO_NOW,
				}
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (req.method === "POST" && url.pathname === "/v1/vaults/vlt_archived/archive") {
						return jsonResponse({ id: "vlt_archived", type: "vault", pending: true }, 202)
					}
					if (req.method === "GET" && url.pathname === "/v1/vaults/vlt_archived") {
						polls += 1
						return jsonResponse({
							...vault,
							custody: { storing: 0, held: 0, erasing: polls === 1 ? 2 : 0 },
						})
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const archived = yield* client.vaults.archive("vlt_archived")
					expect(isPendingResource(archived)).toBe(true)
					const ready = yield* client.waitForPending(archived, {
						initialDelay: "1 millis",
						maxDelay: "2 millis",
						timeout: "2 seconds",
						requestOptions: { maxRetries: 0 },
					})
					expect(ready.custody).toEqual({ storing: 0, held: 0, erasing: 0 })
					expect(polls).toBe(2)
				}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))
			}),
		)

		it.effect("waitForPending fails with a configuration error for an unknown receipt type", () =>
			Effect.gen(function* () {
				const client = yield* CheckfuClient
				const unknown = { id: "res_1", type: "widget", pending: true } as unknown as Parameters<
					typeof client.waitForPending
				>[0]
				const error = yield* Effect.flip(
					client.waitForPending(unknown, { until: () => true, timeout: "1 second" }),
				)
				expect(error._tag).toBe("CheckfuConfigError")
			}).pipe(
				Effect.provide(
					makeEffectLayer(
						async () => jsonResponse(apiErrorBody("not_found_error", "not found"), 404),
						{ maxRetries: 0 },
					),
				),
			),
		)

		it.live("waitForPending settles a credential create only once its secret is held", () =>
			Effect.gen(function* () {
				let polls = 0
				const credential = {
					id: "vcrd_storing",
					type: "vault_credential",
					metadata: {},
					vault_id: "vlt_1",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
					display_name: null,
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: null,
				}
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (req.method === "POST" && url.pathname === "/v1/vaults/vlt_1/credentials") {
						return jsonResponse(
							{ id: "vcrd_storing", type: "vault_credential", vault_id: "vlt_1", pending: true },
							202,
						)
					}
					if (
						req.method === "GET" &&
						url.pathname === "/v1/vaults/vlt_1/credentials/vcrd_storing"
					) {
						polls += 1
						return jsonResponse({ ...credential, custody: polls === 1 ? "storing" : "held" })
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const created = yield* client.vaults.credentials.create("vlt_1", {
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: Redacted.make("tok_test_value"),
						},
					})
					expect(isPendingResource(created)).toBe(true)
					const ready = yield* client.waitForPending(created, {
						initialDelay: "1 millis",
						maxDelay: "2 millis",
						timeout: "2 seconds",
						requestOptions: { maxRetries: 0 },
					})
					expect(ready.custody).toBe("held")
					expect(polls).toBe(2)
				}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))
			}),
		)

		it.live("waitForPending settles a pending credential create without an until", () =>
			Effect.gen(function* () {
				let polls = 0
				const credential = {
					id: "vcrd_pending",
					type: "vault_credential",
					metadata: {},
					vault_id: "vlt_1",
					auth: {
						type: "static_secret",
						scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
					display_name: null,
					custody: "held",
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: null,
				}
				const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (req.method === "POST" && url.pathname === "/v1/vaults/vlt_1/credentials") {
						return jsonResponse(
							{ id: "vcrd_pending", type: "vault_credential", vault_id: "vlt_1", pending: true },
							202,
						)
					}
					if (
						req.method === "GET" &&
						url.pathname === "/v1/vaults/vlt_1/credentials/vcrd_pending"
					) {
						polls += 1
						return polls === 1
							? jsonResponse(apiErrorBody("service_unavailable", "projection warming"), 503)
							: jsonResponse(credential)
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const created = yield* client.vaults.credentials.create("vlt_1", {
						auth: {
							type: "static_secret",
							scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							token: Redacted.make("tok_test_value"),
						},
					})
					expect(isPendingResource(created)).toBe(true)
					const ready = yield* client.waitForPending(created, {
						initialDelay: "1 millis",
						maxDelay: "2 millis",
						timeout: "2 seconds",
						requestOptions: { maxRetries: 0 },
					})
					expect(ready.id).toBe("vcrd_pending")
					expect(polls).toBe(2)
				}).pipe(Effect.provide(makeEffectLayer(mockFetch, { maxRetries: 0 })))
			}),
		)

		it.live("waitForPending times out on artifacts and refuses receipts it cannot resolve", () =>
			Effect.gen(function* () {
				let fetches = 0
				const unavailable = (async () => {
					fetches += 1
					return jsonResponse(apiErrorBody("service_unavailable", "projection warming"), 503)
				}) as typeof globalThis.fetch
				const pollOpts = {
					initialDelay: "1 millis" as const,
					maxDelay: "5 millis" as const,
					timeout: "40 millis" as const,
					requestOptions: { maxRetries: 0 },
				}

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const artifactTimeout = yield* Effect.flip(
						client.waitForPending(
							attachPendingReadiness(
								{ id: "art_slow", type: "artifact" as const, pending: true as const },
								{ kind: "create" },
							),
							pollOpts,
						),
					)
					expect(artifactTimeout._tag).toBe("APIConnectionTimeoutError")
					expect(artifactTimeout.message).toContain('pending artifact "art_slow"')

					const versionTimeout = yield* Effect.flip(
						client.waitForPending(
							{ id: "art_slow", type: "artifact_version", version: 3, pending: true },
							pollOpts,
						),
					)
					expect(versionTimeout._tag).toBe("APIConnectionTimeoutError")
					expect(versionTimeout.message).toContain('pending artifact_version "art_slow"')

					const polled = fetches
					const wrongType = yield* Effect.flip(
						client.waitForPending(
							{ id: "art_1", type: "artifact_file", pending: true } as unknown as PendingArtifact,
							pollOpts,
						),
					)
					expect(wrongType._tag).toBe("CheckfuConfigError")
					expect(wrongType.message).toContain("artifact_file")

					const noVersion = yield* Effect.flip(
						client.waitForPending(
							{
								id: "art_1",
								type: "artifact_version",
								pending: true,
							} as unknown as PendingArtifactVersion,
							pollOpts,
						),
					)
					expect(noVersion._tag).toBe("CheckfuConfigError")
					expect(noVersion.message).toContain("version")
					expect(fetches).toBe(polled)
				}).pipe(Effect.provide(makeEffectLayer(unavailable, { maxRetries: 0 })))

				const promiseClient = new Checkfu({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					maxRetries: 0,
					fetch: unavailable,
				})
				yield* Effect.promise(async () => {
					try {
						await expect(
							promiseClient.waitForPending(
								{ id: "art_slow", type: "artifact_version", version: 3, pending: true },
								pollOpts,
							),
						).rejects.toThrow(APIConnectionTimeoutError)
						await expect(
							promiseClient.waitForPending(
								{ id: "art_1", type: "artifact_file", pending: true } as unknown as PendingArtifact,
								pollOpts,
							),
						).rejects.toThrow(CheckfuConfigError)
					} finally {
						await promiseClient.close()
					}
				})
			}),
		)
	})

	describe("Promise / AsyncIterable Checkfu facade", () => {
		it("supports ISO dates, single-request withResponse/asResponse, raw error unwrapping, and withOptions", async () => {
			let createCalls = 0
			let lastCustomHeader: string | null = null
			const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const req = toWebRequest(input, init)
				const url = new URL(req.url)
				lastCustomHeader = req.headers.get("x-tenant")
				if (req.method === "POST" && url.pathname === "/v1/agents") {
					createCalls += 1
					return jsonResponse(sampleAgent(), 201)
				}
				if (req.method === "GET" && url.pathname === "/v1/agents/missing") {
					return jsonResponse(apiErrorBody("not_found_error", "Agent missing not found."), 404)
				}
				return jsonResponse(sampleEnvironment(), 201)
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
				maxRetries: 0,
			})

			try {
				const createCall = client.agents.create({ name: "Assistant", model: "gpt-6.2-sol" })
				expect(createCall).toBeInstanceOf(APIPromise)
				expect(createCall).toBeInstanceOf(Promise)
				const { data, response, status, headers, requestId, request_id } =
					await createCall.withResponse()
				expect(createCalls).toBe(1)
				expect(status).toBe(201)
				expect(requestId).toBe("req_test_123")
				expect(request_id).toBe("req_test_123")
				expect(headers.get("request-id")).toBe("req_test_123")
				expect(response).toBeInstanceOf(Response)
				expect(isPendingResource(data)).toBe(false)
				if (!isPendingResource(data)) {
					expect(typeof data.created_at).toBe("string")
					expect(data.created_at).toBe(ISO_NOW)
				}

				const rawResp = await client.environments.create({ name: "default" }).asResponse()
				expect(rawResp.status).toBe(201)

				const derived = client.withOptions({ defaultHeaders: { "x-tenant": "acme" } })
				try {
					await expect(derived.agents.retrieve("missing")).rejects.toThrow(NotFoundError)
					expect(lastCustomHeader).toBe("acme")
					try {
						await derived.agents.retrieve("missing")
					} catch (error) {
						expect(error).toBeInstanceOf(Checkfu.NotFoundError)
						expect(error).toBeInstanceOf(Checkfu.APIError)
						expect(error).toBeInstanceOf(Checkfu.CheckfuError)
						if (isAPIError(error)) {
							expect(error.status).toBe(404)
							expect(error.requestID).toBe("req_err_456")
						}
					}
				} finally {
					await derived.close()
				}
			} finally {
				await client.close()
			}
		})

		it.each([
			["object", "cold"],
			["tuple", "cold"],
			["object", "derived"],
			["tuple", "derived"],
			["duration", "cold"],
			["duration", "derived"],
		] as const)(
			"keeps the constructor timeout snapshot for %s input on a %s client",
			async (shape, state) => {
				const object = { seconds: 2 }
				const tuple: [number, number] = [2, 0]
				const duration = state === "cold" ? Duration.seconds(2) : Duration.nanos(2_000_000_001n)
				const inputs = { object, tuple, duration }
				const fetch = vi.fn<typeof globalThis.fetch>(async () =>
					jsonResponse(apiErrorBody("not_found_error", "Agent missing not found."), 404),
				)
				const client = new Checkfu({
					apiKey: "ck_test_key",
					fetch,
					timeout: inputs[shape],
				})
				let derived: Checkfu | undefined
				try {
					if (state === "derived") {
						await expect(client.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
						expect(fetch).toHaveBeenCalledTimes(1)
					}
					object.seconds = 0
					tuple[0] = 0
					invalidateDuration(duration)
					if (state === "derived") {
						derived = client.withOptions({ maxRetries: 1 })
					}
					await expect((derived ?? client).agents.retrieve("missing")).rejects.toBeInstanceOf(
						NotFoundError,
					)
					expect(fetch).toHaveBeenCalledTimes(state === "derived" ? 2 : 1)
				} finally {
					await derived?.close()
					await client.close()
				}
			},
		)

		it("validates fresh timeout overrides and snapshots a derived client's own input", async () => {
			const fetch = vi.fn<typeof globalThis.fetch>(async () =>
				jsonResponse(apiErrorBody("not_found_error", "Agent missing not found."), 404),
			)
			const options = { apiKey: "ck_test_key", fetch }
			const client = new Checkfu(options)
			const timeout = { seconds: 2 }
			const derived = client.withOptions({ timeout })
			const disabled = client.withOptions({ timeout: null })
			const unlimited = client.withOptions({ timeout: Infinity })
			try {
				expect(() => new Checkfu({ ...options, timeout: [0, 0] })).toThrow(CheckfuConfigError)
				expect(() => client.withOptions({ timeout: { seconds: 0 } })).toThrow(CheckfuConfigError)
				await expect(client.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
				await expect(disabled.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
				await expect(unlimited.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
				expect(fetch).toHaveBeenCalledTimes(3)
				timeout.seconds = 0
				await expect(derived.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
				await derived.close()
				await expect(client.agents.retrieve("missing")).rejects.toBeInstanceOf(NotFoundError)
				expect(fetch).toHaveBeenCalledTimes(5)
			} finally {
				await Promise.all([client.close(), derived.close(), disabled.close(), unlimited.close()])
			}
		})

		it.each(["construction", "pagination"] as const)(
			"keeps the first invalid timeout result during %s",
			async (mode) => {
				let reads = 0
				const timeout = {
					get seconds() {
						reads += 1
						if (reads === 1) {
							throw new Error("The duration value is unavailable.")
						}
						return 2
					},
				}
				const fetch = vi.fn<typeof globalThis.fetch>(async () =>
					jsonResponse({ data: [], next_page: null }),
				)
				const options = { apiKey: "ck_test_key", fetch }
				if (mode === "construction") {
					expect(() => new Checkfu({ ...options, timeout })).toThrow(
						new CheckfuConfigError({ message: "Invalid timeout duration." }),
					)
				} else {
					const client = new Checkfu(options)
					try {
						const traversal = client.sessions.events.list("sess_1", undefined, { timeout })
						await expect(traversal).rejects.toThrow(
							new CheckfuConfigError({ message: "Invalid timeout duration." }),
						)
					} finally {
						await client.close()
					}
				}
				expect(reads).toBe(1)
				expect(fetch).not.toHaveBeenCalled()
			},
		)

		it("supports AbortSignal cancellation as APIUserAbortError", async () => {
			let fetchCalls = 0
			const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
				fetchCalls += 1
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("Aborted", "AbortError"))
					})
				})
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
				maxRetries: 0,
			})

			try {
				const alreadyAborted = new AbortController()
				alreadyAborted.abort()
				await expect(
					client.agents.retrieve("agent_1", undefined, { signal: alreadyAborted.signal }),
				).rejects.toThrow(APIUserAbortError)
				expect(fetchCalls).toBe(0)

				const liveController = new AbortController()
				const pending = client.agents.retrieve("agent_1", undefined, {
					signal: liveController.signal,
				})
				liveController.abort()
				await expect(pending).rejects.toThrow(APIUserAbortError)
			} finally {
				await client.close()
			}
		})

		it.each([
			["getNextPage", "object"],
			["iteration", "tuple"],
			["getNextPage", "duration"],
			["iteration", "duration"],
		] as const)(
			"keeps the Promise pagination timeout snapshot through %s with %s input",
			async (mode, shape) => {
				const object = { seconds: 2 }
				const tuple: [number, number] = [2, 0]
				const duration =
					mode === "getNextPage" ? Duration.seconds(2) : Duration.nanos(2_000_000_001n)
				const timeout = { object, tuple, duration }[shape]
				const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
					const token = new URL(toWebRequest(input, init).url).searchParams.get("page")
					return token === "2"
						? jsonResponse({ data: [sampleUserMessageEvent(2)], next_page: null })
						: jsonResponse({ data: [sampleUserMessageEvent(1)], next_page: "2" })
				})
				const client = new Checkfu({ apiKey: "ck_test_key", fetch })
				try {
					const traversal = client.sessions.events.list("sess_1", undefined, { timeout })
					const first = await traversal
					expect(first.data.map(({ seq }) => seq)).toEqual([1])
					object.seconds = 0
					tuple[0] = 0
					invalidateDuration(duration)
					const later = client.sessions.events.list("sess_2", undefined, { timeout })
					await expect(later).rejects.toBeInstanceOf(CheckfuConfigError)
					expect(fetch).toHaveBeenCalledTimes(1)
					if (mode === "getNextPage") {
						const second = await first.getNextPage()
						expect(second.data.map(({ seq }) => seq)).toEqual([2])
					} else {
						const items: Array<number> = []
						for await (const event of traversal) {
							items.push(event.seq)
						}
						expect(items).toEqual([1, 2])
					}
					expect(fetch).toHaveBeenCalledTimes(2)
				} finally {
					await client.close()
				}
			},
		)

		it("still forwards the caller's signal to a pending Promise pagination request", async () => {
			const controller = new AbortController()
			const dispatched = Promise.withResolvers<void>()
			const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
				if (new URL(toWebRequest(input, init).url).searchParams.get("page") !== "2") {
					return jsonResponse({ data: [], next_page: "2" })
				}
				dispatched.resolve()
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					)
				})
			})
			const client = new Checkfu({ apiKey: "ck_test_key", fetch })
			try {
				const first = await client.sessions.events.list("sess_1", undefined, {
					signal: controller.signal,
					timeout: { seconds: 2 },
				})
				const pending = first.getNextPage()
				const aborted = expect(pending).rejects.toBeInstanceOf(APIUserAbortError)
				await dispatched.promise
				controller.abort()
				await aborted
				expect(fetch).toHaveBeenCalledTimes(2)
			} finally {
				controller.abort()
				await client.close()
			}
		})

		it("retains pagination filters from each Promise call across overlapping traversals", async () => {
			const seen: Array<{
				session: string
				page: string | null
				order: string | null
				limit: string | null
				types: ReadonlyArray<string>
			}> = []
			const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(toWebRequest(input, init).url)
				const query = url.searchParams
				const page = query.get("page")
				seen.push({
					session: url.pathname.split("/")[3] ?? "",
					page,
					order: query.get("order"),
					limit: query.get("limit"),
					types: query.getAll("types"),
				})
				return jsonResponse({
					data: [sampleUserMessageEvent(page === "11" || page === "21" ? 2 : 1)],
					next_page: page === "10" ? "11" : page === "20" ? "21" : null,
				})
			}) as typeof globalThis.fetch
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})

			try {
				const controller = new AbortController()
				const params = {
					page: "10" as string | undefined,
					order: "asc" as "asc" | "desc",
					limit: 1,
					types: ["user.message"] as Array<JsonSessionEvent["type"]>,
				}
				const first = client.sessions.events.list("sess_original", params, {
					signal: controller.signal,
				})
				params.page = "20"
				params.order = "desc"
				params.limit = 9
				params.types.splice(0, 1, "agent.message", "session.archived")
				const other = client.sessions.events.list("sess_other", params)
				params.page = undefined
				params.limit = 3
				params.types.splice(0, 2, "session.status_running")
				const page = await first
				expect((await page.getNextPage()).data.map((event) => event.seq)).toEqual([2])
				const traversed: Array<number> = []
				for await (const event of other) {
					traversed.push(event.seq)
				}
				expect(traversed).toEqual([1, 2])
				expect((await client.sessions.events.list("sess_fresh", params)).hasNextPage()).toBe(false)
				controller.abort()
				await expect(page.getNextPage()).rejects.toThrow(APIUserAbortError)
				expect(seen.filter(({ session }) => session === "sess_original")).toEqual([
					{
						session: "sess_original",
						page: "10",
						order: "asc",
						limit: "1",
						types: ["user.message"],
					},
					{
						session: "sess_original",
						page: "11",
						order: "asc",
						limit: "1",
						types: ["user.message"],
					},
				])
				expect(seen.filter(({ session }) => session === "sess_other")).toEqual([
					{
						session: "sess_other",
						page: "20",
						order: "desc",
						limit: "9",
						types: ["agent.message", "session.archived"],
					},
					{
						session: "sess_other",
						page: "21",
						order: "desc",
						limit: "9",
						types: ["agent.message", "session.archived"],
					},
				])
				expect(seen.filter(({ session }) => session === "sess_fresh")).toEqual([
					{
						session: "sess_fresh",
						page: null,
						order: "desc",
						limit: "3",
						types: ["session.status_running"],
					},
				])
			} finally {
				await client.close()
			}
		})

		it("supports PagePromise single-page await, auto-paginating for-await, and cursor cycle fencing", async () => {
			const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(toWebRequest(input, init).url)
				if (url.pathname.includes("sess_cycle")) {
					return jsonResponse({
						data: [sampleUserMessageEvent(2)],
						next_page: "2",
					})
				}
				const token = url.searchParams.get("page")
				if (token === null) {
					return jsonResponse({
						data: [sampleUserMessageEvent(1), sampleUserMessageEvent(2)],

						next_page: "2",
					})
				}
				return jsonResponse({
					data: [sampleUserMessageEvent(3)],
					next_page: null,
				})
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})

			try {
				const firstPage = await client.sessions.events.list("sess_1", { limit: 2 })
				expect(firstPage.data.map((e) => e.seq)).toEqual([1, 2])
				expect(firstPage.hasNextPage()).toBe(true)
				expect(firstPage.next_page).toBe("2")
				const secondPage = await firstPage.getNextPage()
				expect(secondPage.data.map((e) => e.seq)).toEqual([3])
				expect(secondPage.hasNextPage()).toBe(false)
				const selected = await client.sessions.events.list("sess_1", { page: "2" })
				expect(selected.data.map((event) => event.seq)).toEqual([3])

				const all: Array<JsonSessionEvent> = []
				for await (const event of client.sessions.events.list("sess_1", { limit: 2 })) {
					all.push(event)
				}
				expect(all.map((e) => e.seq)).toEqual([1, 2, 3])
				expect(typeof all[0]?.created_at).toBe("string")

				await expect(
					(async () => {
						const seen: Array<unknown> = []
						for await (const event of client.sessions.events.list("sess_cycle", { page: "2" })) {
							seen.push(event)
						}
					})(),
				).rejects.toThrow(PaginationCursorCycleError)
			} finally {
				await client.close()
			}
		})

		it("supports EventStream eager 404 rejection, direct for-await, tee(), controller.abort, and toReadableStream", async () => {
			const encoder = new TextEncoder()
			let okStreamFetches = 0
			const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const req = toWebRequest(input, init)
				const url = new URL(req.url)
				if (url.pathname.includes("sess_missing")) {
					return jsonResponse(apiErrorBody("not_found_error", "Session not found."), 404)
				}
				if (url.pathname.includes("sess_abort")) {
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(sseFrame(sampleUserMessageEvent(1))))
						},
					})
					return new Response(body, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					})
				}
				if (url.pathname.includes("sess_tee")) {
					okStreamFetches += 1
				}
				return new Response(
					`${sseFrame(sampleUserMessageEvent(1))}${sseFrame(sampleArchivedEvent(2))}`,
					{
						status: 200,
						headers: { "content-type": "text/event-stream" },
					},
				)
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})

			try {
				await expect(client.sessions.events.stream("sess_missing")).rejects.toThrow(NotFoundError)

				const directEvents: Array<JsonSessionEvent> = []
				for await (const ev of client.sessions.events.stream("sess_ok")) {
					directEvents.push(ev)
				}
				expect(directEvents.map((e) => e.seq)).toEqual([1, 2])
				expect(typeof directEvents[0]?.created_at).toBe("string")

				const liveStream = await client.sessions.events.stream("sess_tee")
				const [leftStream, rightStream] = liveStream.tee()
				const [leftSeqs, rightSeqs] = await Promise.all([
					(async () => {
						const seqs: Array<number> = []
						for await (const ev of leftStream) {
							seqs.push(ev.seq)
						}
						return seqs
					})(),
					(async () => {
						const seqs: Array<number> = []
						for await (const ev of rightStream) {
							seqs.push(ev.seq)
						}
						return seqs
					})(),
				])
				expect(leftSeqs).toEqual([1, 2])
				expect(rightSeqs).toEqual([1, 2])
				expect(okStreamFetches).toBe(1)

				const readableStream = (await client.sessions.events.stream("sess_ok")).toReadableStream()
				const jsonlText = await new Response(readableStream).text()
				const parsedLines = jsonlText
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as { readonly seq: number })
				expect(parsedLines.map((l) => l.seq)).toEqual([1, 2])

				const abortable = await client.sessions.events.stream("sess_abort")
				const seenBeforeAbort: Array<number> = []
				await expect(
					(async () => {
						for await (const ev of abortable) {
							seenBeforeAbort.push(ev.seq)
							abortable.controller.abort()
						}
					})(),
				).rejects.toThrow(APIUserAbortError)
				expect(seenBeforeAbort).toEqual([1])

				const session = sampleSession()
				const pendingCheck = await client.waitForPending({
					...session,
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: null,
				})
				expect(pendingCheck.id).toBe("sess_1")
			} finally {
				await client.close()
			}
		})

		it("retains future Session events on demand and reconnects using their sequence", async () => {
			const future = {
				type: "agent.future_update",
				seq: 2,
				id: "sevt_future",
				payload: { count: 2 },
			}
			const cursors: Array<string | null> = []
			const reply = (body: string) =>
				new Response(body, {
					headers: { "content-type": "text/event-stream" },
				})
			const collect = async <T>(stream: AsyncIterable<T>): Promise<ReadonlyArray<T>> => {
				const events: Array<T> = []
				for await (const event of stream) {
					events.push(event)
				}
				return events
			}
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: async (input, init) => {
					const request = toWebRequest(input, init)
					if (request.url.includes("sess_malformed")) {
						return reply(sseFrame({ ...future, type: "user.message" }))
					}
					if (request.url.includes("sess_strict")) {
						return reply(sseFrame(future))
					}
					const cursor = request.headers.get("last-event-id")
					cursors.push(cursor)
					return cursor === null
						? reply(sseFrame(sampleUserMessageEvent(1)) + sseFrame(future))
						: reply(sseFrame(future) + sseFrame(sampleArchivedEvent(3)))
				},
			})
			try {
				const received = await collect(
					client.sessions.events.stream("sess_1", undefined, {
						allowUnknownEventTypes: true,
						baseReconnectDelayMs: 1,
					}),
				)
				expect(received.map(({ type }) => type)).toEqual([
					"user.message",
					"unknown_event",
					"session.archived",
				])
				expect(received[1]).toEqual({
					type: "unknown_event",
					seq: 2,
					id: future.id,
					event_type: future.type,
					raw: future,
				})
				expect(cursors).toEqual([null, "2"])
				await expect(collect(client.sessions.events.stream("sess_strict"))).rejects.toThrow(
					/Invalid SSE event payload/,
				)
				await expect(
					collect(
						client.sessions.events.stream("sess_malformed", undefined, {
							allowUnknownEventTypes: true,
						}),
					),
				).rejects.toThrow(/Invalid SSE event payload/)
			} finally {
				await client.close()
			}
		})
	})

	describe("error guard parity & generated operation bindings", () => {
		it("sends request options with a Session resource page", async () => {
			const client = new Checkfu({
				apiKey: "ck_test",
				baseUrl: "http://localhost:1337",
				fetch: async (input, init) => {
					const request = new Request(input, init)
					expect(new URL(request.url).pathname).toBe("/v1/sessions/sess_1/resources")
					expect(request.headers.get("x-caller")).toBe("sdk-test")
					return Response.json({ data: [], next_page: null })
				},
			})
			try {
				const result = await client.sessions.resources.list("sess_1", undefined, {
					headers: { "x-caller": "sdk-test" },
				})
				expect(result.data).toEqual([])
				expect(result.hasNextPage()).toBe(false)
			} finally {
				await client.close()
			}
		})
		it.effect("sends separate request options with an Effect Session resource page", () => {
			const fetch: typeof globalThis.fetch = async (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				expect(url.pathname).toBe("/v1/sessions/sess_1/resources")
				expect(url.searchParams.get("limit")).toBe("2")
				expect(request.headers.get("x-caller")).toBe("effect-test")
				return Response.json({ data: [], next_page: null })
			}
			return Effect.gen(function* () {
				const client = yield* CheckfuClient
				const result = yield* client.sessions.resources.list(
					"sess_1",
					{ limit: 2 },
					{ withResponse: true, headers: { "x-caller": "effect-test" } },
				)
				expect(result.data).toMatchObject({ data: [], next_page: null })
			}).pipe(Effect.provide(makeEffectLayer(fetch)))
		})

		it("checks APIConnectionError instanceof CheckfuError without matching APIError", () => {
			const conn = new APIConnectionError({ message: "offline" })
			expect(conn).toBeInstanceOf(CheckfuError)
			expect(conn).not.toBeInstanceOf(APIError)
			expect(conn.retryable).toBe(true)

			const unprocessable = new UnprocessableEntityError({ status: 422, message: "invalid" })
			expect(unprocessable).toBeInstanceOf(APIError)
			expect(unprocessable).toBeInstanceOf(CheckfuError)
			expect(unprocessable.retryable).toBe(false)
		})

		it("exports complete Forge-generated SDK_OPERATION_BINDINGS and Op type helpers", () => {
			const ungenerated = new Set(["health", "auth"])
			const internalEndpoints = new Set([
				"artifacts.getFileContent",
				"artifacts.uploadBlob",
				"files.content",
				"files.upload",
				"inbound_deliveries.receive",
				"provider_credentials.create",
				"provider_credentials.list",
				"provider_credentials.revoke",
			])
			const expectedEndpoints = Object.entries(CheckfuApi.groups)
				.filter(([group]) => !ungenerated.has(group))
				.flatMap(([group, apiGroup]) =>
					Object.keys(apiGroup.endpoints).map((endpoint) => `${group}.${endpoint}`),
				)
				.filter((endpoint) => !internalEndpoints.has(endpoint))
				.sort()
			const boundEndpoints = SDK_OPERATION_BINDINGS.map(
				(binding) => `${binding.apiGroup}.${binding.apiEndpoint}`,
			).sort()
			expect(boundEndpoints).toEqual(expectedEndpoints)
			const ids = SDK_OPERATION_BINDINGS.map((b) => b.operationId)
			expect(ids).toContain("agents.create")
			expect(ids).toContain("sessions.events.list")
			expect(ids).toContain("sessions.events.stream")

			const listBinding = SDK_OPERATION_BINDINGS.find(
				(b) => b.operationId === "sessions.events.list",
			)
			expect(listBinding?.kind).toBe("paginated")
			const streamBinding = SDK_OPERATION_BINDINGS.find(
				(b) => b.operationId === "sessions.events.stream",
			)
			expect(streamBinding?.kind).toBe("sse")

			const sampleBody: BodyOf<Op<"agents.create">> = { name: "Bot", model: "gpt-6.2-sol" }
			expect(sampleBody.name).toBe("Bot")
			type EffectRetrieveAgent = ResultOf<Op<"agents.retrieve">>
			type JsonRetrieveAgent = JsonResultOf<Op<"agents.retrieve">>
			const checkTypes: readonly [EffectRetrieveAgent["type"]?, JsonRetrieveAgent["created_at"]?] =
				["agent", ISO_NOW]
			expect(checkTypes[0]).toBe("agent")
		})
	})

	describe("safety & lifecycle regression coverage", () => {
		it.effect("rejects constant idempotency headers before sending requests", () =>
			Effect.gen(function* () {
				let calls = 0
				const fetch = async () => {
					calls += 1
					return jsonResponse(sampleAgent(), 201)
				}
				const defaultHeaders = { "iDeMpOtEnCy-KeY": "constant" }
				const config = { apiKey: "ck_test_key", fetch }
				expect(() => new Checkfu({ ...config, defaultHeaders })).toThrow(CheckfuConfigError)
				const promiseClient = new Checkfu(config)
				try {
					expect(() => promiseClient.withOptions({ defaultHeaders })).toThrow(CheckfuConfigError)
				} finally {
					yield* Effect.promise(() => promiseClient.close())
				}

				const baseError = yield* Effect.flip(
					Effect.provide(CheckfuClient, makeEffectLayer(fetch, { defaultHeaders })),
				)
				const derivedError = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(client.withOptions({ defaultHeaders }))
				}).pipe(
					Effect.provide(makeEffectLayer(fetch, { defaultHeaders: { "Idempotency-Key": null } })),
				)
				for (const error of [baseError, derivedError]) {
					expect(error).toBeInstanceOf(CheckfuConfigError)
					expect(error.message).toContain("Pass idempotencyKey with each request")
				}
				expect(calls).toBe(0)
			}),
		)

		it.live("keeps automatic keys on one logical operation in both clients", () =>
			Effect.gen(function* () {
				const recordRequests = () => {
					const keys: Array<string | null> = []
					const fetch: typeof globalThis.fetch = async (input, init) => {
						keys.push(toWebRequest(input, init).headers.get("idempotency-key"))
						return keys.length === 1
							? jsonResponse(apiErrorBody("service_unavailable", "retry"), 503, {
									"retry-after-ms": "1",
								})
							: jsonResponse(sampleAgent(), 201)
					}
					return { fetch, keys }
				}
				const first = { name: "First", model: "fixture-model" }
				const second = { name: "Second", model: "fixture-model" }
				let defaultKey: string | null = null
				const defaultHeaders = {
					"Idempotency-Key": "overridden",
					get ["idempotency-key"]() {
						return defaultKey
					},
				}
				const effectTransport = recordRequests()
				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					yield* client.agents.create(first)
					yield* client.agents.create(second)
					const unkeyed = yield* client.withOptions({ defaultHeaders })
					defaultKey = "changed-after-construction"
					const derived = yield* unkeyed.withOptions({ defaultHeaders: { "x-test": "derived" } })
					yield* derived.agents.create(first)
					yield* derived.agents.create(second, { idempotencyKey: "explicit" })
				}).pipe(Effect.provide(makeEffectLayer(effectTransport.fetch)))

				const promiseTransport = recordRequests()
				yield* Effect.promise(async () => {
					const client = new Checkfu({ apiKey: "ck_test_key", fetch: promiseTransport.fetch })
					defaultKey = null
					const unkeyed = client.withOptions({ defaultHeaders })
					defaultKey = "changed-after-construction"
					const derived = unkeyed.withOptions({ defaultHeaders: { "x-test": "derived" } })
					try {
						await client.agents.create(first)
						await client.agents.create(second)
						await derived.agents.create(first)
						await derived.agents.create(second, { idempotencyKey: "explicit" })
					} finally {
						await Promise.all([client.close(), unkeyed.close(), derived.close()])
					}
				})

				for (const { keys } of [effectTransport, promiseTransport]) {
					const [firstKey, retryKey, secondKey] = keys
					expect(firstKey).toMatch(/^sdk_[0-9a-f]{24}$/)
					expect(retryKey).toBe(firstKey)
					expect(secondKey).toMatch(/^sdk_[0-9a-f]{24}$/)
					expect(secondKey).not.toBe(firstKey)
					expect(keys.slice(3)).toEqual([null, "explicit"])
				}
			}),
		)

		it.live(
			"bases mutation retry safety on the effective Idempotency-Key header sent on the wire",
			() =>
				Effect.gen(function* () {
					let strippedCalls = 0
					const strippedKeys: Array<string | null> = []
					const strippedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						strippedCalls += 1
						strippedKeys.push(req.headers.get("idempotency-key"))
						throw new TypeError("socket closed after commit")
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const err = yield* Effect.flip(
							client.agents.create(
								{ name: "NoRetry", model: "gpt-6.2-sol" },
								{ headers: { "Idempotency-Key": null } },
							),
						)
						expect(err._tag).toBe("APIConnectionError")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								fetch: strippedFetch,
							}),
						),
					)
					expect(strippedCalls).toBe(1)
					expect(strippedKeys).toEqual([null])

					let overrideCalls = 0
					const overrideKeys: Array<string | null> = []
					const overrideFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						overrideCalls += 1
						overrideKeys.push(req.headers.get("idempotency-key"))
						if (overrideCalls === 1) {
							throw new TypeError("transient drop")
						}
						return jsonResponse(sampleAgent(), 201)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const created = yield* client.agents.create(
							{ name: "ExplicitKey", model: "gpt-6.2-sol" },
							{ idempotencyKey: "k_explicit_1" },
						)
						expect(created.type).toBe("agent")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								defaultHeaders: { "Idempotency-Key": null },
								fetch: overrideFetch,
							}),
						),
					)
					expect(overrideCalls).toBe(2)
					expect(overrideKeys).toEqual(["k_explicit_1", "k_explicit_1"])

					let headerKeyCalls = 0
					const headerKeys: Array<string | null> = []
					const headerKeyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						headerKeyCalls += 1
						headerKeys.push(req.headers.get("idempotency-key"))
						if (headerKeyCalls === 1) {
							throw new TypeError("transient drop")
						}
						return jsonResponse(sampleAgent(), 201)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const created = yield* client.agents.create(
							{ name: "HeaderKey", model: "gpt-6.2-sol" },
							{ headers: { "Idempotency-Key": "k_hdr_1" } },
						)
						expect(created.type).toBe("agent")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								autoIdempotencyKey: false,
								fetch: headerKeyFetch,
							}),
						),
					)
					expect(headerKeyCalls).toBe(2)
					expect(headerKeys).toEqual(["k_hdr_1", "k_hdr_1"])
				}),
		)

		it.live(
			"does not retry partially accepted or unconfirmed batches without idempotency (even on 429/503)",
			() =>
				Effect.gen(function* () {
					let acceptedCalls = 0
					const acceptedFetch = (async () => {
						acceptedCalls += 1
						return jsonResponse(
							{
								type: "error",
								error: { type: "rate_limit_error", message: "throttled mid-batch" },
								request_id: "req_partial_429",
								accepted: [
									{
										type: "user.message",
										turn: 1,
										queued: false,
										content: [{ type: "text", text: "first" }],
									},
								],
								failed_index: 1,
							},
							429,
							{ "x-should-retry": "true", "retry-after-ms": "1" },
						)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const err = yield* Effect.flip(
							client.sessions.events.send("sess_1", {
								events: [
									{ type: "user.message", content: [{ type: "text", text: "first" }] },
									{ type: "user.message", content: [{ type: "text", text: "second" }] },
								],
							}),
						)
						expect(err._tag).toBe("RateLimitError")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								autoIdempotencyKey: false,
								fetch: acceptedFetch,
							}),
						),
					)
					expect(acceptedCalls).toBe(1)

					let unconfirmedCalls = 0
					const unconfirmedFetch = (async () => {
						unconfirmedCalls += 1
						return jsonResponse(
							{
								type: "error",
								error: { type: "service_unavailable", message: "outcome unknown" },
								request_id: "req_unconfirmed_503",
								unconfirmed_index: 0,
							},
							503,
							{ "retry-after-ms": "1" },
						)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const err = yield* Effect.flip(
							client.sessions.events.send("sess_1", {
								events: [{ type: "user.message", content: [{ type: "text", text: "first" }] }],
							}),
						)
						expect(err._tag).toBe("ServiceUnavailableError")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								autoIdempotencyKey: false,
								fetch: unconfirmedFetch,
							}),
						),
					)
					expect(unconfirmedCalls).toBe(1)

					let preCommitCalls = 0
					const preCommitFetch = (async () => {
						preCommitCalls += 1
						if (preCommitCalls === 1) {
							return jsonResponse(
								{
									type: "error",
									error: { type: "rate_limit_error", message: "try again" },
									request_id: "req_clean_429",
									failed_index: 0,
								},
								429,
								{ "retry-after-ms": "1" },
							)
						}
						return jsonResponse(
							{ data: [{ type: "user.interrupt", id: "evt_interrupt", processed_at: null }] },
							200,
						)
					}) as typeof globalThis.fetch

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const res = yield* client.sessions.events.send("sess_1", {
							events: [{ type: "user.interrupt" }],
						})
						expect(res.data).toHaveLength(1)
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								autoIdempotencyKey: false,
								fetch: preCommitFetch,
							}),
						),
					)
					expect(preCommitCalls).toBe(2)
				}),
		)

		it.live("enforces waitForPending timeout across slow in-flight requests", () =>
			Effect.gen(function* () {
				let fetchCalls = 0
				let abortedInFlight = false
				const slowFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
					fetchCalls += 1
					return await new Promise<Response>((_resolve, reject) => {
						const onAbort = () => {
							abortedInFlight = true
							reject(new DOMException("Aborted", "AbortError"))
						}
						if (init?.signal?.aborted) {
							onAbort()
							return
						}
						init?.signal?.addEventListener("abort", onAbort, { once: true })
					})
				}) as typeof globalThis.fetch

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const err = yield* Effect.flip(
						client.waitForPending(
							{ id: "agent_slow", type: "agent", pending: true },
							{
								timeout: "40 millis",
								initialDelay: "10 millis",
								until: () => true,
								requestOptions: { timeout: null, maxRetries: 0 },
							},
						),
					)
					expect(err._tag).toBe("APIConnectionTimeoutError")
				}).pipe(
					Effect.provide(
						CheckfuClient.layerFetch({
							apiKey: "ck_test_key",
							baseUrl: "http://localhost:1337",
							timeout: null,
							maxRetries: 0,
							fetch: slowFetch,
						}),
					),
				)
				expect(fetchCalls).toBe(1)
				expect(abortedInFlight).toBe(true)
			}),
		)

		it.live("revalidates inherited baseUrl when disabling allowInsecureHttp via withOptions", () =>
			Effect.gen(function* () {
				const err = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(client.withOptions({ allowInsecureHttp: false }))
				}).pipe(
					Effect.provide(
						CheckfuClient.layerFetch({
							apiKey: "ck_test_key",
							baseUrl: "http://api.example.com",
							allowInsecureHttp: true,
							fetch: async () => jsonResponse(sampleAgent()),
						}),
					),
				)
				expect(err._tag).toBe("CheckfuConfigError")
				expect(err.message).toContain("insecure HTTP")
			}),
		)

		it("returns readable Response bodies from asResponse() and withResponse() in a single fetch", async () => {
			let fetches = 0
			const mockFetch = (async () => {
				fetches += 1
				return jsonResponse(sampleAgent({ name: "ReadableBody" }), 201, {
					"request-id": "req_readable_1",
				})
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				const asRes = await client.agents
					.create({ name: "ReadableBody", model: "gpt-6.2-sol" })
					.asResponse()
				expect(asRes.bodyUsed).toBe(false)
				expect(asRes.status).toBe(201)
				const rawText = await asRes.text()
				expect(JSON.parse(rawText)).toMatchObject({ name: "ReadableBody" })
				expect(fetches).toBe(1)

				const withRes = await client.agents
					.create({ name: "ReadableBody", model: "gpt-6.2-sol" })
					.withResponse()
				expect(withRes.response.bodyUsed).toBe(false)
				expect(await withRes.response.json()).toMatchObject({ name: "ReadableBody" })
				expect(fetches).toBe(2)
			} finally {
				await client.close()
			}
		})

		it.each(["unary", "page"] as const)(
			"retains a %s raw response obtained before disposal",
			async (kind) => {
				let requests = 0
				const agent = sampleAgent()
				const payload = kind === "unary" ? agent : { data: [agent], next_page: null }
				const source = ` \n${JSON.stringify(payload, null, 2)}\n`
				const client = new Checkfu({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch: async () => {
						requests += 1
						return new Response(source, {
							headers: { "content-type": "application/json", "request-id": "req_inspection" },
						})
					},
				})
				try {
					const call = kind === "unary" ? client.agents.retrieve(agent.id) : client.agents.list()
					await call
					const response =
						kind === "unary" ? (await call.withResponse()).response : await call.asResponse()
					await client.close()
					expect(response.status).toBe(200)
					expect(response.headers.get("request-id")).toBe("req_inspection")
					expect(await response.text()).toBe(source)
					expect(requests).toBe(1)
				} finally {
					await client.close()
				}
			},
		)

		it("handles immediate aborts during Promise stream initialization without hanging or fetching", async () => {
			let fetches = 0
			const mockFetch = (async () => {
				fetches += 1
				return await new Promise<Response>(() => {})
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				const controller = new AbortController()
				const pendingStream = client.sessions.events.stream("sess_abort_init", undefined, {
					signal: controller.signal,
				})
				controller.abort()
				await expect(pendingStream).rejects.toThrow(APIUserAbortError)
				expect(fetches).toBe(0)
			} finally {
				await client.close()
			}
		})

		it.each([
			["left", "cancel"],
			["right", "eof"],
			["left", "error"],
			["right", "abort"],
		] as const)("closes a waiting tee branch (%s) while its peer sees %s", async (side, ending) => {
			const pullStarted = Promise.withResolvers<void>()
			const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
			const encoder = new TextEncoder()
			let cancellations = 0
			let requests = 0
			const body = new ReadableStream<Uint8Array>(
				{
					start: (source) => opened.resolve(source),
					pull: () => pullStarted.resolve(),
					cancel: () => {
						cancellations += 1
					},
				},
				{ highWaterMark: 0 },
			)
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: async () => {
					requests += 1
					return new Response(body, { headers: { "content-type": "text/event-stream" } })
				},
			})

			try {
				const stream = await client.sessions.events.stream(
					"sess_quiet",
					{},
					{ maxReconnectAttempts: 0 },
				)
				const [left, right] = stream.tee()
				const closing = (side === "left" ? left : right)[Symbol.asyncIterator]()
				const surviving = (side === "left" ? right : left)[Symbol.asyncIterator]()
				const pending = Promise.all([closing.next(), closing.next()])
				await pullStarted.promise
				await closing.return?.()
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					expect(
						await Promise.race([
							pending,
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(new Error("The quiet branch still has a waiter.")),
									2000,
								)
							}),
						]),
					).toEqual([
						{ done: true, value: undefined },
						{ done: true, value: undefined },
					])
				} finally {
					clearTimeout(timer)
				}
				const completed = await closing.next()
				Reflect.set(completed, "done", false)
				expect(await closing.next()).toEqual({ done: true, value: undefined })
				expect(cancellations).toBe(0)
				expect(stream.controller.signal.aborted).toBe(false)

				const source = await opened.promise
				const following = surviving.next()
				source.enqueue(encoder.encode(sseFrame(sampleUserMessageEvent(1))))
				expect((await following).value?.seq).toBe(1)
				const last = surviving.next()
				switch (ending) {
					case "cancel":
						await surviving.return?.()
						expect(await last).toEqual({ done: true, value: undefined })
						expect(cancellations).toBe(1)
						break
					case "eof":
						source.enqueue(encoder.encode(sseFrame(sampleArchivedEvent(2))))
						source.close()
						expect((await last).value?.seq).toBe(2)
						expect(await surviving.next()).toEqual({ done: true, value: undefined })
						break
					case "error":
						source.error(new Error("response body could not be read"))
						await expect(last).rejects.toBeInstanceOf(APIConnectionError)
						break
					case "abort":
						stream.controller.abort()
						await expect(last).rejects.toBeInstanceOf(APIUserAbortError)
						expect(await closing.next()).toEqual({ done: true, value: undefined })
						break
				}
				expect(requests).toBe(1)
			} finally {
				await client.close()
			}
		})

		it.each(["aborted", "closed"] as const)(
			"checks for a %s tee read before delivering a buffered event",
			async (action) => {
				const client = new Checkfu({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch: async () =>
						eventStreamResponse(
							sseFrame(sampleUserMessageEvent(1)) + sseFrame(sampleArchivedEvent(2)),
						),
				})
				try {
					const stream = await client.sessions.events.stream("sess_buffered")
					const [fastBranch, slowBranch] = stream.tee()
					const fast = fastBranch[Symbol.asyncIterator]()
					const slow = slowBranch[Symbol.asyncIterator]()
					expect((await fast.next()).value?.seq).toBe(1)
					const buffered = slow.next()
					if (action === "closed") {
						await slow.return?.()
						expect(await buffered).toEqual({ done: true, value: undefined })
						expect((await fast.next()).value?.seq).toBe(2)
					} else {
						stream.controller.abort()
						await expect(buffered).rejects.toBeInstanceOf(APIUserAbortError)
					}
				} finally {
					await client.close()
				}
			},
		)

		it("stops buffering closed tee() branches while the surviving branch drains", async () => {
			const encoder = new TextEncoder()
			let bodyCanceled = false
			const mockFetch = (async () => {
				const payload = [
					sseFrame(sampleUserMessageEvent(1)),
					sseFrame(sampleUserMessageEvent(2)),
					sseFrame(sampleUserMessageEvent(3)),
					sseFrame(sampleArchivedEvent(4)),
				].join("")
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode(payload))
						controller.close()
					},
					cancel() {
						bodyCanceled = true
					},
				})
				return new Response(body, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})
			}) as typeof globalThis.fetch

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				const live = await client.sessions.events.stream("sess_tee_close")
				const [left, right] = live.tee()
				const leftSeen: Array<number> = []
				for await (const ev of left) {
					leftSeen.push(ev.seq)
					if (ev.seq === 1) {
						break
					}
				}
				expect(leftSeen).toEqual([1])
				const rightSeen: Array<number> = []
				for await (const ev of right) {
					rightSeen.push(ev.seq)
				}
				expect(rightSeen).toEqual([1, 2, 3, 4])
				expect(bodyCanceled).toBe(false)
			} finally {
				await client.close()
			}
		})

		it.live(
			"does not retry ambiguous gateway 503/408/429 or Checkfu 503 on unkeyed writes, while retrying keyed writes",
			() =>
				Effect.gen(function* () {
					const ambiguousCases: ReadonlyArray<{
						readonly label: string
						readonly makeResponse: () => Response
					}> = [
						{
							label: "plain gateway 503",
							makeResponse: () => new Response("Service Unavailable", { status: 503 }),
						},
						{
							label: "plain gateway 408",
							makeResponse: () => new Response("Request Timeout", { status: 408 }),
						},
						{
							label: "plain gateway 429",
							makeResponse: () => new Response("Too Many Requests", { status: 429 }),
						},
						{
							label: "Checkfu 503 envelope",
							makeResponse: () =>
								jsonResponse(
									apiErrorBody("service_unavailable", "Timed out waiting for view consistency."),
									503,
								),
						},
					]

					for (const testCase of ambiguousCases) {
						let unkeyedCreateCalls = 0
						yield* Effect.gen(function* () {
							const client = yield* CheckfuClient
							yield* Effect.flip(client.agents.create({ name: "Unkeyed", model: "gpt-6.2-sol" }))
						}).pipe(
							Effect.provide(
								CheckfuClient.layerFetch({
									apiKey: "ck_test_key",
									baseUrl: "http://localhost:1337",
									maxRetries: 2,
									autoIdempotencyKey: false,
									fetch: async () => {
										unkeyedCreateCalls += 1
										return testCase.makeResponse()
									},
								}),
							),
						)
						expect(unkeyedCreateCalls, `${testCase.label} on unkeyed create`).toBe(1)

						let unkeyedSendCalls = 0
						yield* Effect.gen(function* () {
							const client = yield* CheckfuClient
							yield* Effect.flip(
								client.sessions.events.send("sess_1", {
									events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
								}),
							)
						}).pipe(
							Effect.provide(
								CheckfuClient.layerFetch({
									apiKey: "ck_test_key",
									baseUrl: "http://localhost:1337",
									maxRetries: 2,
									autoIdempotencyKey: false,
									fetch: async () => {
										unkeyedSendCalls += 1
										return testCase.makeResponse()
									},
								}),
							),
						)
						expect(unkeyedSendCalls, `${testCase.label} on unkeyed send`).toBe(1)
					}

					let keyedCalls = 0
					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const agent = yield* client.agents.create({ name: "Keyed", model: "gpt-6.2-sol" })
						expect(agent.type).toBe("agent")
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseUrl: "http://localhost:1337",
								maxRetries: 2,
								autoIdempotencyKey: true,
								fetch: async () => {
									keyedCalls += 1
									if (keyedCalls === 1) {
										return new Response("Service Unavailable", {
											status: 503,
											headers: { "retry-after-ms": "1" },
										})
									}
									return jsonResponse(sampleAgent(), 201)
								},
							}),
						),
					)
					expect(keyedCalls).toBe(2)
				}),
		)

		it.each(["defect", "abort", "wrong MIME type"] as const)(
			"cancels a Promise stream body when open ends with %s",
			async (ending) => {
				const entered = Promise.withResolvers<void>()
				const cleanup = Promise.withResolvers<void>()
				const abort = new AbortController()
				const defect = new Error("opening callback failed")
				const pull = vi.fn()
				const cancel = vi.fn(() => cleanup.promise)
				const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
				const fetch = vi.fn(
					async () =>
						new Response(body, {
							headers: {
								"content-type": ending === "wrong MIME type" ? "text/plain" : "text/event-stream",
							},
						}),
				)
				const onOpen = vi.fn(() =>
					ending === "abort"
						? Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.never))
						: Effect.die(defect),
				)
				const client = new Checkfu({ apiKey: "ck_test_key", fetch })
				try {
					const opening = client.sessions.events.stream("sess_1", undefined, {
						signal: abort.signal,
						onOpen,
					})
					if (ending === "abort") {
						const rejected = expect(opening).rejects.toBeInstanceOf(APIUserAbortError)
						await entered.promise
						abort.abort()
						await rejected
					} else if (ending === "defect") {
						await expect(opening).rejects.toBe(defect)
					} else {
						await expect(opening).rejects.toThrow("Expected text/event-stream")
					}
					// Wait for shutdown before resolving the producer's cancellation promise.
					await client.close()
					expect(cancel).toHaveBeenCalledTimes(1)
					expect(pull).not.toHaveBeenCalled()
					expect(fetch).toHaveBeenCalledTimes(1)
					expect(onOpen).toHaveBeenCalledTimes(ending === "wrong MIME type" ? 0 : 1)
					expect(body.locked).toBe(false)
				} finally {
					cleanup.resolve()
					await client.close()
				}
			},
		)

		it("reads the body after opening and only notifies once across reconnects", async () => {
			const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
				controller.enqueue(new TextEncoder().encode(sseFrame(sampleUserMessageEvent(1))))
				controller.close()
			})
			const cancel = vi.fn()
			const firstBody = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
			const cancelBody = vi.spyOn(firstBody, "cancel")
			let fetches = 0
			const fetch = async () => {
				fetches += 1
				return new Response(fetches === 1 ? firstBody : sseFrame(sampleArchivedEvent(2)), {
					headers: { "content-type": "text/event-stream" },
				})
			}
			const onOpen = vi.fn(() =>
				Effect.sync(() => {
					expect(firstBody.locked).toBe(false)
					expect(pull).not.toHaveBeenCalled()
				}),
			)
			const client = new Checkfu({ apiKey: "ck_test_key", fetch })
			try {
				const stream = await client.sessions.events.stream("sess_1", undefined, { onOpen })
				const sequences: Array<number> = []
				for await (const event of stream) {
					sequences.push(event.seq)
				}
				expect(sequences).toEqual([1, 2])
				expect(onOpen).toHaveBeenCalledExactlyOnceWith(200)
				expect(pull).toHaveBeenCalledTimes(1)
				expect(cancel).not.toHaveBeenCalled()
				expect(cancelBody).not.toHaveBeenCalled()
				expect(firstBody.locked).toBe(false)
				expect(fetches).toBe(2)
			} finally {
				await client.close()
			}
		})

		it("settles Promise stream open and iteration cleanly when the producer fiber defects", async () => {
			const mockFetch = async () =>
				new Response(sseFrame(sampleUserMessageEvent(1)), {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				await expect(
					client.sessions.events.stream("sess_defect_open", undefined, {
						onOpen: () => Effect.die(new Error("onOpen boom")),
					}),
				).rejects.toThrow("onOpen boom")
			} finally {
				await client.close()
			}

			const managed = ManagedRuntime.make(
				CheckfuClient.layerFetch({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch: mockFetch,
				}),
			)
			try {
				const promiseRuntime = makePromiseSdkRuntime(
					managed,
					Effect.map(CheckfuClient, (c) => c[INTERNAL_EFFECT_RUNTIME]),
				)
				const stream = await executeSseStreamPromise(promiseRuntime, undefined, (_rt, opts) =>
					Stream.unwrap(
						Effect.gen(function* () {
							if (opts.onOpen !== undefined) {
								yield* opts.onOpen(200)
							}
							return Stream.concat(
								Stream.make(sampleUserMessageEvent(1)),
								Stream.fromEffect(Effect.die(new Error("post-open defect"))),
							)
						}),
					),
				)
				const seen: Array<number> = []
				await expect(
					(async () => {
						for await (const ev of stream) {
							seen.push(ev.seq)
						}
					})(),
				).rejects.toThrow("post-open defect")
				expect(seen).toEqual([1])
			} finally {
				await managed.dispose()
			}
		})

		it("cleans up unread and pending Session streams on client disposal", async () => {
			const shutdown = new AbortController()
			let requests = 0
			let cancelled = 0
			const client = new Checkfu({
				apiKey: "ck_test",
				baseUrl: "http://localhost:1337",
				fetch: async () => {
					requests += 1
					return requests === 1
						? new Response(null, { status: 204 })
						: new Response(
								new ReadableStream({
									cancel() {
										cancelled += 1
									},
								}),
								{
									headers: { "content-type": "text/event-stream" },
								},
							)
				},
			})
			const listeners = trackAbortListeners(shutdown.signal)
			try {
				expect(listeners()).toBe(0)
				const unread = await client.sessions.events.stream("sess_1", undefined, {
					signal: shutdown.signal,
				})
				const live = await client.sessions.events.stream("sess_1", undefined, {
					signal: shutdown.signal,
				})
				const unopened = unread[Symbol.asyncIterator]()
				const iterator = live[Symbol.asyncIterator]()
				const pending = iterator.next()
				expect(listeners()).toBe(2)
				await client.close()
				expect(listeners()).toBe(0)
				expect(await pending).toEqual({ done: true, value: undefined })
				expect(await unopened.next()).toEqual({ done: true, value: undefined })
				expect(await iterator.return?.()).toEqual({ done: true, value: undefined })
				await client.close()
				shutdown.abort()
				expect(cancelled).toBe(1)
			} finally {
				await client.close()
			}
		})

		it.each(["pending", "later"] as const)(
			"discards a buffered tee read at disposal even when read %s",
			async (mode) => {
				const shutdown = new AbortController()
				const listeners = trackAbortListeners(shutdown.signal)
				const terminal = { ...sampleUserMessageEvent(2), type: "session.archived" }
				const messages = `id: 1\nevent: user.message\ndata: ${JSON.stringify(sampleUserMessageEvent(1))}\n\n`
				const archive = `id: 2\nevent: session.archived\ndata: ${JSON.stringify(terminal)}\n\n`
				const client = new Checkfu({
					apiKey: "ck_test",
					baseUrl: "http://localhost:1337",
					fetch: async () =>
						new Response(messages + archive, {
							headers: { "content-type": "text/event-stream" },
						}),
				})
				try {
					const stream = await client.sessions.events.stream("sess_1", undefined, {
						signal: shutdown.signal,
					})
					const [fast, slow] = stream.tee().map((branch) => branch[Symbol.asyncIterator]())
					expect(await fast!.next()).toMatchObject({ done: false, value: { seq: 1 } })
					// The source is drained while the second branch still owns its buffered copy.
					expect(await fast!.next()).toMatchObject({ value: { type: "session.archived" } })
					expect(await fast!.next()).toEqual({ done: true, value: undefined })
					const pending = mode === "pending" ? slow!.next() : undefined
					await client.close()
					expect(await (pending ?? slow!.next())).toEqual({ done: true, value: undefined })
					expect(listeners()).toBe(0)
				} finally {
					await client.close()
				}
			},
		)

		it("does not deliver a buffered tee error after disposal starts", async () => {
			const client = new Checkfu({
				apiKey: "ck_test",
				baseUrl: "http://localhost:1337",
				fetch: async () =>
					new Response("id: 1\nevent: user.message\ndata: invalid\n\n", {
						headers: { "content-type": "text/event-stream" },
					}),
			})
			try {
				const stream = await client.sessions.events.stream("sess_1")
				const [fast, slow] = stream.tee()
				await expect(fast[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(APIConnectionError)
				const pending = slow[Symbol.asyncIterator]().next()
				await client.close()
				expect(await pending).toEqual({ done: true, value: undefined })
			} finally {
				await client.close()
			}
		})

		it("retains the abort outcome of a pending tee read when that branch is returned", async () => {
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: async () =>
					new Response(new ReadableStream(), {
						headers: { "content-type": "text/event-stream" },
					}),
			})
			try {
				const stream = await client.sessions.events.stream("sess_1")
				const [branch] = stream.tee()
				const iterator = branch[Symbol.asyncIterator]()
				const pending = expect(iterator.next()).rejects.toBeInstanceOf(APIUserAbortError)
				stream.controller.abort()
				await iterator.return?.()
				await pending
			} finally {
				await client.close()
			}
		})

		it("releases the caller signal when a Session stream cannot open or is already aborted", async () => {
			const shutdown = new AbortController()
			const listeners = trackAbortListeners(shutdown.signal)
			let requests = 0
			const client = new Checkfu({
				apiKey: "ck_test",
				baseUrl: "http://localhost:1337",
				fetch: async () => {
					requests += 1
					return Response.json(
						{ error: { type: "not_found_error", message: "Session not found." } },
						{ status: 404 },
					)
				},
			})
			try {
				const stream = () =>
					client.sessions.events.stream("sess_1", undefined, { signal: shutdown.signal })
				await expect(stream()).rejects.toMatchObject({ status: 404 })
				expect(listeners()).toBe(0)
				shutdown.abort()
				await expect(stream()).rejects.toBeInstanceOf(APIUserAbortError)
				expect(listeners()).toBe(0)
				expect(requests).toBe(1)
			} finally {
				await client.close()
			}
		})

		it.each([
			{ consumer: "awaited iterator", pending: false, keepalive: false },
			{ consumer: "awaited iterator", pending: true, keepalive: false },
			{ consumer: "direct iterator", pending: false, keepalive: false },
			{ consumer: "direct iterator", pending: true, keepalive: false },
			{ consumer: "direct iterator", pending: true, keepalive: true },
		])(
			"closes a $consumer after opening (pending=$pending, keepalive=$keepalive)",
			async ({ consumer, pending, keepalive }) => {
				const pulled = Promise.withResolvers<void>()
				const cancel = vi.fn()
				let sentKeepalive = false
				const body = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							pulled.resolve()
							if (keepalive && !sentKeepalive) {
								controller.enqueue(new TextEncoder().encode(": keepalive\n\n"))
								sentKeepalive = true
							}
						},
						cancel,
					},
					{ highWaterMark: 0 },
				)
				const fetch = vi.fn(
					async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
				)
				const client = new Checkfu({ apiKey: "ck_test", fetch })
				try {
					const request = client.sessions.events.stream("sess_1", undefined, { idleTimeoutMs: 0 })
					const opened = await request
					await pulled.promise
					const iterator = (consumer === "direct iterator" ? request : opened)[
						Symbol.asyncIterator
					]()
					const read = pending ? iterator.next() : undefined
					const returned = iterator.return?.(undefined)
					await expect.poll(() => cancel.mock.calls.length, { timeout: 500 }).toBe(1)
					expect(await returned).toEqual({ done: true, value: undefined })
					if (read !== undefined) {
						expect(await read).toEqual({ done: true, value: undefined })
					}
					await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
					await expect(iterator.return?.(undefined)).resolves.toEqual({
						done: true,
						value: undefined,
					})
					expect(cancel).toHaveBeenCalledTimes(1)
					expect(fetch).toHaveBeenCalledTimes(1)
				} finally {
					await client.close()
				}
			},
		)

		it("closes a direct iterator before dispatching its opening request", async () => {
			const fetch = vi.fn(async () => new Response(null, { status: 204 }))
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1")
				const iterator = request[Symbol.asyncIterator]()
				await expect(iterator.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				await expect(request).rejects.toBeInstanceOf(APIUserAbortError)
				await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
				expect(fetch).not.toHaveBeenCalled()
			} finally {
				await client.close()
			}
		})

		it("lets only the direct iterator that owns a pending open cancel the request", async () => {
			const dispatched = Promise.withResolvers<AbortSignal>()
			const abort = vi.fn()
			const fetch = vi
				.fn<typeof globalThis.fetch>()
				.mockImplementationOnce(async (_input, options) => {
					const signal = options?.signal
					if (signal === undefined || signal === null) {
						throw new Error("The session stream did not pass a request signal.")
					}
					dispatched.resolve(signal)
					return new Promise<Response>((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => {
								abort()
								reject(signal.reason)
							},
							{ once: true },
						)
					})
				})
				.mockImplementationOnce(async () => jsonResponse(sampleAgent()))
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1", undefined, { idleTimeoutMs: 0 })
				const owner = request[Symbol.asyncIterator]()
				const read = owner.next()
				const signal = await dispatched.promise
				const other = request[Symbol.asyncIterator]()
				await expect(other.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				const leaving = request[Symbol.asyncIterator]()
				const abandonedRead = leaving.next()
				await expect(leaving.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				await expect(abandonedRead).resolves.toEqual({ done: true, value: undefined })
				expect(signal.aborted).toBe(false)
				expect(fetch).toHaveBeenCalledTimes(1)
				const waiting = request[Symbol.asyncIterator]().next()
				const observedFailure = expect(waiting).rejects.toBeInstanceOf(APIUserAbortError)
				const returned = owner.return(undefined)
				await expect.poll(() => signal.aborted, { timeout: 1000 }).toBe(true)
				await expect(returned).resolves.toEqual({ done: true, value: undefined })
				await expect(read).resolves.toEqual({ done: true, value: undefined })
				await observedFailure
				await expect(request).rejects.toBeInstanceOf(APIUserAbortError)
				expect(abort).toHaveBeenCalledTimes(1)
				expect(fetch).toHaveBeenCalledTimes(1)
				await expect(client.agents.retrieve("agent_1")).resolves.toMatchObject({ id: "agent_1" })
			} finally {
				await client.close()
			}
		})

		it("closes a direct iterator while an opening callback holds a response body", async () => {
			const entered = Promise.withResolvers<void>()
			const cancel = vi.fn()
			const pull = vi.fn()
			const body = new ReadableStream<Uint8Array>({ cancel, pull }, { highWaterMark: 0 })
			const fetch = vi.fn(
				async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			)
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1", undefined, {
					onOpen: () => Effect.sync(() => entered.resolve()).pipe(Effect.andThen(Effect.never)),
				})
				await entered.promise
				const iterator = request[Symbol.asyncIterator]()
				const returned = iterator.return(undefined)
				await expect.poll(() => cancel.mock.calls.length, { timeout: 1000 }).toBe(1)
				await expect(returned).resolves.toEqual({ done: true, value: undefined })
				await expect(request).rejects.toBeInstanceOf(APIUserAbortError)
				expect(pull).not.toHaveBeenCalled()
				expect(body.locked).toBe(false)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				await client.close()
			}
		})

		it("leaves a pending awaited stream open when an unused direct iterator returns", async () => {
			const dispatched = Promise.withResolvers<AbortSignal | null | undefined>()
			const response = Promise.withResolvers<Response>()
			const cancel = vi.fn()
			const fetch = vi.fn<typeof globalThis.fetch>((_input, options) => {
				dispatched.resolve(options?.signal)
				return response.promise
			})
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1", undefined, { idleTimeoutMs: 0 })
				const owner = (async () => (await request)[Symbol.asyncIterator]())()
				void owner.catch(() => undefined)
				const signal = await dispatched.promise
				await expect(request[Symbol.asyncIterator]().return(undefined)).resolves.toEqual({
					done: true,
					value: undefined,
				})
				expect(signal?.aborted).toBe(false)
				const body = new ReadableStream<Uint8Array>({
					start: (controller) =>
						controller.enqueue(new TextEncoder().encode(sseFrame(sampleUserMessageEvent(1)))),
					cancel,
				})
				response.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }))
				const iterator = await owner
				await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { seq: 1 } })
				await iterator.return?.(undefined)
				expect(cancel).toHaveBeenCalledTimes(1)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				response.resolve(new Response(null, { status: 204 }))
				await client.close()
			}
		})

		it.each([
			{ turns: 0, observation: "await" },
			{ turns: 2, observation: "await" },
			{ turns: 4, observation: "await" },
			{ turns: 6, observation: "await" },
			{ turns: 8, observation: "await" },
			{ turns: 4, observation: "finally" },
			{ turns: 6, observation: "finally" },
			{ turns: 8, observation: "catch" },
			{ turns: 4, observation: "all" },
			{ turns: 4, observation: "allSettled" },
			{ turns: 4, observation: "race" },
		])(
			"leaves the stream with an earlier awaited iterator as opening settles ($observation, $turns microtasks)",
			async ({ turns, observation }) => {
				const entered = Promise.withResolvers<void>()
				const release = Promise.withResolvers<void>()
				const cancel = vi.fn()
				const body = new ReadableStream<Uint8Array>({
					start: (controller) =>
						controller.enqueue(new TextEncoder().encode(sseFrame(sampleUserMessageEvent(1)))),
					cancel,
				})
				const fetch = vi.fn(
					async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
				)
				const client = new Checkfu({ apiKey: "ck_test", fetch })
				try {
					const request = client.sessions.events.stream("sess_1", undefined, {
						idleTimeoutMs: 0,
						onOpen: () =>
							Effect.sync(() => entered.resolve()).pipe(
								Effect.andThen(Effect.promise(() => release.promise)),
							),
					})
					const observe = () => {
						switch (observation) {
							case "finally":
								return request.finally(() => undefined)
							case "catch":
								return request.catch((error: unknown) => {
									throw error
								})
							case "all":
								return Promise.all([request]).then(([stream]) => stream)
							case "allSettled":
								return Promise.allSettled([request]).then(([result]) => {
									if (result.status !== "fulfilled") {
										throw new Error("The awaited stream failed to open.")
									}
									return result.value
								})
							case "race":
								return Promise.race([request])
							default:
								return request
						}
					}
					const observed = observe()
					const awaiting = (async () => (await observed)[Symbol.asyncIterator]())()
					void awaiting.catch(() => undefined)
					await entered.promise
					release.resolve()
					// Let the contender arrive at different points in the opening handoff.
					for (let turn = 0; turn < turns; turn += 1) {
						await Promise.resolve()
					}
					await expect(request[Symbol.asyncIterator]().return(undefined)).resolves.toEqual({
						done: true,
						value: undefined,
					})
					const owner = await awaiting
					expect(cancel).not.toHaveBeenCalled()
					await expect(owner.next()).resolves.toMatchObject({ value: { seq: 1 }, done: false })
					await owner.return?.(undefined)
					expect(cancel).toHaveBeenCalledTimes(1)
					expect(fetch).toHaveBeenCalledTimes(1)
				} finally {
					release.resolve()
					await client.close()
				}
			},
		)

		it("returns an unused public EventStreamPromise iterator while its promise is pending", async () => {
			const pending = Promise.withResolvers<EventStream<string>>()
			const request = new EventStreamPromise(pending.promise)
			const stream = new EventStream<string>(
				new AbortController(),
				() => Promise.resolve({ done: true, value: undefined }),
				() => Promise.resolve(),
			)
			const completed = vi.fn()
			const returned = request[Symbol.asyncIterator]().return(undefined).then(completed)
			try {
				await expect.poll(() => completed.mock.calls.length, { timeout: 500 }).toBe(1)
				expect(completed).toHaveBeenCalledExactlyOnceWith({ done: true, value: undefined })
			} finally {
				pending.resolve(stream)
				await returned
			}
			expect(await request).toBe(stream)
		})

		it("releases a late response from a fetch that resolves after its direct iterator returns", async () => {
			const dispatched = Promise.withResolvers<AbortSignal | null | undefined>()
			const response = Promise.withResolvers<Response>()
			const cancel = vi.fn()
			const fetch = vi.fn<typeof globalThis.fetch>((_input, options) => {
				dispatched.resolve(options?.signal)
				return response.promise
			})
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1", undefined, { idleTimeoutMs: 0 })
				const iterator = request[Symbol.asyncIterator]()
				const read = iterator.next()
				const signal = await dispatched.promise
				await expect(iterator.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				await expect(read).resolves.toEqual({ done: true, value: undefined })
				expect(signal?.aborted).toBe(true)
				response.resolve(
					new Response(new ReadableStream({ cancel }), {
						headers: { "content-type": "text/event-stream" },
					}),
				)
				await expect.poll(() => cancel.mock.calls.length, { timeout: 500 }).toBe(1)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				response.resolve(new Response(null, { status: 204 }))
				await client.close()
			}
		})

		it("does not close a Session event stream already claimed through await", async () => {
			const cancel = vi.fn()
			const body = new ReadableStream<Uint8Array>({ cancel })
			const fetch = vi.fn(
				async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			)
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1", undefined, { idleTimeoutMs: 0 })
				const owner = (await request)[Symbol.asyncIterator]()
				const pending = owner.next()
				const other = request[Symbol.asyncIterator]()
				await expect(other.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				expect(cancel).not.toHaveBeenCalled()
				await expect(request[Symbol.asyncIterator]().next()).rejects.toBeInstanceOf(
					APIConnectionError,
				)
				await owner.return?.(undefined)
				await expect(pending).resolves.toEqual({ done: true, value: undefined })
				expect(cancel).toHaveBeenCalledTimes(1)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				await client.close()
			}
		})

		it("closes the response when a directly iterated Session event loop breaks", async () => {
			const cancel = vi.fn()
			const body = new ReadableStream<Uint8Array>({
				start: (controller) =>
					controller.enqueue(new TextEncoder().encode(sseFrame(sampleUserMessageEvent(1)))),
				cancel,
			})
			const fetch = vi.fn(
				async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			)
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const events: Array<number> = []
				for await (const event of client.sessions.events.stream("sess_1")) {
					events.push(event.seq)
					break
				}
				expect(events).toEqual([1])
				expect(cancel).toHaveBeenCalledTimes(1)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				await client.close()
			}
		})

		it("reports a failed opening through direct iteration and leaves its iterator completed", async () => {
			const fetch = vi.fn(async () =>
				Response.json(
					{ error: { type: "not_found_error", message: "Session missing" } },
					{ status: 404 },
				),
			)
			const client = new Checkfu({ apiKey: "ck_test", fetch })
			try {
				const request = client.sessions.events.stream("sess_1")
				const iterator = request[Symbol.asyncIterator]()
				await expect(iterator.next()).rejects.toMatchObject({ status: 404 })
				await expect(request).rejects.toMatchObject({ status: 404 })
				await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
				await expect(iterator.return(undefined)).resolves.toEqual({ done: true, value: undefined })
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				await client.close()
			}
		})

		it.each(["throw", "async disposal", "external abort", "client close"] as const)(
			"settles a pending direct iterator read on %s",
			async (ending) => {
				const abort = new AbortController()
				const cancel = vi.fn()
				const fetch = vi.fn(
					async () =>
						new Response(new ReadableStream<Uint8Array>({ cancel }), {
							headers: { "content-type": "text/event-stream" },
						}),
				)
				const client = new Checkfu({ apiKey: "ck_test", fetch })
				try {
					const request = client.sessions.events.stream("sess_1", undefined, {
						signal: abort.signal,
						idleTimeoutMs: 0,
					})
					await request
					const iterator = request[Symbol.asyncIterator]()
					expect(iterator[Symbol.asyncIterator]()).toBe(iterator)
					const first = iterator.next()
					const read =
						ending === "external abort"
							? expect(first).rejects.toBeInstanceOf(APIUserAbortError)
							: expect(first).resolves.toEqual({ done: true, value: undefined })
					if (ending === "throw") {
						const error = new Error("Consumer stopped.")
						await expect(iterator.throw(error)).rejects.toBe(error)
					} else if (ending === "async disposal") {
						await iterator[Symbol.asyncDispose]()
					} else if (ending === "external abort") {
						abort.abort()
					} else {
						await Promise.all([iterator.return(undefined), client.close()])
					}
					await read
					await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined })
					await expect.poll(() => cancel.mock.calls.length, { timeout: 1000 }).toBe(1)
					expect(fetch).toHaveBeenCalledTimes(1)
				} finally {
					await client.close()
				}
			},
		)

		it("stops yielding buffered events immediately after abort() or iterator.return()", async () => {
			const payload = [
				sseFrame(sampleUserMessageEvent(1)),
				sseFrame(sampleUserMessageEvent(2)),
				sseFrame(sampleUserMessageEvent(3)),
				sseFrame(sampleArchivedEvent(4)),
			].join("")
			const mockFetch = async () =>
				new Response(payload, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				const abortStream = await client.sessions.events.stream("sess_buffered_abort")
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 15)
				})
				const abortIter = abortStream[Symbol.asyncIterator]()
				const first = await abortIter.next()
				expect(first.done).toBe(false)
				expect(first.value?.seq).toBe(1)
				abortStream.controller.abort()
				await expect(abortIter.next()).rejects.toThrow(APIUserAbortError)

				const returnStream = await client.sessions.events.stream("sess_buffered_return")
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 15)
				})
				const returnIter = returnStream[Symbol.asyncIterator]()
				const rFirst = await returnIter.next()
				expect(rFirst.done).toBe(false)
				expect(rFirst.value?.seq).toBe(1)
				expect(await returnIter.return?.()).toEqual({ value: undefined, done: true })
				expect(await returnIter.next()).toEqual({ value: undefined, done: true })
			} finally {
				await client.close()
			}
		})

		it.live("delivers complete SSE frames before an oversized trailing frame", () =>
			Effect.gen(function* () {
				const oversizedChunk = `${sseFrame(sampleUserMessageEvent(1))}id: 2\nevent: user.message\ndata: ${"x".repeat(10 * 1024 * 1024 + 64)}`
				const oversizedFetch = async () =>
					new Response(oversizedChunk, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					})

				const deliveredBeforeError: Array<number> = []
				const oversizedErr = yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					return yield* Effect.flip(
						client.sessions.events.stream("sess_oversized").pipe(
							Stream.runForEach((ev) =>
								Effect.sync(() => {
									deliveredBeforeError.push(ev.seq)
								}),
							),
						),
					)
				}).pipe(Effect.provide(makeEffectLayer(oversizedFetch)))
				expect(deliveredBeforeError).toEqual([1])
				expect(oversizedErr._tag).toBe("APIConnectionError")
				expect(oversizedErr.message).toContain("Event stream decode failed")
			}),
		)

		it.live(
			"restricts positive x-should-retry hints to idempotent writes and refuses unkeyed replay",
			() =>
				Effect.gen(function* () {
					let unkeyedCreateCalls = 0
					const gateway503HintFetch = (async () => {
						unkeyedCreateCalls += 1
						return new Response("upstream unavailable", {
							status: 503,
							headers: {
								"content-type": "text/plain",
								"x-should-retry": "true",
								"retry-after-ms": "1",
							},
						})
					}) as typeof globalThis.fetch

					const createErr = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(client.agents.create({ name: "NoDup", model: "gpt-6.2-sol" }))
					}).pipe(
						Effect.provide(
							makeEffectLayer(gateway503HintFetch, {
								maxRetries: 2,
								autoIdempotencyKey: false,
							}),
						),
					)
					expect(createErr._tag).toBe("ServiceUnavailableError")
					expect(unkeyedCreateCalls).toBe(1)

					let unkeyedSendCalls = 0
					const unkeyedSendFetch = (async () => {
						unkeyedSendCalls += 1
						return new Response("gateway throttled", {
							status: 429,
							headers: {
								"content-type": "text/plain",
								"x-should-retry": "true",
								"retry-after-ms": "1",
							},
						})
					}) as typeof globalThis.fetch

					const sendErr = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(
							client.sessions.events.send("sess_1", {
								events: [{ type: "user.message", content: [{ type: "text", text: "once" }] }],
							}),
						)
					}).pipe(
						Effect.provide(
							makeEffectLayer(unkeyedSendFetch, {
								maxRetries: 2,
								autoIdempotencyKey: false,
							}),
						),
					)
					expect(sendErr._tag).toBe("RateLimitError")
					expect(unkeyedSendCalls).toBe(1)

					let keyedCreateCalls = 0
					const keyedRetryFetch = (async () => {
						keyedCreateCalls += 1
						if (keyedCreateCalls === 1) {
							return new Response("upstream unavailable", {
								status: 503,
								headers: {
									"content-type": "text/plain",
									"x-should-retry": "true",
									"retry-after-ms": "1",
								},
							})
						}
						return jsonResponse(sampleAgent({ id: "agent_keyed" }), 201)
					}) as typeof globalThis.fetch

					const created = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* client.agents.create({ name: "Safe", model: "gpt-6.2-sol" })
					}).pipe(
						Effect.provide(
							makeEffectLayer(keyedRetryFetch, {
								maxRetries: 2,
								autoIdempotencyKey: true,
							}),
						),
					)
					expect(created.id).toBe("agent_keyed")
					expect(keyedCreateCalls).toBe(2)

					let suppressed429Calls = 0
					const suppressed429Fetch = (async () => {
						suppressed429Calls += 1
						return jsonResponse(apiErrorBody("rate_limit_error", "quota exhausted"), 429, {
							"x-should-retry": "false",
							"retry-after-ms": "1",
						})
					}) as typeof globalThis.fetch

					const suppressedErr = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(
							client.agents.create({ name: "NoRetry", model: "gpt-6.2-sol" }),
						)
					}).pipe(
						Effect.provide(
							makeEffectLayer(suppressed429Fetch, {
								maxRetries: 2,
								autoIdempotencyKey: false,
							}),
						),
					)
					expect(suppressedErr._tag).toBe("RateLimitError")
					expect(suppressed429Calls).toBe(1)
				}),
		)

		for (const frameId of ["tok_beta", "café", "便签"]) {
			it.live(`preserves opaque SSE IDs and resets across retries with ${frameId}`, () =>
				Effect.gen(function* () {
					const seenHeaderBytes: Array<ReadonlyArray<number> | null> = []
					const seenContexts: Array<{
						readonly reconnect: boolean
						readonly cursor: string | undefined
					}> = []
					let connectionIndex = 0
					const genericFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const header = req.headers.get("last-event-id")
						seenHeaderBytes.push(
							header === null ? null : Array.from(header, (byte) => byte.charCodeAt(0)),
						)
						connectionIndex += 1
						if (connectionIndex === 1) {
							return jsonResponse(apiErrorBody("service_unavailable", "retry"), 503, {
								"retry-after-ms": "1",
							})
						}
						if (connectionIndex === 2) {
							return new Response(`id: tok_alpha\ndata: {"n":1}\n\nid: ${frameId}\n\n`, {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							})
						}
						if (connectionIndex === 3) {
							return new Response('data: {"n":2}\n\nid:\n\n', {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							})
						}
						if (connectionIndex === 4) {
							return new Response('id: tok_gamma\ndata: {"n":3}\n\nid:\ndata: {"n":4}\n\n', {
								status: 200,
								headers: { "content-type": "text/event-stream" },
							})
						}
						return new Response('id: tok_final\ndata: {"n":5,"done":true}\n\n', {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						})
					}) as typeof globalThis.fetch

					const rawHttpClient = yield* HttpClient.HttpClient.pipe(
						Effect.provide(
							Layer.provide(
								FetchHttpClient.layer,
								Layer.succeed(FetchHttpClient.Fetch, genericFetch),
							),
						),
					)
					const initialHeader = "seed_\u00C3\u00A9"
					const initialHeaderBytes = [115, 101, 101, 100, 95, 195, 169]
					const defaultHeaders = { "Last-Event-ID": initialHeader }
					const httpClient = makeAuthorizedHttpClient(rawHttpClient, Redacted.make("ck_test_key"), {
						defaultHeaders,
					})
					const collected = yield* Stream.runCollect(
						streamApiSse<{ readonly n: number; readonly done?: boolean }>({
							open: (ctx) => {
								seenContexts.push(ctx)
								return httpClient.execute(HttpClientRequest.get("http://localhost:1337/stream"))
							},
							decodeEvent: (raw) =>
								Effect.succeed(JSON.parse(raw) as { readonly n: number; readonly done?: boolean }),
							isTerminal: (event) => event.done === true,
							defaultHeaders,
							options: {
								baseReconnectDelayMs: 1,
								maxReconnectAttempts: 1,
							},
						}),
					)
					expect(Array.from(collected).map((e) => e.n)).toEqual([1, 2, 3, 4, 5])
					expect(seenHeaderBytes).toEqual([
						initialHeaderBytes,
						initialHeaderBytes,
						Array.from(new TextEncoder().encode(frameId)),
						null,
						null,
					])
					expect(seenContexts).toEqual([
						{ reconnect: false, cursor: initialHeader },
						{ reconnect: true, cursor: initialHeader },
						{ reconnect: true, cursor: frameId },
						{ reconnect: true, cursor: undefined },
						{ reconnect: true, cursor: undefined },
					])
				}),
			)
		}

		it.live(
			"uses the effective resume cursor across defaultHeaders, per-call Last-Event-ID, and after",
			() =>
				Effect.gen(function* () {
					const reqs1: Array<{
						readonly after: string | null
						readonly lastEventId: string | null
					}> = []
					const headerWinsFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						const header = req.headers.get("last-event-id")
						const after = url.searchParams.get("after")
						reqs1.push({ after, lastEventId: header })
						const cursor = Number(header !== null && header.length > 0 ? header : (after ?? "0"))
						const frames = [51, 52, 100, 101]
							.flatMap((seq) =>
								seq > cursor
									? [
											seq === 101
												? sseFrame(sampleArchivedEvent(seq))
												: sseFrame(sampleUserMessageEvent(seq)),
										]
									: [],
							)
							.join("")
						return new Response(frames, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						})
					}) as typeof globalThis.fetch

					const delivered1 = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Stream.runCollect(
							client.sessions.events.stream(
								"sess_hdr_wins",
								{ after: 100 },
								{ headers: { "Last-Event-ID": "50" } },
							),
						)
					}).pipe(Effect.provide(makeEffectLayer(headerWinsFetch)))
					expect(Array.from(delivered1).map((e) => e.seq)).toEqual([51, 52, 100, 101])
					expect(reqs1).toEqual([{ after: null, lastEventId: "50" }])

					const deliveredDefault = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Stream.runCollect(
							client.sessions.events.stream("sess_default_hdr", { after: 100 }),
						)
					}).pipe(
						Effect.provide(
							makeEffectLayer(headerWinsFetch, {
								defaultHeaders: { "Last-Event-ID": "50" },
							}),
						),
					)
					expect(Array.from(deliveredDefault).map((e) => e.seq)).toEqual([51, 52, 100, 101])

					const reqs2: Array<{
						readonly after: string | null
						readonly lastEventId: string | null
					}> = []
					let inverseCalls = 0
					const inverseFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						reqs2.push({
							after: url.searchParams.get("after"),
							lastEventId: req.headers.get("last-event-id"),
						})
						inverseCalls += 1
						if (inverseCalls === 1) {
							return jsonResponse(apiErrorBody("service_unavailable", "retry"), 503, {
								"retry-after-ms": "1",
							})
						}
						return new Response(sseFrame(sampleArchivedEvent(101)), {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						})
					}) as typeof globalThis.fetch

					const delivered2 = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Stream.runCollect(
							client.sessions.events.stream(
								"sess_inverse",
								{ after: 50 },
								{
									baseReconnectDelayMs: 1,
									headers: { "Last-Event-ID": "100" },
								},
							),
						)
					}).pipe(Effect.provide(makeEffectLayer(inverseFetch)))
					expect(Array.from(delivered2).map((e) => e.seq)).toEqual([101])
					expect(reqs2).toEqual([
						{ after: null, lastEventId: "100" },
						{ after: null, lastEventId: "100" },
					])
				}),
		)

		it.live("refuses unsupported request keys before either SDK sends a request", () =>
			Effect.gen(function* () {
				const requests: Array<Request> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = toWebRequest(input, init)
					requests.push(request)
					if (new URL(request.url).pathname === "/v1/agents") {
						return jsonResponse(sampleAgent(), 201)
					}
					return jsonResponse(
						{
							id: "wdel_new",
							type: "webhook_delivery",
							webhook_id: "whe_test",
							event_id: "evt_artifact_test_1",
							event_type: "artifact.created",
							status: "pending",
							attempt_count: 0,
							max_attempts: 3,
							next_attempt_at: ISO_NOW,
							last_attempt_at: null,
							last_http_status: null,
							last_outcome: null,
							last_error: null,
							created_at: ISO_NOW,
							updated_at: ISO_NOW,
							completed_at: null,
						},
						201,
					)
				}
				const body = { name: "Helper", model: "fixture-model" }
				const looseKey = Object.fromEntries([["idempotencyKey", "retry"]])
				const keyedHeader = { headers: { "IdEmPoTeNcY-kEy": "retry" } }
				const ordinary = { headers: { "x-trace": "ordinary" }, idempotencyKey: undefined }
				const unsupported = {
					_tag: "CheckfuConfigError",
					message: expect.stringContaining("takes no idempotency key"),
				}
				const promise = new Checkfu({ apiKey: "ck_test", baseUrl: "http://localhost:1337", fetch })
				try {
					for (const options of [looseKey, keyedHeader]) {
						const call = promise.webhooks.deliveries.redeliver("whe_test", "wdel_old", options)
						yield* Effect.promise(() =>
							expect(call.withResponse()).rejects.toMatchObject(unsupported),
						)
					}
					expect(requests).toEqual([])
					const response = yield* Effect.promise(() =>
						promise.webhooks.deliveries.redeliver("whe_test", "wdel_old", ordinary).withResponse(),
					)
					expect(response.status).toBe(201)
					expect(response.data.id).toBe("wdel_new")
					expect(requests[0]?.headers.get("x-trace")).toBe("ordinary")
					yield* Effect.promise(() => promise.webhooks.deliveries.redeliver("whe_test", "wdel_old"))
					yield* Effect.promise(() => promise.agents.create(body, { idempotencyKey: "promise" }))
				} finally {
					yield* Effect.promise(() => promise.close())
				}
				expect(requests.map((request) => request.headers.get("idempotency-key"))).toEqual([
					null,
					null,
					"promise",
				])
				requests.length = 0
				yield* Effect.gen(function* () {
					const effect = yield* CheckfuClient
					for (const options of [looseKey, keyedHeader]) {
						const failure = yield* Effect.flip(
							effect.webhooks.deliveries.redeliver("whe_test", "wdel_old", {
								...options,
								withResponse: true,
							}),
						)
						expect(failure).toMatchObject(unsupported)
					}
					const keyedRead = yield* Effect.flip(
						effect.agents.retrieve(
							"agent_1",
							{ version: 1 },
							{ ...looseKey, headers: { "x-trace": "another" } },
						),
					)
					expect(keyedRead).toMatchObject(unsupported)
					const stream = yield* Effect.flip(
						Stream.runCollect(effect.sessions.events.stream("sess_1", undefined, keyedHeader)),
					)
					expect(stream).toMatchObject(unsupported)
					expect(requests).toEqual([])
					const response = yield* effect.webhooks.deliveries.redeliver("whe_test", "wdel_old", {
						...ordinary,
						withResponse: true,
					})
					expect(response.status).toBe(201)
					expect(response.data.id).toBe("wdel_new")
					expect(requests[0]?.headers.get("x-trace")).toBe("ordinary")
					yield* effect.agents.create(body, { idempotencyKey: "effect", ...keyedHeader })
				}).pipe(Effect.provide(makeEffectLayer(fetch)))
				expect(requests.map((request) => request.headers.get("idempotency-key"))).toEqual([
					null,
					"retry",
				])
			}),
		)

		it.live("keeps a validated header snapshot for delayed requests and streams", () =>
			Effect.gen(function* () {
				const requests: Array<Request> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = toWebRequest(input, init)
					requests.push(request)
					return new URL(request.url).pathname.endsWith("/stream")
						? new Response(sseFrame(sampleArchivedEvent(1)), {
								headers: { "content-type": "text/event-stream" },
							})
						: jsonResponse({ data: [], next_page: null })
				}
				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const headers = Object.fromEntries([["x-trace", "original"]])
					const listing = client.agents.list(undefined, { headers })
					const stream = client.sessions.events.stream("sess_1", undefined, { headers })
					const direct = streamSessionEvents(client.raw, "sess_2", { headers })
					headers["Idempotency-Key"] = "added-after-creation"
					headers["x-trace"] = "changed"
					yield* listing
					yield* Stream.runCollect(stream)
					yield* Stream.runCollect(direct)
					expect(
						requests.map(({ headers }) => [headers.get("idempotency-key"), headers.get("x-trace")]),
					).toEqual([
						[null, "original"],
						[null, "original"],
						[null, "original"],
					])
					const attempt = streamSessionEvents(client.raw, "sess_3", { headers })
					expect(yield* Effect.flip(Stream.runCollect(attempt))).toMatchObject({
						_tag: "CheckfuConfigError",
						message: expect.stringContaining("takes no idempotency key"),
					})
					expect(requests).toHaveLength(3)
				}).pipe(Effect.provide(makeEffectLayer(fetch)))
			}),
		)

		it.live("copies inherited options while keeping their response and stream behavior", () =>
			Effect.gen(function* () {
				const paths: Array<string> = []
				const opened: Array<string> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const url = new URL(toWebRequest(input, init).url)
					paths.push(url.pathname + url.search)
					return url.pathname.endsWith("/stream")
						? new Response(null, { status: 204 })
						: jsonResponse({ data: [], next_page: null })
				}
				class ListingOptions {
					get withResponse(): true {
						return true
					}
				}
				class StreamOptions {
					readonly source: string
					constructor(source: string) {
						this.source = source
					}
					get after(): number {
						return 3
					}
					get onOpen() {
						return () => Effect.sync(() => void opened.push(this.source))
					}
				}
				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const response = yield* client.agents.list(undefined, new ListingOptions())
					expect(response.status).toBe(200)
					yield* Stream.runCollect(
						client.sessions.events.stream("sess_1", undefined, new StreamOptions("generated")),
					)
					yield* Stream.runCollect(
						streamSessionEvents(client.raw, "sess_2", new StreamOptions("direct")),
					)
					expect(paths).toEqual([
						"/v1/agents",
						"/v1/sessions/sess_1/events/stream?after=3",
						"/v1/sessions/sess_2/events/stream?after=3",
					])
					expect(opened).toEqual(["generated", "direct"])
				}).pipe(Effect.provide(makeEffectLayer(fetch)))
			}),
		)

		it.live("snapshots Promise request options before starting a delayed request", () =>
			Effect.promise(async () => {
				const paths: Array<string> = []
				const opened: Array<number> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const url = new URL(toWebRequest(input, init).url)
					paths.push(url.pathname + url.search)
					return new Response(null, { status: 204 })
				}
				const client = new Checkfu({ apiKey: "ck_test_key", fetch })
				const blocked = {
					_tag: "CheckfuConfigError",
					message: expect.stringContaining("takes no idempotency key"),
				}
				class StreamOptions {
					get headers() {
						return { "Idempotency-Key": "from-prototype" }
					}
				}
				class AllowedStreamOptions {
					get after(): number {
						return 3
					}
					get onOpen() {
						return (status: number) => Effect.sync(() => void opened.push(status))
					}
				}
				try {
					await expect(
						client.sessions.events.stream("sess_1", undefined, new StreamOptions()),
					).rejects.toMatchObject(blocked)
					const headers = Object.fromEntries([["Idempotency-Key", "before-await"]])
					const listing = client.agents.list(undefined, { headers })
					const stream = client.sessions.events.stream("sess_2", undefined, { headers })
					delete headers["Idempotency-Key"]
					await Promise.all([
						expect(listing).rejects.toMatchObject(blocked),
						expect(stream).rejects.toMatchObject(blocked),
					])
					expect(paths).toEqual([])
					await client.sessions.events.stream("sess_3", undefined, new AllowedStreamOptions())
					expect(paths).toEqual(["/v1/sessions/sess_3/events/stream?after=3"])
					expect(opened).toEqual([204])
				} finally {
					await client.close()
				}
			}),
		)

		it.live("waits for pending automation receipts in both clients", () =>
			Effect.gen(function* () {
				let createPolls = 0
				const createKeys: Array<string | null> = []
				let pausePolls = 0
				let archivePolls = 0
				const pending = (id: string) => jsonResponse({ id, type: "automation", pending: true }, 202)
				const automationFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (req.method === "POST" && url.pathname === "/v1/automations") {
						createKeys.push(req.headers.get("idempotency-key"))
						return pending("auto_new")
					}
					if (req.method === "GET" && url.pathname === "/v1/automations/auto_new") {
						createPolls += 1
						return createPolls < 3
							? jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
							: jsonResponse(sampleAutomation({ id: "auto_new" }))
					}
					if (req.method === "POST" && url.pathname === "/v1/automations/auto_pause/pause") {
						return pending("auto_pause")
					}
					if (req.method === "GET" && url.pathname === "/v1/automations/auto_pause") {
						pausePolls += 1
						return jsonResponse(
							sampleAutomation({ id: "auto_pause", status: pausePolls < 3 ? "active" : "paused" }),
						)
					}
					if (req.method === "POST" && url.pathname === "/v1/automations/auto_arch/archive") {
						return pending("auto_arch")
					}
					if (req.method === "GET" && url.pathname === "/v1/automations/auto_arch") {
						archivePolls += 1
						return jsonResponse(
							sampleAutomation({
								id: "auto_arch",
								status: archivePolls < 2 ? "active" : "archived",
								archived_at: archivePolls < 2 ? null : ISO_NOW,
							}),
						)
					}
					if (req.method === "POST" && url.pathname === "/v1/automations/auto_run/run") {
						return jsonResponse(
							{
								id: "arun_auto_run_4",
								type: "automation_run",
								automation_id: "auto_run",
								run: 4,
								status: "queued",
								session_id: "sess_pending_4",
								trigger: { type: "manual" },
							},
							201,
						)
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch
				const pollOpts = {
					initialDelay: "1 millis" as const,
					maxDelay: "2 millis" as const,
					timeout: "2 seconds" as const,
				}
				const body = {
					name: "Morning report",
					agent: "agent_1",
					environment_id: "env_1",
					initial_events: [
						{
							type: "user.message" as const,
							content: [{ type: "text" as const, text: "Report." }],
						},
					],
					schedule: { type: "cron" as const, expression: "0 9 * * *", timezone: "UTC" },
				}

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					expectNotCallable(client.automations.create)<[typeof body]>()
					const looseAutomations = client.automations as unknown as {
						create(payload: typeof body): ReturnType<typeof client.automations.create>
					}
					const missingKey = yield* Effect.flip(looseAutomations.create(body))
					expect(missingKey).toBeInstanceOf(BadRequestError)
					expect(missingKey.message).toContain("needs an idempotencyKey")
					expect(createKeys).toEqual([])
					const created = yield* client.waitForPending(
						yield* client.automations.create(body, { idempotencyKey: "effect-create" }),
						pollOpts,
					)
					expect(created.id).toBe("auto_new")
					expect(createPolls).toBe(3)

					const pausePending = yield* client.automations.pause("auto_pause")
					const needsUntil = yield* Effect.flip(client.waitForPending(pausePending, pollOpts))
					expect(needsUntil._tag).toBe("CheckfuConfigError")
					const paused = yield* client.waitForPending(pausePending, {
						...pollOpts,
						until: (automation) => automation.status === "paused",
					})
					expect(paused.status).toBe("paused")
					expect(pausePolls).toBe(3)

					const archived = yield* client.waitForPending(
						yield* client.automations.archive("auto_arch"),
						pollOpts,
					)
					expect(archived.status).toBe("archived")
					expect(archivePolls).toBe(2)

					const queued = yield* client.automations.run("auto_run")
					expect(queued).toMatchObject({ run: 4, status: "queued" })
					expect("pending" in queued).toBe(false)
				}).pipe(Effect.provide(makeEffectLayer(automationFetch, { maxRetries: 0 })))

				createPolls = 0
				archivePolls = 0
				yield* Effect.promise(async () => {
					const promiseClient = new Checkfu({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: automationFetch,
					})
					try {
						const created = await promiseClient.waitForPending(
							await promiseClient.automations.create(body, { idempotencyKey: "promise-create" }),
							pollOpts,
						)
						expect(created.id).toBe("auto_new")
						expect(created.created_at).toBe(ISO_NOW)
						expect(createPolls).toBe(3)
						const archived = await promiseClient.waitForPending(
							await promiseClient.automations.archive("auto_arch"),
							pollOpts,
						)
						expect(archived.archived_at).toBe(ISO_NOW)
						expect(archivePolls).toBe(2)
					} finally {
						await promiseClient.close()
					}
					const unkeyed = new Checkfu({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: automationFetch,
					})
					try {
						expectNotCallable(unkeyed.automations.create)<[typeof body]>()
						const looseAutomations = unkeyed.automations as unknown as {
							create(payload: typeof body): ReturnType<typeof unkeyed.automations.create>
						}
						await expect(looseAutomations.create(body)).rejects.toMatchObject({
							_tag: "BadRequestError",
						})
					} finally {
						await unkeyed.close()
					}
					expect(createKeys).toEqual(["effect-create", "promise-create"])
				})
			}),
		)

		it.live("waits for a pending memory store and a pending memory in both clients", () =>
			Effect.gen(function* () {
				let storePolls = 0
				let memoryPolls = 0
				const edits: Array<unknown> = []
				const store = {
					id: "memstore_1",
					type: "memory_store",
					metadata: {},
					name: "Notes",
					description: "",
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
					archived_at: null,
				}
				const memory = {
					id: "mem_1",
					type: "memory",
					memory_store_id: "memstore_1",
					path: "/a.md",
					content: "A.",
					content_sha256: "a".repeat(64),
					content_size_bytes: 2,
					version: 1,
					created_at: ISO_NOW,
					updated_at: ISO_NOW,
				}
				const memoryFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
					const req = toWebRequest(input, init)
					const url = new URL(req.url)
					if (req.method === "POST" && url.pathname === "/v1/memory_stores") {
						return jsonResponse({ id: "memstore_1", type: "memory_store", pending: true }, 202)
					}
					if (req.method === "GET" && url.pathname === "/v1/memory_stores/memstore_1") {
						storePolls += 1
						return storePolls < 3
							? jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
							: jsonResponse(store)
					}
					if (req.method === "POST" && url.pathname === "/v1/memory_stores/memstore_1/memories") {
						return jsonResponse(
							{ id: "mem_1", type: "memory", memory_store_id: "memstore_1", pending: true },
							202,
						)
					}
					if (
						req.method === "GET" &&
						url.pathname === "/v1/memory_stores/memstore_1/memories/mem_1"
					) {
						memoryPolls += 1
						return memoryPolls < 3
							? jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
							: jsonResponse(memory)
					}
					if (
						req.method === "POST" &&
						url.pathname === "/v1/memory_stores/memstore_1/memories/mem_1"
					) {
						edits.push(await req.json())
						expect(req.headers.get("x-edit")).toBe("notes")
						return jsonResponse(memory)
					}
					return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
				}) as typeof globalThis.fetch
				const pollOpts = {
					initialDelay: "1 millis" as const,
					maxDelay: "2 millis" as const,
					timeout: "2 seconds" as const,
				}

				yield* Effect.gen(function* () {
					const client = yield* CheckfuClient
					const created = yield* client.waitForPending(
						yield* client.memoryStores.create({ name: "Notes" }, { idempotencyKey: "store" }),
						pollOpts,
					)
					expect(created.id).toBe("memstore_1")
					const written = yield* client.waitForPending(
						yield* client.memoryStores.memories.create("memstore_1", {
							path: "/a.md",
							content: "A.",
						}),
						pollOpts,
					)
					expect(written).toMatchObject({ id: "mem_1", content: "A." })
					const edit = yield* client.memoryStores.memories.update(
						"mem_1",
						{ memory_store_id: "memstore_1", content: "New." },
						{ withResponse: true, headers: { "x-edit": "notes" } },
					)
					expect(edit.data.id).toBe("mem_1")
				}).pipe(Effect.provide(makeEffectLayer(memoryFetch, { maxRetries: 0 })))

				storePolls = 0
				memoryPolls = 0
				yield* Effect.promise(async () => {
					const promiseClient = new Checkfu({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: memoryFetch,
					})
					try {
						const created = await promiseClient.waitForPending(
							await promiseClient.memoryStores.create({ name: "Notes" }, { idempotencyKey: "p" }),
							pollOpts,
						)
						expect(created.created_at).toBe(ISO_NOW)
						const written = await promiseClient.waitForPending(
							await promiseClient.memoryStores.memories.create("memstore_1", {
								path: "/a.md",
								content: "A.",
							}),
							pollOpts,
						)
						expect(written.content).toBe("A.")
						expect(memoryPolls).toBe(3)
						expect(
							(
								await promiseClient.memoryStores.memories.retrieve("mem_1", {
									memory_store_id: "memstore_1",
								})
							).id,
						).toBe("mem_1")
						await promiseClient.memoryStores.memories.update(
							"memstore_1",
							"mem_1",
							{ content: "New." },
							{ headers: { "x-edit": "notes" } },
						)
						expect(edits).toEqual([{ content: "New." }, { content: "New." }])
					} finally {
						await promiseClient.close()
					}
				})
			}),
		)

		it.live(
			"distinguishes ready archive and update mutations from stale existing projections in waitForPending",
			() =>
				Effect.gen(function* () {
					let agentArchivePolls = 0
					let agentUpdatePolls = 0
					let envUpdatePolls = 0
					let envArchivePolls = 0
					let sessionArchivePolls = 0
					const mutationFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						if (req.method === "POST" && url.pathname === "/v1/agents/agent_arch/archive") {
							return jsonResponse({ id: "agent_arch", type: "agent", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_arch") {
							agentArchivePolls += 1
							return jsonResponse(
								sampleAgent({
									id: "agent_arch",
									archived_at: agentArchivePolls < 3 ? null : ISO_NOW,
								}),
							)
						}
						if (req.method === "POST" && url.pathname === "/v1/agents/agent_upd") {
							return jsonResponse(
								{ id: "agent_upd", type: "agent", pending: true, version: 3 },
								202,
							)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_upd") {
							agentUpdatePolls += 1
							return jsonResponse(
								sampleAgent({
									id: "agent_upd",
									version: agentUpdatePolls < 3 ? 2 : 3,
									name: agentUpdatePolls < 3 ? "v2" : "v3",
								}),
							)
						}
						if (req.method === "POST" && url.pathname === "/v1/environments/env_upd") {
							return jsonResponse({ id: "env_upd", type: "environment", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/environments/env_upd") {
							envUpdatePolls += 1
							return jsonResponse(
								sampleEnvironment({
									id: "env_upd",
									version: envUpdatePolls < 2 ? 1 : 2,
									name: envUpdatePolls < 2 ? "old" : "new",
								}),
							)
						}
						if (req.method === "POST" && url.pathname === "/v1/environments/env_arch/archive") {
							return jsonResponse({ id: "env_arch", type: "environment", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/environments/env_arch") {
							envArchivePolls += 1
							return jsonResponse(
								sampleEnvironment({
									id: "env_arch",
									archived_at: envArchivePolls < 2 ? null : ISO_NOW,
								}),
							)
						}
						if (req.method === "POST" && url.pathname === "/v1/sessions/sess_arch/archive") {
							return jsonResponse({ id: "sess_arch", type: "session", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/sessions/sess_arch") {
							sessionArchivePolls += 1
							return jsonResponse(
								sampleSession({
									id: "sess_arch",
									archived_at: sessionArchivePolls < 2 ? null : ISO_NOW,
								}),
							)
						}
						return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
					}) as typeof globalThis.fetch

					const pollOpts = {
						initialDelay: "1 millis" as const,
						maxDelay: "2 millis" as const,
						timeout: "2 seconds" as const,
					}

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const pendingAgentArch = yield* client.agents.archive("agent_arch")
						const archivedAgent = yield* client.waitForPending(pendingAgentArch, pollOpts)
						expect(archivedAgent.archived_at).not.toBeNull()
						expect(agentArchivePolls).toBe(3)

						const pendingAgentUpd = yield* client.agents.update("agent_upd", {
							version: 2,
							name: "v3",
						})
						const updatedAgent = yield* client.waitForPending(pendingAgentUpd, pollOpts)
						expect(updatedAgent.version).toBe(3)
						expect(updatedAgent.name).toBe("v3")
						expect(agentUpdatePolls).toBe(3)

						const pendingEnvUpd = yield* client.environments.update("env_upd", {
							version: 1,
							name: "new",
						})
						const updatedEnv = yield* client.waitForPending(pendingEnvUpd, pollOpts)
						expect(updatedEnv.version).toBe(2)
						expect(envUpdatePolls).toBe(2)

						const pendingEnvArch = yield* client.environments.archive("env_arch")
						const archivedEnv = yield* client.waitForPending(pendingEnvArch, pollOpts)
						expect(archivedEnv.archived_at).not.toBeNull()
						expect(envArchivePolls).toBe(2)

						const pendingSessArch = yield* client.sessions.archive("sess_arch")
						const archivedSess = yield* client.waitForPending(pendingSessArch, pollOpts)
						expect(archivedSess.archived_at).not.toBeNull()
						expect(sessionArchivePolls).toBe(2)

						const ambiguousPending = attachPendingReadiness(
							{ id: "agent_arch", type: "agent" as const, pending: true as const },
							{ kind: "requires-until", operation: "agents.customMutation" },
						)
						const cfgErr = yield* Effect.flip(client.waitForPending(ambiguousPending, pollOpts))
						expect(cfgErr._tag).toBe("CheckfuConfigError")
						expect(cfgErr.message).toContain("until")
					}).pipe(Effect.provide(makeEffectLayer(mutationFetch, { maxRetries: 0 })))

					agentArchivePolls = 0
					agentUpdatePolls = 0
					yield* Effect.promise(async () => {
						const promiseClient = new Checkfu({
							apiKey: "ck_test_key",
							baseUrl: "http://localhost:1337",
							maxRetries: 0,
							fetch: mutationFetch,
						})
						try {
							const archivedRes = await promiseClient.agents.archive("agent_arch")
							const archived = await promiseClient.waitForPending(archivedRes, pollOpts)
							expect(archived.archived_at).toBe(ISO_NOW)
							expect(agentArchivePolls).toBe(3)

							const { data: updatePending } = await promiseClient.agents
								.update("agent_upd", { version: 2, name: "v3" })
								.withResponse()
							const updated = await promiseClient.waitForPending(updatePending, pollOpts)
							expect(updated.version).toBe(3)
							expect(agentUpdatePolls).toBe(3)
						} finally {
							await promiseClient.close()
						}
					})
				}),
		)

		it.live(
			"normalizes trailing /v1 at most once across Promise/Effect construction and withOptions",
			() =>
				Effect.gen(function* () {
					const seenUrls: Array<string> = []
					const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						seenUrls.push(req.url)
						return jsonResponse(sampleAgent())
					}) as typeof globalThis.fetch

					yield* Effect.promise(async () => {
						const client = new Checkfu({
							apiKey: "ck_test_key",
							baseUrl: "https://gateway.example/tenant/v1/v1",
							fetch: mockFetch,
						})
						const cloned = client.withOptions({ maxRetries: 3 })
						const overridden = cloned.withOptions({
							baseUrl: "https://gateway.example/other/v1/v1",
						})
						try {
							expect(client.baseUrl).toBe("https://gateway.example/tenant/v1")
							expect(cloned.baseUrl).toBe("https://gateway.example/tenant/v1")
							expect(overridden.baseUrl).toBe("https://gateway.example/other/v1")

							await client.agents.retrieve("agent_1")
							await cloned.agents.retrieve("agent_1")
							await overridden.agents.retrieve("agent_1")

							expect(seenUrls).toEqual([
								"https://gateway.example/tenant/v1/v1/agents/agent_1",
								"https://gateway.example/tenant/v1/v1/agents/agent_1",
								"https://gateway.example/other/v1/v1/agents/agent_1",
							])
						} finally {
							await overridden.close()
							await cloned.close()
							await client.close()
						}
					})

					seenUrls.length = 0
					yield* Effect.gen(function* () {
						const effectClient = yield* CheckfuClient
						const effectClone = yield* effectClient.withOptions({ maxRetries: 3 })
						expect(effectClient.baseUrl).toBe("https://gateway.example/tenant/v1")
						expect(effectClone.baseUrl).toBe("https://gateway.example/tenant/v1")
						yield* effectClient.agents.retrieve("agent_1")
						yield* effectClone.agents.retrieve("agent_1")
					}).pipe(
						Effect.provide(
							makeEffectLayer(mockFetch, {
								baseUrl: "https://gateway.example/tenant/v1/v1",
							}),
						),
					)
					expect(seenUrls).toEqual([
						"https://gateway.example/tenant/v1/v1/agents/agent_1",
						"https://gateway.example/tenant/v1/v1/agents/agent_1",
					])
				}),
		)

		it.live(
			"does not treat a keepalive connection that replays an already-seen SSE event as healthyIdle",
			() =>
				Effect.gen(function* () {
					let attempts = 0
					const encoder = new TextEncoder()
					const replayErrorFetch = (async () => {
						attempts += 1
						const body = new ReadableStream<Uint8Array>({
							async start(controller) {
								controller.enqueue(encoder.encode(": keepalive\n\n"))
								await new Promise<void>((resolve) => {
									setTimeout(resolve, 15)
								})
								controller.enqueue(encoder.encode(sseFrame(sampleUserMessageEvent(5))))
								controller.error(new TypeError("connection reset after replay"))
							},
						})
						return new Response(body, {
							status: 200,
							headers: { "content-type": "text/event-stream" },
						})
					}) as typeof globalThis.fetch

					const err = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(
							Stream.runCollect(
								client.sessions.events.stream(
									"sess_replay_budget",
									{ after: 5 },
									{
										maxReconnectAttempts: 2,
										baseReconnectDelayMs: 1,
										healthyIdleDurationMs: 5,
									},
								),
							),
						)
					}).pipe(Effect.provide(makeEffectLayer(replayErrorFetch)))

					expect(err._tag).toBe("APIConnectionError")
					expect(attempts).toBe(3)
				}),
		)

		const eventStreamResponse = (body: string | ReadableStream<Uint8Array>) =>
			new Response(body, { headers: { "content-type": "text/event-stream" } })

		const transportSignal = (init: RequestInit | undefined): AbortSignal => {
			const signal = init?.signal
			if (!signal) {
				throw new Error("The event stream request has no cancellation signal.")
			}
			return signal
		}

		const collectEvents = (fetch: typeof globalThis.fetch, options: StreamSseOptions) =>
			Effect.flatMap(CheckfuClient, (client) =>
				Stream.runCollect(client.sessions.events.stream("sess_wait", {}, options)),
			).pipe(Effect.provide(makeEffectLayer(fetch)))

		it.effect.each([
			{ operation: "request", header: "-1" },
			{ operation: "request", header: "0" },
			{ operation: "reconnect", header: "-0.5" },
			{ operation: "reconnect", header: "0" },
		] as const)("schedules $operation attempts for Retry-After $header", ({ operation, header }) =>
			Effect.gen(function* () {
				yield* TestClock.setTime(retryAfterNow)
				const clock = yield* Clock.Clock
				const ready = Promise.withResolvers<number>()
				const sleep = clock.sleep.bind(clock)
				using _delay = vi
					.spyOn(clock, "sleep")
					.mockImplementation((duration) =>
						Effect.sync(() => ready.resolve(Duration.toMillis(duration))).pipe(
							Effect.andThen(sleep(duration)),
						),
					)
				const reconnect = operation === "reconnect"
				const attempts: Array<{ time: number; key: string | null }> = []
				const error = new TextEncoder().encode(
					JSON.stringify(apiErrorBody("service_unavailable", "retry")),
				)
				let closed = 0
				let firstResponse: Response | undefined
				const body = new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							controller.enqueue(error)
							controller.close()
							closed += 1
						},
						cancel() {
							closed += 1
						},
					},
					{ highWaterMark: 0 },
				)
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = toWebRequest(input, init)
					attempts.push({
						time: clock.currentTimeMillisUnsafe(),
						key: request.headers.get(reconnect ? "last-event-id" : "idempotency-key"),
					})
					if (attempts.length === 1) {
						firstResponse = new Response(body, {
							status: 503,
							headers: { "content-type": "application/json", "retry-after": header },
						})
						return firstResponse
					}
					ready.resolve(0)
					return reconnect
						? eventStreamResponse(sseFrame(sampleArchivedEvent(2)))
						: jsonResponse(sampleAgent(), 201)
				}
				const call = reconnect
					? collectEvents(fetch, {
							baseReconnectDelayMs: 250,
							openTimeoutMs: 0,
							idleTimeoutMs: 0,
							maxReconnectAttempts: 1,
							headers: { "Last-Event-ID": "1" },
						}).pipe(Effect.map((events) => events[0]?.seq))
					: Effect.flatMap(CheckfuClient, (client) =>
							client.agents.create({ name: "Assistant", model: "fixture-model" }),
						).pipe(
							Effect.provide(makeEffectLayer(fetch, { timeout: null, maxRetries: 1 })),
							Effect.map((agent) => ("id" in agent ? agent.id : undefined)),
						)
				const running = yield* Effect.forkChild(call, { startImmediately: true })
				const wait = yield* Effect.promise(() => ready.promise)
				if (header === "0") {
					expect(wait).toBe(0)
				} else {
					if (reconnect) {
						expect(wait).toBe(250)
					} else {
						expect(wait).toBeGreaterThanOrEqual(375)
						expect(wait).toBeLessThanOrEqual(500)
					}
					yield* TestClock.adjust(wait - 1)
					expect(attempts).toHaveLength(1)
					yield* TestClock.adjust(1)
				}
				expect(yield* Fiber.join(running)).toBe(reconnect ? 2 : sampleAgent().id)
				expect(closed).toBe(1)
				expect(firstResponse?.bodyUsed).toBe(true)
				if (reconnect) {
					expect(body.locked).toBe(false)
				}
				const key = attempts[0]?.key
				if (reconnect) {
					expect(key).toBe("1")
				} else {
					expect(key).toBeTruthy()
				}
				expect(attempts).toEqual([
					{ time: retryAfterNow, key },
					{ time: retryAfterNow + wait, key },
				])
			}),
		)

		it.each([
			{
				label: "wrong content type",
				status: 200,
				maxReconnectAttempts: 0,
				failure: "APIConnectionError",
			},
			{ label: "transient response", status: 503, maxReconnectAttempts: 1, failure: undefined },
			{
				label: "bounded error response",
				status: 400,
				maxReconnectAttempts: 0,
				failure: "BadRequestError",
			},
			{
				label: "idle live stream",
				status: 200,
				maxReconnectAttempts: 0,
				failure: "APIConnectionTimeoutError",
			},
		])(
			"settles $label before body cancellation finishes",
			async ({ label, status, maxReconnectAttempts, failure }) => {
				const cleanup = Promise.withResolvers<void>()
				void cleanup.promise.catch(() => undefined)
				let cancelled = 0
				let calls = 0
				const stream = new ReadableStream<Uint8Array>(
					{
						start: (controller) => {
							if (status === 400) {
								controller.enqueue(new Uint8Array(16 * 1024 + 1).fill(120))
							}
						},
						cancel: () => {
							cancelled += 1
							return cleanup.promise
						},
					},
					{ highWaterMark: 0 },
				)
				const fetch: typeof globalThis.fetch = async () => {
					calls += 1
					return calls === 1
						? new Response(stream, {
								status,
								headers: {
									"content-type":
										label === "idle live stream" ? "text/event-stream" : "application/json",
									"retry-after": "0",
								},
							})
						: new Response(null, { status: 204 })
				}
				const outcome = Effect.runPromise(
					Effect.result(
						collectEvents(fetch, {
							maxReconnectAttempts,
							baseReconnectDelayMs: 1,
							idleTimeoutMs: 15,
							errorBodyTimeoutMs: 15,
						}),
					),
				)
				let deadline: ReturnType<typeof setTimeout> | undefined
				try {
					const result = await Promise.race([
						outcome,
						new Promise<never>((_resolve, reject) => {
							deadline = setTimeout(
								() => reject(new Error("The event stream waited for body cancellation.")),
								1000,
							)
						}),
					])
					if (failure === undefined) {
						expect(result).toMatchObject({ _tag: "Success", success: [] })
						expect(calls).toBe(2)
					} else {
						expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: failure } })
						expect(calls).toBe(1)
					}
					expect(cancelled).toBe(1)
					expect(stream.locked).toBe(false)
				} finally {
					clearTimeout(deadline)
					cleanup.reject(new Error("Provider cleanup rejected."))
					await outcome
				}
			},
		)

		it("settles the timeout before a custom client's stream finalizer releases", async () => {
			const cancellation = Promise.withResolvers<void>()
			const cleanup = Promise.withResolvers<void>()
			const body = new ReadableStream<Uint8Array>({
				cancel: () => {
					cancellation.resolve()
					return cleanup.promise
				},
			})
			let requestSignal: AbortSignal | undefined
			const raw = HttpClient.make((request, _url, signal) => {
				requestSignal = signal
				const web = HttpClientResponse.fromWeb(request, eventStreamResponse(body))
				const custom = {
					...web,
					request,
					status: web.status,
					headers: web.headers,
					stream: web.stream,
				} as HttpClientResponse.HttpClientResponse
				return Effect.succeed(custom)
			})
			const client = makeAuthorizedHttpClient(raw, Redacted.make("ck_test_key"), {})
			const opening = Effect.result(
				Stream.runDrain(
					streamApiSse({
						open: () => client.execute(HttpClientRequest.get("https://api.example.test/stream")),
						decodeEvent: Effect.succeed,
						options: { idleTimeoutMs: 15, maxReconnectAttempts: 0 },
					}),
				),
			)
			const result = Effect.runPromise(opening)
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				const outer = new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error("Waited for custom stream cleanup.")), 1000)
				})
				expect(await Promise.race([result, outer])).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "APIConnectionTimeoutError" },
				})
				await Promise.race([cancellation.promise, outer])
				expect(requestSignal?.aborted).toBe(true)
				expect(body.locked).toBe(true)
			} finally {
				clearTimeout(timer)
				cleanup.resolve()
				await result
			}
			await expect.poll(() => body.locked).toBe(false)
		})

		it.each([false, true])(
			"observes a custom stream terminal result (read error = %s) before provider scope cleanup",
			async (failedRead) => {
				const blocked = Promise.withResolvers<void>()
				let entered = false
				let signalSeen: AbortSignal | undefined
				const raw = HttpClient.make((request, _url, signal) => {
					signalSeen = signal
					const web = HttpClientResponse.fromWeb(request, eventStreamResponse(""))
					const error = new HttpClientError.HttpClientError({
						reason: new HttpClientError.DecodeError({
							request,
							response: web,
							cause: "provider read failed",
						}),
					})
					const stream = Stream.unwrap(
						Effect.addFinalizer(() =>
							Effect.promise(() => {
								entered = true
								return blocked.promise
							}),
						).pipe(Effect.as(failedRead ? Stream.fail(error) : Stream.empty)),
					)
					return Effect.succeed({
						...web,
						request,
						status: web.status,
						headers: web.headers,
						stream,
					})
				})
				const client = makeAuthorizedHttpClient(raw, Redacted.make("ck_test_key"), {})
				const result = Effect.runPromise(
					Effect.result(
						Stream.runDrain(
							streamApiSse({
								open: () =>
									client.execute(HttpClientRequest.get("https://api.example.test/stream")),
								decodeEvent: Effect.succeed,
								options: { idleTimeoutMs: 0, maxReconnectAttempts: 0 },
							}),
						),
					),
				)
				let timer: ReturnType<typeof setTimeout> | undefined
				try {
					const outer = new Promise<never>((_resolve, reject) => {
						timer = setTimeout(() => reject(new Error("Waited for terminal stream cleanup.")), 1000)
					})
					expect(await Promise.race([result, outer])).toMatchObject({
						_tag: "Failure",
						failure: { _tag: "APIConnectionError" },
					})
					await expect.poll(() => entered).toBe(true)
					expect(signalSeen?.aborted).toBe(true)
				} finally {
					clearTimeout(timer)
					blocked.resolve()
					await result
				}
			},
		)

		it.live("charges a clean EOF without progress against the reconnect budget", () =>
			Effect.gen(function* () {
				for (const maxReconnectAttempts of [0, 2, Number.NaN]) {
					let calls = 0
					const fetch: typeof globalThis.fetch = async () => {
						calls += 1
						return calls > 4 ? new Response(null, { status: 204 }) : eventStreamResponse("")
					}
					const error = yield* Effect.flip(
						collectEvents(fetch, {
							maxReconnectAttempts,
							baseReconnectDelayMs: 1,
						}),
					)
					expect(error).toMatchObject({
						_tag: "APIConnectionError",
						message: expect.stringContaining("closed without progress"),
					})
					expect(calls).toBe(Number.isNaN(maxReconnectAttempts) ? 1 : maxReconnectAttempts + 1)
				}
			}),
		)

		it.live(
			"resets on cursor progress and shares the budget between HTTP failure and replayed clean EOF",
			() =>
				Effect.gen(function* () {
					const frames = [
						new Response(null, { status: 503 }),
						eventStreamResponse(sseFrame(sampleUserMessageEvent(1))),
						new Response(null, { status: 503 }),
						eventStreamResponse(sseFrame(sampleUserMessageEvent(1))),
						new Response(null, { status: 204 }),
					]
					let calls = 0
					const fetch: typeof globalThis.fetch = async () =>
						frames[calls++] ?? new Response(null, { status: 204 })
					const error = yield* Effect.flip(
						collectEvents(fetch, {
							maxReconnectAttempts: 1,
							baseReconnectDelayMs: 1,
						}),
					)
					expect(error).toMatchObject({
						_tag: "APIConnectionError",
						message: expect.stringContaining("closed without progress"),
					})
					expect(calls).toBe(4)
				}),
		)

		it.live("reconnects from the last event when a stream stops sending bytes", () =>
			Effect.gen(function* () {
				const signals: Array<AbortSignal> = []
				const cursorHeaders: Array<string | null> = []
				const encoder = new TextEncoder()
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = toWebRequest(input, init)
					signals.push(transportSignal(init))
					cursorHeaders.push(request.headers.get("last-event-id"))
					return signals.length === 1
						? eventStreamResponse(
								new ReadableStream<Uint8Array>({
									start: (controller) =>
										controller.enqueue(encoder.encode(sseFrame(sampleUserMessageEvent(1)))),
								}),
							)
						: eventStreamResponse(
								sseFrame(sampleUserMessageEvent(2)) + sseFrame(sampleArchivedEvent(3)),
							)
				}
				const events = yield* collectEvents(fetch, { idleTimeoutMs: 30, baseReconnectDelayMs: 1 })
				expect(events.map(({ seq }) => seq)).toEqual([1, 2, 3])
				expect(cursorHeaders).toEqual([null, "1"])
				expect(signals[0]?.aborted).toBe(true)
			}),
		)

		it.live("fails with a timeout when a stream stays silent through every reconnect", () =>
			Effect.gen(function* () {
				const signals: Array<AbortSignal> = []
				const fetch: typeof globalThis.fetch = async (_input, init) => {
					signals.push(transportSignal(init))
					return eventStreamResponse(new ReadableStream<Uint8Array>())
				}
				const error = yield* Effect.flip(
					collectEvents(fetch, {
						idleTimeoutMs: 20,
						maxReconnectAttempts: 2,
						baseReconnectDelayMs: 1,
					}),
				)
				expect(error).toMatchObject({
					_tag: "APIConnectionTimeoutError",
					message: "The event stream received no data for 20 ms.",
				})
				expect(signals).toHaveLength(3)
				expect(signals.every((signal) => signal.aborted)).toBe(true)
			}),
		)

		it.live("aborts and retries an event stream open that never answers", () =>
			Effect.gen(function* () {
				const signals: Array<AbortSignal> = []
				const fetch: typeof globalThis.fetch = async (_input, init) => {
					const signal = transportSignal(init)
					signals.push(signal)
					return signals.length === 1
						? new Promise<Response>((_resolve, reject) => {
								if (signal.aborted) {
									reject(signal.reason)
								} else {
									signal.addEventListener("abort", () => reject(signal.reason), { once: true })
								}
							})
						: eventStreamResponse(sseFrame(sampleArchivedEvent(1)))
				}
				const events = yield* collectEvents(fetch, { openTimeoutMs: 20, baseReconnectDelayMs: 1 })
				expect(events.map(({ seq }) => seq)).toEqual([1])
				expect(signals).toHaveLength(2)
				expect(signals[0]?.aborted).toBe(true)
			}),
		)

		const controlledEventBody = (readCount: number) => {
			const read = Array.from({ length: readCount }, () => Promise.withResolvers<void>())
			const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
			let nextRead = 0
			let cancellations = 0
			const body = new ReadableStream<Uint8Array>(
				{
					start: (controller) => opened.resolve(controller),
					pull: () => read[nextRead++]?.resolve(),
					cancel: () => {
						cancellations += 1
					},
				},
				{ highWaterMark: 0 },
			)
			return {
				body,
				opened: opened.promise,
				read: read.map(({ promise }) => promise),
				cancellations: () => cancellations,
			}
		}

		const keepalives = (finishWithEvent: boolean) =>
			Effect.gen(function* () {
				const encoder = new TextEncoder()
				const first = controlledEventBody(4)
				const signals: Array<AbortSignal> = []
				const fetch: typeof globalThis.fetch = async (_input, init) => {
					signals.push(transportSignal(init))
					return eventStreamResponse(first.body)
				}
				const consuming = yield* Effect.forkChild(
					collectEvents(fetch, { idleTimeoutMs: 40, maxReconnectAttempts: 0 }),
					{ startImmediately: true },
				)
				const controller = yield* Effect.promise(() => first.opened)
				for (const pulled of first.read.slice(0, -1)) {
					yield* Effect.promise(() => pulled)
					yield* TestClock.adjust("30 millis")
					controller.enqueue(encoder.encode(": keepalive\n\n"))
				}
				yield* Effect.promise(() => first.read.at(-1)!)

				if (finishWithEvent) {
					yield* TestClock.adjust("30 millis")
					controller.enqueue(encoder.encode(sseFrame(sampleArchivedEvent(1))))
					controller.close()
					const events = yield* Fiber.join(consuming)
					expect(events.map(({ seq }) => seq)).toEqual([1])
				} else {
					yield* TestClock.adjust("40 millis")
					const error = yield* Effect.flip(Fiber.join(consuming))
					expect(error).toMatchObject({
						_tag: "APIConnectionTimeoutError",
						message: "The event stream received no data for 40 ms.",
					})
					expect(first.cancellations()).toBe(1)
					expect(signals[0]?.aborted).toBe(true)
				}
				expect(signals).toHaveLength(1)
			})

		it.effect("counts keepalive bytes as event stream activity", () => keepalives(true))
		it.effect("counts keepalive bytes before renewed silence times out", () => keepalives(false))

		it.effect.each([false, true])(
			"excludes empty chunks from idle byte activity (reconnect: %s)",
			(reconnect) =>
				Effect.gen(function* () {
					const first = controlledEventBody(reconnect ? 3 : 2)
					const signals: Array<AbortSignal> = []
					const cursors: Array<string | null> = []
					const fetch: typeof globalThis.fetch = async (input, init) => {
						signals.push(transportSignal(init))
						cursors.push(toWebRequest(input, init).headers.get("last-event-id"))
						return signals.length === 1
							? eventStreamResponse(first.body)
							: eventStreamResponse(sseFrame(sampleArchivedEvent(2)))
					}
					const consuming = yield* Effect.forkChild(
						collectEvents(fetch, {
							idleTimeoutMs: 40,
							maxReconnectAttempts: reconnect ? 1 : 0,
							baseReconnectDelayMs: 0,
						}),
						{ startImmediately: true },
					)
					const controller = yield* Effect.promise(() => first.opened)
					yield* Effect.promise(() => first.read[0]!)
					if (reconnect) {
						controller.enqueue(new TextEncoder().encode(sseFrame(sampleUserMessageEvent(1))))
						yield* Effect.promise(() => first.read[1]!)
					}
					yield* TestClock.adjust("30 millis")
					controller.enqueue(new Uint8Array())
					yield* Effect.promise(() => first.read.at(-1)!)
					yield* TestClock.adjust("9 millis")
					expect(first.cancellations()).toBe(0)
					expect(signals).toHaveLength(1)
					yield* TestClock.adjust("1 millis")
					expect(first.cancellations()).toBe(1)
					if (reconnect) {
						const events = yield* Fiber.join(consuming)
						expect(events.map(({ seq }) => seq)).toEqual([1, 2])
						expect(cursors).toEqual([null, "1"])
						expect(signals).toHaveLength(2)
					} else {
						const error = yield* Effect.flip(Fiber.join(consuming))
						expect(error).toMatchObject({
							_tag: "APIConnectionTimeoutError",
							message: "The event stream received no data for 40 ms.",
						})
						expect(signals).toHaveLength(1)
					}
					expect(signals[0]?.aborted).toBe(true)
					expect(first.body.locked).toBe(false)
				}),
		)

		it.effect("counts a partial UTF-8 character as idle byte activity", () =>
			Effect.gen(function* () {
				const first = controlledEventBody(3)
				const encoder = new TextEncoder()
				const text = "🌊"
				const wire = sseFrame(sampleUserMessageEvent(1, text)) + sseFrame(sampleArchivedEvent(2))
				const start = encoder.encode(wire.slice(0, wire.indexOf(text))).byteLength
				const bytes = encoder.encode(wire)
				const consuming = yield* Effect.forkChild(
					collectEvents(async () => eventStreamResponse(first.body), {
						idleTimeoutMs: 40,
						maxReconnectAttempts: 0,
					}),
					{ startImmediately: true },
				)
				const controller = yield* Effect.promise(() => first.opened)
				yield* Effect.promise(() => first.read[0]!)
				controller.enqueue(bytes.subarray(0, start))
				yield* Effect.promise(() => first.read[1]!)
				yield* TestClock.adjust("30 millis")
				controller.enqueue(bytes.subarray(start, start + 1))
				yield* Effect.promise(() => first.read[2]!)
				yield* TestClock.adjust("30 millis")
				expect(first.cancellations()).toBe(0)
				controller.enqueue(bytes.subarray(start + 1))
				controller.close()
				const events = yield* Fiber.join(consuming)
				expect(events).toMatchObject([
					{ seq: 1, type: "user.message", content: [{ type: "text", text }] },
					{ seq: 2, type: "session.archived" },
				])
			}),
		)

		it.effect("allows data after empty chunks when the idle timeout is disabled", () =>
			Effect.gen(function* () {
				const first = controlledEventBody(2)
				const consuming = yield* Effect.forkChild(
					collectEvents(async () => eventStreamResponse(first.body), {
						idleTimeoutMs: 0,
						maxReconnectAttempts: 0,
					}),
					{ startImmediately: true },
				)
				const controller = yield* Effect.promise(() => first.opened)
				yield* Effect.promise(() => first.read[0]!)
				controller.enqueue(new Uint8Array())
				yield* Effect.promise(() => first.read[1]!)
				yield* TestClock.adjust("2 minutes")
				expect(first.cancellations()).toBe(0)
				controller.enqueue(new TextEncoder().encode(sseFrame(sampleArchivedEvent(1))))
				controller.close()
				expect((yield* Fiber.join(consuming)).map(({ seq }) => seq)).toEqual([1])
			}),
		)

		it("excludes empty chunks from Promise stream idle byte activity", async () => {
			const first = controlledEventBody(2)
			const controller = await first.opened
			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "https://api.example.test",
				fetch: async () => eventStreamResponse(first.body),
			})
			vi.useFakeTimers()
			try {
				const stream = await client.sessions.events.stream("sess_idle", undefined, {
					idleTimeoutMs: 40,
					maxReconnectAttempts: 0,
				})
				const result = stream[Symbol.asyncIterator]()
					.next()
					.catch((error: unknown) => error)
				try {
					await first.read[0]
					await vi.advanceTimersByTimeAsync(30)
					controller.enqueue(new Uint8Array())
					await first.read[1]
					await vi.advanceTimersByTimeAsync(9)
					expect(first.cancellations()).toBe(0)
					await vi.advanceTimersByTimeAsync(1)
					expect(first.cancellations()).toBe(1)
					expect(await result).toBeInstanceOf(APIConnectionTimeoutError)
				} finally {
					stream.controller.abort()
					await result
					expect(first.body.locked).toBe(false)
				}
			} finally {
				vi.useRealTimers()
			}
		})

		it.live(
			"requires an explicit until predicate for copied or serialized pending receipts without readiness metadata",
			() =>
				Effect.gen(function* () {
					let getPolls = 0
					const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
						const req = toWebRequest(input, init)
						const url = new URL(req.url)
						if (req.method === "POST" && url.pathname === "/v1/agents/agent_copy/archive") {
							return jsonResponse({ id: "agent_copy", type: "agent", pending: true }, 202)
						}
						if (req.method === "POST" && url.pathname === "/v1/agents") {
							return jsonResponse({ id: "agent_created", type: "agent", pending: true }, 202)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_copy") {
							getPolls += 1
							return jsonResponse(
								sampleAgent({
									id: "agent_copy",
									archived_at: getPolls < 2 ? null : ISO_NOW,
								}),
							)
						}
						if (req.method === "GET" && url.pathname === "/v1/agents/agent_created") {
							getPolls += 1
							return jsonResponse(sampleAgent({ id: "agent_created" }))
						}
						return jsonResponse(apiErrorBody("not_found_error", "not found"), 404)
					}) as typeof globalThis.fetch

					const pollOpts = {
						initialDelay: "1 millis" as const,
						maxDelay: "2 millis" as const,
						timeout: "2 seconds" as const,
					}

					yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						const pendingArchive = yield* client.agents.archive("agent_copy")
						expect(isPendingResource(pendingArchive)).toBe(true)

						const copied = { ...pendingArchive }
						const cloned = structuredClone(pendingArchive)

						const copyErr = yield* Effect.flip(client.waitForPending(copied, pollOpts))
						expect(copyErr._tag).toBe("CheckfuConfigError")
						expect(copyErr.message).toContain("until")
						expect(getPolls).toBe(0)

						expect(getPolls).toBe(0)

						const cloneErr = yield* Effect.flip(client.waitForPending(cloned, pollOpts))
						expect(cloneErr._tag).toBe("CheckfuConfigError")
						expect(cloneErr.message).toContain("until")
						expect(getPolls).toBe(0)

						const ready = yield* client.waitForPending(cloned, {
							...pollOpts,
							until: (agent) => agent.archived_at !== null,
						})
						expect(ready.archived_at).not.toBeNull()
						expect(getPolls).toBe(2)

						const pendingCreate = yield* client.agents.create({
							name: "Fresh",
							model: "gpt-6.2-sol",
						})
						const created = yield* client.waitForPending(pendingCreate, pollOpts)
						expect(created.id).toBe("agent_created")
					}).pipe(Effect.provide(makeEffectLayer(fetchImpl, { maxRetries: 0 })))
				}),
		)

		it("honors stream.controller.abort() immediately on lagging tee() branches before draining buffered events", async () => {
			const payload = [
				sseFrame(sampleUserMessageEvent(1)),
				sseFrame(sampleUserMessageEvent(2)),
				sseFrame(sampleUserMessageEvent(3)),
				sseFrame(sampleArchivedEvent(4)),
			].join("")
			const mockFetch = async () =>
				new Response(payload, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				})

			const client = new Checkfu({
				apiKey: "ck_test_key",
				baseUrl: "http://localhost:1337",
				fetch: mockFetch,
			})
			try {
				const stream = await client.sessions.events.stream("sess_tee_abort")
				const [fastBranch, slowBranch] = stream.tee()
				const fastIter = fastBranch[Symbol.asyncIterator]()
				const slowIter = slowBranch[Symbol.asyncIterator]()

				expect((await fastIter.next()).value?.seq).toBe(1)
				expect((await fastIter.next()).value?.seq).toBe(2)
				expect((await fastIter.next()).value?.seq).toBe(3)

				stream.controller.abort()
				await expect(slowIter.next()).rejects.toThrow(APIUserAbortError)
				await expect(fastIter.next()).rejects.toThrow(APIUserAbortError)
			} finally {
				await client.close()
			}
		})

		it.live(
			"fails immediately on HTTP 200 response schema mismatches while still retrying interrupted body reads",
			() =>
				Effect.gen(function* () {
					let mismatchCalls = 0
					const mismatchFetch = (async () => {
						mismatchCalls += 1
						return jsonResponse({})
					}) as typeof globalThis.fetch

					const mismatchErr = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(client.agents.retrieve("agent_1"))
					}).pipe(Effect.provide(makeEffectLayer(mismatchFetch, { maxRetries: 2 })))

					expect(mismatchErr._tag).toBe("APIConnectionError")
					expect(mismatchErr.retryable).toBe(false)
					expect(mismatchCalls).toBe(1)

					let htmlCalls = 0
					const htmlFetch = (async () => {
						htmlCalls += 1
						return new Response("<html>gateway error page</html>", {
							status: 200,
							headers: { "content-type": "application/json" },
						})
					}) as typeof globalThis.fetch

					const htmlErr = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* Effect.flip(client.agents.retrieve("agent_1"))
					}).pipe(Effect.provide(makeEffectLayer(htmlFetch, { maxRetries: 2 })))

					expect(htmlErr._tag).toBe("APIConnectionError")
					expect(htmlErr.retryable).toBe(false)
					expect(htmlCalls).toBe(1)

					let interruptedCalls = 0
					const encoder = new TextEncoder()
					const interruptedFetch = (async () => {
						interruptedCalls += 1
						if (interruptedCalls === 1) {
							const body = new ReadableStream<Uint8Array>({
								start(controller) {
									controller.enqueue(encoder.encode('{"id":"agent_1"'))
									controller.error(new TypeError("socket closed mid-body"))
								},
							})
							return new Response(body, {
								status: 200,
								headers: { "content-type": "application/json" },
							})
						}
						return jsonResponse(sampleAgent({ id: "agent_1" }))
					}) as typeof globalThis.fetch

					const recovered = yield* Effect.gen(function* () {
						const client = yield* CheckfuClient
						return yield* client.agents.retrieve("agent_1")
					}).pipe(Effect.provide(makeEffectLayer(interruptedFetch, { maxRetries: 2 })))

					expect(recovered.id).toBe("agent_1")
					expect(interruptedCalls).toBe(2)
				}),
		)

		it("defers raw web Response reconstruction until withResponse() or asResponse() is consumed", async () => {
			let fetchCalls = 0
			const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				const req = toWebRequest(input, init)
				const url = new URL(req.url)
				fetchCalls += 1
				if (url.pathname === "/v1/agents/agent_lazy") {
					return jsonResponse(sampleAgent({ id: "agent_lazy" }))
				}
				const token = url.searchParams.get("page")
				if (token === null) {
					return jsonResponse({
						data: [sampleUserMessageEvent(1)],
						next_page: "1",
					})
				}
				if (token === "1") {
					return jsonResponse({
						data: [sampleUserMessageEvent(2)],
						next_page: "2",
					})
				}
				return jsonResponse({
					data: [sampleUserMessageEvent(3)],
					next_page: null,
				})
			}) as typeof globalThis.fetch

			const managed = ManagedRuntime.make(
				CheckfuClient.layerFetch({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch: mockFetch,
				}),
			)
			try {
				let responseBodyCopies = 0
				const baseRuntime = makePromiseSdkRuntime(
					managed,
					Effect.map(CheckfuClient, (c) => c[INTERNAL_EFFECT_RUNTIME]),
				)
				const spyRuntime = {
					...baseRuntime,
					runPromise: <A>(effect: Effect.Effect<A>): Promise<A> => {
						responseBodyCopies += 1
						return baseRuntime.runPromise(effect)
					},
				}

				const agent = await executeUnaryPromise(spyRuntime, undefined, (effectRuntime, opts) =>
					new EffectAgentsResource(effectRuntime).retrieve("agent_lazy", undefined, {
						...opts,
						withResponse: true,
					}),
				)
				expect(agent.id).toBe("agent_lazy")
				expect(responseBodyCopies).toBe(0)

				const seenSeqs: Array<number> = []
				const pagePromise = executePaginatedPromise(
					spyRuntime,
					undefined,
					undefined,
					(effectRuntime, token: string | undefined, opts) =>
						new EffectSessionsEventsResource(effectRuntime).list(
							"sess_lazy",
							token === undefined ? {} : { page: token },
							{ ...opts, withResponse: true },
						),
				)
				for await (const ev of pagePromise) {
					seenSeqs.push(ev.seq)
				}
				expect(seenSeqs).toEqual([1, 2, 3])
				expect(responseBodyCopies).toBe(0)

				const callsBefore = fetchCalls
				const pendingUnary = executeUnaryPromise(spyRuntime, undefined, (effectRuntime, opts) =>
					new EffectAgentsResource(effectRuntime).retrieve("agent_lazy", undefined, {
						...opts,
						withResponse: true,
					}),
				)
				const dataOnly = await pendingUnary
				expect(dataOnly.id).toBe("agent_lazy")
				expect(responseBodyCopies).toBe(0)

				const withRes = await pendingUnary.withResponse()
				const asRes = await pendingUnary.asResponse()
				expect(fetchCalls).toBe(callsBefore + 1)
				expect(responseBodyCopies).toBe(1)
				expect(asRes).toBe(withRes.response)
				expect(asRes.bodyUsed).toBe(false)
				expect(((await asRes.json()) as { readonly id: string }).id).toBe("agent_lazy")
			} finally {
				await managed.dispose()
			}
		})
	})
})

describe("application tool recovery", () => {
	const eventBase = { created_at: ISO_NOW, processed_at: ISO_NOW }
	const call = {
		...eventBase,
		id: "tool_sess_1_lookup",
		tool_use_id: "tool_sess_1_lookup",
		seq: 8,
		type: "agent.custom_tool_use",
		name: "lookup",
		input: { id: "order-42" },
	}
	const paused = {
		...eventBase,
		id: "sevt_pause",
		seq: 10,
		type: "session.status_idle",
		turn: 1,
		stop_reason: { type: "requires_action", event_ids: [call.id] },
		stop_details: null,
	}
	const clientFixture = () => {
		const pages: Array<string | null> = []
		const submissions: Array<unknown> = []
		let status: "idle" | "terminated" = "idle"
		const fetchMock: typeof fetch = async (input, init) => {
			const request = toWebRequest(input, init)
			const url = new URL(request.url)
			if (url.pathname === "/v1/sessions/sess_1") {
				return jsonResponse({ ...sampleSession({ status }), turn: 1 })
			}
			if (request.method === "POST") {
				const body: unknown = await request.json()
				submissions.push(body)
				return jsonResponse({
					data: [
						{
							id: "sevt_submitted",
							type: "user.custom_tool_result",
							processed_at: ISO_NOW,
							custom_tool_use_id: call.id,
						},
					],
				})
			}
			if (url.searchParams.getAll("types").some((value) => value.includes("session.status_idle"))) {
				return jsonResponse({ data: [paused], next_page: null })
			}
			const page = url.searchParams.get("page")
			pages.push(page)
			return page === null
				? jsonResponse({
						data: [{ ...call, seq: 11, input: { id: "after-the-pause" } }],
						next_page: "11",
					})
				: jsonResponse({ data: [call], next_page: null })
		}
		return {
			client: new Checkfu({
				apiKey: "ck_fixture",
				baseUrl: "http://localhost:1337",
				fetch: fetchMock,
				maxRetries: 0,
			}),
			pages,
			submissions,
			terminate: () => {
				status = "terminated"
			},
		}
	}
	const storeFixture = () => {
		const records = new Map<string, ApplicationToolRecord>()
		return {
			store: {
				read: (id) => Promise.resolve(records.get(id)),
				claim: (id) => {
					if (records.has(id)) {
						return Promise.resolve(false)
					}
					records.set(id, { state: "claimed" })
					return Promise.resolve(true)
				},
				save: (id, outcome) => {
					records.set(id, { state: "recorded", outcome })
					return Promise.resolve()
				},
			} satisfies ApplicationToolStore,
		}
	}

	it("follows the event cursor, ignores a newer event, and respects a concurrent claim", async () => {
		const { client, pages, submissions } = clientFixture()
		const { store } = storeFixture()
		const entered = Promise.withResolvers<void>()
		const finish = Promise.withResolvers<void>()
		const lookup = vi.fn(async () => {
			entered.resolve()
			await finish.promise
			return { status: "failed" as const, text: "No matching order" }
		})
		try {
			const first = resumeToolCalls(client, "sess_1", { store, handlers: { lookup } })
			await Promise.race([
				entered.promise,
				first.then(() => {
					throw new Error("No callback was started.")
				}),
			])
			const second = await resumeToolCalls(client, "sess_1", { store, handlers: { lookup } })
			expect(second.calls).toMatchObject([{ callId: call.id, status: "needs_recovery" }])
			finish.resolve()
			const completed = await first
			expect(pages).toEqual([null, "11", null, "11"])
			expect(lookup).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ input: call.input, sessionId: "sess_1" }),
			)
			expect(completed.calls).toMatchObject([
				{ callId: call.id, status: "submitted", resultEventId: "sevt_submitted" },
			])
			expect(submissions).toEqual([
				{
					events: [
						expect.objectContaining({
							id: "result-" + completed.calls[0]?.invocationId,
							custom_tool_use_id: call.id,
							content: [{ type: "text", text: "No matching order" }],
							is_error: true,
						}),
					],
				},
			])
		} finally {
			finish.resolve()
			await client.close()
		}
	})

	it("rechecks eligibility after an application acquires the claim", async () => {
		const { client, terminate, submissions } = clientFixture()
		const { store } = storeFixture()
		const lookup = vi.fn(() => ({ status: "succeeded" as const, text: "done" }))
		try {
			const result = await resumeToolCalls(client, "sess_1", {
				handlers: { lookup },
				store: {
					...store,
					claim: async (id) => {
						const claimed = await store.claim(id)
						terminate()
						return claimed
					},
				},
			})
			expect(result.calls).toMatchObject([{ status: "stale" }])
			expect(lookup).not.toHaveBeenCalled()
			expect(submissions).toEqual([])
			expect(await resumeToolCalls(client, "sess_1", { handlers: { lookup }, store })).toEqual({
				pause: null,
				calls: [],
			})
		} finally {
			await client.close()
		}
	})

	it("retains an outcome when the pause ends after the callback and before submission", async () => {
		const { client, terminate, submissions } = clientFixture()
		const { store } = storeFixture()
		try {
			const result = await resumeToolCalls(client, "sess_1", {
				store,
				handlers: {
					lookup: () => {
						terminate()
						return { status: "succeeded", text: "done" }
					},
				},
			})
			const [call] = result.calls
			expect(result.calls).toMatchObject([{ status: "stale" }])
			expect(await store.read(call?.invocationId ?? "")).toEqual({
				state: "recorded",
				outcome: { status: "succeeded", text: "done" },
			})
			expect(submissions).toEqual([])
		} finally {
			await client.close()
		}
	})
})
