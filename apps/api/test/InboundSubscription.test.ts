import { describe, expect, it } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeInboundSubscription } from "../src/Incoming/InboundSubscription.ts"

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
	create = () => Response.json({ id: 9842 }, { status: 201 }),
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
		send: (_, credential, request, __, limit) =>
			Effect.promise(() => vault(credential, request, undefined, undefined, limit)),
	})
	return { sent, operations }
}

describe("catalog webhook subscription dispatch", () => {
	it.effect("creates and removes a library-built repository hook through Vault", () =>
		Effect.gen(function* () {
			const { sent, operations } = outlet()
			const installed = yield* operations.register(scope, "github", input, "create-hook")
			expect(installed).toEqual({
				status: "registered",
				id: "9842",
				expiresAt: null,
				secret: null,
			})
			const [post] = sent
			expect(post?.url).toBe("https://api.github.com/repos/checkfu-fixture/sample/hooks")
			expect(post?.method).toBe("POST")
			expect(post?.redirect).toBe("manual")
			expect(post?.headers.get("authorization")).toBe("Bearer fixture-api-token")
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
