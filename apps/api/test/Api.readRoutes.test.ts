import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { Inbound } from "../src/Incoming/Inbound.ts"
import { InboundChannels, InboundChannelsLive } from "../src/Incoming/InboundChannels.ts"
import { InboundChannelVault } from "../src/Incoming/InboundChannelVault.ts"
import { InboundObjectsLive } from "../src/Incoming/InboundObjects.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import { InboundSubscription } from "../src/Incoming/InboundSubscription.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	openApiDocument,
	sendRequest,
	TEST_API_KEY,
	waitForSession,
} from "./helpers/ApiHarness.ts"
import { objectHost } from "./helpers/ChannelWorld.ts"
import { makeOAuthClientTestStore } from "./helpers/OAuthClientTestStore.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

/**
 * The reads that do not answer 200 below, each with its status and the reason. A new read is missing here, so it
 * fails until the world below holds an object for it or it is placed here.
 */
const PLACED = {
	"GET /v1/automations/{automation_id}/nodes/{node}/calibration": [
		403,
		"The decision changed since its answers were saved, and asking the model needs automations:write.",
	],
	"GET /v1/inbound_bindings/{binding_id}/setup": [
		404,
		"Only a binding that its source must confirm has a setup, and this one needs none.",
	],
	"POST /v1/inbound_bindings/mcp_events": [
		503,
		"It asks an MCP server for its events, so its scope is inbound_bindings:write and this world has no server.",
	],
	"GET /v1/inbound_bindings/mcp_events/subscriptions/{binding_id}": [
		503,
		"This world has no MCP server to hold a subscription at.",
	],
	"GET /v1/inbound_channels/{channel_id}/identities/{identity_id}": [
		404,
		"Nobody has written to the channel. The list of its people is read.",
	],
	"GET /v1/incoming/{binding_id}": [
		404,
		"A sender's handshake, which this binding's type has none of.",
	],
	"GET /connect/callback/{issuer}": [
		400,
		"It ends a sign-in, and a provider sends the browser there.",
	],
	"GET /v1/environments/{environment_id}/work/{item_id}/stdin": [
		401,
		"It takes the key of an environment's own runner, which no person holds.",
	],
} as const satisfies Readonly<Record<string, readonly [status: number, reason: string]>>

interface Operation {
	readonly "x-checkfu-access": { readonly key_scope?: string }
	readonly "x-checkfu-mcp"?: { readonly readOnly?: boolean } | false
}

/** Every GET, and every other route that MCP clients are told only reads. */
const READS = Object.entries(
	openApiDocument<{
		readonly paths: Readonly<
			Record<string, { readonly get?: Operation; readonly post?: Operation }>
		>
	}>().paths,
).flatMap(([path, { get, post }]) => [
	...(get === undefined ? [] : [{ method: "GET", path, scope: get["x-checkfu-access"].key_scope }]),
	...(post?.["x-checkfu-mcp"] && post["x-checkfu-mcp"].readOnly === true
		? [{ method: "POST", path, scope: undefined }]
		: []),
])

const message = (text: string) => [{ type: "user.message", content: [{ type: "text", text }] }]
const decision = (ask: string) => ({
	start: "gate",
	nodes: {
		gate: {
			type: "decide",
			input: "{{trigger.body.item}}",
			question: { type: "yes_no", ask },
			then: { yes: "done", no: null, unsure: null },
		},
		done: { type: "end", result: "Kept" },
	},
})

it("answers every read without a model call, a machine or a request to another server", async () => {
	/** What was started. While the routes are read, whatever starts something is refused as well. */
	const work: Array<string> = []
	let reading = false
	const start = (what: string) => {
		work.push(what)
		if (reading) {
			throw new Error(`Refused while only reading: ${what}`)
		}
	}
	const network =
		(what: string): typeof fetch =>
		async (input, init) => {
			start(`${what} ${new Request(input, init).url}`)
			return Response.json({
				answers: { answer: { type: "noul", noul: 0.9 } },
				usage: { input_tokens: 9 },
			})
		}
	/** A service of which every call but the `known` ones is work, as each reaches another server. */
	const remote = <Service extends object>(what: string, known: Partial<Service> = {}) =>
		new Proxy(known as Service, {
			get: (service, name) =>
				name in service
					? service[name as keyof Service]
					: () => Effect.sync(() => start(`${what} ${String(name)}`)),
		})
	vi.stubGlobal("fetch", network("network"))
	const credentials = makeProviderCredentialTestStore(network("provider"))
	const clients = makeOAuthClientTestStore()
	const harness = makePiDurableTestLayer(
		async (model, context) => {
			const text = extractLastUserText(context)
			start(`model ${text}`)
			if (text === "Fail.") {
				throw new Error("The provider failed.")
			}
			return makeAssistantReply(model, null, "yes", 1, 1)
		},
		{
			systemOneNetwork: network("decision model"),
			automationHttpNetwork: network("workflow request"),
			webhookSender: {
				send: () =>
					Effect.sync(() => {
						start("webhook")
						return { kind: "response", status: 200 }
					}),
			},
			vaults: makeVaultsTestLayer().layer,
			processes: async (call) => {
				const state = { status: "running", exitCode: null } as const
				if (call.type === "list") {
					const process = { id: "p000000000001", command: "sleep 9", startedBy: "agent" } as const
					return { type: "list", processes: [{ ...process, ...state }] }
				}
				if (call.type === "read") {
					return { type: "output", text: "", next: 0, size: 0, ...state }
				}
				start(`process ${call.type}`)
				return { type: "missing" }
			},
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				OPENAI_API_KEY: "sk-openai-test",
				TYPESAFE_API_KEY: "eval-fixture",
				CHECKFU_INBOUND_REGISTRATION_ORIGIN: "https://api.example.com",
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const sessions = yield* SessionClient
				const secrets = Layer.succeed(InboundSecrets, {
					seal: (_, value) => Effect.succeed(value),
					open: (_, value) => Effect.succeed(value),
				})
				const inbound = yield* Layer.build(
					InboundObjectsLive.pipe(
						Layer.provide([
							(yield* objectHost).layer,
							secrets,
							Layer.succeed(InboundSubscription, {
								origin: "https://hooks.example.com",
								operations:
									remote<NonNullable<typeof InboundSubscription.Service>["operations"]>(
										"subscription",
									),
							}),
						]),
					),
				)
				const channels = yield* Layer.build(
					InboundChannelsLive.pipe(
						Layer.provide([
							(yield* objectHost).layer,
							secrets,
							Layer.succeed(
								InboundChannelVault,
								remote<NonNullable<typeof InboundChannelVault.Service>>("chat platform", {
									check: () =>
										Effect.sync(() => {
											start("chat platform check")
											return {
												authorization: "bound",
												installation: { team: "TLOCAL", botUser: "UBOT" },
											}
										}),
									active: () => Effect.succeed("active"),
								}),
							),
						]),
					),
				)
				let stopped = false
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(Inbound, Context.get(inbound, Inbound)),
					Effect.provideService(InboundChannels, Context.get(channels, InboundChannels)),
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (workspace) => {
							const client = tenants.forTenant(workspace)
							return {
								...client,
								createEvalRun: (input, key) =>
									Effect.tap(client.createEvalRun(input, key), () =>
										stopped ? Effect.die(new Error("The Worker was stopped.")) : Effect.void,
									),
							}
						},
					}),
				)
				const send = (
					method: string,
					path: string,
					body?: unknown,
					{ key = TEST_API_KEY, ...headers }: Readonly<Record<string, string>> = {},
				) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: { authorization: `Bearer ${key}`, ...headers },
							...(typeof body === "string" ? { rawBody: body } : { body }),
						})
						if (response.headers.get("content-type")?.includes("event-stream") === true) {
							yield* Effect.promise(async () => response.body?.cancel())
							return { status: response.status, text: "" }
						}
						return {
							status: response.status,
							text: yield* Effect.promise(() => response.text()),
						}
					})
				const call = (
					method: string,
					path: string,
					body?: unknown,
					headers?: Readonly<Record<string, string>>,
				) =>
					Effect.map(send(method, path, body, headers), ({ status, text }) => {
						expect(status, `${method} ${path} ${text}`).toBeLessThan(300)
						return JSON.parse(text) as Readonly<Record<string, string>> & {
							readonly data: ReadonlyArray<{ readonly id: string }>
						}
					})
				const make = (path: string, body?: unknown, headers?: Readonly<Record<string, string>>) =>
					call("POST", path, body, headers)
				const idOf = (path: string, body?: unknown, headers?: Readonly<Record<string, string>>) =>
					Effect.map(make(path, body, headers), ({ id }) => String(id))
				const firstOf = (path: string) =>
					Effect.map(call("GET", path), ({ data }) => String(data[0]?.id))
				const linkOf = (path: string, body: unknown) =>
					Effect.map(make(path, body), ({ url }) => {
						const link = new URL(String(url))
						return link.pathname + link.search
					})

				const agent = yield* idOf("/v1/agents", { name: "Reader", model: "gpt-4o-mini" })
				const environment = yield* idOf("/v1/environments", { name: "Cloud" })
				const talk = (text: string, turns: number) =>
					Effect.gen(function* () {
						const id = yield* idOf("/v1/sessions", { agent, environment_id: environment })
						for (let turn = 1; turn <= turns; turn += 1) {
							yield* make(`/v1/sessions/${id}/events`, { events: message(text) })
							yield* waitForSession(
								fetch,
								id,
								(session) => session.status === "idle" && session.turn === turn,
								`turn ${turn} did not end`,
							)
						}
						yield* sessions.forSession(id).flushTenantOutbox()
						return id
					})
				const session = yield* talk("Hello.", 1)
				// An issue opens at the third failure.
				yield* talk("Fail.", 3)
				yield* make(`/v1/agents/${agent}/profiles`, { name: "stable", version: 1 })
				yield* make(`/v1/agents/${agent}`, { target: "draft", name: "Reader 2" })
				yield* make(`/v1/agents/${agent}/experiment`, { type: "plan", share: 10 })
				yield* call("PUT", "/v1/agents/by-key/reader", { name: "Keyed", model: "gpt-4o-mini" })
				const vault = yield* idOf("/v1/vaults", { display_name: "Keys" })
				const credential = yield* idOf(`/v1/vaults/${vault}/credentials`, {
					auth: {
						type: "static_secret",
						token: "token-fixture",
						scope: { match: "prefix", targets: ["https://service.example.com/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				})
				const store = yield* idOf("/v1/memory_stores", { name: "Notes" })
				const memory = yield* idOf(`/v1/memory_stores/${store}/memories`, {
					path: "/a.md",
					content: "A note.",
				})
				const artifact = yield* idOf("/v1/artifacts", {
					name: "Report",
					files: [
						{
							path: "SKILL.md",
							content: "---\nname: report\ndescription: Report.\n---\nWrite it.",
						},
					],
				})
				const file = yield* idOf("/v1/files?filename=a.txt", "text", {
					"content-type": "text/plain",
					"content-length": "4",
				})
				const hook = yield* idOf("/v1/webhooks", {
					url: "https://hooks.example.com/x",
					event_types: ["eval_run.completed"],
				})
				const meta = harness.sessionClient.storeFor(session).getMeta()
				const saved = harness.repoClient.storeFor(meta.lineageId)
				saved.ensureLineage(meta.tenantId, meta.lineageId)
				yield* Effect.promise(() =>
					saved.applyFileChanges({
						refName: meta.refName,
						author: "test",
						message: "Save",
						writes: [{ path: "workspace/a.txt", bytes: new TextEncoder().encode("a") }],
					}),
				)
				yield* call("PUT", `/v1/history_stores/${session}`, {
					name: "Notes",
					actor: "alice",
					members: [{ type: "session", id: session }],
				})
				const task = yield* idOf(
					"/v1/coding_tasks",
					{
						agent,
						repository: "https://github.com/acme/api",
						task: "Update tests",
						mode: "patch",
						budget_micro_usd: 50_000,
					},
					{ "idempotency-key": "task" },
				)

				const automation = (
					name: string,
					{ start: first, nodes }: { readonly start: string; readonly nodes: Schema.JsonObject },
				) =>
					idOf("/v1/automations", {
						name,
						agent,
						environment_id: environment,
						initial_events: message("Review."),
						start: first,
						nodes,
					})
				const run = (id: string, input: Schema.JsonObject, until: string) =>
					Effect.gen(function* () {
						const made = yield* make(`/v1/automations/${id}/run_with_input`, { input })
						yield* call("GET", `/v1/automation_runs/${made.id}`).pipe(
							Effect.repeat({
								until: ({ status }) => status === until,
								schedule: Schedule.spaced("20 millis"),
								times: 500,
							}),
							Effect.tap(({ status }) => Effect.sync(() => expect(status).toBe(until))),
						)
						return String(made.id)
					})
				const decided = yield* automation("Decide", decision("Keep this?"))
				const decidedRun = yield* run(decided, { item: "keep" }, "succeeded")
				yield* make(`/v1/automation_runs/${decidedRun}/steps/gate/feedback`, {
					expected_exit: "yes",
				})
				// The saved answer is not one to this question.
				yield* make(`/v1/automations/${decided}`, decision("Is it worth keeping?"))
				const waiting = yield* automation("Wait", {
					start: "ready",
					nodes: {
						ready: {
							type: "wait",
							until: { signal: "ready", timeout: 3600 },
							then: { out: "done", timed_out: "done" },
						},
						done: { type: "end" },
					},
				})
				const waitingRun = yield* run(waiting, {}, "waiting")
				const batch = yield* automation("Batch", {
					start: "each",
					nodes: {
						each: {
							type: "batch",
							items: "{{trigger.body.items}}",
							prompt: "Sort {{trigger.item}}.",
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				})
				const batchRun = yield* run(batch, { items: ["a"] }, "succeeded")

				const evalSet = yield* idOf("/v1/eval_sets", {
					name: "Manners",
					cases: [{ id: "a", input: "Never sent." }],
					graders: [{ type: "rubric", rubric: "Is it polite?" }],
				})
				// The Worker stops after it saved the run and before it sent the case.
				stopped = true
				yield* send("POST", "/v1/eval_runs", { eval_set_id: evalSet, agent_id: agent })
				stopped = false
				const evalRun = yield* tenants
					.forTenant(DEFAULT_WORKSPACE_ID)
					.listEvalRuns(DEFAULT_WORKSPACE_ID, evalSet, { limit: 1 })
					.pipe(Effect.map(([row]) => String(row?.id)))

				const reader = yield* make("/v1/api_keys", {
					name: "reader",
					workspace_id: DEFAULT_WORKSPACE_ID,
					scopes: [...new Set(READS.flatMap(({ scope }) => scope ?? []))].filter((scope) =>
						scope.endsWith(":read"),
					),
				})

				const ids = new Map<string, string>(
					Object.entries({
						agent_id: agent,
						api_key_id: String(reader.id),
						artifact_id: artifact,
						automation_id: decided,
						automation_run_id: decidedRun,
						binding_id: yield* idOf(
							"/v1/inbound_bindings",
							{ type: "webhook", automation_id: decided },
							{ "idempotency-key": "binding" },
						),
						budget_id: yield* idOf("/v1/budgets", {
							name: "Cap",
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "lifetime",
							soft_limit: 0,
							hard_limit: 1_000_000_000,
							action: "block",
						}),
						catalog_entry_id: "github",
						channel_id: yield* idOf("/v1/inbound_channels", {
							type: "slack",
							agent_id: agent,
							environment_id: environment,
							application_id: "ALOCAL",
							credential: { vault_id: vault, credential_id: credential },
							signing_secret: "fixture-signing-secret",
						}),
						credential_id: credential,
						delivery_id: yield* idOf(`/v1/webhooks/${hook}/test`),
						environment_id: environment,
						eval_run_id: evalRun,
						eval_set_id: evalSet,
						exporter_id: yield* idOf("/v1/otel_exporters", {
							name: "collector",
							endpoint: "https://collector.example.com/v1/traces",
							protocol: "otlp_http_json",
							sample_rate: 1,
							enabled: true,
							headers: {},
						}),
						file_id: file,
						goal_id: yield* idOf("/v1/goals", {
							agent_id: agent,
							name: "Asked",
							matcher: { type: "event", event_type: "user.message" },
						}),
						history_store_id: session,
						identity_id: `chi_${"0".repeat(48)}`,
						issue_id: yield* firstOf("/v1/issues"),
						issuer: "none",
						item_id: "none",
						key: "reader",
						memory_id: memory,
						memory_store_id: store,
						model_id: "gpt-4o-mini",
						name: "stable",
						node: "gate",
						oauth_client_id: yield* idOf("/v1/oauth_clients", {
							service: "github",
							client_id: "client_fixture",
							client_secret: "client_secret_fixture",
						}),
						position: "1",
						process_id: "p000000000001",
						resource_id: yield* idOf(`/v1/sessions/${session}/resources`, {
							type: "file",
							file_id: file,
						}),
						revision: "1",
						run: "1",
						run_id: yield* firstOf(`/v1/sessions/${session}/runs`),
						session_id: session,
						turn: "1",
						vault_id: vault,
						version: "1",
						version_id: yield* firstOf(`/v1/memory_stores/${store}/memories/${memory}/versions`),
						webhook_id: hook,
						workspace_id: DEFAULT_WORKSPACE_ID,
					}),
				)
				const lasting = { expires_in_seconds: 900 }
				/** The routes that another object, or a query, answers. */
				const targets = new Map<string, string>(
					Object.entries({
						"/connect/{token}": yield* linkOf(`/v1/vaults/${vault}/connect_sessions`, {}),
						"/v1/agents/{agent_id}/instruction_suggestions": `/v1/agents/${agent}/instruction_suggestions?eval_set_id=${evalSet}`,
						"/v1/artifacts/{artifact_id}/download": yield* linkOf(
							`/v1/artifacts/${artifact}/links`,
							{
								version: 1,
								file: "SKILL.md",
								...lasting,
							},
						),
						"/v1/artifacts/{artifact_id}/versions/{version}/content": `/v1/artifacts/${artifact}/versions/1/content?file=SKILL.md`,
						"/v1/artifacts/{artifact_id}/versions/{version}/file": `/v1/artifacts/${artifact}/versions/1/file?file=SKILL.md`,
						"/v1/automation_runs/{automation_run_id}/signal_token": `/v1/automation_runs/${waitingRun}/signal_token`,
						"/v1/automation_runs/{automation_run_id}/steps/{node}/batch_items": `/v1/automation_runs/${batchRun}/steps/each/batch_items`,
						"/v1/automation_runs/{automation_run_id}/steps/{position}/output": `/v1/automation_runs/${batchRun}/steps/1/output`,
						"/v1/coding_tasks/{session_id}": `/v1/coding_tasks/${task}`,
						"/v1/coding_tasks/{session_id}/artifacts": `/v1/coding_tasks/${task}/artifacts?kind=diff`,
						"/v1/eval_runs/{eval_run_id}/compare": `/v1/eval_runs/${evalRun}/compare?with=${evalRun}`,
						"/v1/files/{file_id}/download": yield* linkOf(`/v1/files/${file}/links`, lasting),
						"/v1/files/{file_id}/upload": `/v1/files/${yield* idOf("/v1/files/uploads", { filename: "b.bin", size: 9 })}/upload`,
						"/v1/provider_credentials/{credential_id}": `/v1/provider_credentials/${yield* idOf(
							"/v1/provider_credentials",
							{ provider: "openrouter", display_name: "Model", key: "sk-or-fixture" },
						)}`,
						"/v1/sessions/{session_id}/workspace/files/content": `/v1/sessions/${session}/workspace/files/content?path=/workspace/a.txt`,
						"/v1/sessions/{session_id}/workspace/files/raw": `/v1/sessions/${session}/workspace/files/raw?path=/workspace/a.txt`,
						"/v1/sessions/{session_id}/workspace/search": `/v1/sessions/${session}/workspace/search?query=a`,
					}),
				)
				const bodies = new Map<string, Schema.Json>(
					Object.entries({
						"/v1/automations/test_tools": decision("Keep this?"),
						"/v1/environments/import-dockerfile": { dockerfile: "FROM node:22\nRUN npm ci" },
						"/v1/inbound_bindings/mcp_events": {
							mcp_server_url: "https://tools.example.com/mcp",
							credential: { vault_id: vault, credential_id: credential },
						},
					}),
				)

				yield* waitForSession(
					fetch,
					task,
					({ status }) => status === "idle",
					"the task did not end",
				)
				expect(work).toEqual(
					expect.arrayContaining(["model Hello.", expect.stringMatching(/^decision model /u)]),
				)
				work.length = 0
				const machineCalls = harness.workspaceCalls.length
				reading = true
				const others: Record<string, number> = {}
				for (const { method, path, scope } of READS) {
					const target =
						targets.get(path) ??
						path.replaceAll(/\{(\w+)\}/gu, (_, name: string) => ids.get(name) ?? `no-${name}`)
					const { status } = yield* send(method, target, bodies.get(path), {
						key: scope === undefined ? TEST_API_KEY : String(reader.secret),
					})
					if (status !== 200) {
						others[`${method} ${path}`] = status
					}
					expect(work, `Started by ${method} ${path} or a read before it`).toEqual([])
				}
				// A turn that a read sent starts after the answer.
				yield* Effect.sleep("500 millis")
				expect(work).toEqual([])
				expect(harness.workspaceCalls.slice(machineCalls)).toEqual([])
				expect(others).toEqual(
					Object.fromEntries(Object.entries(PLACED).map(([route, [status]]) => [route, status])),
				)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					harness.layer.pipe(
						Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, credentials.registry)),
						Layer.provideMerge(Layer.succeed(OAuthClientRegistry, clients.registry)),
					),
				),
			),
		)
	} finally {
		vi.unstubAllGlobals()
		await harness.closeAll()
		credentials.close()
		clients.close()
	}
}, 60_000)
