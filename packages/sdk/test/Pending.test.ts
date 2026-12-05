import { describe, expect, it } from "@effect/vitest"
import { vi } from "vitest"
import * as Effect from "effect/Effect"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import {
	PendingArtifactVersion,
	PendingAutomationUpdate,
	PendingCredential,
	PendingWebhook,
} from "../src/Api.ts"
import type { PendingResourceType, PendingVault, VaultCredential } from "../src/Api.ts"
import type { CheckfuSdkClient, PendingResolvedResource } from "../src/Client.ts"
import type { CheckfuSdkError } from "../src/Errors.ts"
import { Checkfu, CheckfuApi, CheckfuClient } from "../src/index.ts"

const PendingReceipt = Schema.Struct({
	responses: Schema.Struct({
		"202": Schema.Struct({
			content: Schema.Struct({
				"application/json": Schema.Struct({
					schema: Schema.Struct({
						properties: Schema.Struct({
							type: Schema.Struct({ enum: Schema.Tuple([Schema.String]) }),
							pending: Schema.Struct({ enum: Schema.Tuple([Schema.Literal(true)]) }),
						}),
					}),
				}),
			}),
		}),
	}),
})
const contractReceiptTypes = (): ReadonlyArray<string> => {
	const types = new Set<string>()
	for (const path of Object.values(OpenApi.fromApi(CheckfuApi, {}).paths)) {
		for (const operation of Object.values(path)) {
			const receipt = Schema.decodeUnknownOption(PendingReceipt)(operation)
			if (Option.isSome(receipt)) {
				types.add(
					receipt.value.responses["202"].content["application/json"].schema.properties.type.enum[0],
				)
			}
		}
	}
	return Array.from(types)
}

const poll = {
	until: () => true,
	timeout: "2 seconds",
	initialDelay: "1 millis",
	requestOptions: { maxRetries: 0 },
} as const

const memoryReceipt = {
	id: "res_1",
	type: "memory",
	memory_store_id: "store_1",
	pending: true,
} as const
const credentialReceipt = Schema.decodeSync(PendingCredential)({
	id: "res_1",
	type: "vault_credential",
	vault_id: "vault_1",
	pending: true,
})

const versionReceipt = Schema.decodeSync(PendingArtifactVersion)({
	id: "res_1",
	type: "artifact_version",
	version: 2,
	pending: true,
})

const webhookReceipt = Schema.decodeSync(PendingWebhook)({
	id: "whe_1",
	type: "webhook",
	pending: true,
	signing_secret: "whsec_test_secret",
})

interface Helper {
	readonly reads: string
	readonly effect: (
		client: CheckfuSdkClient,
	) => Effect.Effect<PendingResolvedResource, CheckfuSdkError>
	readonly promise: (client: Checkfu) => Promise<{ readonly type: string }>
}

const helpers = {
	agent: {
		reads: "/v1/agents/res_1",
		effect: (client) => client.waitForPending({ id: "res_1", type: "agent", pending: true }, poll),
		promise: (client) => client.waitForPending({ id: "res_1", type: "agent", pending: true }, poll),
	},
	environment: {
		reads: "/v1/environments/res_1",
		effect: (client) =>
			client.waitForPending({ id: "res_1", type: "environment", pending: true }, poll),
		promise: (client) =>
			client.waitForPending({ id: "res_1", type: "environment", pending: true }, poll),
	},
	session: {
		reads: "/v1/sessions/res_1",
		effect: (client) =>
			client.waitForPending({ id: "res_1", type: "session", pending: true }, poll),
		promise: (client) =>
			client.waitForPending({ id: "res_1", type: "session", pending: true }, poll),
	},
	automation: {
		reads: "/v1/automations/res_1",
		effect: (client) =>
			client.waitForPending({ id: "res_1", type: "automation", pending: true }, poll),
		promise: (client) =>
			client.waitForPending({ id: "res_1", type: "automation", pending: true }, poll),
	},
	artifact: {
		reads: "/v1/artifacts/res_1",
		effect: (client) =>
			client.waitForPending({ id: "res_1", type: "artifact", pending: true }, poll),
		promise: (client) =>
			client.waitForPending({ id: "res_1", type: "artifact", pending: true }, poll),
	},
	artifact_version: {
		reads: "/v1/artifacts/res_1/versions/2",
		effect: (client) => client.waitForPending(versionReceipt, poll),
		promise: (client) => client.waitForPending(versionReceipt, poll),
	},
	vault: {
		reads: "/v1/vaults/res_1",
		effect: (client) => client.waitForPending({ id: "res_1", type: "vault", pending: true }, poll),
		promise: (client) => client.waitForPending({ id: "res_1", type: "vault", pending: true }, poll),
	},
	vault_credential: {
		reads: "/v1/vaults/vault_1/credentials/res_1",
		effect: (client) => client.waitForPending(credentialReceipt, poll),
		promise: (client) => client.waitForPending(credentialReceipt, poll),
	},
	webhook: {
		reads: "/v1/webhooks",
		effect: (client) => client.waitForPending(webhookReceipt, poll),
		promise: (client) => client.waitForPending(webhookReceipt, poll),
	},
	memory_store: {
		reads: "/v1/memory_stores/res_1",
		effect: (client) =>
			client.waitForPending({ id: "res_1", type: "memory_store", pending: true }, poll),
		promise: (client) =>
			client.waitForPending({ id: "res_1", type: "memory_store", pending: true }, poll),
	},
	memory: {
		reads: "/v1/memory_stores/store_1/memories/res_1",
		effect: (client) => client.waitForPending(memoryReceipt, poll),
		promise: (client) => client.waitForPending(memoryReceipt, poll),
	},
} satisfies { readonly [K in PendingResourceType]: Helper }

const recordingFetch =
	(seen: Array<string>): typeof globalThis.fetch =>
	async (input, init) => {
		const request = new Request(input, init)
		seen.push(`${request.method} ${new URL(request.url).pathname}`)
		return new Response(
			JSON.stringify({
				type: "error",
				error: { type: "invalid_request_error", message: "stop here" },
				request_id: "req_1",
			}),
			{ status: 400, headers: { "content-type": "application/json" } },
		)
	}

describe("waitForPending", () => {
	const types = contractReceiptTypes()

	it.each(types)("reads the resource behind a %s receipt", async (type) => {
		const helper: Helper | undefined = Object.entries(helpers).find(([kind]) => kind === type)?.[1]
		expect(helper, `no waitForPending support for pending ${type}`).toBeDefined()
		if (helper === undefined) {
			return
		}
		const viaEffect: Array<string> = []
		await Effect.runPromise(
			Effect.flatMap(CheckfuClient, helper.effect).pipe(
				Effect.flip,
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: recordingFetch(viaEffect),
					}),
				),
			),
		)
		expect(viaEffect, type).toEqual([`GET ${helper.reads}`])

		const viaPromise: Array<string> = []
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseUrl: "http://localhost:1337",
			maxRetries: 0,
			fetch: recordingFetch(viaPromise),
		})
		try {
			await expect(helper.promise(client)).rejects.toThrow("stop here")
		} finally {
			await client.close()
		}
		expect(viaPromise, type).toEqual([`GET ${helper.reads}`])
	})

	it("returns the resource type the receipt names", () => {
		const effectTypes = (
			client: CheckfuSdkClient,
			credential: VaultCredential | PendingCredential,
		) => {
			const settled: Effect.Effect<VaultCredential, CheckfuSdkError> =
				client.waitForPending(credential)
			return settled
		}
		const promiseTypes = (client: Checkfu, vault: PendingVault) => {
			const settled: Promise<{ readonly type: "vault" }> = client.waitForPending(vault)
			return settled
		}
		expect([typeof effectTypes, typeof promiseTypes]).toEqual(["function", "function"])
	})

	it("takes what the promise client's credential mutations return", () => {
		const archived = async (client: Checkfu) => {
			const receipt = await client.vaults.credentials.archive("vlt_1", "vcrd_1")
			const settled: Promise<{ readonly type: "vault_credential"; readonly vault_id: string }> =
				client.waitForPending(receipt)
			return settled
		}
		const created = async (client: Checkfu) => {
			const receipt = await client.vaults.credentials.create("vlt_1", {
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://mcp.example/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: Redacted.make("tok_test_value"),
				},
			})
			const settled: Promise<{ readonly type: "vault_credential"; readonly custody: string }> =
				client.waitForPending(receipt)
			return settled
		}
		expect([typeof archived, typeof created]).toEqual(["function", "function"])
	})

	it.each([
		{ label: "no-op guard", target: 3, expected: 1 },
		{ label: "advancing guard", target: 4, expected: 2 },
	])(
		"settles a $label at the target carried by the receipt on both facades",
		async ({ target, expected }) => {
			let polls = 0
			const at = "2026-01-01T00:00:00.000Z"
			const fetch: typeof globalThis.fetch = async (input, init) => {
				const request = new Request(input, init)
				expect(new URL(request.url).pathname).toBe("/v1/automations/auto_1")
				if (request.method === "POST") {
					expect(await request.json()).toEqual({
						name: "Updated report",
						revision: 3,
					})
					return Response.json(
						{ id: "auto_1", type: "automation", pending: true, revision: target },
						{ status: 202 },
					)
				}
				polls += 1
				return Response.json({
					id: "auto_1",
					type: "automation",
					metadata: {},
					name: target === 3 || polls === 1 ? "Morning report" : "Updated report",
					description: null,
					agent: { id: "agent_1", version: 1 },
					environment_id: "env_1",
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Report." }] }],
					schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
					status: "active",
					pause_reason: null,
					revision: target === 3 || polls === 1 ? 3 : 4,
					resources: [],
					vault_ids: [],
					mcp_server_credentials: [],
					machine_credentials: [],
					custom_tools: "refuse",
					run_count: 0,
					last_run_at: null,
					upcoming_runs_at: [],
					created_at: at,
					updated_at: at,
					archived_at: null,
				})
			}

			const body = { name: "Updated report", revision: 3 }
			const settle = {
				initialDelay: "1 millis",
				timeout: "2 seconds",
				until: () => true,
			} as const
			const decode = Schema.decodeUnknownSync(Schema.fromJsonString(PendingAutomationUpdate))
			const client = new Checkfu({ apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch })
			try {
				const receipt = await client.automations.update("auto_1", body)
				expect(receipt).toMatchObject({ id: "auto_1", pending: true, revision: target })
				const repacked = decode(JSON.stringify(receipt))
				await expect(client.waitForPending(repacked, settle)).resolves.toMatchObject({
					revision: target,
				})
				expect(polls).toBe(expected)
				polls = 0
				await Effect.runPromise(
					Effect.gen(function* () {
						const effectClient = yield* CheckfuClient
						const updated = yield* effectClient.automations.update("auto_1", body)
						expect(updated).toMatchObject({ pending: true, revision: target })
						const outcome = yield* effectClient.waitForPending(updated, settle)
						expect(outcome.revision).toBe(target)
					}).pipe(
						Effect.provide(
							CheckfuClient.layerFetch({
								apiKey: Redacted.make("ck_test_key"),
								baseUrl: "http://localhost:1337",
								fetch,
							}),
						),
					),
				)
				expect(polls).toBe(expected)
				await expect(
					client.waitForPending(repacked, {
						...settle,
						timeout: "20 millis",
						until: () => false,
					}),
				).rejects.toMatchObject({ _tag: "APIConnectionTimeoutError" })
			} finally {
				await client.close()
			}
		},
	)

	it("refuses invalid update targets in deserialized receipts before polling", async () => {
		const client = new Checkfu({
			apiKey: "ck_test_key",
			baseUrl: "http://localhost:1337",
			fetch: async () => {
				throw new Error("Invalid receipts must not poll.")
			},
		})
		try {
			for (const target of [-7, 0, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
				for (const receipt of [
					{ type: "agent", id: "agent_1", pending: true, version: target },
					{ type: "automation", id: "auto_1", pending: true, revision: target },
				] as const) {
					await expect(client.waitForPending(receipt)).rejects.toMatchObject({
						_tag: "CheckfuConfigError",
					})
				}
			}
		} finally {
			await client.close()
		}
	})

	it("polls pending webhook registration by ID and refuses to pair signing_secret with a rotated revision", async () => {
		const seenUrls: Array<string> = []
		let attempt = 0
		const webhookRow = (secretRevision: number) => ({
			id: "whe_1",
			type: "webhook",
			status: "active",
			url: "https://hooks.example.com/events",
			description: "Primary",
			event_types: ["*"],
			definition_revision: 1,
			secret_revision: secretRevision,
			previous_secret_expires_at: null,
			consecutive_failures: 0,
			last_failure_at: null,
			created_at: "2026-01-01T00:00:00.000Z",
			updated_at: "2026-01-01T00:00:00.000Z",
		})

		const listingFetch: typeof globalThis.fetch = async (input, init) => {
			const req = new Request(input, init)
			const parsed = new URL(req.url)
			seenUrls.push(`${parsed.pathname}${parsed.search}`)
			attempt += 1
			return new Response(
				JSON.stringify({
					data: attempt === 1 ? [] : [webhookRow(1)],
					next_page: null,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)
		}

		const resolved = await Effect.runPromise(
			Effect.flatMap(CheckfuClient, (client) =>
				client.waitForPending(webhookReceipt, {
					until: () => true,
					timeout: "2 seconds",
					initialDelay: "1 millis",
					requestOptions: { maxRetries: 0 },
				}),
			).pipe(
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: listingFetch,
					}),
				),
			),
		)
		expect(seenUrls).toEqual(["/v1/webhooks?limit=1&id=whe_1", "/v1/webhooks?limit=1&id=whe_1"])
		expect(resolved.id).toBe("whe_1")
		expect(resolved.secret_revision).toBe(1)
		expect(resolved.signing_secret).toBe("whsec_test_secret")

		// If rotated to revision 2 before waitForPending resolves, fail immediately with ConflictError.
		let rotatedCalls = 0
		const rotatedFetch: typeof globalThis.fetch = async () => {
			rotatedCalls += 1
			return new Response(
				JSON.stringify({
					data: [webhookRow(2)],
					next_page: null,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)
		}
		const conflict = await Effect.runPromise(
			Effect.flatMap(CheckfuClient, (client) =>
				client.waitForPending(webhookReceipt, {
					until: () => true,
					timeout: "2 seconds",
					initialDelay: "1 millis",
					requestOptions: { maxRetries: 0 },
				}),
			).pipe(
				Effect.flip,
				Effect.provide(
					CheckfuClient.layerFetch({
						apiKey: "ck_test_key",
						baseUrl: "http://localhost:1337",
						maxRetries: 0,
						fetch: rotatedFetch,
					}),
				),
			),
		)
		expect(conflict._tag).toBe("ConflictError")
		expect(rotatedCalls).toBe(1)
	})
})

const pollStart = Date.parse("2026-01-01T00:00:00.000Z")
const pendingEnvironment = { id: "env_waiting", type: "environment", pending: true } as const
const settledEnvironment = {
	id: pendingEnvironment.id,
	type: pendingEnvironment.type,
	name: "Ready",
	description: null,
	version: 2,
	config: { type: "cloud", networking: { type: "unrestricted" } },
	metadata: {},
	created_at: new Date(pollStart).toISOString(),
	updated_at: new Date(pollStart).toISOString(),
	archived_at: null,
} as const

describe.each(["Promise", "Effect"] as const)("%s wait target", (facade) => {
	it("keeps environment identity and readiness after the first read", async () => {
		const receipt = { ...pendingEnvironment, id: String(pendingEnvironment.id) }
		const reads: Array<string> = []
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const path = new URL(new Request(input, init).url).pathname
			reads.push(path)
			if (reads.length === 1) {
				receipt.id = "env_other"
				return Response.json({ ...settledEnvironment, version: 1 })
			}
			return Response.json({ ...settledEnvironment, id: path.split("/").at(-1) })
		}
		const config = { apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch }
		const options = {
			...poll,
			until: (environment: { readonly version: number }) => environment.version >= 2,
		}
		if (facade === "Promise") {
			const client = new Checkfu(config)
			try {
				const waiting = client.waitForPending(receipt, options)
				receipt.id = "env_changed_before_dispatch"
				expect(await waiting).toMatchObject({ id: pendingEnvironment.id, version: 2 })
			} finally {
				await client.close()
			}
		} else {
			const waiting = Effect.flatMap(CheckfuClient, (client) =>
				client.waitForPending(receipt, options),
			).pipe(Effect.provide(CheckfuClient.layerFetch(config)))
			expect(await Effect.runPromise(waiting)).toMatchObject({
				id: pendingEnvironment.id,
				version: 2,
			})
		}
		expect(reads).toEqual(["/v1/environments/env_waiting", "/v1/environments/env_waiting"])
	})

	it("keeps the parent ID and exact Artifact revision across reads", async () => {
		const cases = [
			{
				receipt: { ...memoryReceipt },
				change: { id: "mem_other", memory_store_id: "store_other" },
				path: "/v1/memory_stores/store_1/memories/res_1",
			},
			{
				receipt: { ...versionReceipt },
				change: { id: "art_other", version: 7 },
				path: "/v1/artifacts/res_1/versions/2",
			},
		]
		for (const { receipt, change, path } of cases) {
			const reads: Array<string> = []
			const fetch: typeof globalThis.fetch = async (input, init) => {
				reads.push(new URL(new Request(input, init).url).pathname)
				Object.assign(receipt, change)
				return pendingReadFailure(reads.length === 1 ? 503 : 400)
			}
			const config = { apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch }
			if (facade === "Promise") {
				const client = new Checkfu(config)
				try {
					await expect(client.waitForPending(receipt, poll)).rejects.toMatchObject({
						_tag: "BadRequestError",
					})
				} finally {
					await client.close()
				}
			} else {
				const error = await Effect.runPromise(
					Effect.flatMap(CheckfuClient, (client) =>
						client.waitForPending<PendingResourceType>(receipt, poll),
					).pipe(Effect.flip, Effect.provide(CheckfuClient.layerFetch(config))),
				)
				expect(error._tag).toBe("BadRequestError")
			}
			expect(reads).toEqual([path, path])
		}
	})
})

it("captures plain, inherited, and non-enumerable receipt fields", async () => {
	const inherited = Object.create(pendingEnvironment) as typeof pendingEnvironment
	const hidden = { ...pendingEnvironment }
	Object.defineProperty(hidden, "id", { enumerable: false })
	const client = new Checkfu({
		apiKey: "ck_test_key",
		baseUrl: "http://localhost:1337",
		fetch: async (input, init) => {
			expect(new URL(new Request(input, init).url).pathname).toBe("/v1/environments/env_waiting")
			return Response.json(settledEnvironment)
		},
	})
	try {
		for (const receipt of [pendingEnvironment, inherited, hidden]) {
			expect(await client.waitForPending(receipt, poll)).toEqual(settledEnvironment)
		}
	} finally {
		await client.close()
	}
})

it("captures a fresh target on each execution of a cold Effect", async () => {
	const receipt = { ...pendingEnvironment, id: String(pendingEnvironment.id) }
	const reads: Array<string> = []
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const path = new URL(new Request(input, init).url).pathname
		reads.push(path)
		return Response.json({ ...settledEnvironment, id: path.split("/").at(-1) })
	}
	await Effect.runPromise(
		Effect.gen(function* () {
			const client = yield* CheckfuClient
			const waiting = client.waitForPending(receipt, poll)
			receipt.id = "env_before_first_run"
			expect((yield* waiting).id).toBe("env_before_first_run")
			receipt.id = "env_before_second_run"
			expect((yield* waiting).id).toBe("env_before_second_run")
		}).pipe(
			Effect.provide(
				CheckfuClient.layerFetch({
					apiKey: "ck_test_key",
					baseUrl: "http://localhost:1337",
					fetch,
				}),
			),
		),
	)
	expect(reads).toEqual([
		"/v1/environments/env_before_first_run",
		"/v1/environments/env_before_second_run",
	])
})

const pendingReadFailure = (status: number, headers?: HeadersInit): Response =>
	Response.json(
		{ type: "error", error: { type: "api_error", message: "Fixture response" } },
		{ status, ...(headers === undefined ? {} : { headers }) },
	)

describe.each(["wait", "request"] as const)(
	"pending wait abort from the %s signal",
	(abortFrom) => {
		const timing = (wait: AbortController, request: AbortController) => ({
			...poll,
			timeout: 40_000,
			signal: wait.signal,
			requestOptions: { maxRetries: 0, signal: request.signal },
		})

		it("rejects before transport when either supplied signal is already aborted", async () => {
			const fetch = vi.fn(() => Promise.resolve(Response.json(settledEnvironment)))
			const client = new Checkfu({ apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch })
			const wait = new AbortController()
			const request = new AbortController()
			const controller = abortFrom === "wait" ? wait : request
			controller.abort()
			try {
				await expect(
					client.waitForPending(pendingEnvironment, timing(wait, request)),
				).rejects.toMatchObject({
					_tag: "APIUserAbortError",
				})
				expect(fetch).not.toHaveBeenCalled()
				expect(await client.waitForPending(settledEnvironment, timing(wait, request))).toBe(
					settledEnvironment,
				)
			} finally {
				await client.close()
			}
		})

		it("interrupts a held GET and its transport", async () => {
			const wait = new AbortController()
			const request = new AbortController()
			const started = Promise.withResolvers<AbortSignal>()
			const fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
				const { signal } = new Request(input, init)
				started.resolve(signal)
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => reject(new DOMException("Aborted", "AbortError")),
						{ once: true },
					)
				})
			})
			const client = new Checkfu({ apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch })
			try {
				const pending = expect(
					client.waitForPending(pendingEnvironment, timing(wait, request)),
				).rejects.toMatchObject({
					_tag: "APIUserAbortError",
				})
				const transport = await started.promise
				const controller = abortFrom === "wait" ? wait : request
				controller.abort()
				await pending
				expect(transport.aborted).toBe(true)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				await client.close()
			}
		})

		it("ends the wait during a retry delay", async () => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
			const fetch = vi.fn(() => Promise.resolve(pendingReadFailure(429, { "retry-after": "30" })))
			const client = new Checkfu({ apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch })
			const wait = new AbortController()
			const request = new AbortController()
			try {
				const pending = expect(
					client.waitForPending(pendingEnvironment, timing(wait, request)),
				).rejects.toMatchObject({
					_tag: "APIUserAbortError",
				})
				await vi.advanceTimersByTimeAsync(100)
				expect(fetch).toHaveBeenCalledTimes(1)
				const controller = abortFrom === "wait" ? wait : request
				controller.abort()
				await vi.advanceTimersByTimeAsync(0)
				await pending
				await vi.advanceTimersByTimeAsync(40_000)
				expect(fetch).toHaveBeenCalledTimes(1)
			} finally {
				vi.useRealTimers()
				await client.close()
			}
		})
	},
)

interface PollDelayCase {
	readonly name: string
	readonly replies: ReadonlyArray<() => Response>
	readonly calls: ReadonlyArray<number>
	readonly timeout: number
	readonly retries?: number
	readonly error?: string
	readonly initialDelay?: number | "default"
	readonly maxDelay?: number
}

const delayCases: ReadonlyArray<PollDelayCase> = [
	{
		name: "a cap below the configured initial delay",
		replies: [() => pendingReadFailure(503), () => pendingReadFailure(503)],
		calls: [0, 10, 20],
		timeout: 180,
		initialDelay: 500,
		maxDelay: 10,
	},
	{
		name: "a cap below the default initial delay",
		replies: [() => pendingReadFailure(503)],
		calls: [0, 10],
		timeout: 180,
		initialDelay: "default",
		maxDelay: 10,
	},
	{
		name: "the first ready read without delay",
		replies: [],
		calls: [0],
		timeout: 5,
		initialDelay: 500,
		maxDelay: 10,
	},
	{
		name: "an overall deadline below the capped first delay",
		replies: [() => pendingReadFailure(503)],
		calls: [0],
		timeout: 5,
		initialDelay: 500,
		maxDelay: 10,
		error: "APIConnectionTimeoutError",
	},
	{
		name: "Retry-After seconds",
		replies: [() => pendingReadFailure(429, { "retry-after": "1" })],
		calls: [0, 1000],
		timeout: 2000,
	},
	{
		name: "Retry-After milliseconds",
		replies: [() => pendingReadFailure(503, { "retry-after-ms": "60" })],
		calls: [0, 60],
		timeout: 100,
		initialDelay: 500,
		maxDelay: 10,
	},
	{
		name: "Retry-After seconds with a blank millisecond header",
		replies: [() => pendingReadFailure(503, { "retry-after-ms": " ", "retry-after": "1" })],
		calls: [0, 1000],
		timeout: 2000,
	},
	{
		name: "an HTTP-date",
		replies: [
			() => pendingReadFailure(503, { "retry-after": new Date(pollStart + 2000).toUTCString() }),
		],
		calls: [0, 2000],
		timeout: 3000,
	},
	{
		name: "the 60 second cap",
		replies: [() => pendingReadFailure(429, { "retry-after": "120" })],
		calls: [0, 60_000],
		timeout: 65_000,
	},
	{
		name: "the overall deadline",
		replies: [() => pendingReadFailure(429, { "retry-after": "30" })],
		calls: [0],
		timeout: 100,
		error: "APIConnectionTimeoutError",
	},
	{
		name: "local cadence for a malformed header",
		replies: [() => pendingReadFailure(429, { "retry-after": "later" })],
		calls: [0, 10],
		timeout: 100,
	},
	{
		name: "local cadence when a response has no usable hint",
		replies: [
			() => pendingReadFailure(503),
			() =>
				Response.json({ ...settledEnvironment, version: 1 }, { headers: { "retry-after": "30" } }),
		],
		calls: [0, 10, 30],
		timeout: 100,
	},
	{
		name: "one delay per failure after unary retries",
		replies: [
			() => pendingReadFailure(503, { "retry-after-ms": "20" }),
			() => pendingReadFailure(503, { "retry-after-ms": "60" }),
		],
		calls: [0, 20, 80],
		timeout: 100,
		retries: 1,
	},
	{
		name: "a terminal read error",
		replies: [() => pendingReadFailure(400, { "retry-after": "30" })],
		calls: [0],
		timeout: 100,
		error: "BadRequestError",
	},
]

describe.each(["Promise", "Effect"] as const)("%s pending resource polling delays", (facade) => {
	const wait = async (
		fetch: typeof globalThis.fetch,
		options: Pick<PollDelayCase, "timeout" | "retries" | "initialDelay" | "maxDelay">,
		signal?: AbortSignal,
	) => {
		const config = { apiKey: "ck_test_key", baseUrl: "http://localhost:1337", fetch }
		const waiting = {
			until: (environment: { readonly version: number }) => environment.version >= 2,
			timeout: options.timeout,
			...(options.initialDelay === "default" ? {} : { initialDelay: options.initialDelay ?? 10 }),
			maxDelay: options.maxDelay ?? 20,
			requestOptions: { maxRetries: options.retries ?? 0 },
		}
		if (facade === "Promise") {
			const client = new Checkfu(config)
			try {
				return await client.waitForPending(pendingEnvironment, {
					...waiting,
					...(signal === undefined ? {} : { signal }),
				})
			} finally {
				await client.close()
			}
		}
		return Effect.runPromise(
			Effect.flatMap(CheckfuClient, (client) =>
				client.waitForPending(pendingEnvironment, waiting),
			).pipe(Effect.provide(CheckfuClient.layerFetch(config))),
			signal === undefined ? undefined : { signal },
		)
	}

	it.each(delayCases)(
		"honors $name",
		async ({ replies, calls, error: expectedError, ...options }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
			vi.setSystemTime(pollStart)
			try {
				const observed: Array<number> = []
				const fetch: typeof globalThis.fetch = async (input, init) => {
					const request = new Request(input, init)
					expect(request.method).toBe("GET")
					expect(new URL(request.url).pathname).toBe("/v1/environments/env_waiting")
					const reply = replies[observed.length]
					observed.push(Date.now() - pollStart)
					return reply === undefined ? Response.json(settledEnvironment) : reply()
				}
				const outcome = wait(fetch, options).then(
					(value) => ({ value }),
					(error: unknown) => ({ failure: error }),
				)
				await vi.advanceTimersByTimeAsync(options.timeout)
				expect(observed).toEqual(calls)
				if (expectedError === undefined) {
					expect(await outcome).toMatchObject({ value: { id: pendingEnvironment.id, version: 2 } })
				} else {
					expect(await outcome).toMatchObject({ failure: { _tag: expectedError } })
				}
			} finally {
				vi.useRealTimers()
			}
		},
	)

	it("cancels a server delay without another request", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
		vi.setSystemTime(pollStart)
		try {
			const controller = new AbortController()
			let calls = 0
			const fetch: typeof globalThis.fetch = async () => {
				calls += 1
				return pendingReadFailure(429, { "retry-after": "30" })
			}
			const outcome = wait(fetch, { timeout: 40_000 }, controller.signal).then(
				() => ({ settled: true }),
				(error: unknown) => ({ settled: false, failure: error }),
			)
			await vi.advanceTimersByTimeAsync(100)
			expect(calls).toBe(1)
			controller.abort()
			await vi.advanceTimersByTimeAsync(0)
			expect(await outcome).toMatchObject(
				facade === "Promise"
					? { settled: false, failure: { _tag: "APIUserAbortError" } }
					: { settled: false },
			)
			await vi.advanceTimersByTimeAsync(40_000)
			expect(calls).toBe(1)
		} finally {
			vi.useRealTimers()
		}
	})
})
