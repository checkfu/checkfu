import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { indexedProviders } from "@checkfu/integrations/index"
import { CATALOG_PROVIDERS } from "@checkfu/pi/catalog-providers"
import { findProvider } from "@checkfu/pi/providers"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const KEY = "sk-provider-SECRET-do-not-leak-91ac"
const ROTATED = "sk-provider-ROTATED-do-not-leak-0c3e"

interface ModelBody {
	readonly id: string
	readonly provider?: string
}

interface CredentialBody {
	readonly id: string
	readonly created_at: string
	readonly updated_at: string
}

const world = (network?: typeof fetch) => {
	const { registry, close } = makeProviderCredentialTestStore(network)
	const logs: Array<unknown> = []
	const transcript: Array<string> = []
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, registry)),
		Layer.provideMerge(
			Logger.layer([
				Logger.make(({ message, cause }) => {
					logs.push(message, String(cause))
				}),
			]),
		),
	)
	let cuts = 0
	const run = async <A, E>(
		body: (
			call: (
				method: string,
				path: string,
				payload?: unknown,
				headers?: Record<string, string>,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>,
		) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.updateService(TenantClient, (tenants) => ({
							...tenants,
							forTenant: (id) => {
								const tenant = tenants.forTenant(id)
								return {
									...tenant,
									appendAuditChainRecord: (record) =>
										Effect.suspend(() => {
											if (cuts === 0) {
												return tenant.appendAuditChainRecord(record)
											}
											cuts -= 1
											return Effect.die(new Error("Cut before the audit record."))
										}),
								}
							},
						})),
					)
					return yield* body((method, path, payload, headers) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, ...headers },
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							transcript.push(text, JSON.stringify([...res.headers]))
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						}),
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await base.closeAll()
		}
	}
	/** Cuts the next request after its change and before its audit record. */
	const cutNext = () => {
		cuts = 1
	}
	return { run, logs, transcript, close, cutNext }
}

describe("Provider credentials", () => {
	it("creates with a server ID, pages, updates, deletes, and never returns or logs the key", async () => {
		const { run, logs, transcript, close } = world()
		try {
			await run((call) =>
				Effect.gen(function* () {
					const path = "/v1/provider_credentials"
					const created = yield* call("POST", path, {
						provider: "openai",
						display_name: "Research",
						key: KEY,
						metadata: { team: "letters" },
					})
					expect(created).toMatchObject({
						status: 201,
						body: {
							type: "provider_credential",
							provider: "openai",
							display_name: "Research",
							source: "curated",
							base_url: null,
							format: null,
							metadata: { team: "letters" },
						},
					})
					const first = created.body as CredentialBody
					expect(first.id).toMatch(/^pcrd_[0-9a-f]{32}$/u)
					expect(first.updated_at).toBe(first.created_at)
					expect(yield* call("GET", `${path}/${first.id}`)).toEqual({ status: 200, body: first })

					const groq = yield* call("POST", path, {
						provider: "groq",
						display_name: "Catalog provider",
						key: KEY,
					})
					expect(groq).toMatchObject({ status: 201, body: { provider: "groq" } })
					expect(
						(yield* call("DELETE", `${path}/${(groq.body as CredentialBody).id}`)).status,
					).toBe(200)
					for (const provider of ["cloudflare-workers-ai", "unknown-provider"]) {
						const refused = yield* call("POST", path, { provider, display_name: "No", key: KEY })
						expect(refused.status).toBe(400)
						const message = JSON.stringify(refused.body)
						expect(message).toContain(`Provider \\"${provider}\\" cannot run with a saved key`)
						expect(message).toContain("anthropic, deepseek, google-gemini, groq, mistral, openai")
					}
					expect(
						(yield* call("POST", path, { provider: "Not An Id", display_name: "No", key: KEY }))
							.status,
					).toBe(400)

					const keyed = { "idempotency-key": "create-router-key" }
					const routerBody = { provider: "openrouter", display_name: "Router", key: KEY }
					const second = yield* call("POST", path, routerBody, keyed)
					expect(second.status).toBe(201)
					expect(yield* call("POST", path, routerBody, keyed)).toEqual(second)
					expect(
						(yield* call("POST", path, { ...routerBody, display_name: "Other" }, keyed)).status,
					).toBe(409)
					const router = second.body as CredentialBody

					const page = yield* call("GET", `${path}?limit=1`)
					expect(page).toMatchObject({ status: 200, body: { data: [{ id: router.id }] } })
					const next = (page.body as { readonly next_page: string }).next_page
					expect(typeof next).toBe("string")
					expect(yield* call("GET", `${path}?limit=1&page=${encodeURIComponent(next)}`)).toEqual({
						status: 200,
						body: { data: [first], next_page: null },
					})

					const updated = yield* call("POST", `${path}/${first.id}`, {
						display_name: "Renamed",
						key: ROTATED,
						metadata: { team: null, stage: "prod" },
					})
					expect(updated).toMatchObject({
						status: 200,
						body: {
							id: first.id,
							provider: "openai",
							display_name: "Renamed",
							metadata: { stage: "prod" },
							created_at: first.created_at,
						},
					})
					expect((updated.body as CredentialBody).updated_at > first.updated_at).toBe(true)
					for (const body of [{ display_name: "Renamed", key: ROTATED }, {}]) {
						expect((yield* call("POST", `${path}/${first.id}`, body)).status).toBe(200)
					}

					expect(yield* call("DELETE", `${path}/${first.id}`)).toEqual({
						status: 200,
						body: { id: first.id, type: "provider_credential_deleted" },
					})
					expect((yield* call("DELETE", `${path}/${first.id}`)).status).toBe(200)
					expect((yield* call("GET", `${path}/${first.id}`)).status).toBe(404)
					expect(
						(yield* call("POST", `${path}/${first.id}`, { display_name: "Gone" })).status,
					).toBe(404)
					expect((yield* call("DELETE", `${path}/pcrd_${"f".repeat(32)}`)).status).toBe(404)
					expect(yield* call("GET", path)).toMatchObject({
						status: 200,
						body: { data: [{ id: router.id }], next_page: null },
					})
					expect(
						(yield* call("POST", path, { provider: "openai", display_name: "No key" })).status,
					).toBe(400)

					const audit = (yield* call("GET", "/v1/audit?limit=100")).body as {
						readonly data: ReadonlyArray<{
							readonly action: string
							readonly actor_id: string | null
							readonly resource_id: string
							readonly detail: unknown
						}>
					}
					const ofFirst = audit.data.filter((record) => record.resource_id === first.id)
					expect(ofFirst.map((record) => record.action).toReversed()).toEqual([
						"provider_credential.created",
						"provider_credential.updated",
						"provider_credential.deleted",
					])
					expect(ofFirst.map((record) => record.actor_id)).toEqual(["root", "root", "root"])
					expect(
						audit.data
							.filter((record) => record.resource_id === router.id)
							.map((record) => record.action),
					).toEqual(["provider_credential.created"])
					expect(ofFirst.at(-2)?.detail).toEqual({ key_replaced: true })
					expect(JSON.stringify(audit)).not.toContain(KEY)
				}),
			)
			const written = [transcript.join("\n"), JSON.stringify(logs)].join("\n")
			expect(written).not.toContain(KEY)
			expect(written).not.toContain(ROTATED)
		} finally {
			close()
		}
	})

	it("records each change once when its request was cut before the record, or sent twice at once", async () => {
		const { run, close, cutNext } = world()
		const path = "/v1/provider_credentials"
		try {
			await run((call) =>
				Effect.gen(function* () {
					const recorded = Effect.map(call("GET", "/v1/audit?limit=100"), ({ body }) =>
						(body as { readonly data: ReadonlyArray<{ readonly action: string }> }).data
							.map(({ action }) => action.replace("provider_credential.", ""))
							.toReversed(),
					)
					const cutThenRepeated = (...request: Parameters<typeof call>) =>
						Effect.gen(function* () {
							const before = yield* recorded
							cutNext()
							expect((yield* call(...request)).status).toBe(500)
							expect(yield* recorded).toEqual(before)
							const done = yield* call(...request)
							expect((yield* call(...request)).status).toBe(done.status)
							return done
						})

					const created = yield* cutThenRepeated(
						"POST",
						path,
						{ provider: "openai", display_name: "A", key: KEY },
						{ "idempotency-key": "create-once" },
					)
					expect(created.status).toBe(201)
					expect(yield* recorded).toEqual(["created"])
					const { id, updated_at } = created.body as CredentialBody

					for (const body of [{ display_name: "A" }, { key: KEY }, {}]) {
						const same = yield* call("POST", `${path}/${id}`, body)
						expect((same.body as CredentialBody).updated_at).toBe(updated_at)
					}
					expect(yield* recorded).toEqual(["created"])

					yield* cutThenRepeated("POST", `${path}/${id}`, { display_name: "B" })
					expect(yield* recorded).toEqual(["created", "updated"])
					for (const display_name of ["A", "B"]) {
						yield* call("POST", `${path}/${id}`, { display_name })
					}
					yield* cutThenRepeated("POST", `${path}/${id}`, { key: ROTATED })
					yield* Effect.forEach(
						[1, 2],
						() => call("POST", `${path}/${id}`, { metadata: { stage: "prod" } }),
						{ concurrency: "unbounded" },
					)
					const updates = Array.from({ length: 5 }, () => "updated")
					expect(yield* recorded).toEqual(["created", ...updates])

					const keyReplacements = Effect.map(
						call("GET", "/v1/audit?action=provider_credential.updated&limit=100"),
						({ body }) =>
							(
								body as {
									readonly data: ReadonlyArray<{
										readonly detail: { readonly key_replaced: boolean }
									}>
								}
							).data.filter(({ detail }) => detail.key_replaced).length,
					)
					expect(yield* keyReplacements).toBe(1)
					cutNext()
					expect((yield* call("POST", `${path}/${id}`, { key: KEY })).status).toBe(500)
					for (const body of [{ display_name: "B" }, { key: KEY }, { key: KEY }]) {
						expect((yield* call("POST", `${path}/${id}`, body)).status).toBe(200)
					}
					expect(yield* keyReplacements).toBe(2)
					updates.push("updated", "updated")
					expect(yield* recorded).toEqual(["created", ...updates])

					expect((yield* cutThenRepeated("DELETE", `${path}/${id}`)).status).toBe(200)
					expect(yield* recorded).toEqual(["created", ...updates, "deleted"])
					expect(yield* call("GET", "/v1/audit/verify")).toMatchObject({
						status: 200,
						body: { valid: true, checked_records: 9 },
					})
				}),
			)
		} finally {
			close()
		}
	})

	it("checks a key against the provider's model list and refuses only a definite 401", async () => {
		const REFUSED = "sk-provider-REFUSED-do-not-leak-7d21"
		const DOWN = "sk-provider-DOWN-do-not-leak-4b9e"
		const checks: Array<{ readonly method: string; readonly url: string; readonly key: string }> =
			[]
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const key = (
				request.headers.get("authorization") ??
				request.headers.get("x-api-key") ??
				""
			).replace("Bearer ", "")
			checks.push({ method: request.method, url: request.url, key })
			if (key === DOWN) {
				throw new TypeError("connection refused")
			}
			return key === REFUSED
				? Response.json(
						{ error: { message: `Incorrect API key provided: ${key}` } },
						{ status: 401 },
					)
				: Response.json({ data: [{ id: "large" }] })
		}
		const { run, logs, transcript, close } = world(network)
		const path = "/v1/provider_credentials"
		try {
			await run((call) =>
				Effect.gen(function* () {
					const saved = yield* call("POST", path, {
						provider: "openai",
						display_name: "Good",
						key: KEY,
					})
					expect(saved.status).toBe(201)
					expect(checks).toEqual([
						{ method: "GET", url: "https://api.openai.com/v1/models", key: KEY },
					])

					const refused = yield* call("POST", path, {
						provider: "anthropic",
						display_name: "Typo",
						key: REFUSED,
					})
					expect(refused).toMatchObject({
						status: 400,
						body: { error: { type: "invalid_request_error" } },
					})
					expect(JSON.stringify(refused.body)).toContain("The provider refused this key (401)")
					expect(checks.at(-1)).toEqual({
						method: "GET",
						url: "https://api.anthropic.com/v1/models",
						key: REFUSED,
					})
					expect((yield* call("GET", path)).body).toMatchObject({
						data: [{ id: (saved.body as CredentialBody).id }],
					})

					const id = (saved.body as CredentialBody).id
					expect((yield* call("POST", `${path}/${id}`, { key: REFUSED })).status).toBe(400)
					expect((yield* call("POST", `${path}/${id}`, { display_name: "Renamed" })).status).toBe(
						200,
					)
					expect(checks).toHaveLength(3)

					const described = yield* call("POST", path, {
						provider: "acme",
						display_name: "Down",
						key: DOWN,
						definition: {
							name: "Acme",
							base_url: "https://llm.acme.example",
							format: "anthropic-messages",
							auth: { type: "header", name: "x-api-key" },
						},
					})
					expect(described.status).toBe(201)
					expect(checks.at(-1)).toEqual({
						method: "GET",
						url: "https://llm.acme.example/v1/models?limit=1000",
						key: DOWN,
					})
					const describedPath = `${path}/${(described.body as CredentialBody).id}`
					expect((yield* call("POST", describedPath, { key: REFUSED })).status).toBe(400)
					const listed = () => call("GET", "/v1/models?search=acme")
					expect((yield* listed()).body).toMatchObject({ data: [] })
					expect((yield* call("POST", describedPath, { key: KEY })).status).toBe(200)
					expect((yield* listed()).body).toEqual({
						data: [
							{
								type: "model",
								id: "acme/large",
								provider: "acme",
								display_name: null,
								usable: true,
								unusable_reason: null,
								context_window: null,
								max_output_tokens: null,
								pricing: { type: "unknown", reason: "custom_provider" },
							},
						],
						next_page: null,
					})
				}),
			)
			const written = [transcript.join("\n"), JSON.stringify(logs)].join("\n")
			for (const key of [KEY, REFUSED, DOWN]) {
				expect(written).not.toContain(key)
			}
		} finally {
			close()
		}
	})

	it.each(["deepseek", "groq", "google-gemini"])(
		"lists the models a saved %s key runs",
		async (provider) => {
			const { run, close } = world()
			const path = "/v1/provider_credentials"
			try {
				await run((call) =>
					Effect.gen(function* () {
						const listed = (headers?: Record<string, string>) =>
							Effect.map(
								call("GET", `/v1/models?search=${provider}/&limit=100`, undefined, headers),
								({ body }) =>
									(body as { readonly data: ReadonlyArray<ModelBody> }).data.filter(
										(model) => model.provider === provider,
									),
							)
						expect(yield* listed()).toEqual([])
						const saved = yield* call("POST", path, { provider, display_name: "Team", key: KEY })
						const again = yield* call("POST", path, { provider, display_name: "Spare", key: KEY })
						expect([saved.status, again.status]).toEqual([201, 201])

						const models = yield* listed()
						const ids = models.map(({ id }) => id)
						expect(ids.length).toBeGreaterThan(0)
						expect(new Set(ids).size).toBe(ids.length)
						expect(ids.filter((id) => id.includes("deep-research"))).toEqual([])
						expect(models[0]).toMatchObject({ pricing: { type: "catalog" } })
						for (const model of models) {
							expect(model).toMatchObject({
								id: expect.stringMatching(new RegExp(`^${provider}/.`, "u")),
								usable: true,
								context_window: expect.any(Number),
							})
							expect(yield* call("GET", `/v1/models/${encodeURIComponent(model.id)}`)).toEqual({
								status: 200,
								body: model,
							})
						}
						const agent = yield* call("POST", "/v1/agents", {
							name: "Listed",
							model: { id: ids[0], provider_credential_id: (saved.body as CredentialBody).id },
						})
						expect(agent).toMatchObject({ status: 201, body: { model: { id: ids[0] } } })

						const workspace = yield* call("POST", "/v1/workspaces", { name: "Other" })
						const other = { [WORKSPACE_HEADER]: (workspace.body as { readonly id: string }).id }
						expect(workspace.status).toBe(201)
						expect(yield* listed(other)).toEqual([])

						for (const { body } of [saved, again]) {
							yield* call("DELETE", `${path}/${(body as CredentialBody).id}`)
						}
						expect(yield* listed()).toEqual([])
					}),
				)
			} finally {
				close()
			}
		},
	)

	it("saves an indexed or described provider with its address and runs an agent on it", async () => {
		const { run, close, transcript } = world()
		const path = "/v1/provider_credentials"
		const indexed = indexedProviders.find(
			({ id, status }) => status === "active" && findProvider(id) === undefined,
		)
		const stale = indexedProviders.find(({ status }) => status !== "active")
		if (indexed === undefined) {
			throw new Error("The provider index has no active provider outside the catalog.")
		}
		const definition = {
			name: "Acme",
			base_url: "https://llm.acme.example/v1",
			format: "openai-completions",
			auth: { type: "header", name: "x-acme-key" },
		}
		try {
			await run((call) =>
				Effect.gen(function* () {
					const saved = yield* call("POST", path, {
						provider: indexed.id,
						display_name: "Indexed",
						key: KEY,
					})
					expect(saved).toMatchObject({
						status: 201,
						body: {
							provider: indexed.id,
							source: "indexed",
							base_url: indexed.base_url,
							format: indexed.format,
						},
					})

					const custom = yield* call("POST", path, {
						provider: "acme",
						display_name: "Described",
						key: KEY,
						definition,
					})
					expect(custom).toMatchObject({
						status: 201,
						body: {
							provider: "acme",
							source: "custom",
							base_url: definition.base_url,
							format: definition.format,
						},
					})
					expect(JSON.stringify(custom.body)).not.toContain(definition.auth.name)
					const customId = (custom.body as CredentialBody).id
					expect(yield* call("GET", `${path}/${customId}`)).toEqual({
						status: 200,
						body: custom.body,
					})

					const refusals = [
						...[...CATALOG_PROVIDERS.keys(), "cloudflare-workers-ai", indexed.id].map(
							(provider) => [{ provider, definition }, "is already defined"] as const,
						),
						...(stale === undefined
							? []
							: [[{ provider: stale.id }, "cannot run with a saved key"] as const]),
						...[
							"http://llm.acme.example/v1",
							"https://127.0.0.1/v1",
							"https://10.1.2.3/v1",
							"https://localhost/v1",
							"https://[::1]/v1",
							"https://user:pass@llm.acme.example/v1",
							"https://llm.acme.example/v1?key=1",
						].map(
							(base_url) =>
								[
									{ provider: "acme-two", definition: { ...definition, base_url } },
									"provider",
								] as const,
						),
						[{ provider: "workspace-default", definition }, "already defined"] as const,
						[
							{ provider: "acme-two", definition: { ...definition, format: "gemini" } },
							"",
						] as const,
						[
							{
								provider: "acme-two",
								definition: { ...definition, auth: { type: "header", name: "bad header" } },
							},
							"not valid",
						] as const,
					]
					for (const [body, reason] of refusals) {
						const refused = yield* call("POST", path, { display_name: "No", key: KEY, ...body })
						expect([body, refused.status]).toEqual([body, 400])
						expect(JSON.stringify(refused.body)).toContain(reason)
					}

					const agent = yield* call("POST", "/v1/agents", {
						name: "Acme agent",
						model: { id: "acme/any-model-the-vendor-names", provider_credential_id: customId },
					})
					expect(agent).toMatchObject({
						status: 201,
						body: {
							model: { id: "acme/any-model-the-vendor-names", provider_credential_id: customId },
						},
					})
					// A coordinator on another provider delegates to the agent on the saved provider.
					const subagents = {
						max_concurrent: 1,
						agents: [{ agent_id: (agent.body as { readonly id: string }).id }],
					}
					const coordinator = yield* call("POST", "/v1/agents", {
						name: "Coordinator",
						model: { id: "gpt-4o-mini" },
						subagents,
					})
					expect(coordinator).toMatchObject({ status: 201, body: { subagents } })
					// A listed subagent runs as a session of its own, so its parent may use another key of the provider.
					const second = yield* call("POST", path, {
						provider: "acme",
						display_name: "Second",
						key: ROTATED,
						definition,
					})
					expect(second.status).toBe(201)
					const otherKey = yield* call("POST", "/v1/agents", {
						name: "Coordinator on another key",
						model: {
							id: "acme/any-model-the-vendor-names",
							provider_credential_id: (second.body as CredentialBody).id,
						},
						subagents,
					})
					expect(otherKey.status).toBe(201)
					expect(
						(yield* call("POST", "/v1/agents", {
							name: "No such provider",
							model: { id: "acme-two/model" },
						})).status,
					).toBe(400)
					expect(
						(yield* call("POST", "/v1/agents", {
							name: "Other provider's key",
							model: {
								id: `${indexed.id}/model`,
								provider_credential_id: customId,
							},
						})).status,
					).toBe(400)
				}),
			)
			expect(transcript.join("\n")).not.toContain(KEY)
		} finally {
			close()
		}
	})
	it("shows a session's agent model as the agent shows it, with a credential only when there is one", async () => {
		const { run, close } = world()
		try {
			await run((call) =>
				Effect.gen(function* () {
					const credential = yield* call("POST", "/v1/provider_credentials", {
						provider: "openai",
						display_name: "Research",
						key: KEY,
					})
					const credentialId = (credential.body as CredentialBody).id
					const environment = yield* call("POST", "/v1/environments", { name: "Env" })
					const environmentId = (environment.body as { readonly id: string }).id
					const sessionModel = (model: Readonly<Record<string, string>>) =>
						Effect.gen(function* () {
							const agent = yield* call("POST", "/v1/agents", { name: "Agent", model })
							const session = yield* call("POST", "/v1/sessions", {
								agent: (agent.body as { readonly id: string }).id,
								environment_id: environmentId,
							})
							expect(session.status).toBe(201)
							const id = (session.body as { readonly id: string }).id
							const retrieved = yield* call("GET", `/v1/sessions/${id}`)
							const listed = yield* call("GET", "/v1/sessions")
							const row = (
								listed.body as {
									readonly data: ReadonlyArray<{ readonly id: string; readonly agent: unknown }>
								}
							).data.find((each) => each.id === id)
							return [
								(agent.body as { readonly model: unknown }).model,
								(session.body as { readonly agent: { readonly model: unknown } }).agent.model,
								(retrieved.body as { readonly agent: { readonly model: unknown } }).agent.model,
								(row?.agent as { readonly model: unknown } | undefined)?.model,
							]
						})
					const plain = { id: "gpt-4o-mini" }
					expect(yield* sessionModel(plain)).toEqual([plain, plain, plain, plain])
					const keyed = { id: "gpt-4o-mini", provider_credential_id: credentialId }
					expect(yield* sessionModel(keyed)).toEqual([keyed, keyed, keyed, keyed])
				}),
			)
		} finally {
			close()
		}
	})
})
