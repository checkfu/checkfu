import { expect, it } from "@effect/vitest"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { credentialRefused, staticCredential } from "../src/Connection/CredentialResolver.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { HarnessCallFailed } from "../src/HarnessCall.ts"
import { makeInboundChannelVault } from "../src/Incoming/InboundChannelVault.ts"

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
