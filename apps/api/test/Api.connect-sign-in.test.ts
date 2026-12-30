import { createHash } from "node:crypto"
import github from "@checkfu/integrations/services/github"
import gitlab from "@checkfu/integrations/services/gitlab"
import gmail from "@checkfu/integrations/services/gmail"
import googleCalendar from "@checkfu/integrations/services/google-calendar"
import googleDrive from "@checkfu/integrations/services/google-drive"
import ringcentral from "@checkfu/integrations/services/ringcentral"
import { fakeService } from "@checkfu/integrations/testing"
import { VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { RpcCallError } from "alchemy/Rpc"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { mintConnectToken } from "../src/Connection/ConnectToken.ts"
import { connectTokenHash, signConnectState } from "../src/Connection/ConnectSignIn.ts"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import { TokenSigning, TokenSigningTest } from "../src/Session/TokenSigning.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
} from "./helpers/ApiHarness.ts"
import { makeOAuthClientTestStore } from "./helpers/OAuthClientTestStore.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

const CLIENT = { clientId: "Iv1.fixture", clientSecret: "client-SECRET-do-not-leak-3b9f" }
const CSP =
	/^default-src 'none'; style-src 'sha256-([A-Za-z0-9+/=]+)'; form-action 'self'((?: https:\/\/[a-z.]+)*); frame-ancestors 'none'; base-uri 'none'$/u

type Send = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<Response>

const world = async <A, E>(
	body: (
		send: Send,
		vendor: ReturnType<typeof fakeService>,
		sent: ReadonlyArray<Request>,
		grantOf: ReturnType<typeof makeVaultsTestLayer>["grantOf"],
		serve: (
			next: Parameters<typeof fakeService>[0],
			answer?: typeof fetch,
		) => ReturnType<typeof fakeService>,
	) => Effect.Effect<A, E>,
	definition: Parameters<typeof fakeService>[0] = github,
	credential = "app",
	origin = "http://localhost",
	calls: Partial<ReturnType<typeof makeOAuthClientTestStore>["registry"]> = {},
	client = CLIENT,
) => {
	const serviceOf = (next: Parameters<typeof fakeService>[0]) =>
		fakeService(next, { credentials: {}, oauth: { [credential]: client } })
	const vendor = serviceOf(definition)
	const served = new Map([[definition, vendor]])
	let current = vendor
	let answerInstead: typeof fetch | undefined
	const sent: Array<Request> = []
	const store = makeOAuthClientTestStore()
	const transcript: Array<string> = []
	const cookies = new Map<string, string>()
	const vaults = makeVaultsTestLayer()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{
			vaults: vaults.layer,
			env: { CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_INBOUND_REGISTRATION_ORIGIN: origin },
		},
	)
	try {
		const result = await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(CatalogCredentialNetwork, (input, init) => {
						const request = new Request(input, init)
						sent.push(request.clone())
						return (answerInstead ?? current)(request)
					}),
				)
				return yield* body(
					(method, path, payload, given = AUTH_HEADERS) => {
						const cookie = [...cookies].map((pair) => pair.join("=")).join("; ")
						const headers = { ...(cookie === "" ? {} : { cookie }), ...given }
						return Effect.tap(
							sendRequest(apiFetch, {
								method,
								path,
								...(typeof payload === "string"
									? {
											rawBody: payload,
											headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
										}
									: { headers, ...(payload === undefined ? {} : { body: payload }) }),
							}),
							(response) =>
								Effect.promise(async () => {
									for (const set of response.headers.getSetCookie()) {
										const [, name = "", value = ""] = /^([^=]+)=([^;]*)/u.exec(set) ?? []
										cookies.set(name, value)
									}
									transcript.push(
										await response.clone().text(),
										JSON.stringify([...response.headers]),
									)
								}),
						)
					},
					vendor,
					sent,
					vaults.grantOf,
					(next, answer) => {
						answerInstead = answer
						current = served.get(next) ?? serviceOf(next)
						served.set(next, current)
						return current
					},
				)
			}).pipe(
				Effect.scoped,
				Effect.provide(
					base.layer.pipe(
						Layer.provideMerge(Layer.succeed(OAuthClientRegistry, { ...store.registry, ...calls })),
					),
				),
			),
		)
		return { result, transcript }
	} finally {
		await base.closeAll()
		store.close()
	}
}

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

const setup = (send: Send, services: ReadonlyArray<string>, returnUrl?: string) =>
	Effect.gen(function* () {
		const vault = (yield* json<{ id: string }>(
			yield* send("POST", "/v1/vaults", { display_name: "Alice" }),
		)).id
		const session = yield* json<{ url: string }>(
			yield* send("POST", `/v1/vaults/${vault}/connect_sessions`, {
				services,
				...(returnUrl === undefined ? {} : { return_url: returnUrl }),
			}),
		)
		return { vault, path: new URL(session.url).pathname }
	})

const registerClient = (
	send: Send,
	service = "github",
	scopes: ReadonlyArray<string> | null = ["repo", "read:user"],
) =>
	Effect.gen(function* () {
		const response = yield* send("POST", "/v1/oauth_clients", {
			service,
			client_id: CLIENT.clientId,
			client_secret: CLIENT.clientSecret,
			...(scopes === null ? {} : { scopes }),
		})
		expect(response.status).toBe(201)
		return yield* json<{ id: string; redirect_uri: string }>(response)
	})

const html = (
	send: Send,
	method: string,
	path: string,
	form?: Record<string, string>,
	headers = {},
) =>
	Effect.gen(function* () {
		const response = yield* send(
			method,
			path,
			form === undefined ? undefined : new URLSearchParams(form).toString(),
			headers,
		)
		const body = yield* Effect.promise(() => response.text())
		expect(response.headers.get("cache-control")).toBe("no-store")
		expect(response.headers.get("referrer-policy")).toBe("no-referrer")
		let formAction = ""
		if (response.status !== 303) {
			const [, hash, origins = ""] =
				CSP.exec(response.headers.get("content-security-policy") ?? "") ?? []
			const style = body.split("<style>")[1]?.split("</style>")[0] ?? ""
			expect(hash).toBe(createHash("sha256").update(style).digest("base64"))
			expect(body.toLowerCase()).not.toContain("<script")
			formAction = origins.trim()
		}
		return {
			status: response.status,
			body,
			formAction,
			location: response.headers.get("location"),
		}
	})

const credentialsOf = (send: Send, vault: string) =>
	Effect.gen(function* () {
		const page = yield* json<{
			data: ReadonlyArray<{
				readonly id: string
				readonly display_name: string
				readonly auth: { readonly refresh?: unknown }
			}>
		}>(yield* send("GET", `/v1/vaults/${vault}/credentials`))
		return page.data
	})

const signIn = (send: Send, path: string, service = "github") =>
	Effect.gen(function* () {
		const started = yield* html(send, "POST", path, { service, intent: "sign_in" })
		expect(started.status).toBe(303)
		return new URL(started.location ?? "")
	})

const minted = (claims: Parameters<typeof mintConnectToken>[0]) =>
	Effect.gen(function* () {
		const keys = yield* (yield* TokenSigning)("connect")
		return yield* Effect.promise(() => mintConnectToken(claims, keys))
	}).pipe(Effect.provide(TokenSigningTest))

const signedState = (state: Parameters<typeof signConnectState>[0]) =>
	Effect.gen(function* () {
		const keys = yield* (yield* TokenSigning)("connect")
		return yield* Effect.promise(() => signConnectState(state, keys))
	}).pipe(Effect.provide(TokenSigningTest))

describe("Connect page OAuth sign-in", () => {
	it("signs the end user in with the app's client and saves an api_oauth credential in their vault", async () => {
		const { transcript } = await world((send, vendor, sent) =>
			Effect.gen(function* () {
				const client = yield* registerClient(send)
				const { vault, path } = yield* setup(send, ["github"], "https://app.example.com/done")
				const other = yield* setup(send, ["github"])
				const shown = yield* html(send, "GET", path)
				expect(shown.status).toBe(200)
				expect(shown.body).toContain(
					'<input type="hidden" name="intent" value="sign_in"><button>Sign in with GitHub</button>',
				)
				expect(shown.formAction.split(" ").toSorted()).toEqual([
					"https://app.example.com",
					"https://github.com",
				])
				const authorization = yield* signIn(send, path)
				expect(authorization.origin + authorization.pathname).toBe(
					"https://github.com/login/oauth/authorize",
				)
				const query = authorization.searchParams
				expect(query.get("client_id")).toBe(CLIENT.clientId)
				expect(query.get("response_type")).toBe("code")
				expect(query.get("code_challenge_method")).toBe("S256")
				expect(query.get("code_challenge")).toMatch(/^[\w-]{43}$/u)
				expect(query.get("scope")).toBe("repo read:user")
				expect(query.get("redirect_uri")).toBe(client.redirect_uri)
				expect(query.get("state")).toMatch(/^cns_st_/u)
				const { redirectUrl } = vendor.authorize("app", query)
				const callback = new URL(redirectUrl ?? "")
				expect(callback.origin).toBe("http://localhost")
				const back = `${callback.pathname}${callback.search}&iss=https%3A%2F%2Fgithub.com`
				const done = yield* html(send, "GET", back)
				const saved = yield* credentialsOf(send, vault)
				expect(saved).toHaveLength(1)
				expect(done).toMatchObject({
					status: 303,
					location: `https://app.example.com/done?status=connected&service=github&vault_id=${vault}&credential_id=${saved[0]?.id}`,
				})
				expect(saved[0]).toMatchObject({
					display_name: "GitHub",
					custody: "held",
					auth: {
						type: "api_oauth",
						scope: { match: "prefix", targets: ["https://api.github.com/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						expires_at: expect.any(String),
						refresh: {
							token_endpoint: "https://github.com/login/oauth/access_token",
							client_id: CLIENT.clientId,
							token_endpoint_auth: "client_secret_post",
						},
					},
				})
				expect(yield* credentialsOf(send, other.vault)).toEqual([])
				const [exchange] = sent
				expect(sent).toHaveLength(1)
				expect(exchange?.headers.get("accept")).toBe("application/json")
				const form = new URLSearchParams(yield* Effect.promise(() => exchange!.text()))
				expect(form.get("grant_type")).toBe("authorization_code")
				expect(form.get("redirect_uri")).toBe(client.redirect_uri)
				expect(form.get("code_verifier")).toMatch(/^[\w-]{43}$/u)
				const replayed = yield* html(send, "GET", back)
				expect(replayed.status).toBe(400)
				expect(yield* credentialsOf(send, vault)).toHaveLength(1)
				const plain = yield* signIn(send, other.path)
				const second = new URL(vendor.authorize("app", plain.searchParams).redirectUrl ?? "")
				const connected = yield* html(send, "GET", `${second.pathname}${second.search}`)
				expect(connected.status).toBe(200)
				expect(connected.body).toContain("GitHub is connected.")
				expect(yield* credentialsOf(send, other.vault)).toHaveLength(1)
			}),
		)
		const text = transcript.join("\n")
		expect(text).not.toContain(CLIENT.clientSecret)
		expect(text).not.toContain("access_fixture_1")
		expect(text).not.toContain("refresh_fixture_1")
	})

	it("keeps the callback with the grant, and out of the credential, for a service that wants it on refresh", async () => {
		await world(
			(send, vendor, _sent, grantOf) =>
				Effect.gen(function* () {
					const client = yield* registerClient(send, "gitlab", ["api"])
					const { vault, path } = yield* setup(send, ["gitlab"])
					const authorization = yield* signIn(send, path, "gitlab")
					const callback = new URL(
						vendor.authorize("app", authorization.searchParams).redirectUrl ?? "",
					)
					const done = yield* html(send, "GET", `${callback.pathname}${callback.search}`)
					expect(done.status).toBe(200)
					const [saved] = yield* credentialsOf(send, vault)
					expect(saved?.auth.refresh).toEqual({
						token_endpoint: "https://gitlab.com/oauth/token",
						client_id: CLIENT.clientId,
						token_endpoint_auth: "client_secret_post",
						scope: null,
						resource: null,
					})
					expect(grantOf(saved?.id ?? "")).toMatchObject({
						type: "held",
						grant: { profile: { supplied: true, refresh_redirect_uri: client.redirect_uri } },
					})
				}),
			gitlab,
		)
	})

	it("ties a sign-in on an https deployment to a cookie only that origin can set", async () => {
		const origin = "https://api.example.com"
		const run = (send: Send, vendor: ReturnType<typeof fakeService>) =>
			Effect.gen(function* () {
				yield* registerClient(send)
				const { path } = yield* setup(send, ["github"])
				const form = new URLSearchParams({ service: "github", intent: "sign_in" }).toString()
				const { headers } = yield* send("POST", path, form, {})
				expect(headers.get("set-cookie")).toMatch(
					/^__Host-checkfu_connect_[\w-]{43}=[\w-]{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/u,
				)
				const query = new URL(headers.get("location") ?? "").searchParams
				const back = new URL(vendor.authorize("app", query).redirectUrl ?? "")
				expect(back.origin).toBe(origin)
				const callback = back.pathname + back.search
				expect((yield* html(send, "GET", callback, undefined, { cookie: "" })).status).toBe(400)
				expect((yield* html(send, "GET", callback)).status).toBe(200)
			})
		await world(run, github, "app", origin)
	})

	it("does not ask to repeat a sign-in the platform lost, since it can be finished only once", async () => {
		const lost = Object.assign(new Error("lost by the platform"), { retryable: true })
		await world(
			(send) =>
				Effect.gen(function* () {
					yield* registerClient(send)
					const { path } = yield* setup(send, ["github"])
					const authorization = yield* signIn(send, path)
					const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "")
					const state = authorization.searchParams.get("state") ?? ""
					const answer = yield* send(
						"GET",
						`${callback.pathname}?state=${state}&code=code_fixture_1`,
					)
					expect(answer.status).toBe(500)
					expect(answer.headers.get("x-should-retry")).toBeNull()
				}),
			github,
			"app",
			"http://localhost",
			{
				takeConnectSignIn: () =>
					Effect.die(new RpcCallError({ method: "takeConnectSignIn", cause: lost })),
			},
		)
	})

	it("says on the OAuth client why its last sign-in failed, until one succeeds or the client changes", async () => {
		const { transcript } = await world((send, vendor, _sent, _grantOf, serve) =>
			Effect.gen(function* () {
				const client = yield* registerClient(send)
				const { path } = yield* setup(send, ["github"])
				const failure = Effect.gen(function* () {
					const read = yield* json<{ last_sign_in_failure: { reason: string; at: string } | null }>(
						yield* send("GET", `/v1/oauth_clients/${client.id}`),
					)
					return read.last_sign_in_failure
				})
				const change = (body: unknown) => send("POST", `/v1/oauth_clients/${client.id}`, body)
				const finish = (error?: string) =>
					Effect.gen(function* () {
						const query = (yield* signIn(send, path)).searchParams
						const back = new URL(vendor.authorize("app", query).redirectUrl ?? "")
						if (error !== undefined) {
							back.searchParams.delete("code")
							back.searchParams.set("error", error)
						}
						return (yield* html(send, "GET", back.pathname + back.search)).status
					})
				expect(yield* failure).toBeNull()

				yield* change({ client_secret: "not-the-secret-the-service-issued" })
				expect(yield* finish()).toBe(502)
				const refused = yield* failure
				expect(refused).toEqual({ reason: "token_refused", at: expect.any(String) })
				const listed = yield* json<{ data: ReadonlyArray<unknown> }>(
					yield* send("GET", "/v1/oauth_clients"),
				)
				expect(listed.data).toEqual([expect.objectContaining({ last_sign_in_failure: refused })])
				yield* change({ display_name: "GitHub" })
				expect(yield* failure).toEqual(refused)
				expect(yield* finish("access_denied")).toBe(400)
				expect(yield* failure).toEqual(refused)
				yield* change({ client_secret: CLIENT.clientSecret })
				expect(yield* failure).toBeNull()

				expect(yield* finish("invalid_scope")).toBe(400)
				expect(yield* failure).toMatchObject({ reason: "authorization_refused" })
				expect(yield* finish()).toBe(200)
				expect(yield* failure).toBeNull()

				const answer = (response: () => Response) => serve(github, async () => response())
				answer(() => new Response("down", { status: 503 }))
				expect(yield* finish()).toBe(502)
				expect(yield* failure).toMatchObject({ reason: "service_unavailable" })
				answer(() => Response.json({ hello: "vendor-WORDS-stay-out" }))
				expect(yield* finish()).toBe(502)
				expect(yield* failure).toMatchObject({ reason: "unusable_answer" })
			}),
		)
		expect(transcript.join("\n")).not.toContain("vendor-WORDS-stay-out")
	})

	it("keeps no reason from a sign-in whose client was updated while it ran", async () => {
		await world((send, vendor, _sent, _grantOf, serve) =>
			Effect.gen(function* () {
				const client = yield* registerClient(send)
				const { path } = yield* setup(send, ["github"])
				const query = (yield* signIn(send, path)).searchParams
				const back = new URL(vendor.authorize("app", query).redirectUrl ?? "")
				const services = yield* Effect.context<never>()
				let updated = 0
				serve(github, async () => {
					const change = { client_secret: "the-new-secret" }
					const answer = await Effect.runPromiseWith(services)(
						send("POST", `/v1/oauth_clients/${client.id}`, change),
					)
					updated = answer.status
					return Response.json({ error: "invalid_client" }, { status: 401 })
				})
				expect((yield* html(send, "GET", back.pathname + back.search)).status).toBe(502)
				expect(updated).toBe(200)
				const read = yield* send("GET", `/v1/oauth_clients/${client.id}`)
				expect(yield* json(read)).toMatchObject({ last_sign_in_failure: null })
			}),
		)
	})

	it.each([
		["fails", Effect.die(new Error("an older session host"))],
		["never ends", Effect.never],
	])("shows the page when writing the reason %s", async (_how, write) => {
		await world(
			(send, vendor) =>
				Effect.gen(function* () {
					yield* registerClient(send)
					const { path } = yield* setup(send, ["github"])
					const finish = (error?: string) =>
						Effect.gen(function* () {
							const query = (yield* signIn(send, path)).searchParams
							const back = new URL(vendor.authorize("app", query).redirectUrl ?? "")
							if (error !== undefined) {
								back.searchParams.delete("code")
								back.searchParams.set("error", error)
							}
							return (yield* html(send, "GET", back.pathname + back.search)).status
						})
					expect(yield* finish("invalid_scope")).toBe(400)
					expect(yield* finish()).toBe(200)
				}),
			github,
			"app",
			"http://localhost",
			{ recordConnectSignIn: () => write },
		)
	})

	it("refuses to finish a sign-in while the workspace is paused", async () => {
		await world((send, vendor, sent) =>
			Effect.gen(function* () {
				yield* registerClient(send)
				const { vault, path } = yield* setup(send, ["github"])
				const authorization = yield* signIn(send, path)
				const callback = new URL(
					vendor.authorize("app", authorization.searchParams).redirectUrl ?? "",
				)
				const pause = yield* send("POST", "/v1/workspaces/ws_default", {
					admission: { new_work: "paused" },
				})
				expect(pause.status).toBe(200)
				const refused = yield* html(send, "GET", `${callback.pathname}${callback.search}`)
				expect(refused.status).toBe(409)
				expect(refused.body).toContain("workspace_paused")
				expect(sent).toEqual([])
				expect(yield* credentialsOf(send, vault)).toEqual([])
			}),
		)
	})

	it("replaces the tokens of the vault's credential when the end user signs in again", async () => {
		await world(
			(send, vendor, _sent, grantOf) =>
				Effect.gen(function* () {
					yield* registerClient(send, "gitlab", ["api"])
					const { vault, path } = yield* setup(send, ["gitlab"])
					const other = yield* setup(send, ["gitlab"])
					const finish = (from: string) =>
						Effect.gen(function* () {
							const authorization = yield* signIn(send, from, "gitlab")
							const callback = new URL(
								vendor.authorize("app", authorization.searchParams).redirectUrl ?? "",
							)
							const done = yield* html(send, "GET", `${callback.pathname}${callback.search}`)
							expect(done.status).toBe(200)
						})
					const accessOf = (id: string) => {
						const current = grantOf(id)
						return current?.type === "held" ? current.grant.access_token : null
					}
					yield* finish(path)
					const [first] = yield* credentialsOf(send, vault)
					const id = first?.id ?? ""
					const before = accessOf(id)
					expect(before).toEqual(expect.any(String))
					yield* finish(path)
					const again = yield* credentialsOf(send, vault)
					expect(again.map((credential) => credential.id)).toEqual([id])
					expect(grantOf(id)).toMatchObject({
						type: "held",
						grant: { lifecycle: { phase: "ready" }, profile: { supplied: true } },
					})
					expect(accessOf(id)).toEqual(expect.any(String))
					expect(accessOf(id)).not.toBe(before)
					yield* finish(other.path)
					const elsewhere = yield* credentialsOf(send, other.vault)
					expect(elsewhere).toHaveLength(1)
					expect(elsewhere[0]?.id).not.toBe(id)
					expect(yield* credentialsOf(send, vault)).toHaveLength(1)
				}),
			gitlab,
		)
	})

	it("keeps the credential when the end user signs in again with another OAuth client", async () => {
		const other = { client_id: "Iv1.other", client_secret: "client-SECRET-do-not-leak-77aa" }
		const app = { ...CLIENT }
		await world(
			(send, vendor, _sent, grantOf) =>
				Effect.gen(function* () {
					const client = yield* registerClient(send, "gitlab", ["api"])
					const { vault, path } = yield* setup(send, ["gitlab"])
					const finish = () =>
						Effect.gen(function* () {
							const authorization = yield* signIn(send, path, "gitlab")
							const callback = new URL(
								vendor.authorize("app", authorization.searchParams).redirectUrl ?? "",
							)
							return yield* html(send, "GET", `${callback.pathname}${callback.search}`)
						})
					expect((yield* finish()).status).toBe(200)
					const [first] = yield* credentialsOf(send, vault)
					const id = first?.id ?? ""
					expect((yield* send("DELETE", `/v1/oauth_clients/${client.id}`)).status).toBeLessThan(300)
					Object.assign(app, { clientId: other.client_id, clientSecret: other.client_secret })
					expect(
						(yield* send("POST", "/v1/oauth_clients", {
							service: "gitlab",
							...other,
							scopes: ["api"],
						})).status,
					).toBe(201)
					expect((yield* finish()).status).toBe(200)
					const again = yield* credentialsOf(send, vault)
					expect(again).toMatchObject([{ id, auth: { refresh: { client_id: other.client_id } } }])
					expect(grantOf(id)).toMatchObject({
						grant: {
							lifecycle: { phase: "ready" },
							profile: { client_id: other.client_id, client_secret: other.client_secret },
						},
					})
				}),
			gitlab,
			"app",
			"http://localhost",
			{},
			app,
		)
	})

	const finished = (
		send: Send,
		vendor: ReturnType<typeof fakeService>,
		path: string,
		service: string,
	) =>
		Effect.gen(function* () {
			const authorization = yield* signIn(send, path, service)
			const callback = new URL(
				vendor.authorize("api_sign_in", authorization.searchParams).redirectUrl ?? "",
			)
			const done = yield* html(send, "GET", `${callback.pathname}${callback.search}`)
			expect(done.status).toBe(200)
		})

	it.each([
		{
			first: { service: "google-calendar", definition: googleCalendar },
			second: { service: "google-drive", definition: googleDrive },
		},
		{
			first: { service: "google-drive", definition: googleDrive },
			second: { service: "google-calendar", definition: googleCalendar },
		},
	])(
		"keeps $first.service and then $second.service apart, at one address with one OAuth client",
		async ({ first, second }) => {
			await world(
				(send, _vendor, _sent, grantOf, serve) =>
					Effect.gen(function* () {
						yield* registerClient(send, first.service, null)
						yield* registerClient(send, second.service, null)
						const { vault, path } = yield* setup(send, [first.service, second.service])
						const accessOf = (id: string) => {
							const current = grantOf(id)
							return current?.type === "held" ? current.grant.access_token : null
						}
						const connect = ({ service, definition }: typeof first) =>
							Effect.gen(function* () {
								yield* finished(send, serve(definition), path, service)
								return (yield* credentialsOf(send, vault)).map(({ id }) => id).toSorted()
							})
						const [one = ""] = yield* connect(first)
						const access = accessOf(one)
						expect(access).toEqual(expect.any(String))
						const both = yield* connect(second)
						expect(both).toHaveLength(2)
						expect(accessOf(one)).toBe(access)
						const other = both.find((id) => id !== one) ?? ""
						const untouched = accessOf(other)
						expect(untouched).toEqual(expect.any(String))
						expect(yield* connect(first)).toEqual(both)
						expect(accessOf(one)).not.toBe(access)
						expect(accessOf(other)).toBe(untouched)
					}),
				first.definition,
				"api_sign_in",
			)
		},
	)

	it.each([
		{
			service: "gmail",
			definition: gmail,
			target: "https://gmail.googleapis.com/",
			replaced: true,
		},
		{
			service: "google-calendar",
			definition: googleCalendar,
			target: "https://www.googleapis.com/",
			replaced: false,
		},
	])(
		"takes over an equal sign-in of unknown service only at an address of one service: $service",
		async ({ service, definition, target, replaced }) => {
			await world(
				(send, vendor) =>
					Effect.gen(function* () {
						yield* registerClient(send, service, null)
						const seen = yield* setup(send, [service])
						yield* finished(send, vendor, seen.path, service)
						const [signedIn] = yield* credentialsOf(send, seen.vault)
						const refresh = signedIn?.auth.refresh
						const { vault, path } = yield* setup(send, [service])
						const plain = yield* send("POST", `/v1/vaults/${vault}/credentials`, {
							auth: {
								type: "api_oauth",
								scope: { match: "prefix", targets: [target] },
								access_token: "entered-SECRET-do-not-leak-11d0",
							},
						})
						expect(plain.status).toBe(201)
						yield* finished(send, vendor, path, service)
						expect(yield* credentialsOf(send, vault)).toHaveLength(2)

						const equal = yield* setup(send, [service])
						const entered = yield* send("POST", `/v1/vaults/${equal.vault}/credentials`, {
							auth: {
								type: "api_oauth",
								scope: { match: "prefix", targets: [target] },
								access_token: "entered-SECRET-do-not-leak-11d0",
								refresh: {
									...(refresh as object),
									refresh_token: "entered-SECRET-do-not-leak-22e1",
									client_secret: CLIENT.clientSecret,
								},
							},
						})
						expect(entered.status).toBe(201)
						yield* finished(send, vendor, equal.path, service)
						expect(yield* credentialsOf(send, equal.vault)).toHaveLength(replaced ? 1 : 2)
					}),
				definition,
				"api_sign_in",
			)
		},
	)

	it("returns a denied sign-in once to the app without exchanging a code", async () => {
		await world((send, _vendor, sent) =>
			Effect.gen(function* () {
				yield* registerClient(send)
				const { vault, path } = yield* setup(
					send,
					["github", "stripe"],
					"https://app.example.com/done?step=2&credential_id=old&service=old",
				)
				const authorization = yield* signIn(send, path)
				const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "")
				const state = authorization.searchParams.get("state") ?? ""
				const denied = `${callback.pathname}?${new URLSearchParams({ state, error: "access_denied", error_description: "not for forwarding", return_url: "https://other.example.com/" })}`
				expect(yield* html(send, "GET", denied)).toMatchObject({
					status: 303,
					location: `https://app.example.com/done?step=2&status=cancelled&service=github&vault_id=${vault}`,
				})
				expect(yield* html(send, "GET", denied)).toMatchObject({ status: 400, location: null })
				const retry = yield* signIn(send, path)
				const failure = new URLSearchParams({
					state: retry.searchParams.get("state") ?? "",
					error: "temporarily_unavailable",
				})
				expect(yield* html(send, "GET", `${callback.pathname}?${failure}`)).toMatchObject({
					status: 303,
					location: `https://app.example.com/done?step=2&status=failed&service=github&vault_id=${vault}`,
				})
				expect(sent).toEqual([])
				expect(yield* credentialsOf(send, vault)).toEqual([])
				const list = yield* html(send, "GET", path)
				expect(list.body).toContain(
					'<a href="https://app.example.com/done?step=2&amp;status=cancelled">Back to the app</a>',
				)
				const form = yield* html(send, "GET", path + "?service=github")
				expect(form.body).toContain(
					'step=2&amp;status=cancelled&amp;service=github">Back to the app',
				)
			}),
		)
	})

	it("refuses forged state, a provider error, and a callback that does not match the sign-in", async () => {
		await world((send, vendor, sent) =>
			Effect.gen(function* () {
				yield* registerClient(send)
				const { vault, path } = yield* setup(send, ["github"])
				const authorization = yield* signIn(send, path)
				const state = authorization.searchParams.get("state") ?? ""
				const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "")
				const forged = `${state.slice(0, -2)}${state.at(-2) === "A" ? "B" : "A"}${state.slice(-1)}`
				expect(forged).not.toBe(state)
				const at = (params: Record<string, string>) =>
					`${callback.pathname}?${new URLSearchParams(params).toString()}`
				expect(
					(yield* html(send, "GET", at({ state: forged, code: "code_fixture_1" }))).status,
				).toBe(400)
				expect((yield* html(send, "GET", at({ code: "code_fixture_1" }))).status).toBe(400)
				const denied = yield* html(send, "GET", at({ state, error: "access_denied" }))
				expect(denied).toMatchObject({ status: 400 })
				expect(denied.body).toContain("did not finish the sign-in")
				const { code } = vendor.authorize("app", authorization.searchParams)
				expect((yield* html(send, "GET", at({ state, code }))).status).toBe(400)
				const mixed = yield* signIn(send, path)
				const mixedState = mixed.searchParams.get("state") ?? ""
				const other = vendor.authorize("app", mixed.searchParams).code
				expect(
					(yield* html(
						send,
						"GET",
						`/connect/callback/${"0".repeat(64)}?state=${mixedState}&code=${other}`,
					)).status,
				).toBe(400)
				expect((yield* html(send, "GET", at({ state: mixedState, code: other }))).status).toBe(400)
				expect(sent).toEqual([])
				expect(yield* credentialsOf(send, vault)).toEqual([])
			}),
		)
	})

	it("offers a service that has no key by its sign-in alone, while the workspace has a client for it", async () => {
		const { transcript } = await world(
			(send, vendor) =>
				Effect.gen(function* () {
					const vault = (yield* json<{ id: string }>(
						yield* send("POST", "/v1/vaults", { display_name: "Alice" }),
					)).id
					const sessions = `/v1/vaults/${vault}/connect_sessions`
					const early = yield* send("POST", sessions, { services: ["ringcentral"] })
					expect(early.status).toBe(400)
					expect((yield* json<{ error: { message: string } }>(early)).error.message).toContain(
						"no OAuth client",
					)
					const every = new URL(
						(yield* json<{ url: string }>(yield* send("POST", sessions, {}))).url,
					).pathname
					const listed = 'href="?service=ringcentral"'
					expect((yield* html(send, "GET", every)).body).not.toContain(listed)
					expect((yield* html(send, "GET", `${every}?service=ringcentral`)).status).toBe(404)

					const client = yield* registerClient(send, "ringcentral", null)
					expect((yield* html(send, "GET", every)).body).toContain(listed)
					const link = yield* send("POST", sessions, { services: ["ringcentral"] })
					expect(link.status).toBe(201)
					const path = new URL((yield* json<{ url: string }>(link)).url).pathname
					const shown = yield* html(send, "GET", path)
					expect(shown.status).toBe(200)
					expect(shown.body).toContain(
						"<button>Sign in with RingCentral RingEX</button></form></body>",
					)
					expect(shown.body).not.toContain('name="token"')
					expect(shown.formAction).toBe("https://platform.ringcentral.com")
					const keyed = yield* html(send, "POST", path, {
						service: "ringcentral",
						credential: "ringex_oauth",
						token: "not-a-key-this-service-takes",
					})
					expect(keyed.status).toBe(400)
					expect(keyed.body).not.toContain('name="token"')

					const authorization = yield* signIn(send, path, "ringcentral")
					expect(authorization.searchParams.get("redirect_uri")).toBe(client.redirect_uri)
					const callback = new URL(
						vendor.authorize("ringex_oauth", authorization.searchParams).redirectUrl ?? "",
					)
					const done = yield* html(send, "GET", `${callback.pathname}${callback.search}`)
					expect(done.status).toBe(200)
					expect(done.body).toContain("RingCentral RingEX is connected.")
					expect(yield* credentialsOf(send, vault)).toMatchObject([
						{
							display_name: "RingCentral RingEX",
							auth: {
								type: "api_oauth",
								scope: { match: "prefix", targets: ["https://platform.ringcentral.com/"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								refresh: {
									token_endpoint: "https://platform.ringcentral.com/restapi/oauth/token",
									client_id: CLIENT.clientId,
									token_endpoint_auth: "client_secret_basic",
								},
							},
						},
					])

					expect((yield* send("DELETE", `/v1/oauth_clients/${client.id}`)).status).toBe(200)
					expect((yield* html(send, "GET", path)).status).toBe(404)
					expect((yield* html(send, "GET", every)).body).not.toContain(listed)
				}),
			ringcentral,
			"ringex_oauth",
		)
		const text = transcript.join("\n")
		expect(text).not.toContain(CLIENT.clientSecret)
		expect(text).not.toContain("access_fixture_1")
	})

	it("refuses an expired link, a service outside the link, and a service without an OAuth client", async () => {
		await world((send) =>
			Effect.gen(function* () {
				yield* registerClient(send)
				const { vault } = yield* setup(send, ["github"])
				const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
				const claims = {
					workspace_id: WorkspaceId.make("ws_default"),
					vault_id: VaultId.make(vault),
					services: ["github"],
					return_url: null,
					exp: now - 1,
				}
				const expired = yield* minted(claims)
				const expiredWithReturn = yield* minted({
					...claims,
					return_url: "https://app.example.com/done",
				})
				const lapsedPage = yield* html(send, "GET", `/connect/${expiredWithReturn}`)
				expect(lapsedPage.status).toBe(410)
				expect(lapsedPage.body).toContain(
					'https://app.example.com/done?status=expired">Back to the app',
				)
				const form = { service: "github", intent: "sign_in" }
				expect((yield* html(send, "GET", `/connect/${expired}`)).status).toBe(410)
				expect((yield* html(send, "POST", `/connect/${expired}`, form)).status).toBe(410)
				const live = yield* minted({ ...claims, exp: now + 600 })
				const started = yield* html(send, "POST", `/connect/${live}`, form)
				const issued = new URL(started.location ?? "")
				const lapsed = yield* signedState({
					attempt: "attempt",
					vault_id: VaultId.make(vault),
					service: "github",
					nonce: "nonce",
					token: yield* Effect.promise(() => connectTokenHash(live)),
					browser: "browser",
					exp: now - 1,
				})
				const callback = new URL(issued.searchParams.get("redirect_uri") ?? "")
				expect(
					(yield* html(send, "GET", `${callback.pathname}?state=${lapsed}&code=code_fixture_1`))
						.status,
				).toBe(410)
				const stripe = yield* setup(send, ["stripe", "asana"])
				expect((yield* html(send, "POST", stripe.path, form)).status).toBe(404)
				const asana = yield* html(send, "GET", `${stripe.path}?service=asana`)
				expect(asana.status).toBe(200)
				expect(asana.body).not.toContain("Sign in with")
				expect(asana.formAction).toBe("")
				expect(
					(yield* html(send, "POST", stripe.path, { service: "asana", intent: "sign_in" })).status,
				).toBe(404)
				expect(yield* credentialsOf(send, vault)).toEqual([])
				expect(yield* credentialsOf(send, stripe.vault)).toEqual([])
			}),
		)
	})
})
