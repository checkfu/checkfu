import { expect, it } from "@effect/vitest"
import type { ApiAnswer } from "@checkfu/harnesses/openapi"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { credentialRefused, staticCredential } from "../src/Connection/CredentialResolver.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { HarnessCallFailed } from "../src/HarnessCall.ts"
import { makeInboundChannelVault } from "../src/Incoming/InboundChannelVault.ts"

it.effect(
	"checks the same private resource with the held credential before binding and replying",
	() =>
		Effect.gen(function* () {
			const scope = {
				workspaceId: "workspace-a",
				credential: { vault_id: "vault-a", credential_id: "bot" },
			}
			const space = "15fc5a73-aace-49f4-b303-8ee70851eb7e"
			const read = `https://api.linqapp.com/api/partner/v3/chats/${space}`
			const reply = `${read}/messages`
			const target = { identity: space, space }
			const address = { route: space, space, thread: null }
			const captured: Array<string> = []
			let authorization = "fixture-revision"
			let replyAllowed = false
			let receipt = { id: space, is_group: false }
			let rotateAfterRead = false
			const channel = makeInboundChannelVault({
				hasCredential: (workspaceId, _, destination) =>
					Effect.succeed(
						workspaceId === scope.workspaceId &&
							(destination === undefined ||
								destination === read ||
								(replyAllowed && destination === reply)),
					),
				authorization: () => Effect.succeed(authorization),
				send: (_, request, _callId, revision) =>
					Effect.sync(() => {
						expect(revision).toBe(authorization)
						captured.push(`${request.method} ${request.url}`)
						if (request.method === "GET" && rotateAfterRead) {
							authorization = "changed"
						}
						return {
							ok: true,
							status: 200,
							content_type: "application/json",
							location: null,
							body: JSON.stringify(
								request.method === "GET" ? receipt : { message: { id: "reply-fixture" } },
							),
						} satisfies ApiAnswer
					}),
				file: () => Effect.die(new Error("Unexpected attachment in resource receipt fixture.")),
			})

			expect(yield* channel.checkPrivate(scope, "linq", target, "lookup-only")).toBeNull()
			replyAllowed = true
			expect(
				yield* channel.checkPrivate(scope, "linq", { ...target, space: "other-chat" }, "foreign"),
			).toBeNull()
			expect(captured).toEqual([])
			receipt = { id: "other-chat", is_group: false }
			expect(yield* channel.checkPrivate(scope, "linq", target, "bad-receipt")).toBeNull()
			expect(captured.splice(0)).toEqual([`GET ${read}`])
			receipt = { id: space, is_group: false }
			expect(yield* channel.checkPrivate(scope, "linq", target, "setup")).toEqual({
				identity: space,
				authorization,
			})
			expect(captured.splice(0)).toEqual([`GET ${read}`])

			const bound = { ...scope, authorization }
			expect(
				yield* channel.reply(
					bound,
					"linq",
					{ ...address, route: "other-chat" },
					"Hello",
					"wrong-route",
				),
			).toBe(false)
			expect(captured).toEqual([])
			receipt = { id: space, is_group: true }
			expect(yield* channel.reply(bound, "linq", address, "Hello", "group")).toBe(false)
			expect(captured.splice(0)).toEqual([`GET ${read}`])
			receipt = { id: space, is_group: false }
			expect(yield* channel.reply(bound, "linq", address, "Hello", "reply")).toBe(true)
			expect(captured.splice(0)).toEqual([`GET ${read}`, `POST ${reply}`])
			rotateAfterRead = true
			expect(yield* channel.reply(bound, "linq", address, "Hello", "rotated")).toBe(false)
			expect(captured).toEqual([`GET ${read}`])
		}),
)

it.effect("distinguishes an unavailable Vault revision from replacement and revocation", () =>
	Effect.gen(function* () {
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "bot" },
		}
		const held = {
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://slack.com/api"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			} satisfies CredentialAuth,
			token: "xoxb-local-channel-test",
		}
		let present = true
		let available = true
		let revision = "fixture-revision"
		const captured: Array<Request> = []
		const custody = { read: () => (present ? held : null), ended: () => !present }
		const vault = makeVaultApi(
			custody,
			async (request) => {
				const call = new Request(request)
				captured.push(call)
				return call.url.endsWith("/auth.test")
					? Response.json({ ok: true, team_id: "TLOCAL", user_id: "UBOT", bot_id: "BLOCAL" })
					: Response.json({ ok: true, ts: "1750000000.000001" })
			},
			async (id, url, _signal, expected) =>
				expected === revision
					? staticCredential(custody, id, url)
					: credentialRefused("The selected authorization changed."),
		)
		const channel = makeInboundChannelVault({
			hasCredential: (workspace) => Effect.succeed(present && workspace === scope.workspaceId),
			authorization: () =>
				available
					? Effect.succeed(revision)
					: Effect.fail(new HarnessCallFailed({ cause: "fixture transport outage" })),
			send: (credential, request, _, expected) =>
				Effect.promise(() => vault(credential.credential_id, request, undefined, expected)),
			file: () => Effect.die(new Error("Unexpected attachment in text-only fixture.")),
		})
		const checked = yield* channel.check(scope, "slack", "setup")
		expect(checked).toEqual({
			authorization: revision,
			installation: { team: "TLOCAL", botUser: "UBOT" },
		})
		const bound = { ...scope, authorization: revision }
		const address = { space: "DLOCAL", thread: "1750000000.000001" }
		available = false
		expect(yield* channel.active(bound)).toBe("unavailable")
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toBe(false)
		available = true
		expect(yield* channel.active(bound)).toBe("active")
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toBe(true)
		expect(captured.map((request) => request.url)).toEqual([
			"https://slack.com/api/auth.test",
			"https://slack.com/api/chat.postMessage",
		])
		expect(
			captured.every((request) => request.headers.get("authorization") === `Bearer ${held.token}`),
		).toBe(true)
		revision = "other-revision"
		expect(yield* channel.active(bound)).toBe("ended")
		present = false
		expect(yield* channel.active(bound)).toBe("ended")
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toBe(false)
		expect(captured).toHaveLength(2)
	}),
)

it.effect("checks a private conversation against one held credential revision", () =>
	Effect.gen(function* () {
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "private-bot" },
		}
		const held = {
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.telegram.org/"] },
				send: { type: "path_prefix", prefix: "/bot{token}" },
			} satisfies CredentialAuth,
			token: "123456:fixture-token",
		}
		const target = { identity: "123456", space: "654321" }
		let revision = "fixture-revision"
		let rotateAfterIdentity = false
		let conversation = { id: 654_321, type: "private" }
		const captured: Array<string> = []
		const custody = { read: () => held, ended: () => false }
		const vault = makeVaultApi(
			custody,
			async (input) => {
				const request = new Request(input)
				captured.push(request.url)
				expect(request.redirect).toBe("manual")
				expect(request.headers.has("authorization")).toBe(false)
				if (request.url.endsWith("/getMe")) {
					if (rotateAfterIdentity) {
						revision = "rotated"
					}
					return Response.json({ ok: true, result: { id: 123_456, is_bot: true } })
				}
				return Response.json({ ok: true, result: conversation })
			},
			async (id, url, _signal, expected) =>
				expected === revision
					? staticCredential(custody, id, url)
					: credentialRefused("The selected authorization changed."),
		)
		const channel = makeInboundChannelVault({
			hasCredential: (workspace) => Effect.succeed(workspace === scope.workspaceId),
			authorization: () => Effect.succeed(revision),
			send: (credential, request, _, expected) =>
				Effect.promise(() => vault(credential.credential_id, request, undefined, expected)),
			file: () => Effect.die(new Error("Unexpected attachment in identity fixture.")),
		})
		expect(
			yield* channel.checkPrivate(scope, "telegram", { ...target, identity: "other" }, "wrong-bot"),
		).toBeNull()
		expect(captured.splice(0)).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
		expect(yield* channel.checkPrivate(scope, "telegram", target, "setup")).toEqual({
			authorization: revision,
			identity: target.identity,
		})
		expect(captured.splice(0)).toEqual([
			`https://api.telegram.org/bot${held.token}/getMe`,
			`https://api.telegram.org/bot${held.token}/getChat?chat_id=${target.space}`,
		])
		conversation = { id: 654_322, type: "private" }
		expect(yield* channel.checkPrivate(scope, "telegram", target, "other-chat")).toBeNull()
		expect(captured.splice(0)).toHaveLength(2)
		rotateAfterIdentity = true
		expect(yield* channel.checkPrivate(scope, "telegram", target, "revoked")).toBeNull()
		expect(captured).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
	}),
)

it.effect(
	"requires both the account receipt and the scoped reply address for a signed conversation",
	() =>
		Effect.gen(function* () {
			const scope = {
				workspaceId: "workspace-a",
				credential: { vault_id: "vault-a", credential_id: "bot" },
			}
			const target = { identity: "106540352242922", space: "US.13491208655302741918" }
			const api = `https://graph.facebook.com/v27.0/${target.identity}`
			const captured: Array<string> = []
			let responseId = target.identity
			let replyAllowed = false
			let authorization = "fixture-revision"
			let rotateAfterIdentity = false
			let replaceReplyScopeBeforeRevision = false
			const channel = makeInboundChannelVault({
				hasCredential: (workspace, _, destination) =>
					Effect.succeed(
						workspace === scope.workspaceId &&
							(destination === undefined || (replyAllowed && destination === api + "/messages")),
					),
				authorization: () =>
					Effect.sync(() => {
						if (replaceReplyScopeBeforeRevision) {
							replyAllowed = false
							authorization = "lookup-only"
						}
						return authorization
					}),
				send: (_, request, _callId, revision) =>
					Effect.sync(() => {
						expect(revision).toBe(authorization)
						expect(request.method).toBe("GET")
						expect(request.headers).toEqual([])
						captured.push(request.url)
						if (rotateAfterIdentity) {
							authorization = "rotated"
						}
						return {
							ok: true,
							status: 200,
							content_type: "application/json",
							location: null,
							body: JSON.stringify({ id: responseId }),
						} satisfies ApiAnswer
					}),
				file: () => Effect.die(new Error("Unexpected attachment in identity fixture.")),
			})
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "denied-reply")).toBeNull()
			expect(captured).toEqual([])
			replyAllowed = true
			expect(
				yield* channel.checkPrivate(
					{ ...scope, workspaceId: "other" },
					"whatsapp",
					target,
					"wrong-workspace",
				),
			).toBeNull()
			expect(captured).toEqual([])
			responseId = "106540352242921"
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "wrong-account")).toBeNull()
			expect(captured.splice(0)).toEqual([api])
			responseId = target.identity
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "setup")).toEqual({
				identity: target.identity,
				authorization,
			})
			expect(captured.splice(0)).toEqual([api])
			replaceReplyScopeBeforeRevision = true
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "lookup-only")).toBeNull()
			expect(captured.splice(0)).toEqual([api])
			replaceReplyScopeBeforeRevision = false
			replyAllowed = true
			rotateAfterIdentity = true
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "rotation")).toBeNull()
			expect(captured).toEqual([api])
		}),
)
