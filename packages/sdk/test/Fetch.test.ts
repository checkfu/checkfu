import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"
import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { vi } from "vitest"
import { ClientEventId, ERRORS, UserMessageEventReceipt } from "../src/Api.ts"
import {
	CheckfuFetchError,
	createFetchClient,
	operationUrl,
	agentsCreate,
	agentsList,
	agentsRetrieve,
	artifactsDelete,
	artifactsRetrieve,
	artifactsVersionsFile,
	automationsRetrieve,
	automationsRun,
	automationsRunsRetrieve,
	environmentsArchive,
	inboundBindingsRevoke,
	modelsRetrieve,
	sessionsEventsSend,
	sessionsEventsStream,
	sessionsRetrieve,
	webhooksDeliveriesRedeliver,
} from "../src/Fetch.ts"
import type {
	FetchInput,
	FetchInputArgs,
	FetchResult,
	JsonOperationId,
	OperationId,
	UrlInput,
	UrlInputArgs,
} from "../src/Fetch.ts"
import { SdkFetchFlags } from "../src/generated/FetchBindings.ts"
import * as routes from "../src/generated/FetchRoutes.ts"
import { SDK_OPERATION_BINDINGS } from "../src/generated/OperationBindings.ts"
import { isClientEventId } from "../src/IdempotencyKey.ts"
import type { Secret } from "../src/SecretValue.ts"
import {
	MAX_EVENTS_BODY_BYTES,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_SESSION_EVENTS_PER_BATCH,
} from "../src/Limits.ts"

it("derives one compact route from every public operation", () => {
	expect(
		Object.values(routes).map((route) => {
			const [operationId, httpMethod, path = "", flagText = "", ...query] = route.split(" ")
			const flags = Number(flagText)
			return {
				operationId,
				httpMethod,
				path,
				pathParams: Array.from(path.matchAll(/\{([^{}]+)\}/gu), ([, field]) => field),
				queryParams: query.map((name) => name.replace(/!$/u, "")),
				requiredQueryParams: query
					.filter((name) => name.endsWith("!"))
					.map((name) => name.slice(0, -1)),
				stream: Boolean(flags & SdkFetchFlags.stream),
				supportsIdempotencyKey: Boolean(flags & SdkFetchFlags.supportsIdempotencyKey),
				requiresIdempotencyKey: Boolean(flags & SdkFetchFlags.requiresIdempotencyKey),
				hasBody: Boolean(flags & SdkFetchFlags.hasBody),
				bodyRequired: Boolean(flags & SdkFetchFlags.bodyRequired),
				noContent: Boolean(flags & SdkFetchFlags.noContent),
			}
		}),
	).toEqual(
		SDK_OPERATION_BINDINGS.map((binding) => ({
			operationId: binding.operationId,
			httpMethod: binding.httpMethod,
			path: binding.path,
			stream: binding.kind === "sse",
			supportsIdempotencyKey: binding.supportsIdempotencyKey,
			requiresIdempotencyKey: binding.requiresIdempotencyKey,
			hasBody: binding.hasBody,
			bodyRequired: binding.bodyRequired,
			noContent: "noContent" in binding,
			pathParams: binding.pathParams,
			queryParams: binding.queryParams,
			requiredQueryParams: binding.requiredQueryParams,
		})),
	)
})

it("rejects HTTP 204 for operations that answer with a body", async () => {
	const fetch = createFetchClient({ fetch: async () => new Response(null, { status: 204 }) })
	await expect(fetch(inboundBindingsRevoke, { path: { binding_id: "binding_1" } })).rejects.toThrow(
		"inboundBindings.revoke answered 204 with an empty body.",
	)
	await expect(fetch(artifactsRetrieve, { path: { artifact_id: "art_1" } })).rejects.toThrow(
		"artifacts.retrieve answered 204 with an empty body.",
	)
})

interface Sent {
	readonly url: string
	readonly method: string | undefined
	readonly mode: RequestMode | undefined
	readonly headers: Headers
	readonly body: string | null
}

const recording = (status: number, body: string, headers?: HeadersInit) => {
	const sent: Array<Sent> = []
	const fetch: typeof globalThis.fetch = async (url, init) => {
		sent.push({
			url: String(url),
			method: init?.method,
			mode: init?.mode,
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? init.body : null,
		})
		return new Response(body, { status, ...(headers === undefined ? {} : { headers }) })
	}
	return { sent, fetch }
}

type Requirement<T, K extends PropertyKey> = K extends keyof T
	? [Exclude<T[K], undefined>] extends [never]
		? "absent"
		: Record<never, never> extends Pick<T, K>
			? "optional"
			: "required"
	: "absent"

interface NonScalarQueryInput {
	readonly query: Readonly<Record<string, { readonly by: string }>>
}

interface SignalUrlInput {
	readonly path: { readonly agent_id: string }
	readonly signal: AbortSignal
}

interface LoosePathInput {
	readonly path: Readonly<Record<string, string | null | { readonly id: string }>>
}

type Assignable<A, B> = [A] extends [B] ? true : false

interface LooseInput {
	readonly path?: Readonly<Record<string, string>>
	readonly body?: { readonly name: string }
	readonly idempotencyKey?: string
	readonly query?: Readonly<Record<string, string | null>>
}

const untyped = (request: ReturnType<typeof createFetchClient>) =>
	request as unknown as (route: string, input?: LooseInput) => Promise<void>

describe("the fetch client", () => {
	it.each([
		{ code: "automation_dependency_in_use", id: "auto_1", expected: "auto_1" },
		{ code: "automation_dependency_in_use", id: undefined, expected: undefined },
		{ code: "automation_dependency_in_use", id: "auto_1/other", expected: undefined },
		{ code: "idempotency_key_reused", id: "auto_1", expected: undefined },
		{ code: "newer_code", id: undefined, expected: undefined },
	])("exposes the blocking Automation when present and typed", async ({ code, id, expected }) => {
		const { fetch } = recording(
			409,
			JSON.stringify({
				type: "error",
				error: {
					type: "conflict_error",
					message: "The archive was refused.",
					code,
					automation_id: id,
				},
			}),
		)
		const client = createFetchClient({ fetch })
		await expect(
			client(environmentsArchive, { path: { environment_id: "env_1" }, query: { version: 1 } }),
		).rejects.toMatchObject({
			status: 409,
			code,
			message: "The archive was refused.",
			automationId: expected,
		})
	})

	it("addresses the API on the page's own origin, filling and encoding each path parameter", () => {
		expect(
			operationUrl(automationsRunsRetrieve, {
				path: { automation_id: "auto 1", run: 7 },
			}),
		).toBe("/v1/automations/auto%201/runs/7")
		expect(
			operationUrl(sessionsEventsStream, {
				path: { session_id: "sess_1" },
				query: { after: 0 },
			}),
		).toBe("/v1/sessions/sess_1/events/stream?after=0")
		expect(operationUrl(agentsList, { query: { order: "desc", page: undefined } })).toBe(
			"/v1/agents?order=desc",
		)
	})

	it("refuses invalid resource IDs before encoding or sending anything", async () => {
		const { sent, fetch } = recording(200, "{}")
		const request = createFetchClient({ fetch })
		for (const agent_id of ["", ".", "..", "a/b", String.raw`a\b`, "\uD83D", "\uDE42"]) {
			const options = { path: { agent_id } }
			const message =
				agent_id === ""
					? "Invalid agent_id: it is empty."
					: "Invalid agent_id: must be a single non-empty path segment"
			expect(() => operationUrl(agentsRetrieve, options)).toThrow(message)
			await expect(request(agentsRetrieve, options)).rejects.toThrow(message)
		}
		expect(sent).toEqual([])
	})

	it("sends model IDs that contain a slash as one encoded path value", () => {
		expect(operationUrl(modelsRetrieve, { path: { model_id: "lab/model-1" } })).toBe(
			"/v1/models/lab%2Fmodel-1",
		)
		for (const model_id of ["", ".", ".."]) {
			expect(() => operationUrl(modelsRetrieve, { path: { model_id } })).toThrow(
				"Invalid model_id:",
			)
		}
	})

	it.each([
		["🙂", "%F0%9F%99%82"],
		["\uFFFD", "%EF%BF%BD"],
	])(
		"encodes the Automation ID %s and preserves the numeric run",
		async (automation_id, encoded) => {
			const { sent, fetch } = recording(200, "{}")
			const request = createFetchClient({ fetch })
			const options = { path: { automation_id, run: 7 } }
			const url = `/v1/automations/${encoded}/runs/7`
			expect(operationUrl(automationsRunsRetrieve, options)).toBe(url)
			await request(automationsRunsRetrieve, options)
			expect(sent.map(({ method, url }) => [method, url])).toEqual([["GET", url]])
		},
	)

	it("refuses a missing or misspelled path parameter instead of leaving a placeholder in the URL", async () => {
		const { sent, fetch } = recording(200, "{}")
		const request = untyped(createFetchClient({ fetch }))
		await expect(request(sessionsRetrieve)).rejects.toThrow("Missing session_id")
		await expect(request(sessionsRetrieve, { path: { sesion_id: "sess_1" } })).rejects.toThrow(
			"sessions.retrieve takes no path parameter sesion_id.",
		)
		expect(sent).toEqual([])
	})

	it("takes an optional idempotency key where the API does, and a body wherever the API requires one", async () => {
		expectTypeOf<
			Requirement<FetchInput<"automations.create">, "idempotencyKey">
		>().toEqualTypeOf<"optional">()
		expectTypeOf<
			Requirement<FetchInput<"agents.create">, "idempotencyKey">
		>().toEqualTypeOf<"optional">()
		expectTypeOf<
			Requirement<FetchInput<"agents.retrieve">, "idempotencyKey">
		>().toEqualTypeOf<"absent">()
		expectTypeOf<Requirement<FetchInput<"agents.create">, "body">>().toEqualTypeOf<"required">()
		expectTypeOf<
			Requirement<FetchInput<"artifacts.versions.create">, "body">
		>().toEqualTypeOf<"required">()
		expectTypeOf<Requirement<FetchInput<"agents.archive">, "body">>().toEqualTypeOf<"absent">()
		expectTypeOf<
			Requirement<UrlInput<"sessions.events.stream">, "path">
		>().toEqualTypeOf<"required">()

		const { sent, fetch } = recording(200, "{}")
		const request = untyped(createFetchClient({ fetch }))
		await expect(request(agentsCreate, {})).rejects.toThrow("agents.create needs a body.")
		expect(sent).toEqual([])

		expect(() => createFetchClient({ fetch, headers: { "Idempotency-Key": "shared" } })).toThrow(
			"An idempotency key identifies one request",
		)
	})

	it("sends an idempotency key exactly as given, refusing one the API would reject", async () => {
		const { sent, fetch } = recording(201, JSON.stringify({ id: "agent_1", type: "agent" }))
		const request = createFetchClient({ fetch })
		const body = { name: "Helper", model: "claude-opus-5-5" }
		for (const idempotencyKey of ["job ", " job", "", "k".repeat(129)]) {
			await expect(request(agentsCreate, { body, idempotencyKey })).rejects.toThrow(
				"Invalid idempotencyKey: must be 1 to 128 characters with no leading or trailing whitespace.",
			)
		}
		for (const idempotencyKey of [
			"business-界",
			"job\nsecond-line",
			"job\0bad",
			"job\u0001key",
			"job\u007fkey",
		]) {
			await expect(request(agentsCreate, { body, idempotencyKey })).rejects.toThrow(
				new Error("Invalid idempotencyKey: must be valid text for an HTTP header."),
			)
		}
		expect(sent).toEqual([])
		await request(agentsCreate, { body, idempotencyKey: "k".repeat(128) })
		await request(agentsCreate, { body, idempotencyKey: "café\tjob" })
		expect(sent.map((call) => call.headers.get("idempotency-key"))).toEqual([
			"k".repeat(128),
			"café\tjob",
		])
	})

	it("refuses an idempotency key on an operation that does not deduplicate by one", async () => {
		const { sent, fetch } = recording(202, JSON.stringify({ run: 1 }))
		const request = untyped(createFetchClient({ fetch }))
		const input: LooseInput = { path: { automation_id: "auto_1" }, idempotencyKey: "run-once" }
		await expect(request(automationsRetrieve, input)).rejects.toThrow(
			"automations.retrieve takes no idempotency key",
		)
		expect(sent).toEqual([])
	})

	it("sends a run idempotency key and gives back the session ID", async () => {
		const queued = { run: 1, session_id: "sess_auto_1_1" }
		const { sent, fetch } = recording(201, JSON.stringify(queued))
		const request = createFetchClient({ fetch })
		expect(
			await request(automationsRun, {
				path: { automation_id: "auto_1" },
				idempotencyKey: "run-once",
			}),
		).toEqual(queued)
		expect(sent.map((call) => call.headers.get("idempotency-key"))).toEqual(["run-once"])
	})

	it("refuses a redelivery key before calling the transport", async () => {
		const { sent, fetch } = recording(201, "{}")
		const request = untyped(createFetchClient({ fetch }))
		const input: LooseInput = {
			path: { webhook_id: "whe_test", delivery_id: "wdel_old" },
			idempotencyKey: "retry",
		}
		await expect(request(webhooksDeliveriesRedeliver, input)).rejects.toThrow(
			"webhooks.deliveries.redeliver takes no idempotency key",
		)
		expect(sent).toEqual([])
	})

	it.each([
		{ form: "an object", headers: { "x-trace": "first-line\nsecond-line" } },
		{
			form: "pairs",
			headers: [["x-trace", "first-line\nsecond-line"]] satisfies Array<[string, string]>,
		},
	])("checks its headers when it is created, given as $form", ({ headers }) => {
		const fetch = vi.fn<typeof globalThis.fetch>()
		expect(() => createFetchClient({ fetch, headers })).toThrow(
			new Error("Invalid headers. Check them for line breaks and special characters."),
		)
		expect(fetch).not.toHaveBeenCalled()
	})
	it("uses the headers it was created with, even if the caller's object changes later", async () => {
		const { sent, fetch } = recording(201, JSON.stringify({ id: "agent_1", type: "agent" }))
		const shared = new Headers({ "x-trace": "dashboard" })
		const request = createFetchClient({ fetch, headers: shared })
		shared.set("idempotency-key", "added-later")
		shared.set("x-trace", "changed")
		const body = { name: "Helper", model: "claude-opus-5-5" }
		await request(agentsCreate, { body })
		await request(agentsCreate, { body })
		expect(
			sent.map((call) => [call.headers.get("idempotency-key"), call.headers.get("x-trace")]),
		).toEqual([
			[null, "dashboard"],
			[null, "dashboard"],
		])
	})

	it("checks an idempotency key by the same rule as the API's ClientEventId", () => {
		const is = Schema.is(ClientEventId)
		for (const key of [
			"a",
			"job 1",
			"job ",
			" job",
			"\tjob",
			"job\n",
			"",
			"k".repeat(128),
			"k".repeat(129),
			"\u00a0job",
			"\u3000job",
		]) {
			expect([key, isClientEventId(key)]).toEqual([key, is(key)])
		}
	})

	it("takes only a single operation id, so its input always matches that operation", () => {
		expectTypeOf<FetchInputArgs<"agents.list" | "agents.create">>().toEqualTypeOf<[input: never]>()
		expectTypeOf<UrlInputArgs<"agents.list" | "sessions.events.stream">>().toEqualTypeOf<
			[input: never]
		>()
		expectTypeOf<
			Requirement<FetchInputArgs<"agents.create">[0], "body">
		>().toEqualTypeOf<"required">()
	})

	it("does not accept a field the operation does not declare, from a literal or a variable", () => {
		const retrieveWithBody = { path: { agent_id: "a" }, body: { version: 1, name: "x" } }
		const createWithQuery = { query: { order: "desc" as const } }
		const retrieveWithKey = { path: { automation_id: "auto_1" }, idempotencyKey: "run-once" }
		const urlWithBody = { path: { agent_id: "a" }, body: { name: "x" } }
		expectTypeOf<
			Assignable<typeof retrieveWithBody, FetchInput<"agents.retrieve">>
		>().toEqualTypeOf<false>()
		expectTypeOf<
			Assignable<typeof createWithQuery, UrlInput<"agents.create">>
		>().toEqualTypeOf<false>()
		expectTypeOf<
			Assignable<typeof retrieveWithKey, FetchInput<"automations.retrieve">>
		>().toEqualTypeOf<false>()
		expectTypeOf<
			Assignable<typeof urlWithBody, UrlInput<"agents.retrieve">>
		>().toEqualTypeOf<false>()
		expectTypeOf<
			Assignable<{ readonly path: { readonly agent_id: string } }, FetchInput<"agents.retrieve">>
		>().toEqualTypeOf<true>()
		expectTypeOf<
			Assignable<{ readonly query: { readonly order: "desc" } }, UrlInput<"agents.list">>
		>().toEqualTypeOf<true>()
	})

	it("accepts and refuses the same calls as the operation's declaration", () => {
		const request = createFetchClient({ fetch: async () => Response.json({}) })
		const accepted = () => [
			request(agentsList),
			request(agentsList, { query: { order: "desc", limit: 5, page: undefined } }),
			request(agentsRetrieve, { path: { agent_id: "a" }, signal: new AbortController().signal }),
			request(agentsCreate, { body: { name: "A", model: "m" }, idempotencyKey: "k" }),
			request(automationsRun, { path: { automation_id: "a" } }),
			request(artifactsVersionsFile, {
				path: { artifact_id: "a", version: 1 },
				query: { file: "index.html" },
			}),
			operationUrl(agentsList),
			operationUrl(sessionsEventsStream, {
				path: { session_id: "s" },
				query: { after: 1, include: "thinking", "event_deltas[]": ["agent.message"] },
			}),
		]
		expectTypeOf(accepted).toBeFunction()
		type Agent = { readonly path: { readonly agent_id: string } }
		type Stream = { readonly path: { readonly session_id: string } }
		type Artifact = { readonly path: { readonly artifact_id: string; readonly version: number } }
		expectTypeOf<{
			noPath: Assignable<[], FetchInputArgs<"agents.retrieve">>
			otherPathName: Assignable<{ path: { id: string } }, FetchInput<"agents.retrieve">>
			numberForText: Assignable<{ path: { agent_id: number } }, FetchInput<"agents.retrieve">>
			otherQueryValue: Assignable<{ query: { order: "newest" } }, FetchInput<"agents.list">>
			otherQueryName: Assignable<{ query: { sort: string } }, FetchInput<"agents.list">>
			noRequiredQuery: Assignable<Artifact, FetchInput<"artifacts.versions.file">>
			noRequiredBody: Assignable<{ idempotencyKey: string }, FetchInput<"agents.create">>
			secretBody: Assignable<{ body: { name: Secret } }, FetchInput<"agents.create">>
			streamAsJson: Assignable<"sessions.events.stream", JsonOperationId>
			textAsPosition: Assignable<
				Stream & { query: { after: string } },
				UrlInput<"sessions.events.stream">
			>
			refusedPreviewName: Assignable<
				Stream & { query: { event_deltas: ["agent.message"] } },
				UrlInput<"sessions.events.stream">
			>
			agentPathForStream: Assignable<Agent, UrlInput<"sessions.events.stream">>
		}>().toEqualTypeOf<{
			noPath: false
			otherPathName: false
			numberForText: false
			otherQueryValue: false
			otherQueryName: false
			noRequiredQuery: false
			noRequiredBody: false
			secretBody: false
			streamAsJson: false
			textAsPosition: false
			refusedPreviewName: false
			agentPathForStream: false
		}>()
		expectTypeOf<Awaited<FetchResult<"agents.retrieve">>["name"]>().toEqualTypeOf<string>()
	})

	it("refuses an undeclared body or query parameter at run time too, before sending", async () => {
		const { sent, fetch } = recording(200, "{}")
		const request = untyped(createFetchClient({ fetch }))
		await expect(
			request(agentsRetrieve, { path: { agent_id: "a" }, body: { name: "x" } }),
		).rejects.toThrow("agents.retrieve takes no body.")
		const loose = operationUrl as (route: string, input: LooseInput) => string
		expect(() => loose(agentsCreate, { query: { order: "desc" } })).toThrow(
			"agents.create takes no query parameter order.",
		)
		expect(() => loose(agentsList, { query: { order: "desc", sort: "name" } })).toThrow(
			"agents.list takes no query parameter sort.",
		)
		expect(sent).toEqual([])
	})

	it("refuses a path parameter the operation does not take, so a mutation never widens its scope", async () => {
		const { sent, fetch } = recording(
			200,
			JSON.stringify({ id: "art_1", type: "artifact_deleted" }),
		)
		const versioned = { artifact_id: "art_1", version: 2 }
		await expect(
			createFetchClient({ fetch })(artifactsDelete, { path: versioned }),
		).rejects.toThrow("artifacts.delete takes no path parameter version.")
		expect(sent).toEqual([])
	})

	it("refuses a missing or null required query parameter in both the client and the URL builder", async () => {
		expect(
			SDK_OPERATION_BINDINGS.filter((binding) => binding.requiredQueryParams.length > 0).map(
				(binding) => [binding.operationId, binding.requiredQueryParams],
			),
		).toEqual([
			["artifacts.deleteIfVersion", ["expected_version"]],
			["artifacts.versions.file", ["file"]],
			["codingTasks.taskArtifacts", ["kind"]],
			["evalRuns.compare", ["with"]],
			["sessions.workspace.deleteFile", ["path"]],
			["sessions.workspace.readFile", ["path"]],
			["sessions.workspace.search", ["query"]],
		])
		const loose = operationUrl as (route: string, input: LooseInput) => string
		const path = { artifact_id: "art_1", version: "1" }
		expect(() => loose(artifactsVersionsFile, { path })).toThrow(
			"Missing file for artifacts.versions.file.",
		)
		const { sent, fetch } = recording(200, "{}")
		await expect(
			untyped(createFetchClient({ fetch }))(artifactsVersionsFile, {
				path,
				query: { file: null },
			}),
		).rejects.toThrow("Missing file for artifacts.versions.file.")
		expect(sent).toEqual([])
		expect(loose(artifactsVersionsFile, { path, query: { file: "index.html" } })).toBe(
			"/v1/artifacts/art_1/versions/1/file?file=index.html",
		)
	})

	it("offers the event stream only as a URL, since its reply is not JSON", () => {
		expectTypeOf<
			"sessions.events.stream" extends JsonOperationId ? true : false
		>().toEqualTypeOf<false>()
		expectTypeOf<
			"sessions.events.stream" extends OperationId ? true : false
		>().toEqualTypeOf<true>()
		expect(
			SDK_OPERATION_BINDINGS.filter((binding) => binding.kind === "sse").map(
				(binding) => binding.operationId,
			),
		).toEqual(["sessions.events.stream"])
	})

	it("sends the operation's method, a JSON body and the idempotency key, and returns the parsed reply", async () => {
		const { sent, fetch } = recording(201, JSON.stringify({ id: "agent_1", type: "agent" }))
		const created = await createFetchClient({ fetch })(agentsCreate, {
			body: { name: "Helper", model: "claude-opus-5-5" },
			idempotencyKey: "create-helper",
		})
		expect(created).toEqual({ id: "agent_1", type: "agent" })
		expect(sent.map((call) => [call.method, call.url, call.body])).toEqual([
			["POST", "/v1/agents", JSON.stringify({ name: "Helper", model: "claude-opus-5-5" })],
		])
		expect(sent[0]?.headers.get("idempotency-key")).toBe("create-helper")
		expect(sent[0]?.headers.get("content-type")).toBe("application/json")
	})

	it("sends no body or content type on a request without one", async () => {
		const { sent, fetch } = recording(
			200,
			JSON.stringify({ id: "art_1", type: "artifact_deleted" }),
		)
		await createFetchClient({ fetch })(artifactsDelete, { path: { artifact_id: "art_1" } })
		expect([
			sent[0]?.method,
			sent[0]?.url,
			sent[0]?.body,
			sent[0]?.headers.has("content-type"),
		]).toEqual(["DELETE", "/v1/artifacts/art_1", null, false])
	})

	it("refuses the event stream at run time too, without sending a request", async () => {
		const { sent, fetch } = recording(200, "event: message\ndata: {}\n\n")
		await expect(
			untyped(createFetchClient({ fetch }))(sessionsEventsStream, {
				path: { session_id: "sess_1" },
			}),
		).rejects.toThrow("open its operationUrl with an EventSource")
		expect(sent).toEqual([])
	})

	it("refuses an empty reply from an operation that promises JSON", async () => {
		const { fetch } = recording(200, "")
		await expect(
			createFetchClient({ fetch })(artifactsDelete, { path: { artifact_id: "art_1" } }),
		).rejects.toThrow("artifacts.delete answered 200 with an empty body.")
	})

	it("keeps a partial batch's outcome on the error, so a caller knows what was committed", async () => {
		const accepted = [{ id: "evt_1", type: "user.message" }]
		const { fetch } = recording(
			500,
			JSON.stringify({
				type: "error",
				error: { type: "api_error", message: "The second event was not confirmed." },
				request_id: "req_1",
				accepted,
				unconfirmed_index: 1,
			}),
		)
		const failure = await untyped(createFetchClient({ fetch }))(sessionsEventsSend, {
			path: { session_id: "sess_1" },
			body: { name: "x" },
		}).catch((error: unknown) => error)
		expect(failure).toMatchObject({
			status: 500,
			type: "api_error",
			requestId: "req_1",
			accepted,
			failedIndex: undefined,
			unconfirmedIndex: 1,
		})
		const refused = recording(
			400,
			JSON.stringify({
				type: "error",
				error: { type: "invalid_request_error", message: "Event 2 is invalid." },
				request_id: "req_2",
				accepted,
				failed_index: 1,
			}),
		)
		await expect(
			untyped(createFetchClient({ fetch: refused.fetch }))(sessionsEventsSend, {
				path: { session_id: "sess_1" },
				body: { name: "x" },
			}),
		).rejects.toMatchObject({ accepted, failedIndex: 1, unconfirmedIndex: undefined })
	})

	it.each([401, 503])(
		"returns a known HTTP error %s before a stalled diagnostic body and cancel finish",
		async (status) => {
			vi.useFakeTimers()
			const started = Promise.withResolvers<void>()
			const cleanup = Promise.withResolvers<void>()
			let pulls = 0
			let cancelled = false
			let calls = 0
			const body = new ReadableStream<Uint8Array>(
				{
					pull(controller) {
						if (pulls++ === 0) {
							controller.enqueue(new TextEncoder().encode('{"error":'))
						} else {
							started.resolve()
							return cleanup.promise
						}
					},
					cancel() {
						cancelled = true
						return cleanup.promise
					},
				},
				{ highWaterMark: 0 },
			)
			const request = createFetchClient({
				fetch: async () => {
					calls += 1
					return new Response(body, {
						status,
						headers:
							status === 401
								? { "request-id": "req_deadline" }
								: { "x-request-id": "req_deadline" },
					})
				},
			})
			let observed: unknown
			try {
				const attempt =
					status === 401
						? request(agentsList)
						: request(agentsCreate, {
								idempotencyKey: "one-write",
								body: { name: "New Agent", model: "fixture-model" },
							})
				void attempt.catch((error: unknown) => {
					observed = error
				})
				await started.promise
				await vi.advanceTimersByTimeAsync(1999)
				expect(observed).toBeUndefined()
				await vi.advanceTimersByTimeAsync(1)
				expect(observed).toBeInstanceOf(CheckfuFetchError)
				expect(observed).toMatchObject({
					status,
					requestId: "req_deadline",
					accepted: undefined,
					message: `Request failed with status ${status}.`,
				})
				expect(calls).toBe(1)
				expect(cancelled).toBe(true)
				expect(body.locked).toBe(false)
			} finally {
				cleanup.resolve()
				vi.useRealTimers()
			}
		},
	)

	it("lets the browser service other timers during an endless series of empty diagnostic chunks", async () => {
		let pulls = 0
		const body = new ReadableStream({
			pull(controller) {
				pulls += 1
				controller.enqueue(new Uint8Array())
			},
		})
		const request = createFetchClient({
			fetch: async () =>
				new Response(body, { status: 503, headers: { "request-id": "req_empty" } }),
		})
		const settled = expect(request(agentsList)).rejects.toMatchObject({
			status: 503,
			requestId: "req_empty",
		})
		const earlyPulls = await new Promise<number>((resolve) => {
			setTimeout(() => resolve(pulls), 0)
		})
		expect(earlyPulls).toBeGreaterThan(0)
		expect(earlyPulls).toBeLessThanOrEqual(128)
		await settled
		expect(body.locked).toBe(false)
	})

	it.each([
		[400, true],
		[500, true],
		[400, false],
		[500, false],
	] as const)(
		"retains a partial batch and its request ID for status %s in every client (full size %s)",
		async (status, full) => {
			const accepted = Array.from(
				{ length: full ? MAX_SESSION_EVENTS_PER_BATCH - 1 : 1 },
				(_, index) => ({
					id: `evt_${index}`,
					type: "user.message" as const,
					turn: index + 1,
					queued: index > 0,
					processed_at: index === 0 ? "2026-01-02T03:04:05.000Z" : null,
					content: [
						{ type: "text" as const, text: full ? "\u0000".repeat(MAX_MESSAGE_TEXT_LENGTH) : "hi" },
					],
				}),
			)
			const partial =
				status === 400 ? { failed_index: accepted.length } : { unconfirmed_index: accepted.length }
			const envelope = {
				type: "error",
				error: {
					type: status === 400 ? "invalid_request_error" : "internal_error",
					code: "idempotency_key_reused",
					message: "Event was refused.",
				},
				request_id: "req_body",
				accepted,
				...partial,
			}
			const text = JSON.stringify(envelope)
			expect(() =>
				Schema.decodeSync(Schema.fromJsonString(Schema.toCodecJson(ERRORS[status])))(text),
			).not.toThrow()
			expect(() =>
				Schema.decodeSync(
					Schema.fromJsonString(Schema.toCodecJson(Schema.Array(UserMessageEventReceipt))),
				)(JSON.stringify(accepted)),
			).not.toThrow()
			const bytes = new TextEncoder().encode(text).byteLength
			if (full) {
				expect(bytes).toBeGreaterThan(16 * 1024)
				// The eight-entry request cap allows seven accepted messages plus one failing message.
				// Each JSON-escaped control code takes six bytes before adding generated metadata.
				expect(bytes - accepted.length * MAX_MESSAGE_TEXT_LENGTH * 6).toBeLessThan(64 * 1024)
				expect(bytes).toBeLessThanOrEqual(MAX_EVENTS_BODY_BYTES + 64 * 1024)
			}
			const fixture = recording(status, text, { "request-id": "req_header" })
			const body = {
				events: [
					...accepted.map(({ type, content }) => ({ type, content })),
					{
						type: "user.message" as const,
						content: [{ type: "text" as const, text: "Final input" }],
					},
				],
			}
			const expected = {
				status,
				code: "idempotency_key_reused",
				requestId: "req_body",
				accepted,
				failedIndex: status === 400 ? accepted.length : undefined,
				unconfirmedIndex: status === 500 ? accepted.length : undefined,
			}
			await expect(
				createFetchClient({ fetch: fixture.fetch })(sessionsEventsSend, {
					path: { session_id: "sess_1" },
					body,
				}),
			).rejects.toMatchObject(expected)
			expect(fixture.sent).toHaveLength(1)
			const client = new Checkfu({ apiKey: "ck_test_key", fetch: fixture.fetch, maxRetries: 0 })
			try {
				const error = await client.sessions.events
					.send("sess_1", body)
					.catch((error_: unknown) => error_)
				expect(error).toMatchObject({
					status,
					requestId: expected.requestId,
					accepted,
					...(status === 400
						? { failedIndex: accepted.length }
						: { unconfirmedIndex: accepted.length }),
				})
				expect(error).not.toHaveProperty(status === 400 ? "unconfirmedIndex" : "failedIndex")
				expect(fixture.sent).toHaveLength(2)
				const effectError = await Effect.runPromise(
					Effect.gen(function* () {
						const { sessions } = yield* CheckfuClient
						return yield* Effect.flip(sessions.events.send("sess_1", body))
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: "ck_test_key",
								baseURL: "https://api.example.test",
								fetch: fixture.fetch,
								maxRetries: 0,
							}),
						),
					),
				)
				expect(effectError).toMatchObject({
					status,
					requestId: expected.requestId,
					...(status === 400
						? { failedIndex: accepted.length }
						: { unconfirmedIndex: accepted.length }),
				})
				expect(effectError).toHaveProperty("accepted.length", accepted.length)
			} finally {
				await client.close()
			}
		},
	)

	it.each(["batch", "ordinary"])("bounds %s errors even on an endless response", async (kind) => {
		let pulls = 0
		let requests = 0
		let cancelled = 0
		const limit = kind === "batch" ? MAX_EVENTS_BODY_BYTES + 64 * 1024 : 16 * 1024
		const stream = new ReadableStream<Uint8Array>(
			{
				pull(controller) {
					pulls++
					controller.enqueue(new Uint8Array(limit + 1))
				},
				cancel() {
					cancelled++
				},
			},
			{ highWaterMark: 0 },
		)
		const client = new Checkfu({
			apiKey: "ck_test_key",
			maxRetries: 0,
			fetch: async () => {
				requests++
				return new Response(stream, { status: 400, headers: { "request-id": "req_header" } })
			},
		})
		try {
			const request =
				kind === "batch"
					? client.sessions.events.send("sess_1", {
							events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }],
						})
					: client.agents.retrieve("agent_1")
			await expect(request).rejects.toMatchObject({ status: 400, requestId: "req_header" })
			expect(requests).toBe(1)
			expect(pulls).toBe(1)
			expect(cancelled).toBe(1)
			expect(stream.locked).toBe(false)
		} finally {
			await client.close()
		}
	})

	it("measures diagnostic bytes across split Unicode and leaves successful JSON reads alone", async () => {
		const encoder = new TextEncoder()
		const small = encoder.encode(
			JSON.stringify({ error: { type: "api_error", message: "Résumé" } }),
		)
		const boundary = 16 * 1024
		for (const size of [boundary, boundary + 1]) {
			const bytes = new Uint8Array(size).fill(32)
			bytes.set(small)
			const split = small.indexOf(195) + 1
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.slice(0, split))
					controller.enqueue(bytes.slice(split))
					controller.close()
				},
			})
			const request = createFetchClient({
				fetch: async () =>
					new Response(stream, { status: 503, headers: { "content-length": "1" } }),
			})
			await expect(request(agentsList)).rejects.toMatchObject({
				status: 503,
				message: size === boundary ? "Résumé" : "Request failed with status 503.",
			})
			expect(stream.locked).toBe(false)
		}
		const success = { data: [], note: "a".repeat(32 * 1024) }
		const large = createFetchClient({ fetch: async () => Response.json(success) })
		expect(await large(agentsList)).toEqual(success)
		const empty = createFetchClient({ fetch: async () => new Response(null, { status: 502 }) })
		await expect(empty(agentsList)).rejects.toMatchObject({
			status: 502,
			message: "Request failed with status 502.",
		})
	})

	it("validates and sends the same query values, read once from each declared field", () => {
		class FileQuery {
			get file(): string {
				return "index.html"
			}
		}
		const path = { artifact_id: "art_1", version: 1 }
		expect(operationUrl(artifactsVersionsFile, { path, query: new FileQuery() })).toBe(
			"/v1/artifacts/art_1/versions/1/file?file=index.html",
		)
		const loose = operationUrl as (route: string, input: NonScalarQueryInput) => string
		expect(() => loose(agentsList, { query: { order: { by: "name" } } })).toThrow(
			"Invalid order: must be a string, number or boolean.",
		)
	})

	it("refuses a null or non-scalar path value instead of sending its string form", async () => {
		const { sent, fetch } = recording(200, "{}")
		const request = untyped(createFetchClient({ fetch })) as unknown as (
			route: string,
			input: LoosePathInput,
		) => Promise<void>
		await expect(request(artifactsDelete, { path: { artifact_id: null } })).rejects.toThrow(
			"Missing artifact_id for artifacts.delete.",
		)
		await expect(
			request(artifactsDelete, { path: { artifact_id: { id: "art_1" } } }),
		).rejects.toThrow("Invalid artifact_id: must be a string or a number.")
		expect(sent).toEqual([])
	})

	it("asks fetch for same-origin delivery, so a base URL or redirect elsewhere fails instead", async () => {
		const { sent, fetch } = recording(201, JSON.stringify({ id: "agent_1", type: "agent" }))
		await createFetchClient({ fetch })(agentsCreate, {
			body: { name: "Helper", model: "claude-opus-5-5" },
			idempotencyKey: "create-helper",
		})
		expect(sent.map((call) => call.mode)).toEqual(["same-origin"])
	})

	it("refuses an option it does not know, so a misspelled idempotency key is never dropped silently", async () => {
		const { sent, fetch } = recording(201, JSON.stringify({ id: "agent_1", type: "agent" }))
		const misspelled = {
			body: { name: "Helper", model: "claude-opus-5-5" },
			idempotency_key: "create-helper",
		}
		await expect(createFetchClient({ fetch })(agentsCreate, misspelled)).rejects.toThrow(
			"agents.create takes no option idempotency_key.",
		)
		const withSignal = { path: { agent_id: "a" }, signal: new AbortController().signal }
		expect(() =>
			(operationUrl as (route: string, input: SignalUrlInput) => string)(
				agentsRetrieve,
				withSignal,
			),
		).toThrow("agents.retrieve takes no option signal.")
		expect(sent).toEqual([])
	})

	it("takes the request id from the response headers when the error body cannot be read", async () => {
		const fetch: typeof globalThis.fetch = async () =>
			new Response("<html>Bad gateway</html>", { status: 502, headers: { "request-id": "req_9" } })
		await expect(
			createFetchClient({ fetch })(agentsRetrieve, { path: { agent_id: "agent_1" } }),
		).rejects.toMatchObject({ status: 502, requestId: "req_9" })
	})

	it("keeps the status when an error reply's body cannot be read", async () => {
		const fetch: typeof globalThis.fetch = async () =>
			new Response(
				new ReadableStream({
					start: (controller) => controller.error(new Error("connection reset")),
				}),
				{ status: 401 },
			)
		await expect(
			createFetchClient({ fetch })(agentsRetrieve, { path: { agent_id: "agent_1" } }),
		).rejects.toMatchObject({
			status: 401,
			type: null,
			message: "Request failed with status 401.",
		})
	})

	it("raises the API's error type and message with the status, and a fallback when the reply is not an API error", async () => {
		const refused = recording(
			404,
			JSON.stringify({
				type: "error",
				error: { type: "not_found_error", message: "Agent agent_9 not found." },
			}),
		)
		const failure = await createFetchClient({ fetch: refused.fetch })(agentsRetrieve, {
			path: { agent_id: "agent_9" },
		}).catch((error: unknown) => error)
		expect(failure).toBeInstanceOf(CheckfuFetchError)
		expect(failure).toMatchObject({
			status: 404,
			type: "not_found_error",
			message: "Agent agent_9 not found.",
		})

		const broken = recording(502, "<html>Bad gateway</html>")
		const gateway = await createFetchClient({ fetch: broken.fetch })(agentsRetrieve, {
			path: { agent_id: "agent_1" },
		}).catch((error: unknown) => error)
		expect(gateway).toMatchObject({
			status: 502,
			type: null,
			message: "Request failed with status 502.",
		})
	})

	it.each([
		["idempotency_key_reused", "idempotency_key_reused"],
		["newer_code", "newer_code"],
		["Not a code", undefined],
	])("exposes well-formed response codes from fetch (%s)", async (code, expected) => {
		const reply = recording(
			409,
			JSON.stringify({ error: { type: "conflict_error", message: "Conflict.", code } }),
		)
		await expect(
			createFetchClient({ fetch: reply.fetch })(agentsRetrieve, {
				path: { agent_id: "agent_1" },
			}),
		).rejects.toMatchObject({
			status: 409,
			type: "conflict_error",
			message: "Conflict.",
			code: expected,
		})
	})

	it("fills every placeholder of every generated operation from its listed path parameters", () => {
		const routeOf = new Map(Object.values(routes).map((route) => [route.split(" ")[0], route]))
		for (const binding of SDK_OPERATION_BINDINGS) {
			const path = Object.fromEntries(binding.pathParams.map((name) => [name, "x"]))
			const query = Object.fromEntries(binding.requiredQueryParams.map((name) => [name, "x"]))
			const url = (operationUrl as (route: string, input: LooseInput) => string)(
				routeOf.get(binding.operationId) ?? "",
				{ path, query },
			)
			expect([binding.operationId, url.includes("{")]).toEqual([binding.operationId, false])
		}
	})
})

it.each([
	["text/html; charset=utf-8", "<!doctype html><title>Secret login</title>", /web page/u],
	["text/plain", "  <html>Secret login</html>", /web page/u],
	["application/json", "{Secret login}", /invalid JSON/u],
] as const)(
	"explains malformed %s responses without exposing their contents",
	async (contentType, body, expected) => {
		const fetch = createFetchClient({
			fetch: async () => new Response(body, { headers: { "content-type": contentType } }),
		})
		const result = fetch(agentsList)
		await expect(result).rejects.toThrow(expected)
		await expect(result).rejects.not.toThrow(/Secret|<html|doctype|token/u)
	},
)

it("accepts valid JSON without a content type and preserves response read failures", async () => {
	const abort = new DOMException("Canceled", "AbortError")
	const fetch = createFetchClient({
		fetch: vi
			.fn()
			.mockResolvedValueOnce(new Response(new TextEncoder().encode('{"data":[]}')))
			.mockResolvedValueOnce(
				new Response(new ReadableStream({ start: (controller) => controller.error(abort) })),
			),
	})
	await expect(fetch(agentsList)).resolves.toEqual({ data: [] })
	await expect(fetch(agentsList)).rejects.toBe(abort)
})
