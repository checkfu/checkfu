import { describe, expect, it } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import type { Json } from "effect/Schema"
import { defineService } from "@checkfu/integrations/validate"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import { makeCustodyDatabase, testCustodyEncryption } from "./helpers/CustodyDatabase.ts"
import { OPENAPI_USER_AGENT } from "@checkfu/pi/openapi"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import {
	makeInboundSubscription,
	newInboundWebhookSecret,
} from "../src/Incoming/InboundSubscription.ts"

const scope = {
	workspaceId: "workspace-a",
	credential: { vault_id: "vault-a", credential_id: "credential-a" },
}
const callback = "https://hooks.example.com/v1/incoming/inb_0123456789abcdef01234567"
const input = {
	url: callback,
	inputs: { owner: "checkfu-fixture", repo: "sample" },
	events: ["issues"],
	secret: "fixture-signing-secret",
}

const outlet = ({
	authorized = true,
	targets = ["https://api.github.com/repos/checkfu-fixture/sample/hooks"],
	create = () =>
		Response.json({ id: 9842, events: input.events, config: { url: input.url } }, { status: 201 }),
}: {
	readonly authorized?: boolean
	readonly targets?: ReadonlyArray<string>
	readonly create?: () => Response
} = {}) => {
	const sent: Array<Request> = []
	const held = {
		auth: {
			type: "static_secret",
			scope: { match: "prefix", targets },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
		} satisfies CredentialAuth,
		token: "fixture-api-token",
	}
	const vault = makeVaultApi({ read: () => held, ended: () => false }, async (request) => {
		sent.push(new Request(request))
		return sent.at(-1)?.method === "DELETE" ? new Response(null, { status: 204 }) : create()
	})
	const operations = makeInboundSubscription({
		hasCredential: (workspace, credential) =>
			Effect.succeed(
				authorized &&
					workspace === scope.workspaceId &&
					credential.vault_id === scope.credential.vault_id &&
					credential.credential_id === scope.credential.credential_id,
			),
		authorization: () => Effect.succeed("fixture-authorization-revision"),
		send: (_, credential, request, __, limit) =>
			Effect.promise(() => vault(credential, request, undefined, undefined, limit)),
	})
	return { sent, operations }
}

describe("catalog webhook subscription dispatch", () => {
	it("sizes generated signing secrets for the declared registration bound", () => {
		const standard = newInboundWebhookSecret()
		expect(standard).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/u)
		for (const limit of [30, 40, 49, 50, 128]) {
			const secret = newInboundWebhookSecret(limit)
			expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]+={0,2}$/u)
			expect(secret.length).toBeLessThanOrEqual(limit)
			expect(Buffer.from(secret.slice("whsec_".length), "base64").length).toBeGreaterThanOrEqual(16)
		}
	})

	it.effect("creates and removes a library-built repository hook through Vault", () =>
		Effect.gen(function* () {
			const { sent, operations } = outlet()
			const installed = yield* operations.register(scope, "github", input, "create-hook")
			expect(installed).toEqual({
				status: "registered",
				authorization: "fixture-authorization-revision",
				id: "9842",
				expiresAt: null,
				secret: null,
			})
			const [post] = sent
			expect(post?.url).toBe("https://api.github.com/repos/checkfu-fixture/sample/hooks")
			expect(post?.method).toBe("POST")
			expect(post?.redirect).toBe("manual")
			expect(post?.headers.get("authorization")).toBe("Bearer fixture-api-token")
			expect(post?.headers.get("user-agent")).toBe(OPENAPI_USER_AGENT)
			expect(yield* Effect.promise(() => post?.json() ?? Promise.resolve(null))).toEqual({
				name: "web",
				active: true,
				events: ["issues"],
				config: { url: callback, content_type: "json", secret: input.secret },
			})
			expect(
				yield* operations.remove(
					scope,
					"github",
					{ id: "9842", inputs: input.inputs },
					"remove-hook",
				),
			).toEqual({ status: "removed" })
			expect(sent[1]?.url).toBe("https://api.github.com/repos/checkfu-fixture/sample/hooks/9842")
			expect(sent[1]?.method).toBe("DELETE")
		}),
	)

	it.effect("refuses unavailable credentials and private callbacks before dispatch", () =>
		Effect.gen(function* () {
			const inactive = outlet({ authorized: false })
			expect(yield* inactive.operations.register(scope, "github", input, "revoked")).toEqual({
				status: "refused",
			})
			expect(inactive.sent).toHaveLength(0)

			const { sent, operations } = outlet()
			expect(
				yield* operations.register(
					scope,
					"github",
					{ ...input, url: "https://127.0.0.1" },
					"private",
				),
			).toEqual({ status: "refused" })
			expect(yield* operations.register(scope, "unknown", input, "unknown")).toEqual({
				status: "refused",
			})
			expect(sent).toHaveLength(0)
		}),
	)

	it.effect("keeps a returned signing secret redacted and removes the owned subscription", () =>
		Effect.gen(function* () {
			const collection = "https://connect.squareup.com/v2/webhooks/subscriptions"
			const id = "sbe_fixture"
			const signingKey = "fixture-square-signature"
			const { sent, operations } = outlet({
				targets: [collection],
				create: () =>
					Response.json(
						{
							subscription: {
								id,
								enabled: true,
								signature_key: signingKey,
								notification_url: callback,
								event_types: ["payment.created"],
							},
						},
						{ status: 200 },
					),
			})
			const settings = { name: "Fixture" }
			const installed = yield* operations.register(
				scope,
				"square",
				{ url: callback, inputs: settings, events: ["payment.created"] },
				"returned-secret-registration",
			)
			if (installed.status !== "registered" || installed.secret === null) {
				throw new Error("Expected a returned signing secret")
			}
			expect(installed).toMatchObject({ id, expiresAt: null })
			expect(Redacted.value(installed.secret)).toBe(signingKey)
			expect(JSON.stringify(installed)).not.toContain(signingKey)
			const [post] = sent
			expect(post).toMatchObject({ method: "POST", url: collection })
			expect(yield* Effect.promise(() => post?.json() ?? Promise.resolve(null))).toMatchObject({
				subscription: { notification_url: callback, event_types: ["payment.created"] },
			})
			expect(
				yield* operations.remove(scope, "square", { id, inputs: settings }, "remove-hook"),
			).toEqual({
				status: "removed",
			})
			expect(sent).toHaveLength(2)
			const remove = sent[1]
			expect(remove).toMatchObject({ method: "DELETE", url: `${collection}/${id}`, body: null })
			for (const request of sent) {
				expect(request.headers.get("authorization")).toBe("Bearer fixture-api-token")
			}
		}),
	)

	it.effect("treats an oversized registration receipt as uncertain", () =>
		Effect.gen(function* () {
			const oversized = outlet({
				create: () => Response.json({ id: 9842, extra: "x".repeat(65_536) }, { status: 201 }),
			})
			expect(yield* oversized.operations.register(scope, "github", input, "large")).toEqual({
				status: "uncertain",
			})
			expect(oversized.sent).toHaveLength(1)
		}),
	)
})

const accountOrigin = "https://events.example.test"
const accountSource = defineService({
	format: 1,
	id: "tenant-hooks",
	name: "Tenant Hooks",
	surfaces: { webhook: { setup: "import" } },
	reference: {
		domain: "events.example.test",
		categories: ["communications"],
		sources: {},
		credentials: {
			api_key: {
				type: "secret",
				label: "API key",
				fields: [{ id: "token", label: "Token", secret: true }],
			},
		},
		surfaces: {
			api: {
				type: "actions",
				base_url: accountOrigin,
				accepts: [
					{ credential: "api_key", send: { header: "Authorization", value: "Bearer {token}" } },
				],
				check: { request: "GET /identity", account: "{tenant}" },
			},
			events: {
				verify: {
					type: "hmac_sha256",
					encoding: "hex",
					header: "X-Test-Signature",
					header_format: "{signature}",
					signed_content: "{body}",
				},
				event_account: "{body.tenant}",
				event_type: "{body.event}",
				types: [{ type: "change" }],
				subscribe: {
					credential: "api_key",
					request: "POST /hooks",
					account_check: true,
					account_input: "tenant",
					response_account: "tenant",
					response_callback_url: "url",
					response_events: "events",
					inputs: [{ id: "tenant", label: "Tenant" }],
					body: { url: "{events_url}", events: "{types}" },
					id: "{id}",
					secret: { from_response: "{secret}" },
					expires_at: "{expiry}",
					renew: { request: "PATCH /hooks/{subscription_id}", response_id: "id" },
					unsubscribe: "DELETE /hooks/{subscription_id}",
				},
			},
		},
	},
})
const accountInput = { url: callback, inputs: { tenant: "tenant-a" }, events: ["change"] }

type Fault =
	| "wrong account"
	| "rotate before write"
	| "replace before delete"
	| "revoke before write"
	| "wrong create receipt"
	| "wrong callback receipt"
	| "wrong event receipt"
const withAccount = Effect.fnUntraced(function* (
	fault?: Fault,
	renew?: () => Response,
	confirmation?: () => Response,
) {
	const db = yield* Effect.acquireRelease(Effect.sync(makeCustodyDatabase), (db) =>
		Effect.sync(db.close),
	)
	const encryption = testCustodyEncryption()
	const custody = makeSecretCustody(
		db.sql,
		{
			replaced: (id) => grants.replaced(id),
			erased: (id) => grants.erased(id),
			sealed: () => grants.sealed(),
		},
		encryption,
	)
	const grants = makeOAuthGrantStore(db.sql, custody, encryption)
	const credential = scope.credential.credential_id
	const auth = {
		type: "static_secret",
		scope: { match: "prefix", targets: [accountOrigin] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	} satisfies CredentialAuth
	custody.put(credential, { auth, token: "fixture-first" }, "create")
	const sent: Array<Request> = []
	const upstream: typeof fetch = async (input) => {
		const request = new Request(input)
		sent.push(request)
		if (request.method === "GET") {
			return confirmation !== undefined && new URL(request.url).pathname !== "/identity"
				? confirmation()
				: Response.json({ tenant: fault === "wrong account" ? "tenant-b" : "tenant-a" })
		}
		if (request.method === "DELETE") {
			return new Response(null, { status: 204 })
		}
		if (request.method === "PATCH" && renew !== undefined) {
			return renew()
		}
		return Response.json(
			{
				id: "hook-1",
				active: false,
				secret: "fixture-signing-secret",
				tenant: fault === "wrong create receipt" ? "tenant-b" : "tenant-a",
				url: fault === "wrong callback receipt" ? "https://wrong.example.com/incoming" : callback,
				events: fault === "wrong event receipt" ? ["extra"] : accountInput.events,
			},
			{ status: 201 },
		)
	}
	const resolver = makeOAuthCredentials(custody, grants, {
		fetch: upstream,
		now: Date.now,
		live: async () => !custody.ended(credential),
		retain: () => {},
	})
	const vault = makeVaultApi(custody, upstream, resolver.resolve)
	const operations = makeInboundSubscription({
		hasCredential: () => Effect.succeed(!custody.ended(credential)),
		authorization: (_, id) => Effect.sync(() => resolver.authorization(id)),
		send: (_, id, request, __, limit, revision) =>
			Effect.promise(() => {
				if (
					(fault === "rotate before write" && request.method === "POST") ||
					(fault === "replace before delete" && request.method === "DELETE")
				) {
					custody.put(credential, { auth, token: "fixture-replacement" }, "replace")
				} else if (fault === "revoke before write" && request.method === "POST") {
					custody.erase(credential)
				}
				return vault(id, request, undefined, revision, limit)
			}),
	})
	return {
		operations,
		sent,
		rotate: () => custody.put(credential, { auth, token: "fixture-replacement" }, "replace"),
	}
})

describe("credential-selected subscription accounts", () => {
	it.effect(
		"reads a signing key only for the current registration and original Vault revision",
		() =>
			Effect.gen(function* () {
				const { reference } = accountSource
				const { events } = reference.surfaces
				const source = defineService({
					...accountSource,
					reference: {
						...reference,
						surfaces: {
							...reference.surfaces,
							events: {
								...events,
								subscribe: {
									...events.subscribe,
									secret: {
										retrieve: {
											request: "GET /hooks/{subscription_id}/signing-key",
											field: "signing.key",
											expect: { "signing.algorithm": "hmac" },
										},
									},
								},
							},
						},
					},
				})
				let algorithm = "other"
				const { operations, rotate, sent } = yield* withAccount(undefined, undefined, () =>
					Response.json({ signing: { key: "fixture-signing-key", algorithm } }),
				)
				const registration = yield* operations.register(scope, source, accountInput, "create-key")
				if (registration.status !== "registered" || registration.id === null) {
					throw new Error("Expected a staged subscription receipt")
				}
				const binding = {
					id: registration.id,
					inputs: accountInput.inputs,
					authorization: registration.authorization,
				}
				expect(
					yield* operations.retrieveSecret(
						scope,
						source,
						binding,
						"retired",
						Effect.succeed(false),
					),
				).toEqual({ status: "refused" })
				expect(sent).toHaveLength(2)
				expect(yield* operations.retrieveSecret(scope, source, binding, "wrong-algorithm")).toEqual(
					{ status: "uncertain" },
				)
				algorithm = "hmac"
				const result = yield* operations.retrieveSecret(scope, source, binding, "correct-key")
				expect(result.status).toBe("retrieved")
				if (result.status === "retrieved") {
					expect(Redacted.value(result.secret)).toBe("fixture-signing-key")
				}
				expect(
					sent.slice(2).map((request) => [request.method, new URL(request.url).pathname]),
				).toEqual([
					["GET", "/hooks/hook-1/signing-key"],
					["GET", "/hooks/hook-1/signing-key"],
				])
				rotate()
				expect(yield* operations.retrieveSecret(scope, source, binding, "rotated")).toEqual({
					status: "refused",
				})
				expect(sent).toHaveLength(4)
			}),
	)

	it.effect("activates only the staged registration through its original Vault revision", () =>
		Effect.gen(function* () {
			const { reference } = accountSource
			const { events } = reference.surfaces
			const source = defineService({
				...accountSource,
				reference: {
					...reference,
					surfaces: {
						...reference.surfaces,
						events: {
							...events,
							subscribe: {
								...events.subscribe,
								activate: {
									create_expect: { active: false },
									request: "PATCH /hooks/{subscription_id}",
									body: { active: true },
									response_id: "id",
									response_callback_url: "url",
									expect: { active: true },
								},
							},
						},
					},
				},
			})
			let active = false
			const { operations, rotate, sent } = yield* withAccount(undefined, () =>
				Response.json({ id: "hook-1", url: callback, active }),
			)
			const registration = yield* operations.register(scope, source, accountInput, "create-staged")
			if (registration.status !== "registered" || registration.id === null) {
				throw new Error("Expected a staged subscription receipt")
			}
			const binding = {
				id: registration.id,
				inputs: accountInput.inputs,
				receiverUrl: callback,
				authorization: registration.authorization,
			}
			expect(
				yield* operations.activate(
					scope,
					source,
					binding,
					"already-revoked",
					Effect.succeed(false),
				),
			).toEqual({ status: "refused" })
			expect(yield* operations.activate(scope, source, binding, "unconfirmed")).toEqual({
				status: "uncertain",
			})
			active = true
			expect(yield* operations.activate(scope, source, binding, "confirmed")).toEqual({
				status: "activated",
			})
			rotate()
			expect(yield* operations.activate(scope, source, binding, "rotated")).toEqual({
				status: "refused",
			})
			expect(sent.map(({ method }) => method)).toEqual(["GET", "POST", "PATCH", "PATCH"])
			for (const request of sent.filter(({ method }) => method === "PATCH")) {
				expect(request.url).toBe(accountOrigin + "/hooks/hook-1")
				expect(request.headers.get("authorization")).toBe("Bearer fixture-first")
				expect(yield* Effect.promise(() => request.json())).toEqual({ active: true })
			}
		}),
	)

	it.effect(
		"reads back bodyless activation through the original Vault revision before accepting it",
		() =>
			Effect.gen(function* () {
				const { reference } = accountSource
				const { events } = reference.surfaces
				const source = defineService({
					...accountSource,
					reference: {
						...reference,
						surfaces: {
							...reference.surfaces,
							events: {
								...events,
								subscribe: {
									...events.subscribe,
									activate: {
										create_expect: { active: false },
										request: "PATCH /hooks/{subscription_id}",
										body: { active: true },
										response_id: "id",
										response_callback_url: "url",
										expect: { active: true },
										confirm: {
											request: "GET /hooks/{subscription_id}",
											acknowledgement_status: 204,
										},
									},
								},
							},
						},
					},
				})
				let acknowledged = 204
				let readback = { id: "hook-1", url: callback, active: true }
				let afterPatch: (() => void) | undefined
				const { operations, sent, rotate } = yield* withAccount(
					undefined,
					() => {
						afterPatch?.()
						return new Response(null, { status: acknowledged })
					},
					() => Response.json(readback),
				)
				const registration = yield* operations.register(
					scope,
					source,
					accountInput,
					"create-for-readback",
				)
				if (registration.status !== "registered" || registration.id === null) {
					throw new Error("Expected a staged subscription receipt")
				}
				const binding = {
					id: registration.id,
					inputs: accountInput.inputs,
					receiverUrl: callback,
					authorization: registration.authorization,
				}
				expect(yield* operations.activate(scope, source, binding, "matching")).toEqual({
					status: "activated",
				})
				readback = { ...readback, url: "https://other.example.com/incoming" }
				expect(yield* operations.activate(scope, source, binding, "wrong-callback")).toEqual({
					status: "uncertain",
				})
				acknowledged = 200
				expect(yield* operations.activate(scope, source, binding, "unexpected-status")).toEqual({
					status: "uncertain",
				})
				acknowledged = 204
				readback = { ...readback, url: callback }
				let pending = true
				afterPatch = () => {
					pending = false
				}
				expect(
					yield* operations.activate(
						scope,
						source,
						binding,
						"retired-before-read",
						Effect.sync(() => pending),
					),
				).toEqual({
					status: "uncertain",
				})
				afterPatch = rotate
				expect(
					(yield* operations.activate(scope, source, binding, "rotated-before-read")).status,
				).not.toBe("activated")
				expect(sent.map(({ method }) => method)).toEqual([
					"GET",
					"POST",
					"PATCH",
					"GET",
					"PATCH",
					"GET",
					"PATCH",
					"PATCH",
					"PATCH",
				])
				for (const request of sent.slice(2)) {
					expect(request.url).toBe(accountOrigin + "/hooks/hook-1")
					expect(request.headers.get("authorization")).toBe("Bearer fixture-first")
				}
			}),
	)

	it.effect("uses the registered receipt ID and waits for explicit cleanup confirmation", () =>
		Effect.gen(function* () {
			const { reference } = accountSource
			const { events } = reference.surfaces
			const source = defineService({
				...accountSource,
				id: "tenant-hooks-confirmed-cleanup",
				reference: {
					...reference,
					surfaces: {
						...reference.surfaces,
						events: {
							...events,
							subscribe: {
								...events.subscribe,
								unsubscribe: "POST /hook-cleanup",
								unsubscribe_body: { hook_id: "{subscription_id}" },
								unsubscribe_expect: { success: true },
								unsubscribe_response_id: "result.hook_id",
							},
						},
					},
				},
			})
			let success = false
			let returnedId = "another-hook"
			const { operations, sent } = outlet({
				targets: [accountOrigin],
				create: () =>
					Response.json({ tenant: "tenant-a", success, result: { hook_id: returnedId } }),
			})
			const cleanup = (callId: string) =>
				operations.remove(
					scope,
					source,
					{ id: "hook-1", inputs: accountInput.inputs },
					callId,
					"fixture-authorization-revision",
				)
			expect(yield* cleanup("first")).toEqual({ status: "uncertain" })
			success = true
			expect(yield* cleanup("mismatched")).toEqual({ status: "uncertain" })
			returnedId = "hook-1"
			expect(yield* cleanup("confirmed")).toEqual({ status: "removed" })
			expect(sent.map(({ method }) => method)).toEqual([
				"GET",
				"POST",
				"GET",
				"POST",
				"GET",
				"POST",
			])
			for (const request of sent.filter(({ method }) => method === "POST")) {
				expect(request.url).toBe(accountOrigin + "/hook-cleanup")
				expect(request.headers.get("authorization")).toBe("Bearer fixture-api-token")
				expect(yield* Effect.promise(() => request.json())).toEqual({ hook_id: "hook-1" })
			}
		}),
	)

	it.effect("extends only the owned subscription with the original Vault revision", () =>
		Effect.gen(function* () {
			const previous = "2026-12-14T10:00:00.000Z"
			const expiresAt = "2026-12-18T10:00:00.000Z"
			let receipt = { id: "hook-1", expiry: expiresAt }
			const { operations, sent, rotate } = yield* withAccount(undefined, () =>
				Response.json(receipt),
			)
			const initial = yield* operations.register(scope, accountSource, accountInput, "create")
			if (initial.status !== "registered" || initial.id === null) {
				throw new Error("Expected a registered subscription")
			}
			const binding = {
				id: initial.id,
				authorization: initial.authorization,
				inputs: accountInput.inputs,
				expiresAt: previous,
				nowMs: Date.parse("2026-12-13T10:00:00.000Z"),
			}
			const renew = (callId: string, current = true) =>
				operations.renew(scope, accountSource, binding, callId, Effect.succeed(current))
			expect(yield* renew("stale", false)).toEqual({ status: "refused" })
			expect(sent.map(({ method }) => method)).toEqual(["GET", "POST"])
			expect(yield* renew("advance")).toEqual({ status: "renewed", expiresAt })
			expect(sent.at(-1)).toMatchObject({
				url: `${accountOrigin}/hooks/${initial.id}`,
				method: "PATCH",
				redirect: "manual",
			})
			expect(sent.at(-1)?.headers.get("authorization")).toBe("Bearer fixture-first")
			receipt = { id: "different-hook", expiry: expiresAt }
			expect(yield* renew("wrong-receipt")).toEqual({ status: "uncertain" })
			receipt = { id: initial.id, expiry: previous }
			expect(yield* renew("stalled-expiry")).toEqual({ status: "uncertain" })
			rotate()
			expect(yield* renew("superseded-credential")).toEqual({ status: "refused" })
			expect(sent.map(({ method }) => method)).toEqual(["GET", "POST", "PATCH", "PATCH", "PATCH"])
		}).pipe(Effect.scoped),
	)

	it.effect("tries a renewal again only when Vault refused it before anything was sent", () =>
		Effect.gen(function* () {
			const revision = "fixture-authorization-revision"
			const message = "The connection could not be checked. Try again."
			const answers: ReadonlyArray<Json> = [
				{ ok: false, message, no_effect: true },
				{ ok: false, message, no_effect: true, reconnect: true },
				{ ok: false, message: "The API did not answer." },
				{ ok: false, message, no_effect: true },
			]
			let calls = 0
			const operations = makeInboundSubscription({
				hasCredential: () => Effect.succeed(true),
				authorization: () => Effect.succeed(revision),
				send: () => Effect.sync(() => answers[calls++] ?? null),
			})
			const renew = operations.renew(
				scope,
				accountSource,
				{
					id: "hook-1",
					authorization: revision,
					inputs: accountInput.inputs,
					expiresAt: "2026-12-14T10:00:00.000Z",
					nowMs: Date.parse("2026-12-13T10:00:00.000Z"),
				},
				"renew",
				Effect.succeed(true),
			)
			expect(yield* renew).toEqual({ status: "unavailable" })
			expect(yield* renew).toEqual({ status: "uncertain" })
			expect(yield* renew).toEqual({ status: "uncertain" })
			expect(calls).toBe(3)
			// A new subscription has no timer that tries again, so the same refusal stays unknown there.
			expect(yield* operations.register(scope, "github", input, "create")).toEqual({
				status: "uncertain",
			})
			expect(calls).toBe(4)
		}),
	)

	it.effect(
		"deletes only after confirmed same-ID deactivation under the original Vault revision",
		() =>
			Effect.gen(function* () {
				const { reference } = accountSource
				const { events } = reference.surfaces
				const source = defineService({
					...accountSource,
					reference: {
						...reference,
						surfaces: {
							...reference.surfaces,
							events: {
								...events,
								subscribe: {
									...events.subscribe,
									deactivate: {
										request: "PATCH /hooks/{subscription_id}/deactivate",
										response_id: "id",
										expect: { active: false },
									},
								},
							},
						},
					},
				})
				let receipt = { id: "different-hook", active: false }
				let rotateOnConfirmation = false
				const { operations, sent, rotate } = yield* withAccount(undefined, () => {
					if (rotateOnConfirmation) {
						rotate()
					}
					return Response.json(receipt)
				})
				const installed = yield* operations.register(scope, source, accountInput, "create")
				if (installed.status !== "registered" || installed.id === null) {
					throw new Error("Expected a registered subscription")
				}
				const binding = { id: installed.id, inputs: accountInput.inputs }
				const remove = (callId: string) =>
					operations.remove(scope, source, binding, callId, installed.authorization)
				const phases = () => sent.slice(2).map(({ method }) => method)
				expect(yield* operations.remove(scope, source, binding, "no-revision")).toEqual({
					status: "refused",
				})
				expect(phases()).toEqual([])
				expect(yield* remove("another-id")).toEqual({ status: "uncertain" })
				expect(phases()).toEqual(["GET", "PATCH"])
				receipt = { id: installed.id, active: true }
				expect(yield* remove("still-active")).toEqual({ status: "uncertain" })
				expect(phases()).toEqual(["GET", "PATCH", "GET", "PATCH"])
				receipt = { id: installed.id, active: false }
				expect(yield* remove("confirmed")).toEqual({ status: "removed" })
				expect(phases()).toEqual(["GET", "PATCH", "GET", "PATCH", "GET", "PATCH", "DELETE"])
				expect(sent.at(-2)?.url).toBe(`${accountOrigin}/hooks/${installed.id}/deactivate`)
				expect(sent.at(-1)?.url).toBe(`${accountOrigin}/hooks/${installed.id}`)
				rotateOnConfirmation = true
				expect(yield* remove("rotated-during-confirmation")).toEqual({ status: "uncertain" })
				expect(phases().slice(7)).toEqual(["GET", "PATCH"])
				expect(
					sent.every((request) => request.headers.get("authorization") === "Bearer fixture-first"),
				).toBe(true)
			}).pipe(Effect.scoped),
	)

	it.effect("refuses cleanup with a new credential revision even for the same account", () =>
		Effect.gen(function* () {
			const { operations, sent, rotate } = yield* withAccount()
			const installed = yield* operations.register(scope, accountSource, accountInput, "create")
			if (installed.status !== "registered") {
				throw new Error("Expected a registered subscription")
			}
			rotate()
			const cleanup = yield* operations.remove(
				scope,
				accountSource,
				{ id: installed.id, inputs: accountInput.inputs },
				"remove",
				installed.authorization,
			)
			expect(cleanup).toEqual({ status: "refused" })
			expect(sent.map(({ method }) => method)).toEqual(["GET", "POST"])
		}).pipe(Effect.scoped),
	)

	for (const fault of [undefined, "replace before delete"] as const) {
		it.effect(fault === undefined ? "creates and deletes with the checked account" : fault, () =>
			Effect.gen(function* () {
				const { operations, sent } = yield* withAccount(fault)
				const installed = yield* operations.register(scope, accountSource, accountInput, "create")
				expect(installed).toMatchObject({ status: "registered", id: "hook-1" })
				const cleanup = yield* operations.remove(
					scope,
					accountSource,
					{ id: "hook-1", inputs: accountInput.inputs },
					"remove",
				)
				expect(cleanup).toEqual({ status: fault === undefined ? "removed" : "uncertain" })
				expect(sent.map(({ method }) => method)).toEqual(
					fault === undefined ? ["GET", "POST", "GET", "DELETE"] : ["GET", "POST", "GET"],
				)
				for (const request of sent) {
					expect(request.headers.get("authorization")).toBe("Bearer fixture-first")
					expect(request.redirect).toBe("manual")
				}
			}).pipe(Effect.scoped),
		)
	}
	for (const { fault, status, methods } of [
		{ fault: "wrong account", status: "refused", methods: ["GET"] },
		{ fault: "rotate before write", status: "uncertain", methods: ["GET"] },
		{ fault: "revoke before write", status: "uncertain", methods: ["GET"] },
		{ fault: "wrong create receipt", status: "uncertain", methods: ["GET", "POST"] },
		{ fault: "wrong callback receipt", status: "uncertain", methods: ["GET", "POST"] },
		{ fault: "wrong event receipt", status: "uncertain", methods: ["GET", "POST"] },
	] as const) {
		it.effect(fault, () =>
			Effect.gen(function* () {
				const { operations, sent } = yield* withAccount(fault)
				expect(yield* operations.register(scope, accountSource, accountInput, "create")).toEqual({
					status,
				})
				expect(sent.map(({ method }) => method)).toEqual(methods)
			}).pipe(Effect.scoped),
		)
	}
})

it.effect("keeps managed poll authorization retryable when Vault is temporarily unavailable", () =>
	Effect.gen(function* () {
		let checks = 0
		let calls = 0
		const expected = "fixture-authorization-revision"
		const operations = makeInboundSubscription({
			hasCredential: () => Effect.succeed(true),
			authorization: () =>
				Effect.suspend(() => {
					checks++
					if (checks === 1) {
						return Effect.die(new Error("Vault is starting"))
					}
					return Effect.succeed(checks < 4 ? expected : "replacement-revision")
				}),
			send: () => Effect.die("Unexpected subscription request"),
			poll: () =>
				Effect.sync(() => {
					calls++
					return { ok: true, items: [], cursor: "next" } as const
				}),
		})
		const read = operations.readPoll(
			scope,
			{ source: "fixture", poll: "changes", settings: {}, inputs: {}, cursor: "saved", nowMs: 0 },
			"fixture-job",
			expected,
			Effect.succeed(true),
		)
		expect(yield* read).toBe("unavailable")
		expect(calls).toBe(0)
		expect(yield* read).toMatchObject({ ok: true, cursor: "next" })
		expect(yield* operations.pollAuthorization(scope, expected)).toBe("allowed")
		expect(yield* read).toBeNull()
		expect(calls).toBe(1)
	}),
)
