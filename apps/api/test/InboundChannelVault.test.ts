import { expect, it } from "@effect/vitest"
import type { ApiAnswer } from "@checkfu/pi/openapi"
import { channelResourceRequests } from "@checkfu/integrations/channel-messages"
import type { ChannelDelivery, ChannelMessage } from "@checkfu/integrations/channel-messages"
import { subscriptionSetup } from "@checkfu/integrations/subscriptions"
import { defineService } from "@checkfu/integrations/validate"
import { CreateInboundChannel } from "@checkfu/sdk/Api"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { credentialRefused, staticCredential } from "../src/Connection/CredentialResolver.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { HarnessCallFailed } from "../src/HarnessCall.ts"
import {
	channelCreation,
	channelRegistration,
	sharedChannelDelivery,
} from "../src/Incoming/CatalogChannels.ts"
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
			const address = { route: space, space, thread: null }
			const captured: Array<string> = []
			let authorization = "fixture-revision"
			let replyAllowed = false
			let receipt = { id: space, is_group: false }
			let rotateAfterRead = false
			const channel = makeInboundChannelVault({
				sendRule: () => Effect.succeed(null),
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

			expect(yield* channel.checkPrivate(scope, "linq", space, "lookup-only")).toBeNull()
			replyAllowed = true
			expect(captured).toEqual([])
			receipt = { id: "other-chat", is_group: false }
			expect(yield* channel.checkPrivate(scope, "linq", space, "bad-receipt")).toBeNull()
			expect(captured.splice(0)).toEqual([`GET ${read}`])
			receipt = { id: space, is_group: false }
			expect(yield* channel.checkPrivate(scope, "linq", space, "setup")).toEqual({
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
			).toEqual({ status: "refused" })
			expect(captured).toEqual([])
			receipt = { id: space, is_group: true }
			expect(yield* channel.reply(bound, "linq", address, "Hello", "group")).toEqual({
				status: "refused",
			})
			expect(captured.splice(0)).toEqual([`GET ${read}`])
			receipt = { id: space, is_group: false }
			expect(yield* channel.reply(bound, "linq", address, "Hello", "reply")).toEqual({
				status: "sent",
				messageId: "reply-fixture",
			})
			expect(captured.splice(0)).toEqual([`GET ${read}`, `POST ${reply}`])
			rotateAfterRead = true
			expect(yield* channel.reply(bound, "linq", address, "Hello", "rotated")).toEqual({
				status: "credential",
			})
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
			sendRule: () => Effect.succeed(null),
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
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toEqual({
			status: "unavailable",
		})
		available = true
		expect(yield* channel.active(bound)).toBe("active")
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toEqual({
			status: "sent",
			messageId: "1750000000.000001",
		})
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
		expect(yield* channel.reply(bound, "slack", address, "Hello", "reply")).toEqual({
			status: "credential",
		})
		expect(captured).toHaveLength(2)
	}),
)

it.effect("checks an installation's bot against one held credential revision", () =>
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
		const bot = "123456"
		let revision = "fixture-revision"
		let rotateAfterIdentity = false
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
				return new Response(null, { status: 404 })
			},
			async (id, url, _signal, expected) =>
				expected === revision
					? staticCredential(custody, id, url)
					: credentialRefused("The selected authorization changed."),
		)
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: (workspace) => Effect.succeed(workspace === scope.workspaceId),
			authorization: () => Effect.succeed(revision),
			send: (credential, request, _, expected) =>
				Effect.promise(() => vault(credential.credential_id, request, undefined, expected)),
			file: () => Effect.die(new Error("Unexpected attachment in identity fixture.")),
		})
		expect(yield* channel.checkPrivate(scope, "telegram", "other", "wrong-bot")).toBeNull()
		expect(captured.splice(0)).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
		expect(yield* channel.checkPrivate(scope, "telegram", bot, "setup")).toEqual({
			authorization: revision,
			identity: bot,
		})
		expect(captured.splice(0)).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
		expect(yield* channel.checkPrivate(scope, "telegram", undefined, "read")).toEqual({
			authorization: revision,
			identity: bot,
		})
		expect(captured.splice(0)).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
		expect(yield* channel.checkPrivate(scope, "whatsapp", undefined, "unnamed")).toBeNull()
		expect(captured).toEqual([])
		rotateAfterIdentity = true
		expect(yield* channel.checkPrivate(scope, "telegram", bot, "revoked")).toBeNull()
		expect(captured).toEqual([`https://api.telegram.org/bot${held.token}/getMe`])
	}),
)

it.effect(
	"requires both the account receipt and the scoped reply address for a signed installation",
	() =>
		Effect.gen(function* () {
			const scope = {
				workspaceId: "workspace-a",
				credential: { vault_id: "vault-a", credential_id: "bot" },
			}
			const target = "106540352242922"
			const api = `https://graph.facebook.com/v27.0/${target}`
			const captured: Array<string> = []
			let responseId = target
			let replyAllowed = false
			let authorization = "fixture-revision"
			let rotateAfterIdentity = false
			let replaceReplyScopeBeforeRevision = false
			const channel = makeInboundChannelVault({
				sendRule: () => Effect.succeed(null),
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
			responseId = target
			expect(yield* channel.checkPrivate(scope, "whatsapp", target, "setup")).toEqual({
				identity: target,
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

it.effect(
	"pins shared conversation replies to the checked account, author and credential revision",
	() =>
		Effect.gen(function* () {
			const scope = {
				workspaceId: "workspace-a",
				credential: { vault_id: "vault-a", credential_id: "reply" },
			}
			const team = "discussion-org"
			const space = "thread=="
			const viewer = "original-reply-author"
			const base = "https://discussion.example.test"
			const read = base + "/lookup"
			const reply = base + "/reply"
			const source = defineService({
				format: 1,
				id: "discussion-fixture",
				name: "Discussion",
				surfaces: {
					webhook: { setup: "import" },
					channel: { protocol: "catalog", maxReplyCharacters: 500 },
				},
				reference: {
					domain: "discussion.example.test",
					categories: ["communications"],
					sources: {},
					credentials: {
						bot: {
							type: "secret",
							label: "Reply token",
							fields: [{ id: "token", label: "Token", secret: true }],
						},
					},
					surfaces: {
						api: {
							type: "graphql",
							base_url: base,
							accepts: [
								{ credential: "bot", send: { header: "Authorization", value: "Bearer {token}" } },
							],
						},
						events: {
							verify: {
								type: "hmac_sha256",
								encoding: "hex",
								header: "X-Signature",
								header_format: "{signature}",
								signed_content: "{body}",
							},
							event_type: "{body.event}",
							event_id: "{body.id}",
							event_account: "{body.organization}",
						},
						channel: {
							shared_conversation: {
								organization: "organization",
								viewer: "author",
								space: "space",
								check: {
									credential: "bot",
									request: "POST /lookup",
									body: { thread: "{address.space}" },
								},
							},
							messages: [
								{
									event: "comment",
									kind: "shared",
									id: "{body.id}",
									space: "{body.thread}",
									sender: "{body.author}",
									text: "{body.text}",
								},
							],
							reply: {
								credential: "bot",
								request: "POST /reply",
								body: { thread: "{address.space}", body: "{text}" },
								id: "{body.id}",
							},
						},
					},
				},
			})
			let revision = "first-revision"
			let route = team
			let author = viewer
			let rotateAfterLookup = false
			let replyStatus = 200
			let replyHasReceipt = true
			let replyRefusal: "no_effect" | "reconnect" | "unanswered" | undefined
			const sent: Array<string> = []
			const replyKeys: Array<string | null> = []
			let blocksReplyKey = false
			const channel = makeInboundChannelVault({
				sendRule: () => Effect.succeed(null),
				hasCredential: (workspace, _, target, options) =>
					Effect.succeed(
						workspace === scope.workspaceId &&
							(target === undefined || target === reply) &&
							(!blocksReplyKey || options?.reservedHeader === undefined),
					),
				authorization: () => Effect.succeed(revision),
				send: (_credential, request, _callId, held) =>
					Effect.sync(() => {
						expect(held).toBe(revision)
						sent.push(request.url)
						if (request.url === reply) {
							replyKeys.push(
								new Headers(request.headers?.map(([name, value]) => [name, value])).get(
									"idempotency-key",
								),
							)
						}
						if (request.url === read && rotateAfterLookup) {
							revision = "replacement"
						}
						if (request.url === reply && replyRefusal !== undefined) {
							return {
								ok: false,
								message: "The reply was not sent.",
								...(replyRefusal === "unanswered" ? {} : { no_effect: true }),
								...(replyRefusal === "reconnect" ? { reconnect: true } : {}),
							} satisfies ApiAnswer
						}
						return {
							ok: true,
							status: request.url === read ? 200 : replyStatus,
							content_type: "application/json",
							location: null,
							...(request.url === reply && replyStatus === 429 ? { retry_after: "7" } : {}),
							body: JSON.stringify(
								request.url === read
									? { organization: route, author, space }
									: replyHasReceipt
										? { id: "accepted-reply" }
										: {},
							),
						} satisfies ApiAnswer
					}),
				file: () => Effect.die(new Error("Unexpected file")),
			})
			const address = { route: team, space, thread: null }
			const target = { identity: team, space }
			route = "other-org"
			expect(yield* channel.checkShared(scope, source, target, "foreign")).toBeNull()
			route = team
			expect(yield* channel.checkShared(scope, source, target, "own")).toEqual({
				identity: viewer,
				authorization: revision,
			})
			expect(sent.splice(0)).toEqual([read, read])
			const bound = { ...scope, authorization: revision }
			author = "other-reply-author"
			expect(
				yield* channel.reply(bound, source, address, "Hello", "different-author", viewer),
			).toEqual({ status: "refused" })
			expect(sent.splice(0)).toEqual([read])
			author = viewer
			const accepted = { status: "sent", messageId: "accepted-reply" }
			expect(yield* channel.reply(bound, source, address, "Hello", "own", viewer)).toEqual(accepted)
			expect(sent.splice(0)).toEqual([read, reply])
			for (const status of [201, 202]) {
				replyStatus = status
				expect(
					yield* channel.reply(bound, source, address, "Hello", String(status), viewer),
				).toEqual(accepted)
				expect(sent.splice(0)).toEqual([read, reply])
			}
			replyHasReceipt = false
			expect(yield* channel.reply(bound, source, address, "Hello", "no-receipt", viewer)).toEqual({
				status: "refused",
			})
			expect(sent.splice(0)).toEqual([read, reply])
			replyStatus = 403
			replyHasReceipt = true
			expect(yield* channel.reply(bound, source, address, "Hello", "denied", viewer)).toEqual({
				status: "refused",
			})
			expect(sent.splice(0)).toEqual([read, reply])

			replyStatus = 429
			expect(yield* channel.reply(bound, source, address, "Hello", "throttled", viewer)).toEqual({
				status: "throttled",
				retryAfterMs: 7000,
			})
			replyStatus = 503
			expect(yield* channel.reply(bound, source, address, "Hello", "down", viewer)).toEqual({
				status: "unavailable",
			})
			replyStatus = 401
			expect(yield* channel.reply(bound, source, address, "Hello", "signed-out", viewer)).toEqual({
				status: "credential",
			})
			expect(sent.splice(0)).toEqual([read, reply, read, reply, read, reply])

			// A reply refused before it was sent is sent again; one that got no answer may have arrived.
			for (const [refusal, status] of [
				["no_effect", "unavailable"],
				["reconnect", "credential"],
				["unanswered", "uncertain"],
			] as const) {
				replyRefusal = refusal
				expect(yield* channel.reply(bound, source, address, "Hello", refusal, viewer)).toEqual({
					status,
				})
			}
			replyRefusal = undefined
			expect(sent.splice(0)).toEqual([read, reply, read, reply, read, reply])

			const rules = source.reference.surfaces.channel
			if (rules === undefined) {
				throw new Error("Expected channel rules in the fixture.")
			}
			const keyed = defineService({
				...source,
				reference: {
					...source.reference,
					surfaces: {
						...source.reference.surfaces,
						channel: { ...rules, reply: { ...rules.reply, idempotency_key: true } },
					},
				},
			})
			replyStatus = 200
			expect(yield* channel.checkShared(scope, keyed, target, "setup-keyed")).toEqual({
				identity: viewer,
				authorization: revision,
			})
			expect(sent.splice(0)).toEqual([read])
			replyKeys.length = 0
			const key = "reply-stable-fixture"
			for (const attempt of ["attempt-1", "attempt-2"]) {
				expect(
					yield* channel.reply(bound, keyed, address, "Hello", attempt, viewer, undefined, key),
				).toEqual(accepted)
			}
			expect(replyKeys).toEqual([key, key])
			expect(sent.splice(0)).toEqual([read, reply, read, reply])
			blocksReplyKey = true
			expect(yield* channel.checkShared(scope, keyed, target, "setup-conflict")).toBeNull()
			expect(sent.splice(0)).toEqual([read])
			expect(
				yield* channel.reply(bound, keyed, address, "Hello", "conflict", viewer, undefined, key),
			).toEqual({ status: "credential" })
			expect(sent.splice(0)).toEqual([read])

			rotateAfterLookup = true
			expect(yield* channel.reply(bound, source, address, "Hello", "rotated", viewer)).toEqual({
				status: "credential",
			})
			expect(sent).toEqual([read])
		}),
)

it("registers a channel's webhook only where the bot credential and a made or held secret suffice", () => {
	expect(channelRegistration("telegram")).toEqual({
		events: ["message"],
		secret: "generated",
		removable: true,
	})
	// Whether a held address can be cleared is the catalog's to say.
	expect(channelRegistration("discord")).toEqual({
		events: ["2"],
		secret: "held",
		removable: subscriptionSetup("discord")?.canRemove,
	})
	expect(channelRegistration("line")).toEqual({
		events: ["message"],
		secret: "held",
		removable: false,
	})
	for (const source of ["slack", "linq", "agentmail", "custom"]) {
		expect(channelRegistration(source)).toBeNull()
	}
	// A webhook that needs a setting the channel does not take is left to the developer.
	const viber = subscriptionSetup("viber")
	expect(channelRegistration("viber")).toEqual(
		viber === null || viber.settings.length > 0
			? null
			: { events: ["message"], secret: "held", removable: viber.canRemove },
	)
})

it("reads what creating a channel takes from the rules the create path follows", () => {
	expect(channelCreation("telegram")).toEqual({
		inputs: [],
		credential: "bot_token",
		registration: "automatic",
		manifest: false,
		create_without_credential: false,
		actions: true,
		typing: true,
		pairing_codes: true,
	})
	expect(channelCreation("discord")).toMatchObject({
		inputs: [],
		credential: "bot_token",
		registration: "automatic",
		typing: false,
		pairing_codes: false,
	})
	expect(channelCreation("line")).toMatchObject({
		inputs: ["signing_secret"],
		credential: "channel_access_token",
		registration: "automatic",
	})
	expect(channelCreation("slack")).toEqual({
		inputs: ["application_id", "signing_secret"],
		credential: "bot_token",
		registration: "manual",
		manifest: true,
		create_without_credential: true,
		actions: true,
		typing: true,
		pairing_codes: true,
	})
	expect(channelCreation("facebook-messenger")?.inputs).toEqual([
		"signing_secret",
		"verification_token",
	])
	expect(channelCreation("github")?.inputs).toEqual(["identity_id", "space", "signing_secret"])
	expect(channelCreation("microsoft-teams")?.inputs).toEqual(["space"])
	expect(channelCreation("custom")).toBeNull()
	expect(channelCreation("viber")).toBeNull()
})

it("admits only signed human messages from the bound shared conversation", () => {
	const channel = { identity_id: "organization==", space: "thread=", bot_user_id: "bot==" }
	const message = {
		id: "comment-1",
		kind: "shared",
		space: channel.space,
		thread: null,
		sender: "human",
		text: "Hello",
	} satisfies ChannelMessage
	const event = {
		proof: "signature",
		account: channel.identity_id,
		messages: [message],
	} satisfies ChannelDelivery
	expect(sharedChannelDelivery(channel, event, message)).toEqual({
		deliveryId: "comment-1",
		thread: channel.space,
	})
	expect(sharedChannelDelivery(channel, { ...event, proof: "shared_token" }, message)).toBeNull()
	expect(sharedChannelDelivery(channel, { ...event, account: "other-org" }, message)).toBeNull()
	for (const wrong of [
		{ ...message, space: "other-thread" },
		{ ...message, thread: "nested" },
		{ ...message, sender: channel.bot_user_id },
		{ ...message, kind: "direct" } as const,
	]) {
		expect(sharedChannelDelivery(channel, event, wrong)).toBeNull()
	}
	const isCoordinate = Schema.is(CreateInboundChannel.fields.space)
	expect(isCoordinate(channel.space)).toBe(true)
	expect(isCoordinate("thread=extra")).toBe(false)
	expect(isCoordinate("a".repeat(256) + "=")).toBe(false)
})

it.effect("governs resource subscription operations through the selected Vault revision", () =>
	Effect.gen(function* () {
		const source = "microsoft-teams"
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "delegated-user" },
		}
		const sender = "8c0a1a67-50ce-4114-bb6c-da9c5dbcf6ca"
		const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b"
		const space = "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2"
		const id = "9f9d1ed0-c9cc-42e7-8d80-a7fc4b0cda3c"
		const nonce = "fixture_validation_".padEnd(48, "x")
		const input = {
			inputs: { team, channel: space },
			callback: `https://receiver.example.test/delivery/${nonce}`,
			lifecycleCallback: `https://receiver.example.test/lifecycle/${nonce}`,
			nonce,
			token: "fixture-separate-client-state",
			sender,
			nowMs: Date.parse("2026-12-09T12:00:00Z"),
			expiresAt: "2026-12-10T12:00:00.000Z",
		}
		const identityUrl = "https://graph.microsoft.com/v1.0/me"
		const collection = "https://graph.microsoft.com/v1.0/subscriptions"
		const item = `${collection}/${id}`
		const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
		const author = "28855b34-27af-4c9d-912e-40af8fd192a6"
		const messageId = "1765285500000"
		const messageUrl = `https://graph.microsoft.com/v1.0/teams/${team}/channels/${encodeURIComponent(space)}/messages/${messageId}`
		const replyUrl = `${messageUrl}/replies`
		const targets = {
			exact: [identityUrl],
			prefixes: [collection, messageUrl.slice(0, messageUrl.lastIndexOf("/"))],
		}
		let revision = "revision-a"
		let wrongReceipt = false
		let rotateOnSend = false
		let rotateDuringIdentityCheck = false
		let allowed = new Set([identityUrl])
		const calls: Array<string> = []
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: (workspaceId, _, destination) =>
				Effect.sync(() => {
					if (destination === identityUrl && rotateDuringIdentityCheck) {
						revision = "revision-c"
					}
					return (
						workspaceId === scope.workspaceId &&
						(destination === undefined || allowed.has(destination))
					)
				}),
			authorization: () => Effect.succeed(revision),
			send: (_, request, _callId, expected) =>
				Effect.sync(() => {
					expect(expected).toBe(revision)
					const { method, url } = request
					calls.push(`${method} ${url}`)
					if (rotateOnSend) {
						revision = "revision-b"
					}
					const body =
						url === identityUrl
							? { id: sender }
							: url === messageUrl
								? {
										id: messageId,
										channelIdentity: { teamId: team, channelId: space },
										from: { user: { id: author } },
										body: { content: "canonical text", contentType: "text" },
										messageType: "message",
										createdDateTime: "2026-12-09T12:00:00.000Z",
										deletedDateTime: null,
										replyToId: null,
									}
								: url === replyUrl
									? {
											id: "1765285500001",
											replyToId: wrongReceipt ? "different" : messageId,
											from: { user: { id: sender, tenantId: tenant } },
										}
									: {
											id,
											creatorId: sender,
											resource: `/teams/${team}/channels/${space}/messages`,
											notificationUrl: input.callback,
											lifecycleNotificationUrl: wrongReceipt
												? input.callback
												: input.lifecycleCallback,
											expirationDateTime: input.expiresAt,
											changeType: "created",
										}
					return {
						ok: true,
						status: method === "DELETE" ? 204 : method === "POST" ? 201 : 200,
						content_type: "application/json",
						location: null,
						body: method === "DELETE" ? "" : JSON.stringify(body),
					} satisfies ApiAnswer
				}),
			file: () => Effect.die(new Error("Unexpected channel attachment lookup.")),
		})
		expect(yield* channel.resource.setup(scope, source, targets, "denied-setup")).toBeNull()
		expect(calls).toEqual([])
		for (const destination of targets.prefixes) {
			allowed.add(destination)
		}
		const setup = yield* channel.resource.setup(scope, source, targets, "scoped-setup")
		expect(setup).toEqual({ identity: sender, authorization: revision })
		expect(calls.splice(0)).toEqual([`GET ${identityUrl}`])
		allowed = new Set([identityUrl])
		const identity = yield* channel.resource.identity(scope, source, "identity")
		expect(identity).toEqual({ identity: sender, authorization: revision })
		const bound = { ...scope, authorization: revision }
		const operation = (action: "create" | "confirm" | "renew" | "remove") =>
			channel.resource.subscription(
				bound,
				source,
				input,
				action === "create" ? { action } : { action, id },
				action,
			)

		expect(yield* operation("create")).toEqual({ status: "ended" })
		expect(calls.splice(0)).toEqual([`GET ${identityUrl}`])
		allowed = new Set([identityUrl, collection, item])
		wrongReceipt = true
		expect(yield* operation("create")).toEqual({ status: "unavailable" })
		wrongReceipt = false
		for (const action of ["create", "confirm", "renew"] as const) {
			expect(yield* operation(action)).toEqual({
				status: "registered",
				receipt: { id, expiresAt: input.expiresAt },
			})
		}
		expect(yield* operation("remove")).toEqual({ status: "removed" })
		rotateOnSend = true
		expect(yield* operation("confirm")).toEqual({ status: "ended" })
		expect(yield* operation("remove")).toEqual({ status: "ended" })
		expect(calls.splice(0)).toEqual([
			`POST ${collection}`,
			`POST ${collection}`,
			`GET ${item}`,
			`PATCH ${item}`,
			`DELETE ${item}`,
			`GET ${item}`,
		])
		revision = bound.authorization
		rotateOnSend = false
		const notifications = new TextEncoder().encode(
			JSON.stringify({
				value: [
					{
						clientState: input.token,
						subscriptionId: id,
						tenantId: tenant,
						changeType: "created",
						resource: `teams('${team}')/channels('${space}')/messages('${messageId}')`,
						resourceData: { id: messageId },
					},
				],
			}),
		)
		const [message] =
			(yield* Effect.promise(() =>
				channelResourceRequests(source, notifications, {
					inputs: input.inputs,
					subscription: id,
					tenant,
					secret: input.token,
				}),
			)) ?? []
		expect(message?.request.url).toBe(messageUrl)
		if (message === undefined) {
			return yield* Effect.die("Expected one authenticated locator.")
		}
		const boundChannel = { inputs: input.inputs, sender, tenant }
		const options = { ...boundChannel, nowMs: input.nowMs, maxAgeMs: 60_000 }
		expect(yield* channel.resource.read(bound, source, message.id, options, "denied")).toEqual({
			status: "ended",
		})
		expect(yield* channel.resource.read(bound, source, "../wrong", options, "invalid")).toEqual({
			status: "ok",
			message: null,
		})
		expect(calls).toEqual([])
		allowed.add(messageUrl)
		expect(yield* channel.resource.read(bound, source, message.id, options, "read")).toEqual({
			status: "ok",
			message: {
				id: messageId,
				sender: author,
				content: "canonical text",
				format: "text",
				occurredAt: input.nowMs,
			},
		})
		expect(
			yield* channel.resource.reply(bound, source, message.id, boundChannel, "reply", "denied"),
		).toEqual({ status: "credential" })
		allowed.add(replyUrl)
		wrongReceipt = true
		expect(
			yield* channel.resource.reply(
				bound,
				source,
				message.id,
				boundChannel,
				"reply",
				"wrong-parent",
			),
		).toEqual({ status: "refused" })
		wrongReceipt = false
		expect(
			yield* channel.resource.reply(
				bound,
				source,
				message.id,
				boundChannel,
				"reply",
				"correct-parent",
			),
		).toEqual({ status: "sent" })
		rotateDuringIdentityCheck = true
		expect(
			yield* channel.resource.reply(bound, source, message.id, boundChannel, "reply", "rotated"),
		).toEqual({ status: "refused" })
		expect(calls).toEqual([
			`GET ${messageUrl}`,
			`GET ${identityUrl}`,
			`POST ${replyUrl}`,
			`GET ${identityUrl}`,
			`POST ${replyUrl}`,
		])
	}),
)

it.effect("recovers a resource registration through bounded Vault-scoped pages", () =>
	Effect.gen(function* () {
		const source = "microsoft-teams"
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "delegated-user" },
			authorization: "revision",
		}
		const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b"
		const space = "19:fixture@thread.tacv2"
		const nonce = "fixture_validation_".padEnd(48, "x")
		const input = {
			inputs: { team, channel: space },
			callback: `https://receiver.example.test/delivery/${nonce}`,
			lifecycleCallback: `https://receiver.example.test/lifecycle/${nonce}`,
			nonce,
			token: "fixture-separate-client-state",
			sender: "8c0a1a67-50ce-4114-bb6c-da9c5dbcf6ca",
			nowMs: Date.parse("2026-12-09T12:00:00Z"),
			expiresAt: "2026-12-10T12:00:00.000Z",
		}
		const collection = "https://graph.microsoft.com/v1.0/subscriptions"
		const next = collection + "?%24skiptoken=A%2B"
		const id = "9f9d1ed0-c9cc-42e7-8d80-a7fc4b0cda3c"
		const receipt = {
			id,
			creatorId: input.sender,
			resource: `/teams/${team}/channels/${space}/messages`,
			changeType: "created",
			notificationUrl: input.callback,
			lifecycleNotificationUrl: input.lifecycleCallback,
			expirationDateTime: input.expiresAt,
		}
		let mode: "success" | "duplicate" | "loop" | "denied" = "success"
		const urls: Array<string> = []
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: (_, __, url) => Effect.succeed(mode !== "denied" || url !== next),
			authorization: () => Effect.succeed(scope.authorization),
			send: (_, request) =>
				Effect.sync(() => {
					expect(request.method).toBe("GET")
					urls.push(request.url)
					const body =
						request.url === collection
							? { value: mode === "duplicate" ? [receipt] : [], "@odata.nextLink": next }
							: { value: [receipt], ...(mode === "loop" ? { "@odata.nextLink": next } : {}) }
					return {
						ok: true,
						status: 200,
						content_type: "application/json",
						body: JSON.stringify(body),
						location: null,
					} satisfies ApiAnswer
				}),
			file: () => Effect.die("Unexpected resource file request."),
		})
		const find = channel.resource.discover(scope, source, input, "find")
		expect(yield* find).toEqual({
			status: "registered",
			receipt: { id, expiresAt: input.expiresAt },
		})
		expect(urls.splice(0)).toEqual([collection, next])
		mode = "duplicate"
		expect(yield* find).toEqual({ status: "unavailable" })
		expect(urls.splice(0)).toEqual([collection, next])
		mode = "loop"
		expect(yield* find).toEqual({ status: "unavailable" })
		expect(urls.splice(0)).toEqual([collection, next])
		mode = "denied"
		expect(yield* find).toEqual({ status: "ended" })
		expect(urls).toEqual([collection])
	}),
)

it.effect("checks a text message number and its reply address without naming a sender", () =>
	Effect.gen(function* () {
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "account" },
		}
		const account = `AC${"0".repeat(32)}`
		const api = `https://api.twilio.com/2010-04-01/Accounts/${account}`
		let replyAllowed = false
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: (_, __, destination) =>
				Effect.succeed(
					destination === undefined ||
						destination.startsWith(`${api}/IncomingPhoneNumbers.json`) ||
						(replyAllowed && destination === `${api}/Messages.json`),
				),
			authorization: () => Effect.succeed("fixture-revision"),
			send: (_, request) =>
				Effect.succeed({
					ok: true,
					status: 200,
					content_type: "application/json",
					location: null,
					body: JSON.stringify({
						next_page_uri: null,
						incoming_phone_numbers: [
							{
								account_sid: account,
								phone_number: new URL(request.url).searchParams.get("PhoneNumber"),
								capabilities: { sms: true },
							},
						],
					}),
				} satisfies ApiAnswer),
			file: () => Effect.die(new Error("Unexpected attachment in text message fixture.")),
		})
		const check = (recipient: string) =>
			channel.checkForm(scope, "twilio", { account, recipient }, `check:${recipient}`)
		expect(yield* check("+15550001111")).toBeNull()
		replyAllowed = true
		for (const recipient of ["+15550001111", "+10000000000", "+10000000001"]) {
			expect(yield* check(recipient)).toEqual({
				identity: account,
				authorization: "fixture-revision",
			})
		}
	}),
)

it.effect("sends a typing indication only on a channel that defines one", () =>
	Effect.gen(function* () {
		const bound = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "bot" },
			authorization: "fixture-revision",
		}
		const captured: Array<string> = []
		let accepted = true
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: () => Effect.succeed(true),
			authorization: () => Effect.succeed(bound.authorization),
			send: (_, request) =>
				Effect.sync(() => {
					captured.push(`${request.method} ${request.url} ${request.body}`)
					return {
						ok: true,
						status: 200,
						content_type: "application/json",
						location: null,
						body: JSON.stringify({ ok: accepted, result: accepted }),
					} satisfies ApiAnswer
				}),
			file: () => Effect.die(new Error("Unexpected attachment in the typing fixture.")),
		})
		const address = { space: "654321", thread: null }
		expect(yield* channel.typing(bound, "telegram", address, undefined, "typing")).toBe(true)
		expect(captured.splice(0)).toEqual([
			"POST https://api.telegram.org/sendChatAction chat_id=654321&action=typing",
		])
		accepted = false
		expect(yield* channel.typing(bound, "telegram", address, undefined, "refused")).toBe(false)
		expect(captured.splice(0)).toHaveLength(1)
		expect(
			yield* channel.typing(bound, "slack", { space: "D1", thread: null }, undefined, "none"),
		).toBe(false)
		expect(captured).toEqual([])
		const answered = { space: "15550001111", thread: null, route: "1234567890" }
		expect(yield* channel.typing(bound, "whatsapp", answered, undefined, "no-message")).toBe(false)
		expect(captured).toEqual([])
		yield* channel.typing(bound, "whatsapp", answered, "wamid.A1", "message")
		expect(captured).toEqual([
			'POST https://graph.facebook.com/v27.0/1234567890/messages {"messaging_product":"whatsapp","status":"read","typing_indicator":{"type":"text"},"message_id":"wamid.A1"}',
		])
	}),
)

it.effect.each([
	["token_revoked", "credential"],
	["account_inactive", "credential"],
	["not_in_channel", "absent"],
	["channel_not_found", "absent"],
	["msg_too_long", "refused"],
	["constructor", "refused"],
] as const)("reads Slack's %s as %s, for text and for buttons", ([error, status]) =>
	Effect.gen(function* () {
		const channel = makeInboundChannelVault({
			sendRule: () => Effect.succeed(null),
			hasCredential: () => Effect.succeed(true),
			authorization: () => Effect.succeed("held"),
			send: () =>
				Effect.succeed({
					ok: true,
					status: 200,
					content_type: "application/json",
					location: null,
					body: JSON.stringify({ ok: false, error }),
				} satisfies ApiAnswer),
			file: () => Effect.die(new Error("No file is read.")),
		})
		const scope = {
			workspaceId: "workspace-a",
			credential: { vault_id: "vault-a", credential_id: "bot" },
			authorization: "held",
		}
		const address = { route: "T1", space: "C1", thread: null }
		const buttons = { text: "Approve?", actions: [{ id: "y", label: "Approve" }] }
		for (const content of ["Hello", buttons]) {
			expect(yield* channel.reply(scope, "slack", address, content, "reply")).toEqual({ status })
		}
	}),
)
