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

interface CredentialBody {
	readonly id: string
	readonly created_at: string
	readonly updated_at: string
}

const world = () => {
	const { registry, close } = makeProviderCredentialTestStore()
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
					const { fetch: apiFetch } = yield* makeApiHandler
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
	return { run, logs, transcript, close }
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
				}),
			)
			const written = [transcript.join("\n"), JSON.stringify(logs)].join("\n")
			expect(written).not.toContain(KEY)
			expect(written).not.toContain(ROTATED)
		} finally {
			close()
		}
	})
})
