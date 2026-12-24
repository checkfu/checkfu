import * as Effect from "effect/Effect"
import * as Mac from "effect/crypto/Mac"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { sessionConnectionRequest } from "../src/Incoming/SessionConnectionRequests.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"
import type { ConnectionLink } from "../src/Workspace/ConnectionRequestTool.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

it("offers a link into the vault a session was created with, and none without one", async () => {
	const links: Array<ConnectionLink> = []
	let sessionId = ""
	let ask: (session: string, turn: number) => Promise<ConnectionLink> = () =>
		Promise.reject(new Error("not ready"))
	const harness = makePiDurableTestLayer(
		async (model) => {
			links.push(await ask(sessionId, harness.requests.at(-1)?.turn ?? 0))
			return makeAssistantReply(model, null, "done", 1, 1)
		},
		{
			vaults: makeVaultsTestLayer().layer,
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				OPENAI_API_KEY: "sk-openai-test",
				CHECKFU_INBOUND_REGISTRATION_ORIGIN: "https://api.example.com",
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const services =
					yield* Effect.context<Effect.Services<ReturnType<typeof sessionConnectionRequest>>>()
				ask = (session, turn) =>
					Effect.runPromiseWith(services)(sessionConnectionRequest(session, turn, "stripe"))
				const api = Effect.fnUntraced(function* (method: string, path: string, body?: unknown) {
					const response = yield* sendRequest(fetch, { method, path, body, headers: AUTH_HEADERS })
					const read = yield* Effect.promise(
						() => response.json() as Promise<{ readonly id?: string; readonly error?: unknown }>,
					)
					return { status: response.status, body: read, id: read.id ?? "" }
				})
				const agent = yield* api("POST", "/v1/agents", { name: "Billing", model: "gpt-4o-mini" })
				const mine = yield* api("POST", "/v1/vaults", { display_name: "Mine" })
				const other = yield* api("POST", "/v1/vaults", { display_name: "Other" })
				const create = (extra: {
					readonly connect?: { readonly vault_id: string; readonly return_url?: string }
				}) => api("POST", "/v1/sessions", { agent: agent.id, vault_ids: [mine.id], ...extra })
				const say = Effect.fnUntraced(function* (session: string) {
					sessionId = session
					const before = links.length
					yield* api("POST", `/v1/sessions/${session}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text: "Connect it" }] }],
					})
					for (let tries = 0; tries < 200 && links.length === before; tries += 1) {
						yield* Effect.sleep("20 millis")
					}
					return { link: links.at(-1), offered: harness.requests.at(-1)?.connectionRequests }
				})

				expect((yield* create({ connect: { vault_id: other.id } })).body).toMatchObject({
					error: { message: "connect.vault_id must be one of vault_ids." },
				})
				expect(
					(yield* create({ connect: { vault_id: mine.id, return_url: "http://localhost/back" } }))
						.status,
				).toBe(400)

				const as = Effect.fnUntraced(function* (scopes: ReadonlyArray<string>) {
					const key = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/api_keys",
						body: { name: "app", scopes },
						headers: AUTH_HEADERS,
					})
					const { secret } = yield* Effect.promise(
						() => key.json() as Promise<{ readonly secret: string }>,
					)
					const send = (extra: { readonly connect?: { readonly vault_id: string } }) =>
						Effect.map(
							sendRequest(fetch, {
								method: "POST",
								path: "/v1/sessions",
								body: { agent: agent.id, vault_ids: [mine.id], ...extra },
								headers: { ...AUTH_HEADERS, authorization: `Bearer ${secret}` },
							}),
							({ status }) => status,
						)
					return [yield* send({}), yield* send({ connect: { vault_id: mine.id } })]
				})
				expect(yield* as(["sessions:write"])).toEqual([201, 403])
				expect(yield* as(["sessions:write", "vaults:write"])).toEqual([201, 201])

				const session = yield* create({
					connect: { vault_id: mine.id, return_url: "https://app.example.com/back" },
				})
				expect(session.status, JSON.stringify(session.body)).toBe(201)
				const { link, offered } = yield* say(session.id)
				expect(offered).toBe(true)
				if (link?.ok !== true) {
					return expect(link).toMatchObject({ ok: true })
				}
				expect(link.url).toMatch(/^https:\/\/api\.example\.com\/connect\/cns_tok_/u)
				expect(
					JSON.parse(
						Buffer.from(link.url.split("cns_tok_")[1]?.split(".")[0] ?? "", "base64url").toString(),
					),
				).toMatchObject({
					vault_id: mine.id,
					services: ["stripe"],
					return_url: "https://app.example.com/back",
				})

				const plain = yield* create({})
				expect(yield* say(plain.id)).toMatchObject({ link: { ok: false } })
				expect(harness.requests.at(-1)?.connectionRequests).toBeUndefined()
			}).pipe(
				Effect.scoped,
				Effect.provide([WebhookSigningMasterKeyTest, Mac.layerWebCrypto]),
				Effect.provide(harness.layer),
			),
		)
	} finally {
		await harness.closeAll()
	}
}, 30_000)
