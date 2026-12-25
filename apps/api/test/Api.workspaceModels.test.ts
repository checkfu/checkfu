import { expect, it } from "@effect/vitest"
import { WORKSPACE_DEFAULT_MODEL, WORKSPACE_FAST_MODEL } from "@checkfu/sdk/Schemas"
import { SessionId } from "@checkfu/domain/Session"
import { parseCustomProvidersManifest, resolveModelSpecifier } from "@checkfu/pi/providers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { decodeSessionExtendedContext } from "../src/Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantWorkspaceRecord } from "../src/Tenant/TenantControlPlaneStore.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const WORKSPACE = "/v1/workspaces/ws_default"
const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const statusOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(body).status
const secretOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ secret: Schema.String }))(body).secret

const makeCall = Effect.map(makeApiHandler, ({ fetch }) => ({
	fetch,
	call: (method: string, path: string, body?: unknown, headers = AUTH_HEADERS) =>
		Effect.gen(function* () {
			const res = yield* sendRequest(fetch, {
				method,
				path,
				headers,
				...(body === undefined ? {} : { body }),
			})
			const answer: unknown = yield* Effect.promise(() => res.json())
			return { status: res.status, body: answer }
		}),
}))

it("names no model of the catalog, and no custom provider or model of one may take the name", () => {
	const provider = (id: string, models: Readonly<Record<string, { max_tokens: number }>>) =>
		parseCustomProvidersManifest(
			JSON.stringify({
				[id]: {
					format: "openai-completions",
					base_url: "https://lab.example/v1",
					api_key_env: "CHECKFU_PROVIDER_SECRET_LAB_API_KEY",
					models,
				},
			}),
		)
	const lab = provider("lab", { "lab-1": { max_tokens: 1000 } })
	expect(resolveModelSpecifier("lab/lab-2", { customProviders: lab })?.provider).toBe("lab")
	for (const name of [WORKSPACE_DEFAULT_MODEL, WORKSPACE_FAST_MODEL]) {
		expect(resolveModelSpecifier(name)).toBeNull()
		expect(resolveModelSpecifier(`lab/${name}`, { customProviders: lab })).toBeNull()
		expect(() => provider(name, {})).toThrow(/workspace's model/u)
		expect(() => provider("lab", { [name]: { max_tokens: 1000 } })).toThrow(/workspace's model/u)
	}
})

it(
	"opens sessions on the workspace's model, and keeps an open session on the one it took",
	{ timeout: 30_000 },
	async () => {
		const asked: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => {
				asked.push(model.id)
				return makeAssistantReply(model, null, "Done.", 1, 1)
			},
			{ env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" } },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, call } = yield* makeCall
					const agentBody = { name: "A", model: WORKSPACE_DEFAULT_MODEL }

					expect(yield* call("GET", WORKSPACE)).toMatchObject({
						body: { default_model: null, default_fast_model: null },
					})
					expect(yield* call("POST", "/v1/agents", agentBody)).toMatchObject({
						status: 400,
						body: { error: { message: expect.stringContaining("no default_model") } },
					})
					expect(
						(yield* call("POST", WORKSPACE, { default_model: { id: "gpt-none" } })).status,
					).toBe(400)
					expect(
						(yield* call("POST", WORKSPACE, { default_model: { id: WORKSPACE_FAST_MODEL } }))
							.status,
					).toBe(400)

					const first = { id: "gpt-6-luna" }
					expect(yield* call("POST", WORKSPACE, { default_model: first })).toMatchObject({
						status: 200,
						body: {
							default_model: { id: "gpt-6-luna", provider_credential_id: null },
							default_fast_model: null,
						},
					})
					expect(
						yield* call("POST", "/v1/agents", {
							...agentBody,
							model: { id: WORKSPACE_DEFAULT_MODEL, fallbacks: [{ id: "gpt-6-sol" }] },
						}),
					).toMatchObject({
						status: 400,
						body: { error: { message: expect.stringContaining("no fallbacks") } },
					})
					const agent = yield* call("POST", "/v1/agents", agentBody)
					expect(agent).toMatchObject({
						status: 201,
						body: { model: { id: WORKSPACE_DEFAULT_MODEL } },
					})
					const environment = idOf(
						(yield* call("POST", "/v1/environments", { name: "Default" })).body,
					)
					const open = call("POST", "/v1/sessions", {
						agent: idOf(agent.body),
						environment_id: environment,
					})
					const before = yield* open
					expect(before).toMatchObject({
						status: 201,
						body: { agent: { model: { id: "gpt-6-luna" } } },
					})
					yield* sendAndSettle(fetch, idOf(before.body), ["Hi"], 1)

					expect(
						(yield* call("POST", WORKSPACE, { default_model: { id: "gpt-6-sol" } })).status,
					).toBe(200)
					yield* sendAndSettle(fetch, idOf(before.body), ["Again"], 2)
					const fork = yield* call("POST", `/v1/sessions/${idOf(before.body)}/fork`, {})
					expect(fork).toMatchObject({ body: { agent: { model: { id: "gpt-6-luna" } } } })
					yield* sendAndSettle(fetch, idOf(fork.body), ["From the fork"], 3)
					const after = yield* open
					yield* sendAndSettle(fetch, idOf(after.body), ["Hi"], 1)
					expect(asked).toEqual(["gpt-6-luna", "gpt-6-luna", "gpt-6-luna", "gpt-6-sol"])

					// v0.0.9 rewrites a session's context without the model it recorded.
					const rewritten = idOf((yield* open).body)
					const stored = (yield* SessionClient).forSession(SessionId.make(rewritten))
					const { workspace_model, ...context } = decodeSessionExtendedContext(
						(yield* stored.getDetails()).system_context_json,
					)
					expect(workspace_model?.id).toBe("gpt-6-sol")
					yield* stored.patchDetails({ system_context_json: JSON.stringify(context) })
					yield* sendAndSettle(fetch, rewritten, ["Hi"], 1)
					expect(asked.at(-1)).toBe("gpt-6-sol")

					for (const path of [
						`/v1/sessions/${idOf(before.body)}/events?limit=100`,
						`/v1/sessions/${idOf(after.body)}`,
						"/v1/runs",
						"/v1/usage",
					]) {
						const { status, body } = yield* call("GET", path)
						expect([path, status]).toEqual([path, 200])
						expect(JSON.stringify(body), path).not.toContain(WORKSPACE_DEFAULT_MODEL)
					}

					expect(yield* call("POST", WORKSPACE, { default_model: null })).toMatchObject({
						status: 409,
						body: {
							error: {
								message: expect.stringContaining(`Agent "A" (${idOf(agent.body)}) runs on`),
							},
						},
					})
					expect(
						(yield* call("POST", `/v1/agents/${idOf(agent.body)}`, { model: "gpt-6-luna" })).status,
					).toBe(200)
					expect((yield* call("POST", WORKSPACE, { default_model: null })).status).toBe(200)
					expect(
						yield* call("POST", "/v1/sessions", {
							agent: { type: "agent", id: idOf(agent.body), version: 1 },
							environment_id: environment,
						}),
					).toMatchObject({
						status: 400,
						body: { error: { message: expect.stringContaining("no default_model") } },
					})
					yield* sendAndSettle(fetch, idOf(after.body), ["Still here"], 2)
					expect(asked.at(-1)).toBe("gpt-6-sol")

					expect(yield* call("GET", "/v1/audit?limit=100")).toMatchObject({
						body: {
							data: expect.arrayContaining([
								expect.objectContaining({ action: "workspace.default_models_changed" }),
							]),
						},
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"fails the run of an Automation whose Agent version runs on a setting the workspace no longer has, once and by name",
	{ timeout: 30_000 },
	async () => {
		const asked: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => {
				asked.push(model.id)
				return makeAssistantReply(model, null, "Done.", 1, 1)
			},
			{ env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" } },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { call } = yield* makeCall
					yield* call("POST", WORKSPACE, { default_model: { id: "gpt-6-luna" } })
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: WORKSPACE_DEFAULT_MODEL })).body,
					)
					const environment = idOf(
						(yield* call("POST", "/v1/environments", { name: "Default" })).body,
					)
					const created = yield* call("POST", "/v1/automations", {
						name: "Report",
						agent: { type: "agent", id: agent, version: 1 },
						environment_id: environment,
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
						],
						schedule: { type: "cron", expression: "0 9 * * 1-5", timezone: "Europe/London" },
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const automation = `/v1/automations/${idOf(created.body)}`
					expect((yield* call("POST", `/v1/agents/${agent}`, { model: "gpt-6-luna" })).status).toBe(
						200,
					)
					expect((yield* call("POST", WORKSPACE, { default_model: null })).status).toBe(200)

					const run = idOf((yield* call("POST", `${automation}/run`)).body)
					const ended = yield* call("GET", `/v1/automation_runs/${run}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: ({ body }) => statusOf(body) === "failed",
						}),
					)
					expect(ended.body).toMatchObject({
						status: "failed",
						session_id: null,
						error: {
							type: "resource_unavailable",
							message: expect.stringContaining("this workspace has no default_model"),
						},
					})
					expect((yield* call("GET", automation)).body).toMatchObject({
						status: "paused",
						pause_reason: "resource_unavailable",
					})
					expect((yield* call("GET", `${automation}/runs`)).body).toMatchObject({
						data: [{ id: run }],
					})
					expect((yield* call("GET", "/v1/sessions")).body).toMatchObject({ data: [] })
					expect(asked).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"takes the workspace's model of the Agent version a session moves to, and drops it for a version that names its own",
	{ timeout: 30_000 },
	async () => {
		const asked: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => {
				asked.push(model.id)
				return makeAssistantReply(model, null, "Done.", 1, 1)
			},
			{ env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" } },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, call } = yield* makeCall
					yield* call("POST", WORKSPACE, {
						default_model: { id: "gpt-6-sol" },
						default_fast_model: { id: "gpt-4o-mini" },
					})
					const agent = idOf(
						(yield* call("POST", "/v1/agents", { name: "A", model: "gpt-6-luna" })).body,
					)
					for (const model of [WORKSPACE_DEFAULT_MODEL, WORKSPACE_FAST_MODEL]) {
						expect((yield* call("POST", `/v1/agents/${agent}`, { model })).status).toBe(200)
					}
					const session = idOf(
						(yield* call("POST", "/v1/sessions", {
							agent: { type: "agent", id: agent, version: 1 },
							environment_id: idOf(
								(yield* call("POST", "/v1/environments", { name: "Default" })).body,
							),
						})).body,
					)
					const path = `/v1/sessions/${session}`
					const moveTo = (version: number, model: string) =>
						Effect.gen(function* () {
							expect(yield* call("POST", path, { agent_version: version })).toMatchObject({
								status: 200,
								body: { agent: { version, model: { id: model } } },
							})
						})
					yield* sendAndSettle(fetch, session, ["Own"], 1)

					yield* moveTo(2, "gpt-6-sol")
					yield* call("POST", WORKSPACE, { default_model: { id: "gpt-6-luna" } })
					yield* sendAndSettle(fetch, session, ["Default"], 2)
					yield* moveTo(3, "gpt-4o-mini")
					yield* sendAndSettle(fetch, session, ["Fast"], 3)
					yield* moveTo(1, "gpt-6-luna")
					yield* sendAndSettle(fetch, session, ["Own again"], 4)
					expect(asked).toEqual(["gpt-6-luna", "gpt-6-sol", "gpt-4o-mini", "gpt-6-luna"])

					const stored = yield* (yield* SessionClient)
						.forSession(SessionId.make(session))
						.getDetails()
					expect(decodeSessionExtendedContext(stored.system_context_json)).not.toHaveProperty(
						"workspace_model",
					)
					const replay = yield* call("POST", `${path}/replay`, { turn: 3 })
					expect(replay).toMatchObject({
						body: { agent: { version: 3, model: { id: "gpt-4o-mini" } } },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it("runs on the workspace model's saved credential, and lets only the root key choose it", async () => {
	const credentials = makeProviderCredentialTestStore()
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "Done.", 1, 1),
		{ env: { CHECKFU_API_KEY: TEST_API_KEY } },
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { call } = yield* makeCall
				const saved = yield* call("POST", "/v1/provider_credentials", {
					provider: "openai",
					display_name: "OpenAI",
					key: "sk-openai-fixture-0001",
				})
				expect(saved.status).toBe(201)
				const credential = idOf(saved.body)
				const choice = { default_fast_model: { id: "openai/gpt-6-luna" } }
				const key = yield* call("POST", "/v1/api_keys", {
					name: "scoped",
					workspace_id: "ws_default",
				})
				expect(
					(yield* call("POST", WORKSPACE, choice, {
						...AUTH_HEADERS,
						authorization: `Bearer ${secretOf(key.body)}`,
					})).status,
				).toBe(403)
				expect(yield* call("POST", WORKSPACE, choice)).toMatchObject({
					status: 200,
					body: {
						default_fast_model: {
							id: "openai/gpt-6-luna",
							provider_credential_id: credential,
						},
					},
				})
				const agent = yield* call("POST", "/v1/agents", {
					name: "Fast",
					model: WORKSPACE_FAST_MODEL,
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Default" })
				expect(
					yield* call("POST", "/v1/sessions", {
						agent: idOf(agent.body),
						environment_id: idOf(environment.body),
					}),
				).toMatchObject({
					status: 201,
					body: {
						agent: {
							model: { id: "openai/gpt-6-luna", provider_credential_id: credential },
						},
					},
				})
			}).pipe(
				Effect.scoped,
				Effect.provide(
					Layer.succeed(ProviderCredentialRegistry, credentials.registry).pipe(
						Layer.provideMerge(layer),
					),
				),
			),
		)
	} finally {
		credentials.close()
		await closeAll()
	}
})

it("reads a workspace whose directory object is still on the release before the settings", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done.", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const tenants = yield* TenantClient
				const { call } = yield* makeCall.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						directory: {
							...tenants.directory,
							getWorkspace: (id: string) =>
								Effect.map(
									tenants.directory.getWorkspace(id),
									(workspace) =>
										workspace &&
										(Struct.omit(workspace, [
											"default_model",
											"default_fast_model",
										]) as TenantWorkspaceRecord),
								),
						},
					}),
				)
				expect(yield* call("GET", WORKSPACE)).toMatchObject({
					status: 200,
					body: { default_model: null, default_fast_model: null },
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
})
