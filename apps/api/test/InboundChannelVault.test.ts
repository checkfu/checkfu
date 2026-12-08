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
