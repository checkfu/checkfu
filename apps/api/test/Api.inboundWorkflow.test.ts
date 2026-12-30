import { signedWebhookHeaders } from "./workerd/AutomationTriggerFixtures.ts"
import { createHmac, generateKeyPairSync, sign } from "node:crypto"
import quickbooks from "@checkfu/integrations/services/quickbooks"
import googleChat from "@checkfu/integrations/services/google-chat"
import teams from "@checkfu/integrations/services/microsoft-teams"
import {
	channelSigningKeys,
	fakeService,
	signedChannelDelivery,
	signedRequest,
} from "@checkfu/integrations/testing"
import type { ChannelSigningKeys } from "@checkfu/integrations/testing"
import type { WebhookRequest } from "@checkfu/integrations/webhooks"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import {
	channelBridgeOptions,
	readChannelBridgeReply,
	signChannelBridgeMessage,
} from "@checkfu/sdk/ChannelBridge"
import * as Callback from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ObjectHost, ObjectState } from "alchemy/Workers/ObjectHost"
import type { ObjectImpl, Stub } from "alchemy/Workers/ObjectHost"
import { storageCallbacks } from "alchemy/Workers/StorageCallbacks"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Tracer from "effect/Tracer"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it, vi } from "vitest"
import type { JsonObject } from "effect/Schema"
import { MAX_CHANNEL_SENDER_VAULTS } from "@checkfu/sdk/Api"
import type { InboundChannel } from "@checkfu/sdk/Api"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { Harness, MAX_MESSAGE_TEXT_LENGTH, SessionId } from "@checkfu/domain/Session"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import * as Mac from "effect/crypto/Mac"
import { makeVaultCatalogPoll } from "../src/Connection/VaultCatalogPoll.ts"
import { CatalogCredentialNetwork } from "../src/Http/VaultsHandlers.ts"
import { sessionChannelMessage } from "../src/Incoming/SessionChannelMessages.ts"
import { sessionConnectionRequest } from "../src/Incoming/SessionConnectionRequests.ts"
import { TokenSigningTest } from "../src/Session/TokenSigning.ts"
import { WebhookSigningMasterKeyTest } from "../src/Webhooks/WebhookSigning.ts"
import type { SentChannelMessage } from "../src/Workspace/ChannelMessageTool.ts"
import type { ConnectionLink } from "../src/Workspace/ConnectionRequestTool.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { ChannelNetwork, Inbound } from "../src/Incoming/Inbound.ts"
import { InboundChannels, InboundChannelsLive } from "../src/Incoming/InboundChannels.ts"
import {
	InboundChannelVault,
	makeInboundChannelVault,
} from "../src/Incoming/InboundChannelVault.ts"
import type { ChannelSendOutcome } from "../src/Incoming/InboundChannelVault.ts"
import { InboundObjectsLive } from "../src/Incoming/InboundObjects.ts"
import { InboundSecrets } from "../src/Incoming/InboundSecrets.ts"
import {
	InboundSubscription,
	makeInboundSubscription,
} from "../src/Incoming/InboundSubscription.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeMemoryObjectStorage } from "../src/MemoryObjectStorage.ts"
import {
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "./helpers/ApiHarness.ts"

const callbackHost = Effect.gen(function* () {
	const storage = makeMemoryObjectStorage()
	const alarm = yield* Ref.make<number | null>(null)
	const mutex = yield* Semaphore.make(1)
	const scope = yield* Scope.Scope
	const runtime = yield* RuntimeContext
	const callbacks = storageCallbacks(storage, {
		set: (at) => Ref.set(alarm, at),
		get: Ref.get(alarm),
	})
	const state = ObjectState.of({
		storage,
		exclusive: mutex.withPermits(1),
		waitUntil: (effect) => Effect.asVoid(Effect.forkDetach(effect)),
	})
	const build = (implementation: ObjectImpl) =>
		implementation.pipe(
			Effect.provide(callbacks.callbacks),
			Effect.provideService(ObjectState, state),
			Effect.provideService(RuntimeContext, runtime),
			Effect.provideService(Scope.Scope, scope),
			Effect.map((methods) => methods as Stub),
		)
	return {
		build,
		storage,
		fire: callbacks.fire,
		callbacks: callbacks.callbacks,
		layer: Layer.succeed(ObjectHost, {
			declare: (_name, implementation) =>
				Effect.map(build(implementation), (methods) => ({ getByName: () => methods })),
		}),
	}
})

it(
	"gives each private conversation of a shared-token installation its own session and reply, and admits only listed senders",
	{ timeout: 90_000 },
	async () => {
		const inputs: Array<string> = []
		const replies: Array<{ readonly space: string; readonly thread: string | null }> = []
		const typed: Array<string | undefined> = []
		let showTyping = () => {}
		const typingShown = new Promise<void>((resolve) => {
			showTyping = resolve
		})
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			inputs.push(text)
			await typingShown
			return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					let active = true
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: () => Effect.die("Unexpected resource identity check."),
										setup: () => Effect.die("Unexpected resource setup check."),
										subscription: () => Effect.die("Unexpected resource subscription operation."),
										discover: () => Effect.die("Unexpected resource subscription discovery."),
										read: () => Effect.die("Unexpected resource message read."),
										reply: () => Effect.die("Unexpected resource message reply."),
									},
									checkShared: () => Effect.die("Unexpected shared conversation check."),
									checkForm: () => Effect.die("Unexpected form channel check."),
									readForm: () => Effect.die("Unexpected form message read."),
									replyForm: () => Effect.die("Unexpected form message reply."),
									check: () => Effect.succeed(null),
									checkCustom: () => Effect.succeed(null),
									tokenSigner: () => Effect.die("Unexpected token signer lookup."),
									call: () => Effect.die("Unexpected credential call."),
									post: () => Effect.die("Unexpected credential call."),
									checkPrivate: (_, __, identity) =>
										Effect.succeed(
											identity === undefined || identity === "123456"
												? { identity: "123456", authorization: "private-revision" }
												: null,
										),
									active: () => Effect.succeed(active ? "active" : "ended"),
									file: () =>
										Effect.die(new Error("Unexpected attachment in the private fixture.")),
									typing: (_, __, ___, message) =>
										Effect.sync(() => {
											typed.push(message)
											showTyping()
											return false
										}),
									update: () => Effect.die(new Error("Unexpected message update.")),
									reply: (scope, _, address) =>
										Effect.sync(() => {
											expect(scope.authorization).toBe("private-revision")
											replies.push(address)
											return { status: "sent" } as const
										}),
								}),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const create = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						const created = (yield* Effect.promise(() => response.json())) as {
							id: string
							path: string
						}
						expect(response.status, JSON.stringify(created)).toBe(201)
						return created
					})
					const agent = yield* create("/v1/agents", {
						name: "Private channel agent",
						model: "gpt-4o-mini",
					})
					const environment = yield* create("/v1/environments", {
						name: "Private channel environment",
					})
					const memory = yield* create("/v1/memory_stores", { name: "Private channel memory" })
					const secret = "fixture-private-callback-token"
					const target = {
						type: "telegram",
						agent_id: agent.id,
						environment_id: environment.id,
						identity_id: "123456",
						signing_secret: secret,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						resources: [{ type: "memory_store", memory_store_id: memory.id }],
					}
					expect(
						(yield* api("POST", "/v1/inbound_channels", { ...target, team_id: "unexpected" }))
							.status,
					).toBe(400)
					expect(
						(yield* api("POST", "/v1/inbound_channels", { ...target, space: "654321" })).status,
					).toBe(400)
					const writable = yield* api("POST", "/v1/inbound_channels", {
						...target,
						resources: [
							{ type: "artifact", artifact_id: `art_${"0".repeat(32)}`, access: "read_write" },
						],
					})
					expect(writable.status).toBe(400)
					expect(yield* Effect.promise(() => writable.text())).toContain(
						"mount the artifact read_only",
					)
					const byRef = yield* api("POST", "/v1/inbound_channels", {
						...target,
						resources: [
							{
								type: "github_repository",
								url: "https://github.com/acme/api",
								checkout: { type: "branch", name: "refs/heads/main" },
							},
						],
					})
					expect(byRef.status).toBe(400)
					expect(yield* Effect.promise(() => byRef.text())).toContain(
						"a branch name without refs/heads/",
					)
					expect(
						(yield* api("POST", "/v1/inbound_channels", {
							...target,
							senders: { type: "listed", ids: [] },
						})).status,
					).toBe(400)
					// The bot check reads the installation, so identity_id is not carried by hand.
					const { identity_id: _, ...unnamed } = target
					const binding = yield* create("/v1/inbound_channels", {
						...unnamed,
						senders: { type: "listed", ids: ["654321", "654322"] },
					})
					expect(binding).not.toHaveProperty("has_session_inputs")
					expect(binding).toMatchObject({ identity_id: "123456", bot_user_id: "123456" })
					const detail = yield* api("GET", `/v1/inbound_channels/${binding.id}`)
					const listedChannels = yield* api("GET", "/v1/inbound_channels")
					const channel = yield* Effect.promise(() => detail.json())
					const channels = yield* Effect.promise(() => listedChannels.json())
					expect(channel).toMatchObject({ id: binding.id, has_session_inputs: true })
					expect(channels).toMatchObject({ data: [{ id: binding.id, has_session_inputs: true }] })
					for (const view of [channel, channels]) {
						expect(JSON.stringify(view)).not.toContain(memory.id)
						expect(JSON.stringify(view)).not.toContain(secret)
					}
					// https://core.telegram.org/bots/api#update
					const post = ({
						id = 1,
						chat = 654_321,
						kind = "private",
						topic,
						token = secret,
					}: { id?: number; chat?: number; kind?: string; topic?: number; token?: string } = {}) =>
						sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							body: {
								update_id: id,
								message: {
									message_id: id,
									chat: { id: chat, type: kind },
									from: { id: chat },
									text: `Private message ${id}`,
									message_thread_id: topic,
								},
							},
							headers: { "x-telegram-bot-api-secret-token": token },
						})
					expect((yield* post({ token: "bad-private-secret" })).status).toBe(401)
					for (const candidate of [{ kind: "group" }, { topic: 9 }, { chat: 654_323 }]) {
						const response = yield* post(candidate)
						expect(yield* Effect.promise(() => response.json())).toEqual({ status: "ignored" })
					}
					expect((yield* post()).status).toBe(200)
					expect((yield* post()).status).toBe(200)
					const other = yield* post({ chat: 654_322 })
					expect(yield* Effect.promise(() => other.json())).toEqual({ status: "accepted" })
					const advance = host.fire
					yield* advance.pipe(
						Effect.repeat({
							times: 45,
							schedule: Schedule.spaced("150 millis"),
							until: () => replies.length === 2,
						}),
					)
					expect(inputs).toEqual(["Private message 1", "Private message 1"])
					expect(typed.length).toBeGreaterThan(0)
					for (const message of typed) {
						expect(["654321:1", "654322:1"]).toContain(message)
					}
					expect(replies.toSorted((left, right) => left.space.localeCompare(right.space))).toEqual([
						{ space: "654321", thread: null },
						{ space: "654322", thread: null },
					])
					const listed = yield* api("GET", `/v1/inbound_channels/${binding.id}/conversations`)
					const conversations = (yield* Effect.promise(() => listed.json())) as {
						readonly data: ReadonlyArray<{ readonly id: string; readonly session_id: string }>
					}
					expect(new Set(conversations.data.map(({ session_id }) => session_id)).size).toBe(2)
					// A conversation's session names its channel and space, and its metadata leads back to both.
					for (const conversation of conversations.data) {
						const opened = yield* api("GET", `/v1/sessions/${conversation.session_id}`)
						const named = (yield* Effect.promise(() => opened.json())) as {
							readonly title: string | null
							readonly metadata: Readonly<Record<string, string>>
						}
						expect(["telegram · 654321", "telegram · 654322"]).toContain(named.title)
						expect(named.metadata).toEqual({
							inbound_channel_id: binding.id,
							channel_conversation_id: conversation.id,
						})
					}
					const found = yield* api("GET", `/v1/sessions?metadata=inbound_channel_id=${binding.id}`)
					expect(
						(
							(yield* Effect.promise(() => found.json())) as {
								readonly data: ReadonlyArray<{ readonly id: string }>
							}
						).data
							.map(({ id }) => id)
							.toSorted(),
					).toEqual(conversations.data.map(({ session_id }) => session_id).toSorted())
					const sessionId = conversations.data[0]?.session_id
					expect(sessionId).toBeDefined()
					const mounted = yield* api("GET", `/v1/sessions/${sessionId}/resources`)
					expect(yield* Effect.promise(() => mounted.json())).toMatchObject({
						data: [{ type: "memory_store", memory_store_id: memory.id }],
					})
					const eventsOf = Effect.fnUntraced(function* (query = "") {
						const response = yield* api("GET", `/v1/inbound_channels/${binding.id}/events${query}`)
						expect(response.status).toBe(200)
						return (yield* Effect.promise(() => response.json())) as {
							readonly data: ReadonlyArray<{
								readonly id: string
								readonly outcome: string
								readonly reason?: string
								readonly sender?: string
								readonly session_id?: string
							}>
							readonly next_page: string | null
						}
					})
					const logged = yield* eventsOf()
					expect(logged.next_page).toBeNull()
					expect(
						logged.data
							.toReversed()
							.map(({ outcome, reason, sender }) => [outcome, reason, sender]),
					).toEqual([
						["ignored", "not_covered", "654321"],
						["ignored", "not_covered", "654321"],
						["ignored", "sender_not_admitted", "654323"],
						["received", undefined, "654321"],
						["deduplicated", undefined, "654321"],
						["received", undefined, "654322"],
						["replied", undefined, undefined],
						["replied", undefined, undefined],
					])
					expect(new Set(logged.data.slice(0, 2).map(({ session_id }) => session_id))).toEqual(
						new Set(conversations.data.map(({ session_id }) => session_id)),
					)
					expect(JSON.stringify(logged)).not.toContain("Private message")
					const newest = yield* eventsOf("?limit=3")
					expect(newest.data).toEqual(logged.data.slice(0, 3))
					expect(newest.next_page).toBe(logged.data[2]?.id)
					expect((yield* eventsOf(`?limit=3&page=${newest.next_page}`)).data).toEqual(
						logged.data.slice(3, 6),
					)
					const tested = yield* api("POST", `/v1/inbound_channels/${binding.id}/test`, {
						text: "Dry run",
					})
					expect(tested.status).toBe(200)
					const run = (yield* Effect.promise(() => tested.json())) as {
						readonly session_id: string
					}
					expect(run).toMatchObject({
						type: "session_run",
						status: "completed",
						text: "Reply to Dry run",
					})
					expect(conversations.data.map(({ session_id }) => session_id)).not.toContain(
						run.session_id,
					)
					const trialSession = yield* api("GET", `/v1/sessions/${run.session_id}`)
					expect(yield* Effect.promise(() => trialSession.json())).toMatchObject({
						title: `Test of channel ${binding.id}`,
						metadata: { inbound_channel_id: binding.id, channel_test: "true" },
					})
					const trial = yield* api("GET", `/v1/sessions/${run.session_id}/resources`)
					expect(yield* Effect.promise(() => trial.json())).toMatchObject({
						data: [{ type: "memory_store", memory_store_id: memory.id }],
					})
					yield* advance
					expect(replies).toHaveLength(2)
					expect((yield* eventsOf()).data).toEqual(logged.data)
					const update = (body: unknown) => api("POST", `/v1/inbound_channels/${binding.id}`, body)
					expect((yield* update({ senders: { type: "listed", ids: [] } })).status).toBe(400)
					expect((yield* update({ agent_id: `agent_${"0".repeat(24)}` })).status).toBe(404)
					const successor = yield* create("/v1/agents", {
						name: "Successor channel agent",
						model: "gpt-4o-mini",
					})
					const updated = yield* update({ agent_id: successor.id, senders: { type: "any" } })
					expect(updated.status).toBe(200)
					const changed = {
						id: binding.id,
						agent_id: successor.id,
						environment_id: environment.id,
						senders: { type: "any" },
					}
					expect(yield* Effect.promise(() => updated.json())).toMatchObject(changed)
					const read = yield* api("GET", `/v1/inbound_channels/${binding.id}`)
					expect(yield* Effect.promise(() => read.json())).toMatchObject(changed)
					const unlisted = yield* post({ id: 3, chat: 654_323 })
					expect(yield* Effect.promise(() => unlisted.json())).toEqual({ status: "accepted" })
					expect((yield* post({ id: 4 })).status).toBe(200)
					yield* advance.pipe(
						Effect.repeat({
							times: 45,
							schedule: Schedule.spaced("150 millis"),
							until: () => replies.length === 4,
						}),
					)
					expect(replies).toHaveLength(4)
					const relisted = yield* api("GET", `/v1/inbound_channels/${binding.id}/conversations`)
					const reopened = (yield* Effect.promise(() => relisted.json())) as typeof conversations
					expect(reopened.data).toHaveLength(3)
					const before = new Set(conversations.data.map(({ session_id }) => session_id))
					const opened = reopened.data.filter(({ session_id }) => !before.has(session_id))
					expect(opened).toHaveLength(2)
					for (const { session_id } of opened) {
						const session = yield* api("GET", `/v1/sessions/${session_id}`)
						expect(yield* Effect.promise(() => session.json())).toMatchObject({
							agent: { id: successor.id },
						})
					}
					const sessionInput = {
						agent: agent.id,
						environment_id: environment.id,
						resources: target.resources,
					}
					const direct = yield* create("/v1/sessions", sessionInput)
					const resources = yield* api("GET", `/v1/sessions/${direct.id}/resources`)
					expect(yield* Effect.promise(() => resources.json())).toMatchObject({
						data: target.resources,
					})

					expect((yield* api("POST", `/v1/memory_stores/${memory.id}/archive`)).status).toBe(200)
					const refused = yield* api("POST", "/v1/sessions", sessionInput)
					expect(refused.status).toBe(409)
					expect(yield* Effect.promise(() => refused.json())).toMatchObject({
						error: { code: "resource_archived", resource_id: memory.id },
					})
					expect((yield* post({ id: 6, chat: 654_324 })).status).toBe(200)
					const failure = yield* advance.pipe(
						Effect.andThen(eventsOf()),
						Effect.repeat({
							times: 45,
							schedule: Schedule.spaced("150 millis"),
							until: (events) => events.data[0]?.outcome === "failed",
						}),
					)
					expect(failure.data[0]).toMatchObject({
						outcome: "failed",
						reason: "session_unavailable",
					})

					active = false
					expect((yield* post({ id: 5 })).status).toBe(200)
					yield* advance
					expect(inputs).toHaveLength(5)
					expect(replies).toHaveLength(4)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"registers a repository webhook once and routes and revokes catalog-signed deliveries",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		const { layer, closeAll } = makePiDurableTestLayer(() =>
			Promise.reject(new Error("An end-only workflow should not call a model.")),
		)
		const test = Effect.gen(function* () {
			const host = yield* callbackHost
			const inFlight = yield* Deferred.make<void>()
			const reply = yield* Deferred.make<void>()
			const releaseAfterRevoke = yield* Deferred.make<void>()
			const startedBeforeRevoke = yield* Deferred.make<void>()
			const sent: Array<{ readonly method: string; readonly url: string; readonly body?: string }> =
				[]
			let authorization = "fixture-registration-v1"
			const operations = makeInboundSubscription({
				hasCredential: (_, credential) =>
					Effect.succeed(credential.credential_id === "vcrd_111111111111111111111111"),
				authorization: () => Effect.sync(() => authorization),
				send: (_, _id, request, __, ___, revision) =>
					Effect.gen(function* () {
						expect(revision).toBe(authorization)
						sent.push(request)
						if (request.method === "DELETE") {
							return { ok: true, status: 204, body: "", content_type: null, location: null }
						}
						const destination = new URL(request.url)
						const submitted = JSON.parse(request.body ?? "{}") as {
							url?: string
							config?: { url?: string }
							events?: ReadonlyArray<string>
							event_types?: Readonly<Record<string, boolean>>
						}
						if (destination.hostname === "api.typeform.com") {
							const tag = destination.pathname.startsWith("/forms/mismatched-fixture/")
								? "other-webhook"
								: destination.pathname.split("/").at(-1)
							return {
								ok: true,
								status: 200,
								body: JSON.stringify({
									id: "fixture-receipt",
									tag,
									url: submitted.url,
									event_types: submitted.event_types,
									enabled: true,
									verify_ssl: true,
								}),
								content_type: "application/json",
								location: null,
							}
						}
						if (request.body?.includes('"pull_request"') === true) {
							return {
								ok: true,
								status: 201,
								body: '{"id":999}',
								content_type: null,
								location: null,
							}
						}
						const id = sent.length
						yield* Deferred.succeed(id === 1 ? inFlight : startedBeforeRevoke, undefined)
						yield* Deferred.await(id === 1 ? reply : releaseAfterRevoke)
						return {
							ok: true,
							status: 201,
							body: JSON.stringify({
								id,
								config: { url: submitted.config?.url },
								events: submitted.events,
							}),
							content_type: "application/json",
							location: null,
						}
					}),
			})
			const inboundContext = yield* Layer.build(
				InboundObjectsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(InboundSubscription, {
							origin: "https://hooks.example.com",
							operations,
						}),
						Layer.succeed(InboundSecrets, {
							seal: (id, value) => Effect.succeed(`${id}/${value}`),
							open: (id, value) => Effect.succeed(value.slice(id.length + 1)),
						}),
					]),
				),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(Inbound, Context.get(inboundContext, Inbound)),
			)
			const request = <A>(
				method: string,
				path: string,
				body?: unknown,
				headers: Record<string, string> = {},
			) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, {
						method,
						path,
						headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
						...(body === undefined ? {} : { body }),
					})
					return {
						status: response.status,
						body: (yield* Effect.promise(() => response.json())) as A,
					}
				})
			const create = <A extends { readonly id: string }>(path: string, body: unknown, key = path) =>
				request<A>("POST", path, body, { "idempotency-key": `subscription-test-${key}` }).pipe(
					Effect.map(({ status, body }) => {
						expect(status, JSON.stringify(body)).toBe(201)
						return body
					}),
				)
			const agent = yield* create("/v1/agents", { name: "Webhook listener", model: "gpt-4o-mini" })
			const environment = yield* create("/v1/environments", { name: "Repository events" })
			const automation = yield* create("/v1/automations", {
				name: "Record repository issues",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Record issue." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			const newBinding = (key: string) =>
				create<{ readonly id: string; readonly path: string; readonly signing_secret: string }>(
					"/v1/inbound_bindings",
					{
						type: "github",
						automation_id: automation.id,
						repository_id: "42",
						event: "issues.opened",
					},
					key,
				)
			const binding = yield* newBinding("binding-a")
			const path = `/v1/inbound_bindings/${binding.id}`
			const registration = {
				credential: {
					vault_id: "vlt_111111111111111111111111",
					credential_id: "vcrd_111111111111111111111111",
				},
				events: ["issues"],
				inputs: { owner: "fixture", repo: "events" },
			}
			expect(
				yield* request("POST", path + "/subscription", {
					...registration,
					credential: {
						...registration.credential,
						credential_id: "vcrd_222222222222222222222222",
					},
				}),
			).toMatchObject({ status: 400 })
			expect(
				yield* request("POST", path + "/subscription", {
					...registration,
					events: ["pull_request"],
				}),
			).toMatchObject({ status: 400 })
			expect(sent).toHaveLength(0)
			const first = yield* Effect.forkScoped(request("POST", path + "/subscription", registration))
			yield* Deferred.await(inFlight)
			expect(yield* request("POST", path + "/subscription", registration)).toMatchObject({
				status: 200,
				body: { subscription: "registering" },
			})
			expect(sent).toHaveLength(1)
			yield* Deferred.succeed(reply, undefined)
			const installed = yield* Fiber.join(first)
			expect(installed).toMatchObject({ status: 200, body: { subscription: "registered" } })
			expect(JSON.stringify(installed)).not.toContain(binding.signing_secret)
			expect(sent[0]).toMatchObject({
				method: "POST",
				url: "https://api.github.com/repos/fixture/events/hooks",
			})
			expect(JSON.parse(sent[0]?.body ?? "null")).toMatchObject({
				config: { url: "https://hooks.example.com" + binding.path, secret: binding.signing_secret },
			})
			const event = {
				action: "opened",
				repository: { id: 42, full_name: "fixture/events" },
				issue: { number: 123 },
			}
			const signature = createHmac("sha256", binding.signing_secret)
				.update(JSON.stringify(event))
				.digest("hex")
			const delivery = () =>
				request("POST", binding.path, event, { "x-hub-signature-256": "sha256=" + signature })
			const accepted = yield* delivery()
			expect(accepted).toMatchObject({
				status: 200,
				body: { run_id: expect.stringMatching(/^arun_/u) },
			})
			// The workflow decides later whether the run starts a session, so the answer names only the run.
			expect(accepted.body).not.toHaveProperty("session_id")
			expect(yield* request("DELETE", path)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(yield* request("DELETE", path)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(yield* delivery()).toMatchObject({ status: 404 })
			expect(sent[1]).toMatchObject({
				method: "DELETE",
				url: "https://api.github.com/repos/fixture/events/hooks/1",
			})

			const second = yield* newBinding("binding-b")
			const secondPath = `/v1/inbound_bindings/${second.id}`
			const racing = yield* Effect.forkScoped(
				request("POST", secondPath + "/subscription", registration),
			)
			yield* Deferred.await(startedBeforeRevoke)
			expect(yield* request("DELETE", secondPath)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "uncertain" },
			})
			yield* Deferred.succeed(releaseAfterRevoke, undefined)
			expect(yield* Fiber.join(racing)).toMatchObject({ status: 404 })
			expect(yield* request("DELETE", secondPath)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(sent.map(({ method }) => method)).toEqual(["POST", "DELETE", "POST", "DELETE"])
			expect(sent[3]?.url).toBe("https://api.github.com/repos/fixture/events/hooks/3")

			const catalogInput = {
				type: "webhook",
				automation_id: automation.id,
				catalog_source: "typeform",
				event: "form_response",
				source_account: "form-fixture",
			}
			for (const invalid of [
				{ ...catalogInput, catalog_source: "not-in-the-catalog" },
				{ ...catalogInput, event: undefined },
				{ ...catalogInput, event: "unlisted_event" },
			]) {
				expect(
					yield* request("POST", "/v1/inbound_bindings", invalid, {
						"idempotency-key": `invalid-catalog-${invalid.catalog_source}-${invalid.event ?? "no-event"}`,
					}),
				).toMatchObject({
					status: 400,
				})
			}
			const catalogBinding = yield* create<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				catalogInput,
				"catalog-typeform",
			)
			expect(catalogBinding).toMatchObject({
				type: "webhook",
				catalog_source: "typeform",
				event: "form_response",
				needs_signing_secret: true,
			})
			const catalogPath = `/v1/inbound_bindings/${catalogBinding.id}`
			const formSecret = "fixture-signing-secret-checkfu"
			const payload = {
				event_id: "typeform-event-fixture",
				event_type: "form_response",
				form_response: { form_id: "form-fixture" },
			}
			const signPayload = (body: typeof payload) =>
				"sha256=" + createHmac("sha256", formSecret).update(JSON.stringify(body)).digest("base64")
			const postForm = (body: typeof payload, signature = signPayload(body)) =>
				request<{ readonly run_id: string }>("POST", catalogBinding.path, body, {
					"typeform-signature": signature,
				})
			expect(yield* postForm(payload)).toMatchObject({ status: 401 })
			const installedSecret = yield* request("PUT", catalogPath + "/signing_secret", {
				signing_secret: formSecret,
			})
			expect(installedSecret).toMatchObject({ status: 200, body: { needs_signing_secret: false } })
			expect(JSON.stringify(installedSecret.body)).not.toContain(formSecret)
			const wrongAccount = { ...payload, form_response: { form_id: "another-form" } }
			expect(yield* postForm(wrongAccount, signPayload(payload))).toMatchObject({ status: 401 })
			expect(yield* postForm(wrongAccount)).toMatchObject({
				status: 200,
				body: { status: "ignored" },
			})
			expect(yield* postForm({ ...payload, event_type: "another-event" })).toMatchObject({
				status: 200,
				body: { status: "ignored" },
			})
			const received = yield* postForm(payload)
			expect(received).toMatchObject({
				status: 200,
				body: { run_id: expect.stringMatching(/^arun_/u) },
			})
			expect(yield* postForm(payload)).toEqual(received)
			const catalogRun = {
				id: received.body.run_id,
				incoming: { source: "webhook", catalog_source: "typeform", event: "form_response" },
			}
			expect(yield* request("GET", "/v1/automation_runs/" + catalogRun.id)).toMatchObject({
				status: 200,
				body: catalogRun,
			})
			expect(yield* request("GET", "/v1/automation_runs")).toMatchObject({
				status: 200,
				body: { data: expect.arrayContaining([expect.objectContaining(catalogRun)]) },
			})
			expect(yield* request("DELETE", catalogPath)).toMatchObject({ status: 200 })
			expect(yield* postForm(payload)).toMatchObject({ status: 404 })
			const audit = yield* request<{
				readonly data: ReadonlyArray<{
					readonly action: string
					readonly resource_id: string
					readonly detail: unknown
				}>
			}>("GET", "/v1/audit?limit=100")
			const auditOf = (id: string) =>
				audit.body.data
					.filter(({ resource_id }) => resource_id === id)
					.map(({ action, detail }) => ({ action, detail }))
					.toReversed()
			expect(auditOf(binding.id)).toEqual([
				{
					action: "inbound_binding.created",
					detail: { type: "github", automation_id: automation.id },
				},
				{ action: "inbound_binding.revoked", detail: {} },
			])
			expect(auditOf(second.id).map(({ action }) => action)).toEqual([
				"inbound_binding.created",
				"inbound_binding.revoked",
			])
			expect(auditOf(catalogBinding.id).map(({ action }) => action)).toEqual([
				"inbound_binding.created",
				"inbound_binding.signing_secret_set",
				"inbound_binding.revoked",
			])
			expect(JSON.stringify(audit.body)).not.toContain(formSecret)
			expect(JSON.stringify(audit.body)).not.toContain(binding.signing_secret)

			const automated = yield* create<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				catalogInput,
				"catalog-typeform-vault",
			)
			const automatedPath = `/v1/inbound_bindings/${automated.id}`
			const typeformRegistration = {
				credential: registration.credential,
				events: ["form_response"],
				inputs: { form_id: "form-fixture" },
			}
			expect(
				yield* request("POST", automatedPath + "/subscription", {
					...typeformRegistration,
					inputs: { ...typeformRegistration.inputs, form_id: "another-form" },
				}),
			).toMatchObject({ status: 400 })
			expect(
				yield* request("POST", automatedPath + "/subscription", {
					...typeformRegistration,
					inputs: { ...typeformRegistration.inputs, tag: "existing-third-party-webhook" },
				}),
			).toMatchObject({ status: 400 })
			expect(sent).toHaveLength(4)
			const autoRegistered = yield* request(
				"POST",
				automatedPath + "/subscription",
				typeformRegistration,
			)
			expect(autoRegistered).toMatchObject({
				status: 200,
				body: { subscription: "registered", needs_signing_secret: false },
			})
			const requestBody = JSON.parse(sent[4]?.body ?? "null") as {
				url: string
				secret: string
				event_types: unknown
			}
			expect(sent[4]).toMatchObject({
				method: "PUT",
				url: `https://api.typeform.com/forms/form-fixture/webhooks/${automated.id}`,
			})
			expect(requestBody).toMatchObject({
				url: "https://hooks.example.com" + automated.path,
				secret: expect.stringMatching(/^whsec_/u),
				event_types: { form_response: true, form_response_partial: false },
			})
			expect(JSON.stringify(autoRegistered.body)).not.toContain(requestBody.secret)
			expect(
				yield* request("PUT", automatedPath + "/signing_secret", { signing_secret: formSecret }),
			).toMatchObject({ status: 409 })
			expect(yield* request("POST", automatedPath + "/subscription", typeformRegistration)).toEqual(
				autoRegistered,
			)
			expect(sent).toHaveLength(5)
			const autoSignature = createHmac("sha256", requestBody.secret)
				.update(JSON.stringify(payload))
				.digest("base64")
			const autoDelivery = () =>
				request("POST", automated.path, payload, {
					"typeform-signature": "sha256=" + autoSignature,
				})
			expect(yield* autoDelivery()).toMatchObject({
				status: 200,
				body: { run_id: expect.stringMatching(/^arun_/u) },
			})
			expect(yield* request("DELETE", automatedPath)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "removed" },
			})
			expect(sent[5]).toMatchObject({
				method: "DELETE",
				url: `https://api.typeform.com/forms/form-fixture/webhooks/${automated.id}`,
			})
			expect(yield* autoDelivery()).toMatchObject({ status: 404 })

			const unconfirmed = yield* create<{ readonly id: string }>(
				"/v1/inbound_bindings",
				{ ...catalogInput, source_account: "mismatched-fixture" },
				"catalog-typeform-unconfirmed",
			)
			const unconfirmedPath = `/v1/inbound_bindings/${unconfirmed.id}`
			expect(
				yield* request("PUT", unconfirmedPath + "/signing_secret", { signing_secret: formSecret }),
			).toMatchObject({ status: 200 })
			expect(
				yield* request("POST", unconfirmedPath + "/subscription", {
					...typeformRegistration,
					inputs: { form_id: "mismatched-fixture" },
				}),
			).toMatchObject({ status: 200, body: { subscription: "uncertain" } })
			expect(yield* request("DELETE", unconfirmedPath)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "uncertain" },
			})
			expect(sent).toHaveLength(7)

			const rotated = yield* create<{ readonly id: string }>(
				"/v1/inbound_bindings",
				catalogInput,
				"rotated-registration",
			)
			const rotatedPath = `/v1/inbound_bindings/${rotated.id}`
			const beforeRotation = yield* request(
				"POST",
				rotatedPath + "/subscription",
				typeformRegistration,
			)
			expect(beforeRotation).toMatchObject({ status: 200, body: { subscription: "registered" } })
			expect(JSON.stringify(beforeRotation.body)).not.toContain(authorization)
			expect(sent).toHaveLength(8)
			authorization = "fixture-registration-v2"
			expect(yield* request("DELETE", rotatedPath)).toMatchObject({
				status: 200,
				body: { subscription_cleanup: "uncertain" },
			})
			expect(yield* request("GET", rotatedPath)).toMatchObject({ status: 404 })
			expect(sent).toHaveLength(8)

			const options = {
				signature_header: "X-Fixture-HMAC",
				signature_prefix: "sha256=",
				algorithm: "hmac_sha256",
				encoding: "hex",
				id_path: "delivery.id",
				event_path: "delivery.event",
			}
			const customInput = {
				type: "webhook",
				automation_id: automation.id,
				event: "task.changed",
				verification: { kind: "hmac_header", options },
			}
			expect(
				yield* request(
					"POST",
					"/v1/inbound_bindings",
					{ ...customInput, catalog_source: "typeform" },
					{ "idempotency-key": "invalid-custom-webhook" },
				),
			).toMatchObject({ status: 400 })
			const { id_path: _, ...unidentified } = options
			for (const [kind, wrong, reason] of [
				[
					"hmac_header",
					{ ...options, header: "X-Fixture-HMAC" },
					'Unknown option "header". The options of hmac_header are event_path, id_path, signature_header, algorithm, encoding, key_encoding, signature_prefix, timestamp_header, timestamp_prefix, timestamp_separator, timestamp_tolerance.',
				],
				[
					"hmac_header",
					{ ...options, algorithm: "sha256" },
					"algorithm: enter a supported value, one of hmac_sha256, hmac_sha1, hmac_sha512",
				],
				[
					"hmac_header",
					unidentified,
					"id_path: enter the path of the delivery ID in the JSON body, such as data.id",
				],
				["shared_token", { id_path: "id" }, "token_header: enter a value"],
			] as const) {
				expect(
					yield* request("POST", "/v1/inbound_bindings", {
						...customInput,
						verification: { kind, options: wrong },
					}),
				).toMatchObject({
					status: 400,
					body: { error: { message: `verification.options: ${reason}` } },
				})
			}
			const custom = yield* create<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				customInput,
				"custom-webhook",
			)
			expect(custom).toMatchObject({ verification_kind: "hmac_header", needs_signing_secret: true })
			const customPath = `/v1/inbound_bindings/${custom.id}`
			const customSecret = "fixture-secret-for-private-hmac"
			const signed = {
				delivery: { id: "hmac-delivery", event: "task.changed" },
				message: "A task changed.",
			}
			const customSignature = (body: typeof signed, secret = customSecret) =>
				"sha256=" + createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex")
			const postCustom = (body: typeof signed, signature = customSignature(body)) =>
				request("POST", custom.path, body, { "X-Fixture-HMAC": signature })
			expect(yield* postCustom(signed)).toMatchObject({ status: 401 })
			const saved = yield* request("PUT", customPath + "/signing_secret", {
				signing_secret: customSecret,
			})
			expect(saved).toMatchObject({ status: 200, body: { needs_signing_secret: false } })
			expect(JSON.stringify(saved.body)).not.toContain(customSecret)
			expect(
				yield* postCustom({ ...signed, message: "Altered." }, customSignature(signed)),
			).toMatchObject({
				status: 401,
			})
			expect(
				yield* postCustom({ ...signed, delivery: { ...signed.delivery, event: "task.removed" } }),
			).toMatchObject({ status: 200, body: { status: "ignored" } })
			const customRun = yield* postCustom(signed)
			expect(customRun).toMatchObject({
				status: 200,
				body: { run_id: expect.stringMatching(/^arun_/u) },
			})
			expect(yield* postCustom(signed)).toEqual(customRun)
			const rotatedSecret = "fixture-rotated-private-hmac-key"
			expect(
				yield* request("PUT", customPath + "/signing_secret", { signing_secret: rotatedSecret }),
			).toMatchObject({ status: 200 })
			expect(yield* postCustom(signed)).toMatchObject({ status: 401 })
			expect(yield* request("DELETE", customPath)).toMatchObject({ status: 200 })
			expect(yield* postCustom(signed, customSignature(signed, rotatedSecret))).toMatchObject({
				status: 404,
			})

			const sharedToken = "fixture-private-webhook-token"
			const tokenBinding = yield* create<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					automation_id: automation.id,
					event: "task.changed",
					verification: {
						kind: "shared_token",
						options: {
							token_header: "X-Fixture-Token",
							id_path: "delivery.id",
							event_path: "delivery.event",
						},
					},
				},
				"custom-shared-token",
			)
			expect(tokenBinding).toMatchObject({
				verification_scheme: "shared_token",
				needs_signing_secret: true,
			})
			expect(tokenBinding).not.toHaveProperty("verification_kind")
			const tokenPath = `/v1/inbound_bindings/${tokenBinding.id}`
			const tokenHeaders = { "X-Fixture-Token": sharedToken }
			const tokenBody = { delivery: { id: "token-delivery", event: "task.changed" } }
			expect(yield* request("POST", tokenBinding.path, tokenBody, tokenHeaders)).toMatchObject({
				status: 401,
			})
			const savedToken = yield* request("PUT", tokenPath + "/signing_secret", {
				signing_secret: sharedToken,
			})
			expect(savedToken).toMatchObject({ status: 200, body: { needs_signing_secret: false } })
			expect(JSON.stringify(savedToken.body)).not.toContain(sharedToken)
			expect(
				yield* request("POST", tokenBinding.path, tokenBody, { "X-Fixture-Token": "wrong" }),
			).toMatchObject({
				status: 401,
			})
			expect(yield* request("POST", tokenBinding.path, {}, tokenHeaders)).toMatchObject({
				status: 401,
			})
			expect(
				yield* request(
					"POST",
					tokenBinding.path,
					{ delivery: { ...tokenBody.delivery, event: "task.removed" } },
					tokenHeaders,
				),
			).toMatchObject({ status: 200, body: { status: "ignored" } })
			const tokenRun = yield* request("POST", tokenBinding.path, tokenBody, tokenHeaders)
			expect(tokenRun).toMatchObject({
				status: 200,
				body: { run_id: expect.stringMatching(/^arun_/u) },
			})
			expect(yield* request("POST", tokenBinding.path, tokenBody, tokenHeaders)).toEqual(tokenRun)
			const replacementToken = "fixture-replacement-webhook-token"
			expect(
				yield* request("PUT", tokenPath + "/signing_secret", { signing_secret: replacementToken }),
			).toMatchObject({ status: 200 })
			expect(yield* request("POST", tokenBinding.path, tokenBody, tokenHeaders)).toMatchObject({
				status: 401,
			})
			const replacementHeaders = { "X-Fixture-Token": replacementToken }
			expect(yield* request("POST", tokenBinding.path, tokenBody, replacementHeaders)).toEqual(
				tokenRun,
			)
			expect(yield* request("DELETE", tokenPath)).toMatchObject({ status: 200 })
			expect(
				yield* request("POST", tokenBinding.path, tokenBody, replacementHeaders),
			).toMatchObject({
				status: 404,
			})
			const manual = yield* create<{
				readonly id: string
				readonly path: string
				readonly signing_secret: string
			}>("/v1/inbound_bindings", { type: "webhook", automation_id: automation.id }, "plain-webhook")
			const manualBody = { text: "New item" }
			const deliver = (id: string) =>
				Effect.gen(function* () {
					const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000)
					return yield* request(
						"POST",
						manual.path,
						manualBody,
						signedWebhookHeaders(manual.signing_secret, id, timestamp, JSON.stringify(manualBody)),
					)
				})
			const target = `/v1/automations/${automation.id}`
			const endpoint = `/v1/inbound_bindings/${manual.id}`
			expect((yield* request("POST", target + "/pause")).status).toBe(200)
			expect((yield* request("POST", manual.path, manualBody)).status).toBe(401)
			expect(yield* deliver("first")).toMatchObject({
				status: 409,
				body: { error: "This automation is paused." },
			})
			expect((yield* request("GET", endpoint)).body).toMatchObject({ automation_status: "paused" })
			expect((yield* request("POST", target + "/unpause")).status).toBe(200)
			const resumed = yield* deliver("first")
			expect(resumed.status).toBe(200)
			expect(yield* deliver("first")).toEqual(resumed)
			expect((yield* request("POST", target + "/pause")).status).toBe(200)
			expect(yield* deliver("first")).toEqual(resumed)
			expect((yield* deliver("second")).status).toBe(409)
			expect((yield* request("POST", target + "/unpause")).status).toBe(200)
			expect((yield* request("POST", target + "/archive")).status).toBe(200)
			expect((yield* deliver("third")).status).toBe(404)
			expect((yield* request("GET", endpoint)).body).toMatchObject({
				automation_status: "archived",
			})
			expect((yield* request("GET", "/v1/inbound_bindings")).body).toMatchObject({
				data: expect.arrayContaining([
					expect.objectContaining({ id: manual.id, automation_status: "archived" }),
				]),
			})
		})
		try {
			await Effect.runPromise(test.pipe(Effect.provide(layer), Effect.scoped))
		} finally {
			await closeAll()
		}
	},
)

it("uses the original Vault revision for persisted subscription timers", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(() =>
		Promise.reject(new Error("Subscription renewal should not call a model.")),
	)
	const hour = 60 * 60 * 1000
	const due = Date.parse("2026-12-09T09:00:00.000Z")
	const expiresAt = new Date(due + hour).toISOString()
	const advanced = new Date(due + 7 * 24 * hour).toISOString()
	const id = "inb_000000000000000000000001"
	const attempt = "hook_first_attempt"
	const credential = { vault_id: "fixture-vault", credential_id: "fixture-credential" }
	let now = due - 1
	const test = Effect.gen(function* () {
		const host = yield* callbackHost
		const sent: Array<{ method: string; url: string; revision: string | undefined }> = []
		let revision = "original-vault-revision"
		const checking = yield* Deferred.make<void>()
		const resumeCheck = yield* Deferred.make<void>()
		let holdAuthorization = false
		let authorizationDown = false
		// The credential check that fails, counted from the next one.
		let credentialDown = 0
		const operations = makeInboundSubscription({
			hasCredential: (_, selected) =>
				Effect.suspend(() => {
					credentialDown -= 1
					return credentialDown === 0
						? Effect.die(new Error("The workspace is unavailable."))
						: Effect.succeed(selected.credential_id === credential.credential_id)
				}),
			authorization: () =>
				Effect.gen(function* () {
					if (authorizationDown) {
						authorizationDown = false
						return yield* Effect.die(new Error("The session host is unavailable."))
					}
					if (holdAuthorization) {
						holdAuthorization = false
						yield* Deferred.succeed(checking, undefined)
						yield* Deferred.await(resumeCheck)
					}
					return revision
				}),
			send: (_, __, request, ___, _limit, expected) =>
				Effect.sync(() => {
					sent.push({ method: request.method, url: request.url, revision: expected })
					return {
						ok: true,
						status: 200,
						body: JSON.stringify({ expirationTime: advanced }),
						content_type: "application/json",
						location: null,
					}
				}),
		})
		const persistedTimer = yield* Callback.makeCallback(
			"renewInboundSubscription",
			(_job: { id: string; attempt: string; expiresAt: string }) => Effect.void,
		).pipe(Effect.provide(host.callbacks))
		const binding = {
			type: "catalog_webhook",
			catalog_source: "airtable",
			account: null,
			sealed: "stored-signing-key",
			registration: {
				status: "registered",
				id: "achFixture",
				config: { credential, inputs: { baseId: "appFixture" }, events: ["ping"] },
				startedAt: due - 3 * hour,
				receiverUrl: "https://hooks.example.com/v1/incoming/" + id,
				attempt,
				expiresAt,
				authorization: revision,
			},
		}
		yield* host.storage.put(`binding:${id}`, binding)
		yield* host.storage.put(`route:${id}`, {
			automation_id: "aut_000000000000000000000001",
			event: "ping",
		})
		yield* persistedTimer.schedule(id, { at: due, payload: { id, attempt, expiresAt } })
		const context = yield* Layer.build(
			InboundObjectsLive.pipe(
				Layer.provide([
					host.layer,
					Layer.succeed(InboundSubscription, { origin: "https://hooks.example.com", operations }),
					Layer.succeed(InboundSecrets, {
						seal: (_, value) => Effect.succeed(value),
						open: (_, value) => Effect.succeed(value),
					}),
				]),
			),
		)
		const inbound = Context.get(context, Inbound)!
		yield* host.fire
		expect(sent).toHaveLength(0)
		now = due
		yield* host.fire
		expect(sent).toEqual([
			{
				method: "POST",
				url: "https://api.airtable.com/v0/bases/appFixture/webhooks/achFixture/refresh",
				revision,
			},
		])
		expect(host.storage.peek(`binding:${id}`)).toMatchObject({
			registration: { expiresAt: advanced },
		})

		yield* persistedTimer.schedule("redelivered", { at: now, payload: { id, attempt, expiresAt } })
		yield* host.fire
		expect(sent).toHaveLength(1)

		revision = "replacement-vault-revision"
		now = Date.parse(advanced) - hour
		yield* host.fire
		expect(sent).toHaveLength(1)
		expect((yield* inbound.get(id))?.subscription).toBe("uncertain")
		// Replay can arrive after the earlier credential revision appears again.
		revision = "original-vault-revision"
		yield* persistedTimer.schedule("redelivered", {
			at: now,
			payload: { id, attempt, expiresAt: advanced },
		})
		yield* host.fire
		expect(sent).toHaveLength(1)
		expect(yield* inbound.revoke(id)).toEqual({ revoked: "now", subscription_cleanup: "removed" })
		expect(sent.map(({ method }) => method)).toEqual(["POST", "DELETE"])

		const interrupted = "inb_000000000000000000000002"
		const interruptedExpiry = DateTime.formatIso(DateTime.makeUnsafe(now + hour))
		yield* host.storage.put(`binding:${interrupted}`, {
			...binding,
			registration: {
				...binding.registration,
				expiresAt: interruptedExpiry,
				renewal: "started",
			},
		})
		yield* persistedTimer.schedule(interrupted, {
			at: now,
			payload: { id: interrupted, attempt, expiresAt: interruptedExpiry },
		})
		yield* host.fire
		expect(sent).toHaveLength(2)
		expect(host.storage.peek(`binding:${interrupted}`)).toMatchObject({
			registration: { renewal: "uncertain" },
		})

		const removed = "inb_000000000000000000000003"
		yield* host.storage.put(`binding:${removed}`, {
			...binding,
			registration: { ...binding.registration, expiresAt: interruptedExpiry },
		})
		yield* persistedTimer.schedule(removed, {
			at: now + 1,
			payload: { id: removed, attempt, expiresAt: interruptedExpiry },
		})
		expect(yield* inbound.revoke(removed)).toEqual({
			revoked: "now",
			subscription_cleanup: "removed",
		})
		expect(yield* persistedTimer.getStatus(removed)).toBeUndefined()
		now += 1
		yield* host.fire
		expect(sent.map(({ method }) => method)).toEqual(["POST", "DELETE", "DELETE"])

		const revoking = "inb_000000000000000000000004"
		yield* host.storage.put(`binding:${revoking}`, {
			...binding,
			registration: { ...binding.registration, expiresAt: interruptedExpiry },
		})
		yield* persistedTimer.schedule(revoking, {
			at: now,
			payload: { id: revoking, attempt, expiresAt: interruptedExpiry },
		})
		holdAuthorization = true
		const firing = yield* Effect.forkChild(host.fire)
		yield* Deferred.await(checking)
		expect(yield* inbound.revoke(revoking)).toEqual({
			revoked: "now",
			subscription_cleanup: "removed",
		})
		yield* Deferred.succeed(resumeCheck, undefined)
		yield* Fiber.join(firing)
		expect(sent.map(({ method }) => method)).toEqual(["POST", "DELETE", "DELETE", "DELETE"])

		const staged = "inb_000000000000000000000005"
		yield* host.storage.put(`binding:${staged}`, {
			...binding,
			registration: {
				status: "registering",
				startedAt: now,
				config: binding.registration.config,
				attempt,
				activation: {
					id: "achStagedFixture",
					authorization: revision,
					receiverUrl: binding.registration.receiverUrl,
					expiresAt: null,
				},
			},
		})
		expect(yield* inbound.revoke(staged)).toEqual({
			revoked: "now",
			subscription_cleanup: "uncertain",
		})
		expect(yield* inbound.get(staged)).toBeNull()
		now += 69_999
		yield* host.fire
		expect(sent).toHaveLength(4)
		now += 1
		yield* host.fire
		expect(sent.slice(4)).toEqual([
			{
				method: "DELETE",
				url: "https://api.airtable.com/v0/bases/appFixture/webhooks/achStagedFixture",
				revision,
			},
		])
		expect(host.storage.peek(`subscription-cleanup:${staged}`)).toBe("removed")
		yield* host.fire
		expect(yield* inbound.revoke(staged)).toEqual({
			revoked: "before",
			subscription_cleanup: "removed",
		})
		expect(sent).toHaveLength(5)

		// A renewal that could not ask whether its credential still holds sent nothing, so it asks again.
		const unansweredChecks = [
			() => {
				authorizationDown = true
			},
			// the check before the renewal, then the one before the send
			() => {
				credentialDown = 1
			},
			() => {
				credentialDown = 2
			},
		]
		for (const [index, fail] of unansweredChecks.entries()) {
			const unanswered = `inb_00000000000000000000001${index}`
			const unansweredExpiry = DateTime.formatIso(DateTime.makeUnsafe(now + 10 * 60_000))
			yield* host.storage.put(`binding:${unanswered}`, {
				...binding,
				registration: { ...binding.registration, expiresAt: unansweredExpiry },
			})
			yield* persistedTimer.schedule(unanswered, {
				at: now,
				payload: { id: unanswered, attempt, expiresAt: unansweredExpiry },
			})
			fail()
			yield* host.fire
			expect(sent).toHaveLength(5 + index)
			expect(host.storage.peek(`binding:${unanswered}`)).not.toHaveProperty("registration.renewal")
			now += 30_000
			yield* host.fire
			expect(sent).toHaveLength(6 + index)
			expect(host.storage.peek(`binding:${unanswered}`)).toMatchObject({
				registration: { expiresAt: advanced },
			})
		}
	})
	try {
		await Effect.runPromise(
			Effect.clockWith((clock) =>
				test.pipe(
					Effect.provideService(Clock.Clock, {
						currentTimeMillisUnsafe: () => now,
						currentTimeMillis: Effect.sync(() => now),
						currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
						currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
						monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
						monotonicTimeNanos: clock.monotonicTimeNanos,
						sleep: (duration) => clock.sleep(duration),
					}),
				),
			).pipe(Effect.provide(layer), Effect.scoped),
		)
	} finally {
		await closeAll()
	}
})

it("drains a managed signed notification through its saved poll without replaying or dispatching after revoke", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(() =>
		Promise.reject(new Error("An end-only notification workflow should not call a model.")),
	)
	const start = Date.parse("2026-12-09T09:00:00.000Z")
	let now = start
	const baseId = "app00000000000000"
	const webhookId = "ach00000000000000"
	const secret = Buffer.from("fixture-signing-secret").toString("base64")
	const revision = "fixture-notification-revision"
	const token = "fixture-notification-token"
	const credential = {
		vault_id: "vlt_111111111111111111111111",
		credential_id: "vcrd_111111111111111111111111",
	}
	const test = Effect.gen(function* () {
		const host = yield* callbackHost
		const calls: Array<string> = []
		const pollAttempts: Array<{ readonly revision: string; readonly now: number }> = []
		const resolved: Array<string> = []
		const outboundRequests: Array<{ readonly path: string; readonly matchedToken: boolean }> = []
		const activation = DateTime.formatIso(DateTime.makeUnsafe(start + 1))
		const rows = [1, 2].map((position) => ({
			timestamp: activation,
			baseTransactionNumber: 7,
			position,
		}))
		const held = {
			auth: {
				type: "static_secret" as const,
				scope: {
					match: "prefix" as const,
					targets: [`https://api.airtable.com/v0/bases/${baseId}/webhooks`],
				},
				send: { type: "header" as const, name: "Authorization", value: "Bearer {token}" },
			},
			token,
		}
		const draining = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let delayed = false
		const upstream: typeof globalThis.fetch = async (input) => {
			const request = new Request(input)
			const url = new URL(request.url)
			outboundRequests.push({
				path: url.pathname,
				matchedToken: request.headers.get("Authorization") === `Bearer ${token}`,
			})
			const cursor = url.searchParams.get("cursor")
			calls.push(`GET:${cursor}`)
			if (cursor === "1") {
				return Response.json({ cursor: 3, mightHaveMore: true, payloads: rows })
			}
			if (delayed) {
				draining.resolve()
				await release.promise
				return Response.json({ cursor: 4, mightHaveMore: false, payloads: [rows[0]] })
			}
			return Response.json({ cursor: 3, mightHaveMore: false, payloads: [] })
		}
		const outbound = makeVaultCatalogPoll(
			{ read: () => held, ended: () => false },
			upstream,
			async (_, url, __, expected) => {
				resolved.push(url)
				return { held, valid: () => expected === revision }
			},
		)
		const operations = makeInboundSubscription({
			authorization: () => Effect.succeed(revision),
			hasCredential: (_, candidate) =>
				Effect.succeed(candidate.credential_id === credential.credential_id),
			poll: (_, id, input, __, expected) =>
				Effect.promise(() => {
					pollAttempts.push({ revision: expected, now: input.nowMs })
					return outbound(id, input, undefined, expected)
				}),
			send: (_, __, request) =>
				Effect.sync(() => {
					calls.push(request.method)
					if (request.method === "DELETE") {
						expect(new URL(request.url).pathname).toBe(`/v0/bases/${baseId}/webhooks/${webhookId}`)
						return { ok: true, status: 204, body: "", content_type: null, location: null }
					}
					return {
						ok: true,
						status: 201,
						content_type: "application/json",
						location: null,
						body: JSON.stringify({
							id: webhookId,
							macSecretBase64: secret,
							expirationTime: "2026-12-09T11:00:00.000Z",
						}),
					}
				}),
		})
		const context = yield* Layer.build(
			InboundObjectsLive.pipe(
				Layer.provide([
					host.layer,
					Layer.succeed(InboundSubscription, { origin: "https://hooks.example.com", operations }),
					Layer.succeed(InboundSecrets, {
						seal: (_, value) => Effect.succeed(value),
						open: (_, value) => Effect.succeed(value),
					}),
				]),
			),
		)
		const { fetch } = yield* makeApiHandler.pipe(
			Effect.provideService(Inbound, Context.get(context, Inbound)),
		)
		const request = (
			method: string,
			path: string,
			body?: unknown,
			headers?: Record<string, string>,
		) =>
			sendRequest(fetch, {
				method,
				path,
				headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
				...(body === undefined ? {} : { body }),
			})
		const create = (path: string, body: unknown) =>
			Effect.gen(function* () {
				const response = yield* request("POST", path, body, {
					"idempotency-key": `notification-${path}`,
				})
				const result = (yield* Effect.promise(() => response.json())) as {
					readonly id: string
					readonly path: string
				}
				expect(response.status, JSON.stringify(result)).toBe(201)
				return result
			})
		const agent = yield* create("/v1/agents", {
			name: "Notification listener",
			model: "gpt-4o-mini",
		})
		const environment = yield* create("/v1/environments", { name: "Change feed" })
		const automation = yield* create("/v1/automations", {
			name: "Record changes",
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Record change." }] },
			],
			start: "done",
			nodes: { done: { type: "end", result: "Recorded." } },
		})
		const binding = yield* create("/v1/inbound_bindings", {
			type: "webhook",
			automation_id: automation.id,
			catalog_source: "airtable",
			event: "changes",
		})
		const endpoint = `/v1/inbound_bindings/${binding.id}`
		const registered = yield* request("POST", endpoint + "/subscription", {
			credential,
			events: ["changes"],
			inputs: { baseId },
		})
		expect(registered.status).toBe(200)
		expect(yield* Effect.promise(() => registered.json())).toMatchObject({
			subscription: "registered",
		})
		const signed = (id = baseId) => {
			const payload = { base: { id }, webhook: { id: webhookId }, timestamp: activation }
			const signature = createHmac("sha256", Buffer.from(secret, "base64"))
				.update(JSON.stringify(payload))
				.digest("hex")
			return request("POST", binding.path, payload, {
				"x-airtable-content-mac": `hmac-sha256=${signature}`,
			})
		}
		const runIds = Effect.gen(function* () {
			const response = yield* request("GET", `/v1/automations/${automation.id}/runs`)
			expect(response.status).toBe(200)
			const { data } = (yield* Effect.promise(() => response.json())) as {
				readonly data: ReadonlyArray<{ readonly id: string }>
			}
			return data.map(({ id }) => id)
		})
		expect((yield* signed("app11111111111111")).status).toBe(401)
		yield* host.fire
		expect(calls).toEqual(["POST"])
		const accepted = yield* signed()
		expect(accepted.status).toBe(204)
		expect(yield* Effect.promise(() => accepted.text())).toBe("")
		expect((yield* signed()).status).toBe(204)
		expect(yield* runIds).toEqual([])
		const jobKey = `cb:drainInboundNotification:${binding.id}`
		expect(host.storage.peek(jobKey)).toMatchObject({ scheduledAt: now })
		yield* host.fire
		expect(pollAttempts).toEqual([{ revision, now: start }])
		expect(resolved).toEqual([
			`https://api.airtable.com/v0/bases/${baseId}/webhooks/${webhookId}/payloads?limit=10&cursor=1`,
		])
		expect(outboundRequests).toEqual([
			{ path: `/v0/bases/${baseId}/webhooks/${webhookId}/payloads`, matchedToken: true },
		])
		expect(calls).toEqual(["POST", "GET:1"])
		const progress = () => host.storage.peek<{ readonly progress: number }>(jobKey)?.progress
		const waiting = progress()
		now += 1000
		yield* host.fire
		const delivered = yield* runIds
		expect(delivered).toHaveLength(2)
		// The alarm backs off a job that reschedules itself without progress: a page that moved the cursor is progress.
		expect(progress()).toBeGreaterThan(waiting ?? Number.NaN)
		now += 1000
		yield* host.fire
		expect(calls).toEqual(["POST", "GET:1", "GET:1", "GET:3"])
		expect(yield* runIds).toEqual(delivered)
		now += 1000
		delayed = true
		expect((yield* signed()).status).toBe(204)
		const firing = yield* Effect.forkChild(host.fire)
		try {
			yield* Effect.promise(() => draining.promise)
			expect((yield* request("DELETE", endpoint)).status).toBe(200)
		} finally {
			release.resolve()
		}
		yield* Fiber.join(firing)
		expect(yield* runIds).toEqual(delivered)
		expect((yield* signed()).status).toBe(404)
		yield* host.fire
		expect(calls).toEqual(["POST", "GET:1", "GET:1", "GET:3", "GET:3", "DELETE"])
	})
	try {
		await Effect.runPromise(
			Effect.clockWith((clock) =>
				test.pipe(
					Effect.provideService(Clock.Clock, {
						currentTimeMillisUnsafe: () => now,
						currentTimeMillis: Effect.sync(() => now),
						currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
						currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
						monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
						monotonicTimeNanos: clock.monotonicTimeNanos,
						sleep: (duration) => clock.sleep(duration),
					}),
				),
			).pipe(Effect.provide(layer), Effect.scoped),
		)
	} finally {
		await closeAll()
	}
})

it(
	"routes signed batches by authenticated item and deduplicates a redelivery",
	{ timeout: 90_000 },
	async () => {
		const started = Promise.withResolvers<void>()
		const waiting = Promise.withResolvers<void>()
		const lost = Promise.withResolvers<void>()
		let losesRun = false
		const { layer, closeAll } = makePiDurableTestLayer(
			() => Promise.reject(new Error("An end-only workflow should not call a model.")),
			{
				// A run object answers later than the delivery that starts it, so two deliveries overlap.
				wrapAutomationClient: (client) => ({
					...client,
					forRun: (id) => {
						const run = client.forRun(id)
						return {
							...run,
							getRun: () =>
								Effect.tap(run.getRun(), () =>
									Effect.sync(() => {
										if (losesRun) {
											waiting.resolve()
										}
									}),
								),
							initRun: (input) =>
								Effect.suspend(() => {
									if (!losesRun) {
										return Effect.andThen(Effect.sleep("50 millis"), run.initRun(input))
									}
									started.resolve()
									return Effect.promise(() => lost.promise).pipe(
										Effect.andThen(Effect.die(new Error("The run object was reset."))),
									)
								}),
						}
					},
				}),
			},
		)
		const test = Effect.gen(function* () {
			const host = yield* callbackHost
			const context = yield* Layer.build(
				InboundObjectsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(InboundSecrets, {
							seal: (_, value) => Effect.succeed(value),
							open: (_, value) => Effect.succeed(value),
						}),
					]),
				),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(Inbound, Context.get(context, Inbound)),
			)
			const request = Effect.fnUntraced(function* <A = unknown>(
				method: string,
				path: string,
				body?: unknown,
				headers: Record<string, string> = {},
			) {
				const response = yield* sendRequest(fetch, {
					method,
					path,
					headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
					...(body === undefined ? {} : { body }),
				})
				return {
					status: response.status,
					body: (yield* Effect.promise(() => response.json())) as A,
				}
			})
			const create = <A extends { readonly id: string }>(path: string, body: unknown) =>
				request<A>("POST", path, body, { "idempotency-key": `signed-batch-${path}` }).pipe(
					Effect.map(({ status, body }) => {
						expect(status, JSON.stringify(body)).toBe(201)
						return body
					}),
				)
			const agent = yield* create("/v1/agents", { name: "Batch listener", model: "gpt-4o-mini" })
			const environment = yield* create("/v1/environments", { name: "Batch events" })
			const automation = yield* create("/v1/automations", {
				name: "Record signed batch items",
				agent: agent.id,
				environment_id: environment.id,
				start: "done",
				nodes: { done: { type: "end", result: "Recorded." } },
			})
			const [example] = quickbooks.reference.surfaces.events.examples
			const [scope] = example.expected.events
			type EventPayload = {
				readonly id: string
				readonly type: string
				readonly intuitentityid: string
			}
			const [first, otherCompany] = JSON.parse(example.body) as readonly [
				EventPayload,
				EventPayload,
			]
			const signingSecret = example.secret
			const binding = yield* create<{ readonly id: string; readonly path: string }>(
				"/v1/inbound_bindings",
				{
					type: "webhook",
					catalog_source: quickbooks.id,
					source_account: scope.account,
					event: scope.event,
					automation_id: automation.id,
				},
			)
			const bindingPath = `/v1/inbound_bindings/${binding.id}`
			expect(
				yield* request("PUT", `${bindingPath}/signing_secret`, { signing_secret: signingSecret }),
			).toMatchObject({ status: 200, body: { needs_signing_secret: false } })
			const post = (
				payload: unknown,
				signature = createHmac("sha256", signingSecret)
					.update(JSON.stringify(payload))
					.digest("base64"),
			) => request("POST", binding.path, payload, { "intuit-signature": signature })
			const second = {
				...first,
				id: "88cd52aa-33b6-4351-9aa4-47572edbd070",
				intuitentityid: "1236",
			}
			const unrelated = {
				...first,
				id: "88cd52aa-33b6-4351-9aa4-47572edbd071",
				type: "qbo.customer.updated.v1",
			}
			const ignored = { status: 200, body: { status: "ignored" } }
			const accepted = { status: 200, body: { status: "accepted" } }
			expect(yield* post([])).toEqual(ignored)
			expect(yield* post([otherCompany, unrelated])).toEqual(ignored)
			expect(yield* post([first], "invalid")).toMatchObject({ status: 401 })
			expect(yield* post([first, otherCompany], example.headers["intuit-signature"])).toEqual(
				accepted,
			)
			const redelivered = { ...first, data: { fixture: "changed retry body" } }
			const events = [redelivered, second, otherCompany, unrelated]
			// Two copies at once, while the run of the second item is still starting.
			expect(yield* Effect.all([post(events), post(events)], { concurrency: "unbounded" })).toEqual(
				[accepted, accepted],
			)
			expect(yield* post(events)).toEqual(accepted)
			const runs = yield* request<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"GET",
				`/v1/automations/${automation.id}/runs`,
			)
			expect(runs.body.data).toHaveLength(2)
			const deliveries = yield* Effect.forEach(runs.body.data, ({ id }) =>
				request("GET", `/v1/automation_runs/${id}/delivery`),
			)
			expect(deliveries).toEqual(
				expect.arrayContaining(
					[first, second].map((body) => ({
						status: 200,
						body: { source: quickbooks.id, event: scope.event, body },
					})),
				),
			)
			// The endpoint is revoked while a copy waits for a start that then fails.
			losesRun = true
			const revoked = [{ ...first, id: "88cd52aa-33b6-4351-9aa4-47572edbd072" }]
			const failing = yield* Effect.forkChild(Effect.exit(post(revoked)))
			yield* Effect.promise(() => started.promise)
			const copy = yield* Effect.forkChild(post(revoked))
			yield* Effect.promise(() => waiting.promise)
			expect(yield* request("DELETE", bindingPath)).toMatchObject({ status: 200 })
			losesRun = false
			lost.resolve()
			yield* Fiber.join(failing)
			expect(yield* Fiber.join(copy)).toEqual({
				status: 404,
				body: { error: "Inbound endpoint not found." },
			})
			expect(
				(yield* request<{ readonly data: ReadonlyArray<unknown> }>(
					"GET",
					`/v1/automations/${automation.id}/runs`,
				)).body.data,
			).toHaveLength(runs.body.data.length)
			expect(yield* post(events)).toMatchObject({ status: 404 })
		})
		try {
			await Effect.runPromise(test.pipe(Effect.provide(layer), Effect.scoped))
		} finally {
			await closeAll()
		}
	},
)

it(
	"refuses an incoming event for a workspace that is being deleted",
	{ timeout: 60_000 },
	async () => {
		const { layer, closeAll } = makePiDurableTestLayer(() =>
			Promise.reject(new Error("An end-only workflow should not call a model.")),
		)
		const test = Effect.gen(function* () {
			const host = yield* callbackHost
			const context = yield* Layer.build(
				InboundObjectsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(InboundSecrets, {
							seal: (_, value) => Effect.succeed(value),
							open: (_, value) => Effect.succeed(value),
						}),
					]),
				),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(Inbound, Context.get(context, Inbound)),
			)
			const post = (path: string, body: JsonObject, headers: Record<string, string>) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, { method: "POST", path, headers, body })
					return {
						status: response.status,
						body: (yield* Effect.promise(() => response.json())) as {
							readonly id: string
							readonly path: string
							readonly signing_secret: string
						},
					}
				})
			const key = { authorization: `Bearer ${TEST_API_KEY}` }
			const workspace = (yield* post("/v1/workspaces", { name: "Leaving" }, key)).body.id
			const owner = { ...key, [WORKSPACE_HEADER]: workspace }
			const automation = yield* post(
				"/v1/automations",
				{ name: "W", start: "done", nodes: { done: { type: "end", result: "Done" } } },
				owner,
			)
			const binding = yield* post(
				"/v1/inbound_bindings",
				{ type: "webhook", automation_id: automation.body.id },
				{ ...owner, "idempotency-key": "leaving" },
			)
			expect(binding.status, JSON.stringify(binding.body)).toBe(201)
			const deliver = (id: string) =>
				Effect.gen(function* () {
					const at = Math.floor((yield* Clock.currentTimeMillis) / 1000)
					const body = { text: "New item" }
					return yield* post(
						binding.body.path,
						body,
						signedWebhookHeaders(binding.body.signing_secret, id, at, JSON.stringify(body)),
					)
				})
			expect((yield* deliver("before")).status).toBe(200)
			yield* (yield* TenantClient).directory.beginWorkspaceErasure(workspace, false)
			expect(yield* deliver("after")).toEqual({ status: 409, body: { error: "workspace_paused" } })
		})
		try {
			await Effect.runPromise(test.pipe(Effect.provide(layer), Effect.scoped))
		} finally {
			await closeAll()
		}
	},
)

it(
	"persists signed Slack admissions across a Vault outage and fences replies after revocation",
	{ timeout: 90_000 },
	async () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		const modelInputs: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const input = extractLastUserText(context)
			modelInputs.push(input)
			return makeAssistantReply(model, null, `Reply to ${input}`, 1, 1)
		})
		const replies: Array<{ space: string; thread: string | null; text: string }> = []
		let access: "active" | "ended" | "unavailable" = "active"
		let credentialChecks = 0
		const test = Effect.gen(function* () {
			const host = yield* callbackHost
			const context = yield* Layer.build(
				InboundChannelsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(InboundSecrets, {
							seal: (id, value) => Effect.succeed(`${id}/${value}`),
							open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
						}),
						Layer.succeed(InboundChannelVault, {
							resource: {
								identity: () => Effect.die("Unexpected resource identity check."),
								setup: () => Effect.die("Unexpected resource setup check."),
								subscription: () => Effect.die("Unexpected resource subscription operation."),
								discover: () => Effect.die("Unexpected resource subscription discovery."),
								read: () => Effect.die("Unexpected resource message read."),
								reply: () => Effect.die("Unexpected resource message reply."),
							},
							checkShared: () => Effect.die("Unexpected shared conversation check."),
							checkForm: () => Effect.die("Unexpected form channel check."),
							readForm: () => Effect.die("Unexpected form message read."),
							replyForm: () => Effect.die("Unexpected form message reply."),
							check: () =>
								Effect.sync(() => {
									credentialChecks += 1
									return {
										authorization: "bound-vault",
										installation: { team: "TLOCAL", botUser: "UBOT" },
									}
								}),
							checkCustom: () => Effect.succeed(null),
							tokenSigner: () => Effect.die("Unexpected token signer lookup."),
							call: () => Effect.die("Unexpected credential call."),
							post: () => Effect.die("Unexpected credential call."),
							checkPrivate: () => Effect.succeed(null),
							active: () => Effect.sync(() => access),
							file: () => Effect.die(new Error("Unexpected attachment in text-only fixture.")),
							typing: () => Effect.succeed(false),
							update: () => Effect.die(new Error("Unexpected message update.")),
							reply: (scope, _source, address, content) =>
								Effect.sync(() => {
									expect(scope.authorization).toBe("bound-vault")
									const text = typeof content === "string" ? content : content.text
									replies.push({ space: address.space, thread: address.thread, text })
									return { status: "sent" } as const
								}),
						}),
					]),
				),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
			)
			const api = (method: string, path: string, body?: unknown) =>
				sendRequest(fetch, {
					method,
					path,
					body,
					headers: { authorization: `Bearer ${TEST_API_KEY}` },
				})
			const create = Effect.fnUntraced(function* (path: string, body: unknown) {
				const response = yield* api("POST", path, body)
				const resource = (yield* Effect.promise(() => response.json())) as {
					id: string
					path?: string
				}
				expect(response.status, JSON.stringify(resource)).toBe(201)
				return resource
			})
			const agent = yield* create("/v1/agents", { name: "Slack agent", model: "gpt-4o-mini" })
			const environment = yield* create("/v1/environments", { name: "Slack environment" })
			const secret = "slack-local-signed-callback"
			const target = {
				agent_id: agent.id,
				environment_id: environment.id,
				application_id: "ALOCAL",
				team_id: "TLOCAL",
				signing_secret: secret,
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
			}
			for (const type of ["catalog-fixture-missing", "telegram"]) {
				const refused = yield* api("POST", "/v1/inbound_channels", { ...target, type })
				expect(refused.status).toBe(400)
				expect(yield* Effect.promise(() => refused.text())).toContain(
					"This catalog channel does not support direct-message binding.",
				)
			}
			expect(credentialChecks).toBe(0)
			const { team_id: _, ...unteamed } = target
			const binding = yield* create("/v1/inbound_channels", { ...unteamed, type: "slack" })
			expect(binding).toMatchObject({
				application_id: "ALOCAL",
				team_id: "TLOCAL",
				registration: { status: "manual" },
			})
			expect(JSON.stringify(binding)).toContain("as the Request URL: http")
			expect(binding).toHaveProperty(
				"receiver_url",
				expect.stringMatching(/^https?:\/\/[^/]+\/v1\/incoming\/inc_/u),
			)
			expect(credentialChecks).toBe(1)
			if (binding.path === undefined) {
				return yield* Effect.die(new Error("Missing channel callback path."))
			}
			const path = binding.path
			const signed = (body: JsonObject, tamper = false) => {
				const raw = JSON.stringify(body)
				const timestamp = String(Math.floor(now / 1000))
				const digest = createHmac("sha256", secret)
					.update(`v0:${timestamp}:`)
					.update(raw)
					.digest("hex")
				return sendRequest(fetch, {
					method: "POST",
					path,
					rawBody: tamper ? raw + " " : raw,
					headers: { "x-slack-signature": `v0=${digest}`, "x-slack-request-timestamp": timestamp },
				})
			}
			const challenge = { type: "url_verification", challenge: "signed-local-text" }
			expect((yield* signed(challenge, true)).status).toBe(401)
			const accepted = yield* signed(challenge)
			expect(accepted.status).toBe(200)
			expect(yield* Effect.promise(() => accepted.text())).toBe(challenge.challenge)
			const root = "1750000000.000001"
			const other = "1750000000.000003"
			const message = (
				id: string,
				ts: string,
				text: string,
				parent?: string,
				person = { channel: "DLOCAL", user: "UHUMAN" },
			) => ({
				type: "event_callback",
				api_app_id: "ALOCAL",
				team_id: "TLOCAL",
				event_id: id,
				is_ext_shared_channel: false,
				authorizations: [
					{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
				],
				event: {
					type: "message",
					channel_type: "im",
					...person,
					text,
					ts,
					...(parent === undefined ? {} : { thread_ts: parent }),
				},
			})
			const first = message("EONE", root, "Root")
			const second = message("ETWO", "1750000000.000002", "Follow-up", root)
			const advance = Effect.gen(function* () {
				now += 3001
				yield* host.fire
			})
			access = "unavailable"
			const queued = yield* Effect.all([signed(first), signed(first), signed(second)], {
				concurrency: 3,
			})
			expect(queued.map((response) => response.status)).toEqual([200, 200, 200])
			yield* advance
			expect(modelInputs).toEqual([])
			expect(host.storage.peek("pending")).toBe(2)

			access = "active"
			expect((yield* signed(message("ETHREE", other, "Another root"))).status).toBe(200)
			const stranger = { channel: "DOTHER", user: "UOTHER" }
			expect(
				(yield* signed(message("EOTHER", root, "Another person", undefined, stranger))).status,
			).toBe(200)
			yield* advance.pipe(
				Effect.repeat({
					times: 30,
					schedule: Schedule.spaced("75 millis"),
					until: () => replies.length >= 4,
				}),
			)
			expect(
				replies
					.map(({ space, thread, text }) => `${space} ${thread} ${text}`)
					.toSorted((left, right) => left.localeCompare(right)),
			).toEqual([
				`DLOCAL ${root} Reply to Follow-up`,
				`DLOCAL ${root} Reply to Root`,
				`DLOCAL ${other} Reply to Another root`,
				`DOTHER ${root} Reply to Another person`,
			])
			expect(host.storage.peek("pending")).toBe(0)
			const response = yield* api("GET", "/v1/sessions")
			expect(response.status).toBe(200)
			expect(
				(yield* Effect.promise(() => response.json()) as Effect.Effect<{ data: Array<unknown> }>)
					.data,
			).toHaveLength(3)

			access = "ended"
			expect((yield* signed(message("EFOUR", "1750000000.000004", "Do not admit"))).status).toBe(
				200,
			)
			yield* advance
			expect(host.storage.peek("pending")).toBe(0)
			expect(replies).toHaveLength(4)
			expect(modelInputs).toHaveLength(4)
			expect((yield* api("DELETE", `/v1/inbound_channels/${binding.id}`)).status).toBe(200)
			expect((yield* signed(second)).status).toBe(404)
		})
		try {
			await Effect.runPromise(
				Effect.clockWith((clock) =>
					test.pipe(
						Effect.provideService(Clock.Clock, {
							currentTimeMillisUnsafe: () => now,
							currentTimeMillis: Effect.sync(() => now),
							currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
							monotonicTimeNanos: clock.monotonicTimeNanos,
							sleep: (duration) => clock.sleep(duration),
						}),
					),
				).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it("acknowledges a signed provisioning probe without accepting deliveries before the receipt", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(() =>
		Promise.reject(new Error("The end-only fixture must not call a model.")),
	)
	const test = Effect.gen(function* () {
		const host = yield* callbackHost
		const creating = yield* Deferred.make<string>()
		const settle = yield* Deferred.make<void>()
		const opening = yield* Deferred.make<void>()
		const resume = yield* Deferred.make<void>()
		let pauseKeyRead = false
		const credential = {
			vault_id: "vlt_111111111111111111111111",
			credential_id: "vcrd_111111111111111111111111",
		}
		const providerId = "e9ed20fd-d45f-4aad-8a00-a19bfba0083e"
		const calls: Array<string> = []
		const operations = makeInboundSubscription({
			authorization: () => Effect.succeed("fixture-provisioning-revision"),
			hasCredential: (_, candidate) =>
				Effect.succeed(candidate.credential_id === credential.credential_id),
			send: (_, __, request) =>
				Effect.gen(function* () {
					calls.push(new URL(request.url).pathname)
					const body = JSON.parse(request.body ?? "{}")
					if (calls.length === 1) {
						expect(body.webhookType).toBe("candidateStageChange")
						expect(body.secretToken).toEqual(expect.any(String))
						yield* Deferred.succeed(creating, body.secretToken)
						yield* Deferred.await(settle)
					} else {
						expect(body).toEqual({ webhookId: providerId })
					}
					return {
						ok: true,
						status: 200,
						content_type: "application/json",
						location: null,
						body: JSON.stringify({
							success: true,
							results:
								calls.length === 1
									? {
											id: providerId,
											enabled: true,
											requestUrl: body.requestUrl,
											webhookType: body.webhookType,
										}
									: { webhookId: providerId },
						}),
					}
				}),
		})
		const inboundContext = yield* Layer.build(
			InboundObjectsLive.pipe(
				Layer.provide([
					host.layer,
					Layer.succeed(InboundSubscription, { origin: "https://hooks.example.com", operations }),
					Layer.succeed(InboundSecrets, {
						seal: (_, value) => Effect.succeed(value),
						open: (_, value) =>
							Effect.gen(function* () {
								if (pauseKeyRead) {
									yield* Deferred.succeed(opening, undefined)
									yield* Deferred.await(resume)
								}
								return value
							}),
					}),
				]),
			),
		)
		const { fetch } = yield* makeApiHandler.pipe(
			Effect.provideService(Inbound, Context.get(inboundContext, Inbound)),
		)
		const request = (
			method: string,
			path: string,
			body?: unknown,
			headers: Record<string, string> = {},
		) =>
			sendRequest(fetch, {
				method,
				path,
				headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
				...(body === undefined ? {} : { body }),
			})
		const create = (path: string, body: unknown) =>
			Effect.gen(function* () {
				const response = yield* request("POST", path, body, {
					"idempotency-key": "provisioning-" + path,
				})
				const result = (yield* Effect.promise(() => response.json())) as {
					id: string
					path: string
				}
				expect(response.status, JSON.stringify(result)).toBe(201)
				return result
			})
		const environment = yield* create("/v1/environments", { name: "Webhook fixture" })
		const agent = yield* create("/v1/agents", { name: "Webhook fixture", model: "gpt-4o-mini" })
		const automation = yield* create("/v1/automations", {
			name: "Record event",
			agent: agent.id,
			environment_id: environment.id,
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Record event." }] },
			],
			start: "done",
			nodes: { done: { type: "end", result: "Recorded." } },
		})
		const binding = yield* create("/v1/inbound_bindings", {
			type: "webhook",
			automation_id: automation.id,
			catalog_source: "ashby",
			event: "candidateStageChange",
		})
		const endpoint = `/v1/inbound_bindings/${binding.id}`
		const pending = yield* Effect.forkScoped(
			request("POST", endpoint + "/subscription", {
				credential,
				events: ["candidateStageChange"],
			}),
		)
		const key = yield* Deferred.await(creating)
		const pendingStatus = yield* request("GET", endpoint)
		expect(pendingStatus.status).toBe(200)
		const pendingJson = yield* Effect.promise(() => pendingStatus.text())
		expect(JSON.parse(pendingJson)).toMatchObject({ subscription: "registering" })
		expect(pendingJson).not.toContain(key)
		const ping = { action: "ping", data: {} }
		const event = {
			webhookActionId: "75395d87-4044-4dc4-bc29-0cec185e5f06",
			action: "candidateStageChange",
			data: {},
		}
		const signed = (payload: JsonObject, secret = key) =>
			request("POST", binding.path, payload, {
				"ashby-signature":
					"sha256=" + createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex"),
			})
		const runs = Effect.gen(function* () {
			const response = yield* request("GET", `/v1/automations/${automation.id}/runs`)
			expect(response.status).toBe(200)
			const result = (yield* Effect.promise(() => response.json())) as {
				data: ReadonlyArray<unknown>
			}
			return result.data
		})
		expect((yield* signed(ping, "wrong-fixture-key")).status).toBe(401)
		expect((yield* request("POST", binding.path, ping)).status).toBe(401)
		const acknowledged = yield* signed(ping)
		expect(acknowledged.status).toBe(200)
		expect(yield* Effect.promise(() => acknowledged.text())).toBe("")
		expect((yield* signed(ping)).status).toBe(200)
		expect((yield* signed(event)).status).toBe(503)
		expect(yield* runs).toEqual([])
		yield* Deferred.succeed(settle, undefined)
		expect((yield* Fiber.join(pending)).status).toBe(200)
		expect((yield* signed(ping)).status).toBe(200)
		expect((yield* signed(event)).status).toBe(200)
		expect((yield* signed(event)).status).toBe(200)
		expect(yield* runs).toHaveLength(1)
		pauseKeyRead = true
		const duringRevoke = yield* Effect.forkScoped(signed(ping))
		yield* Deferred.await(opening)
		expect((yield* request("DELETE", endpoint)).status).toBe(200)
		yield* Deferred.succeed(resume, undefined)
		expect((yield* Fiber.join(duringRevoke)).status).toBe(404)
		expect((yield* signed(ping)).status).toBe(404)
		expect((yield* signed(event)).status).toBe(404)
		expect(calls).toEqual(["/webhook.create", "/webhook.delete"])
	})
	try {
		await Effect.runPromise(test.pipe(Effect.provide(layer), Effect.scoped))
	} finally {
		await closeAll()
	}
})

it.each(["acknowledged", "revoked", "lost", "lost-revoked", "late", "recreated"] as const)(
	"gates resource callback activation and delivery when create is %s",
	{ timeout: 90_000 },
	async (outcome) => {
		const revoked = outcome === "revoked" || outcome === "lost-revoked"
		const lost = outcome === "lost" || outcome === "lost-revoked"
		let now = Date.parse("2026-12-09T12:00:00Z")
		const turns: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const message = extractLastUserText(context)
			turns.push(message)
			return makeAssistantReply(model, null, `Reply to ${message}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const origin = "https://receiver.example.test"
					const author = "8c0a1a67-50ce-4114-bb6c-da9c5dbcf6ca"
					const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
					const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b"
					const space = "19:fixture@thread.tacv2"
					const root = "1765285500000"
					const long = "1765285500100"
					const replies: Array<string> = []
					const subscriptionId = "9f9d1ed0-c9cc-42e7-8d80-a7fc4b0cda3c"
					const replacementId = "c321cedd-0440-44e2-b813-00212bfe0100"
					let providerCreates = 0
					type RegistrationPayload = {
						notificationUrl: string
						lifecycleNotificationUrl: string
						clientState: string
						resource: string
						expirationDateTime: string
						changeType: string
					}
					const registered = yield* Deferred.make<RegistrationPayload>()
					let providerReceipt: (RegistrationPayload & { id: string; creatorId: string }) | undefined
					let lostRenewal = false
					let lostCleanup = false
					const resume = yield* Deferred.make<void>()
					const providerCalls: Array<string> = []
					const host = yield* callbackHost
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								ConfigProvider.layer(
									ConfigProvider.fromUnknown({ CHECKFU_INBOUND_REGISTRATION_ORIGIN: origin }),
								),
								Layer.succeed(InboundSecrets, {
									seal: (id, secret) => Effect.succeed(`sealed:${id}:${secret}`),
									open: (id, sealed) => Effect.succeed(sealed.slice(`sealed:${id}:`.length)),
								}),
								Layer.succeed(
									InboundChannelVault,
									makeInboundChannelVault({
										sendRule: () => Effect.succeed(null),
										hasCredential: () => Effect.succeed(true),
										authorization: () => Effect.succeed("scoped-registration-fixture"),
										send: (_, request) =>
											Effect.gen(function* () {
												providerCalls.push(request.method)
												const answer = (body: unknown, status = 200) => ({
													ok: true as const,
													status,
													content_type: "application/json",
													body: JSON.stringify(body),
													location: null,
												})
												if (request.url.includes("/subscriptions/")) {
													if (
														providerReceipt === undefined ||
														!request.url.endsWith(`/${providerReceipt.id}`)
													) {
														return answer({}, 404)
													}
													if (request.method === "DELETE") {
														if (providerReceipt === undefined) {
															return answer({}, 404)
														}
														providerReceipt = undefined
														if (outcome === "acknowledged" && !lostCleanup) {
															lostCleanup = true
															return {
																ok: false,
																message: "Fixture dropped cleanup acknowledgement.",
															} as const
														}
														return answer(null, 204)
													}
													if (request.method === "PATCH") {
														const proposed = JSON.parse(request.body ?? "") as {
															expirationDateTime: string
														}
														providerReceipt = {
															...providerReceipt,
															expirationDateTime: proposed.expirationDateTime,
														}
														if (!lostRenewal) {
															lostRenewal = true
															return {
																ok: false,
																message: "Fixture dropped successful renewal acknowledgement.",
															} as const
														}
													}
													return answer(providerReceipt)
												}
												if (request.method === "GET" && request.url.endsWith("/subscriptions")) {
													return answer({
														value: providerReceipt === undefined ? [] : [providerReceipt],
													})
												}
												if (request.method === "GET") {
													const over = request.url.includes(long)
													return request.url.endsWith("/me")
														? answer({ id: author })
														: answer({
																id: over ? long : root,
																channelIdentity: { teamId: team, channelId: space },
																messageType: "message",
																deletedDateTime: null,
																replyToId: null,
																from: { user: { id: "88cf3ed2-2038-4446-ac92-14a306a153bd" } },
																body: {
																	content: over
																		? "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)
																		: "canonical channel message",
																	contentType: "text",
																},
																createdDateTime: "2026-12-09T12:00:00Z",
															})
												}
												if (request.url.endsWith(`/messages/${root}/replies`)) {
													const body = JSON.parse(request.body ?? "") as {
														body: { content: string; contentType: string }
													}
													expect(body.body.contentType).toBe("text")
													replies.push(body.body.content)
													return answer(
														{
															id: "1765285500001",
															replyToId: root,
															from: { user: { id: author, tenantId: tenant } },
														},
														201,
													)
												}
												const payload: RegistrationPayload = JSON.parse(request.body ?? "")
												providerCreates += 1
												providerReceipt = {
													...payload,
													id: providerCreates === 1 ? subscriptionId : replacementId,
													creatorId: author,
												}
												yield* Deferred.succeed(registered, payload)
												yield* Deferred.await(resume)
												if (lost) {
													return {
														ok: false,
														message: "Fixture dropped the create acknowledgement.",
													} as const
												}
												return answer(providerReceipt, 201)
											}),
										file: () => Effect.die("Unexpected attachment lookup."),
									}),
								),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const callback = (url: string, body?: string) =>
						fetch.pipe(
							Effect.provideService(
								HttpServerRequest.HttpServerRequest,
								HttpServerRequest.fromWeb(
									new Request(url, { method: "POST", ...(body === undefined ? {} : { body }) }),
								),
							),
							Effect.provideService(RuntimeContext, TEST_RUNTIME),
							Effect.map(HttpServerResponse.toWeb),
						)
					const agentResponse = yield* api("POST", "/v1/agents", {
						name: "Resource agent",
						model: "gpt-4o-mini",
					})
					const environmentResponse = yield* api("POST", "/v1/environments", {
						name: "Resource environment",
					})
					const agent = (yield* Effect.promise(() => agentResponse.json())) as { id: string }
					const environment = (yield* Effect.promise(() => environmentResponse.json())) as {
						id: string
					}
					const opening = yield* api("POST", "/v1/inbound_channels", {
						type: "microsoft-teams",
						agent_id: agent.id,
						environment_id: environment.id,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						resource_subscription: {
							tenant,
							inputs: { team, channel: space },
						},
					}).pipe(Effect.forkScoped)
					const plan = yield* Effect.raceFirst(
						Deferred.await(registered),
						Effect.gen(function* () {
							const response = yield* Fiber.join(opening)
							const body = yield* Effect.promise(() => response.text())
							return yield* Effect.die(
								new Error(
									`Registration ended before reaching the provider (${response.status}) ${body}`,
								),
							)
						}),
					)
					const { pathname } = new URL(plan.notificationUrl)
					const channelId = pathname.split("/")[3] ?? ""
					const channelPath = `/v1/inbound_channels/${channelId}`
					const pending = yield* api("GET", channelPath)
					expect(yield* Effect.promise(() => pending.json())).toMatchObject({
						id: channelId,
						resource_state: "pending",
					})
					const challenge = "?validationToken=graph%20fixture%2B"
					for (const url of [plan.notificationUrl, plan.lifecycleNotificationUrl]) {
						expect((yield* callback(url, "early notification")).status).toBe(503)
						expect((yield* callback(url + challenge, "unexpected")).status).toBe(404)
						const result = yield* callback(url + challenge)
						expect(result.status).toBe(200)
						expect(yield* Effect.promise(() => result.text())).toBe("graph fixture+")
						expect(result.headers.get("x-content-type-options")).toBe("nosniff")
					}
					expect(
						(yield* callback(
							plan.notificationUrl.replace(origin, "https://other.example.test") + challenge,
						)).status,
					).toBe(404)
					expect(
						(yield* callback(
							plan.notificationUrl.replace(/[a-f0-9]{32}$/u, "0".repeat(32)) + challenge,
						)).status,
					).toBe(404)
					if (revoked) {
						expect((yield* api("DELETE", channelPath)).status).toBe(200)
					}
					if (outcome === "late") {
						now += 15_001
						yield* host.fire
						const recovered = yield* api("GET", channelPath)
						expect(yield* Effect.promise(() => recovered.json())).toMatchObject({
							resource_state: "registered",
						})
					}
					yield* Deferred.succeed(resume, undefined)
					const response = yield* Fiber.join(opening)
					expect(response.status).toBe(revoked ? 404 : 201)
					if (!revoked) {
						const publicBody = yield* Effect.promise(() => response.text())
						expect(JSON.parse(publicBody)).toMatchObject({
							id: channelId,
							resource_state: lost ? "pending" : "registered",
						})
						expect(publicBody).not.toContain(plan.clientState)
						expect(publicBody).not.toContain(plan.notificationUrl)
					}
					if (lost) {
						now += 15_001
						yield* host.fire
					}
					expect((yield* callback(plan.notificationUrl + challenge)).status).toBe(404)
					const latest = yield* api("GET", channelPath)
					expect(latest.status).toBe(revoked ? 404 : 200)
					if (!revoked) {
						expect(yield* Effect.promise(() => latest.json())).toMatchObject({
							resource_state: "registered",
						})
					}
					expect(turns).toEqual([])
					const advance = Effect.gen(function* () {
						now += 3001
						yield* host.fire
					})
					if (revoked) {
						yield* advance
						expect(providerCalls).toEqual(
							lost ? ["GET", "POST", "GET", "DELETE"] : ["GET", "POST", "DELETE"],
						)
						expect(providerReceipt).toBeUndefined()
					} else if (lost || outcome === "late") {
						yield* advance
						expect(providerCalls).toEqual(["GET", "POST", "GET"])
						expect(providerReceipt?.id).toBe(subscriptionId)
					} else {
						expect(providerCalls).toEqual(["GET", "POST"])
					}
					if (outcome === "recreated") {
						const notice = JSON.stringify({
							value: [
								{
									subscriptionId,
									clientState: plan.clientState,
									tenantId: tenant,
									lifecycleEvent: "subscriptionRemoved",
								},
							],
						})
						expect((yield* callback(plan.lifecycleNotificationUrl, notice)).status).toBe(202)
						expect((yield* callback(plan.lifecycleNotificationUrl, notice)).status).toBe(202)
						yield* advance
						expect(providerCalls).toEqual(["GET", "POST", "GET"])
						expect(providerCreates).toBe(1)
						providerReceipt = undefined
						now += 15_001
						yield* advance
						expect(providerCalls).toEqual(["GET", "POST", "GET", "GET", "GET", "POST"])
						expect(providerCreates).toBe(2)
						const recreated = providerReceipt as (RegistrationPayload & { id: string }) | undefined
						expect(recreated?.id).toBe(replacementId)
						expect(recreated?.notificationUrl).not.toBe(plan.notificationUrl)
						expect(recreated?.lifecycleNotificationUrl).not.toBe(plan.lifecycleNotificationUrl)
						expect(recreated?.clientState).not.toBe(plan.clientState)
						expect((yield* callback(plan.lifecycleNotificationUrl, notice)).status).toBe(404)
						const current = yield* api("GET", channelPath)
						expect(yield* Effect.promise(() => current.json())).toMatchObject({
							id: channelId,
							resource_state: "registered",
						})
						yield* advance
						expect(providerCreates).toBe(2)
					}
					if (outcome === "acknowledged") {
						const notification = {
							tenantId: tenant,
							subscriptionId,
							clientState: plan.clientState,
							changeType: "created",
							resource: `teams('${team}')/channels('${space}')/messages('${root}')`,
							resourceData: { id: root, content: "untrusted callback text" },
						}
						const post = (row: typeof notification) =>
							callback(plan.notificationUrl, JSON.stringify({ value: [row] }))
						expect((yield* post({ ...notification, tenantId: team })).status).toBe(401)
						expect((yield* post({ ...notification, clientState: "wrong" })).status).toBe(401)
						expect((yield* post(notification)).status).toBe(202)
						expect((yield* post(notification)).status).toBe(202)
						expect(providerCalls).toEqual(["GET", "POST"])
						expect(host.storage.peek("resource-pending")).toBe(1)
						yield* advance.pipe(
							Effect.repeat({
								times: 30,
								schedule: Schedule.spaced("75 millis"),
								until: () => replies.length === 1,
							}),
						)
						expect(turns).toEqual(["canonical channel message"])
						expect(replies).toEqual(["Reply to canonical channel message"])
						expect(providerCalls).toEqual(["GET", "POST", "GET", "GET", "POST"])
						expect((yield* post(notification)).status).toBe(202)
						yield* advance
						const tooLong = {
							...notification,
							resource: notification.resource.replace(root, long),
							resourceData: { ...notification.resourceData, id: long },
						}
						expect((yield* post(tooLong)).status).toBe(202)
						yield* advance
						expect((yield* post(tooLong)).status).toBe(202)
						yield* advance
						expect(providerCalls.splice(5)).toEqual(["GET"])
						expect((yield* channelEvents(api, channelId))[0]).toBe("failed message_too_long")
						expect(host.storage.peek("resource-pending")).toBe(0)
						expect(turns).toHaveLength(1)
						const lifecycle = (secret: string) =>
							callback(
								plan.lifecycleNotificationUrl,
								JSON.stringify({
									value: [
										{
											subscriptionId,
											clientState: secret,
											tenantId: tenant,
											lifecycleEvent: "reauthorizationRequired",
										},
									],
								}),
							)
						expect((yield* lifecycle("invalid")).status).toBe(401)
						expect((yield* lifecycle(plan.clientState)).status).toBe(202)
						expect((yield* lifecycle(plan.clientState)).status).toBe(202)
						expect(providerCalls).toHaveLength(5)
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH"])
						const afterRenewal = providerReceipt?.expirationDateTime
						expect(Date.parse(afterRenewal ?? "")).toBeGreaterThan(
							Date.parse(plan.expirationDateTime),
						)
						now += 15_001
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH", "GET"])
						expect((yield* lifecycle(plan.clientState)).status).toBe(202)
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH", "GET"])
						expect((yield* api("DELETE", channelPath)).status).toBe(200)
						expect((yield* post(notification)).status).toBe(404)
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH", "GET", "DELETE"])
						expect(providerReceipt).toBeUndefined()
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH", "GET", "DELETE"])
						now += 60_001
						yield* advance
						expect(providerCalls.slice(5)).toEqual(["PATCH", "GET", "DELETE", "DELETE"])
						expect(host.storage.peek(`resource-cleanup:${subscriptionId}`)).toBeUndefined()
					}
				}).pipe(
					(test) =>
						Effect.clockWith((clock) =>
							test.pipe(
								Effect.provideService(Clock.Clock, {
									currentTimeMillisUnsafe: () => now,
									currentTimeMillis: Effect.sync(() => now),
									currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
									currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
									monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
									monotonicTimeNanos: clock.monotonicTimeNanos,
									sleep: (duration) => clock.sleep(duration),
								}),
							),
						),
					Effect.provide(layer),
					Effect.scoped,
				),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"signs exact bridge replies with a separate bound key before the Vault sends them",
	{ timeout: 90_000 },
	async () => {
		const incoming = "whsec_" + Buffer.alloc(32, 7).toString("base64")
		const outgoing = "whsec_" + Buffer.alloc(32, 8).toString("base64")
		const origin = "https://bridge.example.test/messages"
		const replies: Array<{ url: string; method: string; body?: string; headers: Headers }> = []
		const messages: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			messages.push(text)
			return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const vault = makeInboundChannelVault({
						sendRule: () => Effect.succeed(null),
						hasCredential: (_workspace, _credential, destination) =>
							Effect.succeed(destination === undefined || destination === origin),
						authorization: () => Effect.succeed("fixture-bridge-revision"),
						send: (_credential, request, _invocation, revision) =>
							Effect.sync(() => {
								expect(revision).toBe("fixture-bridge-revision")
								replies.push({
									...request,
									headers: new Headers(request.headers.map(([key, value]) => [key, value])),
								})
								return {
									ok: true,
									status: 200,
									body: '{"id":"fixture-reply"}',
									location: null,
									content_type: "application/json",
								}
							}),
						file: () => Effect.die("The bridge text fixture does not read files."),
					})
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(InboundSecrets, {
									seal: (id, value) => Effect.succeed(id + "|" + value),
									open: (id, value) => {
										expect(value.startsWith(id + "|")).toBe(true)
										return Effect.succeed(value.slice(id.length + 1))
									},
								}),
								Layer.succeed(InboundChannelVault, vault),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (
						method: string,
						path: string,
						body?: unknown,
						headers: Record<string, string> = {},
					) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}`, ...headers },
						})
					const create = Effect.fnUntraced(function* (path: string, input: unknown) {
						const response = yield* api("POST", path, input)
						const body = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(body)).toBe(201)
						return body as { id: string; path: string }
					})
					const agent = yield* create("/v1/agents", {
						name: "Bridge listener",
						model: "gpt-4o-mini",
					})
					const environment = yield* create("/v1/environments", { name: "Bridge environment" })
					const input = {
						type: "custom",
						identity_id: "account",
						agent_id: agent.id,
						environment_id: environment.id,
						signing_secret: incoming,
						reply_signing_secret: outgoing,
						credential: { vault_id: "fixture-vault", credential_id: "fixture-credential" },
						options: channelBridgeOptions(origin),
					}
					for (const invalid of [incoming, "whsec_fake-non-bridge-secret"]) {
						const refused = yield* api("POST", "/v1/inbound_channels", {
							...input,
							reply_signing_secret: invalid,
						})
						expect(refused.status).toBe(400)
					}
					const binding = yield* create("/v1/inbound_channels", input)
					const readback = yield* api("GET", `/v1/inbound_channels/${binding.id}`)
					const visible = yield* Effect.promise(() => readback.text())
					expect(visible).not.toContain(incoming)
					expect(visible).not.toContain(outgoing)
					const payload = {
						id: "incoming-1",
						account: "account",
						space: "conversation",
						sender: "friend",
						text: "Hello bridge",
					}
					const post = Effect.fnUntraced(function* (secret: string) {
						const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000)
						const signed = yield* Effect.promise(() =>
							signChannelBridgeMessage(payload, { secret, nowSeconds }),
						)
						return yield* sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							rawBody: signed.body,
							headers: Object.fromEntries(signed.headers),
						})
					})
					expect((yield* post(outgoing)).status).toBe(401)
					expect((yield* post(incoming)).status).toBe(200)
					expect((yield* post(incoming)).status).toBe(200)
					const advance = host.fire
					yield* advance.pipe(
						Effect.repeat({
							times: 45,
							schedule: Schedule.spaced("150 millis"),
							until: () => replies.length === 1,
						}),
					)
					expect(messages).toEqual(["Hello bridge"])
					const [reply] = replies
					expect(replies).toHaveLength(1)
					expect(reply).toMatchObject({ url: origin, method: "POST" })
					const receive = (secret: string, space = "conversation", body = reply!.body!) =>
						readChannelBridgeReply(
							new Request(origin, { method: "POST", headers: reply!.headers, body }),
							{ secret, space },
						)
					expect(yield* Effect.promise(() => receive(outgoing))).toEqual({
						id: expect.stringMatching(/^reply_[0-9a-f]{64}$/u),
						space: "conversation",
						text: "Reply to Hello bridge",
					})
					expect(yield* Effect.promise(() => receive(incoming))).toBeNull()
					expect(yield* Effect.promise(() => receive(outgoing, "wrong-conversation"))).toBeNull()
					expect(
						yield* Effect.promise(() => receive(outgoing, "conversation", reply!.body! + " ")),
					).toBeNull()
					const reflected = yield* Effect.promise(() =>
						signChannelBridgeMessage(payload, { secret: outgoing }),
					)
					expect(
						yield* Effect.promise(() =>
							readChannelBridgeReply(
								new Request(origin, {
									method: "POST",
									headers: reflected.headers,
									body: reflected.body,
								}),
								{ secret: outgoing, space: "conversation" },
							),
						),
					).toBeNull()
					expect((yield* api("DELETE", `/v1/inbound_channels/${binding.id}`)).status).toBe(200)
					expect((yield* post(incoming)).status).toBe(404)
					yield* advance
					expect(replies).toHaveLength(1)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"admits a token-proven Teams message and replies with a minted bearer to the verified address",
	{ timeout: 120_000 },
	async () => {
		let now = Date.parse("2026-12-12T12:00:00.000Z")
		const appId = "8e0b8d4a-1111-4222-8333-444455556666"
		const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
		const tokenUrl = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`
		const keysUrl = "https://login.botframework.com/v1/.well-known/keys"
		const serviceUrl = "https://smba.trafficmanager.net/amer"
		const conversation = "a:1fixture-personal-conversation"
		const minted = "minted-bearer-fixture"
		const keys = await channelSigningKeys("microsoft-teams", { nowMs: now })
		if (keys === null) {
			throw new Error("Microsoft Teams has no token proof.")
		}
		const [fixtureKey] = keys.keySet.keys
		const rotatedPair = await channelSigningKeys("microsoft-teams", { nowMs: now })
		const [rotatedKey] = rotatedPair?.keySet.keys ?? []
		if (fixtureKey === undefined || rotatedPair === null || rotatedKey === undefined) {
			throw new Error("The fixture key pairs have no public key.")
		}
		const rotatedPublic = { ...rotatedKey, kid: "fixture-key-2" }
		const rotated = { ...rotatedPair, keySet: { ...rotatedPair.keySet, keys: [rotatedPublic] } }
		let served = [fixtureKey]
		const service = fakeService(teams, { credentials: { bot: { access_token: minted } } })
		const grants: Array<URLSearchParams> = []
		let keyFetches = 0
		let keysDown = true
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			if (request.url === keysUrl) {
				keyFetches += 1
				return keysDown
					? new Response("unavailable", { status: 500 })
					: Response.json({ keys: served })
			}
			return service(request)
		}
		const messages: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			messages.push(text)
			return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const vault = makeInboundChannelVault({
						sendRule: (_workspace, _credential, destination) =>
							Effect.succeed(
								destination === tokenUrl
									? { type: "basic", username: appId, password: "{token}" }
									: null,
							),
						hasCredential: (_workspace, _credential, destination) =>
							Effect.succeed(destination === undefined || destination === tokenUrl),
						authorization: () => Effect.succeed("teams-revision"),
						send: (_credential, request, _invocation, revision) =>
							Effect.sync(() => {
								expect(revision).toBe("teams-revision")
								expect(request).toMatchObject({ url: tokenUrl, method: "POST" })
								grants.push(new URLSearchParams(request.body))
								return {
									ok: true,
									status: 200,
									body: JSON.stringify({
										token_type: "Bearer",
										expires_in: 3600,
										access_token: minted,
									}),
									location: null,
									content_type: "application/json",
								}
							}),
						file: () => Effect.die("A token-proven delivery carries no files."),
					})
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(ChannelNetwork, network),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, vault),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const create = Effect.fnUntraced(function* (path: string, input: unknown) {
						const response = yield* api("POST", path, input)
						const body = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(body)).toBe(201)
						return body as { id: string; path: string; bot_user_id: string }
					})
					const agent = yield* create("/v1/agents", { name: "Teams agent", model: "gpt-4o-mini" })
					const environment = yield* create("/v1/environments", { name: "Teams environment" })
					const input = {
						type: "microsoft-teams",
						agent_id: agent.id,
						environment_id: environment.id,
						space: tenant,
						settings: { tenant },
						credential: { vault_id: "vault-fixture", credential_id: "teams-bot-fixture" },
					}
					for (const refused of [
						{ ...input, signing_secret: "a-signing-secret-for-teams" },
						{ ...input, settings: undefined },
						{ ...input, settings: { tenant: "botframework.com" } },
						{ ...input, team_id: "T123" },
					]) {
						expect((yield* api("POST", "/v1/inbound_channels", refused)).status).toBe(400)
					}
					expect(grants).toHaveLength(0)
					const binding = yield* create("/v1/inbound_channels", input)
					expect(binding.bot_user_id).toBe(appId)
					expect(grants.map((grant) => Object.fromEntries(grant))).toEqual([
						{
							grant_type: "client_credentials",
							client_id: appId,
							scope: "https://api.botframework.com/.default",
						},
					])

					let sequence = 0
					const deliver = Effect.fnUntraced(function* (
						overrides: { readonly kind?: "direct" | "shared"; readonly route?: string } = {},
						options: {
							readonly keys?: ChannelSigningKeys
							readonly edit?: (body: JsonObject) => JsonObject
						} = {},
					) {
						sequence += 1
						const signed = yield* Effect.promise(() =>
							signedChannelDelivery(
								"microsoft-teams",
								{
									text: `Message ${sequence}`,
									id: `activity-${sequence}`,
									space: conversation,
									route: tenant,
									base: serviceUrl,
									...overrides,
								},
								"",
								{
									nowMs: now,
									jwt: { keys: options.keys ?? keys, audience: appId },
								},
							),
						)
						if (!signed.ok) {
							return yield* Effect.die(new Error(signed.reason))
						}
						const signedBody = (yield* Effect.promise(() => signed.request.json())) as JsonObject
						const body = options.edit?.(signedBody) ?? signedBody
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							rawBody: JSON.stringify(body),
							headers: Object.fromEntries(signed.request.headers),
						})
						return {
							status: response.status,
							body: (yield* Effect.promise(() => response.json())) as JsonObject,
						}
					})
					const settle = (count: number) =>
						Effect.gen(function* () {
							for (let step = 0; step < 60 && service.calls.length < count; step += 1) {
								now += 1000
								yield* host.fire
								yield* Effect.sleep("50 millis")
							}
							expect(service.calls).toHaveLength(count)
						})

					expect((yield* deliver()).status).toBe(503)
					expect(keyFetches).toBe(1)
					keysDown = false
					expect(yield* deliver()).toEqual({ status: 200, body: { status: "accepted" } })
					expect(keyFetches).toBe(2)
					yield* settle(1)
					expect(messages).toEqual(["Message 2"])
					expect(service.calls[0]).toMatchObject({
						kind: "reply",
						credential: "bot",
						method: "POST",
						url: `${serviceUrl}/v3/conversations/${encodeURIComponent(conversation)}/activities`,
						body: { type: "message", text: "Reply to Message 2" },
					})
					expect(grants).toHaveLength(1)

					expect(
						yield* deliver(
							{ kind: "shared" },
							{
								edit: ({ entities: _mention, ...body }) => body,
							},
						),
					).toEqual({ status: 200, body: { status: "ignored" } })
					expect(yield* deliver({ route: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" })).toEqual({
						status: 200,
						body: { status: "ignored" },
					})
					expect(yield* deliver({ kind: "shared" })).toEqual({
						status: 200,
						body: { status: "accepted" },
					})
					yield* settle(2)
					expect(messages).toEqual(["Message 2", "Message 5"])
					expect(keyFetches).toBe(2)
					expect(grants).toHaveLength(1)

					now += 3_300_000
					expect((yield* deliver()).status).toBe(200)
					yield* settle(3)
					expect(grants).toHaveLength(2)
					expect(keyFetches).toBe(2)

					now += 86_400_000
					keysDown = true
					expect((yield* deliver()).status).toBe(503)
					expect(keyFetches).toBe(3)
					keysDown = false
					expect((yield* deliver()).status).toBe(200)
					expect(keyFetches).toBe(4)
					yield* settle(4)
					expect(messages).toEqual(["Message 2", "Message 5", "Message 6", "Message 8"])

					now += 300_001
					expect((yield* deliver({}, { keys: rotated })).status).toBe(401)
					expect(keyFetches).toBe(5)
					expect((yield* deliver({}, { keys: rotated })).status).toBe(401)
					expect(keyFetches).toBe(5)
					served = [fixtureKey, rotatedPublic]
					now += 60_000
					expect((yield* deliver({}, { keys: rotated })).status).toBe(401)
					expect(keyFetches).toBe(5)
					now += 240_001
					expect(yield* deliver({}, { keys: rotated })).toEqual({
						status: 200,
						body: { status: "accepted" },
					})
					expect(keyFetches).toBe(6)
					expect((yield* deliver()).status).toBe(200)
					expect(keyFetches).toBe(6)
					yield* settle(6)
					expect(messages.slice(4)).toEqual(["Message 12", "Message 13"])
				}).pipe(
					(test) =>
						Effect.clockWith((clock) =>
							test.pipe(
								Effect.provideService(Clock.Clock, {
									currentTimeMillisUnsafe: () => now,
									currentTimeMillis: Effect.sync(() => now),
									currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
									currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
									monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
									monotonicTimeNanos: clock.monotonicTimeNanos,
									sleep: (duration) => clock.sleep(duration),
								}),
							),
						),
					Effect.provide(layer),
					Effect.scoped,
				),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"posts a Discord reply with the bot token once the turn outlives its interaction token",
	{ timeout: 120_000 },
	async () => {
		let now = Date.parse("2026-12-12T12:00:00.000Z")
		const appId = "1100000000000000001"
		const channelId = "1300000000000000001"
		const { publicKey, privateKey } = generateKeyPairSync("ed25519")
		const verifyKey = publicKey
			.export({ format: "der", type: "spki" })
			.subarray(-32)
			.toString("hex")
		const edits: Array<string> = []
		const calls: Array<{ readonly url: string; readonly body?: string }> = []
		const messages: Array<string> = []
		/** The replies Discord showed in place of the deferred response. */
		const shown: Array<string> = []
		let throttled: string | undefined
		let botMayPost = true
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			messages.push(text)
			return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const vault = makeInboundChannelVault({
						sendRule: () => Effect.succeed(null),
						hasCredential: () => Effect.succeed(true),
						authorization: () => Effect.succeed("discord-revision"),
						send: (_credential, request) =>
							Effect.sync(() => {
								calls.push({
									url: request.url,
									...(request.body === undefined ? {} : { body: request.body }),
								})
								const refused = !botMayPost && request.url.endsWith("/messages")
								return {
									ok: !refused,
									status: refused ? 403 : 200,
									body: JSON.stringify({ id: appId, verify_key: verifyKey }),
									location: null,
									content_type: "application/json",
								}
							}),
						file: () => Effect.die("A Discord interaction carries no files."),
					})
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(ChannelNetwork, async (input, init) => {
									const request = new Request(input, init)
									edits.push(request.url)
									const { content } = (await request.json()) as { content: string }
									if (content === throttled) {
										return new Response(null, { status: 429 })
									}
									shown.push(content)
									return Response.json({ id: "1" })
								}),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, vault),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const create = Effect.fnUntraced(function* (path: string, input: unknown) {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path,
							body: input,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
						const body = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(body)).toBe(201)
						return body as { id: string; path: string }
					})
					const agent = yield* create("/v1/agents", { name: "Discord agent", model: "gpt-4o-mini" })
					const environment = yield* create("/v1/environments", { name: "Discord environment" })
					// The bot token's application names the channel and the key its interactions are signed with.
					const binding = yield* create("/v1/inbound_channels", {
						type: "discord",
						agent_id: agent.id,
						environment_id: environment.id,
						credential: { vault_id: "vault-fixture", credential_id: "discord-bot-fixture" },
					})
					expect(binding).toMatchObject({ space: appId })
					const ask = Effect.fnUntraced(function* (id: string, value: string) {
						const body = JSON.stringify({
							type: 2,
							id,
							application_id: appId,
							guild_id: "1200000000000000001",
							channel_id: channelId,
							context: 0,
							token: "interaction-token",
							data: {
								type: 1,
								name: "ask",
								options: [{ name: "text", type: 3, value }],
							},
						})
						const timestamp = String(Math.floor(now / 1000))
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							rawBody: body,
							headers: {
								"x-signature-timestamp": timestamp,
								"x-signature-ed25519": sign(
									null,
									Buffer.from(timestamp + body),
									privateKey,
								).toString("hex"),
							},
						})
						const reply: unknown = yield* Effect.promise(() => response.json())
						return reply
					})
					expect(
						yield* ask("1400000000000000002", "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)),
					).toMatchObject({
						data: {
							content: "That message is too long for me to read. You can send a shorter one.",
						},
					})
					expect(
						yield* channelEvents(
							(method, path) =>
								sendRequest(fetch, {
									method,
									path,
									headers: { authorization: `Bearer ${TEST_API_KEY}` },
								}),
							binding.id,
						),
					).toEqual(["failed message_too_long"])
					expect(yield* ask("1400000000000000001", "Long task")).toEqual({ type: 5 })
					for (let step = 0; step < 60 && messages.length === 0; step += 1) {
						now += 1000
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					expect(messages).toEqual(["Long task"])
					now += 15 * 60 * 1000
					for (let step = 0; step < 60 && calls.length < 2; step += 1) {
						now += 1000
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					expect(edits).toEqual([])
					expect(calls.at(-1)?.url).toBe(
						`https://discord.com/api/v10/channels/${channelId}/messages`,
					)
					expect(JSON.parse(calls.at(-1)?.body ?? "{}")).toEqual({
						content: "Reply to Long task",
						allowed_mentions: { parse: [] },
					})

					// Where the bot may not post, a reply arrives only while its own token works, so it is not held
					// behind an earlier one that Discord keeps putting off.
					botMayPost = false
					throttled = "Reply to First"
					yield* ask("1400000000000000003", "First")
					for (let step = 0; step < 60 && edits.length === 0; step += 1) {
						now += 1000
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					yield* ask("1400000000000000004", "Second")
					const posted = calls.length
					for (let step = 0; step < 150 && calls.length === posted; step += 1) {
						now += 10_000
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					expect(messages).toEqual(["Long task", "First", "Second"])
					expect(calls.at(-1)?.body).toContain("Reply to First")
					expect(shown).toEqual(["Reply to Second"])
				}).pipe(
					(test) =>
						Effect.clockWith((clock) =>
							test.pipe(
								Effect.provideService(Clock.Clock, {
									currentTimeMillisUnsafe: () => now,
									currentTimeMillis: Effect.sync(() => now),
									currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
									currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
									monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
									monotonicTimeNanos: clock.monotonicTimeNanos,
									sleep: (duration) => clock.sleep(duration),
								}),
							),
						),
					Effect.provide(layer),
					Effect.scoped,
				),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"asks for approval on Discord with buttons, and in text only where Discord refuses them",
	{ timeout: 120_000 },
	async () => {
		const appId = "1100000000000000001"
		const { publicKey, privateKey } = generateKeyPairSync("ed25519")
		const verifyKey = publicKey
			.export({ format: "der", type: "spki" })
			.subarray(-32)
			.toString("hex")
		// Keyed by the token of the interaction asked about, because one that is put off is sent again later.
		const answers = new Map<string, Response | null>()
		/** The button IDs of each request that was sent, or that it went as text. */
		const calls: Array<{ readonly token: string; readonly sent: string }> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => ({
				...makeAssistantReply(model, null, "", 1, 1),
				content: [
					{ type: "toolCall", id: "call-report", name: "mcp__reports__publish", arguments: {} },
				],
				stopReason: "toolUse",
			}),
			{ mcpTools: [{ server: "reports", name: "publish", run: () => "published" }] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const vault = makeInboundChannelVault({
						sendRule: () => Effect.succeed(null),
						hasCredential: () => Effect.succeed(true),
						authorization: () => Effect.succeed("discord-revision"),
						send: () =>
							Effect.succeed({
								ok: true,
								status: 200,
								body: JSON.stringify({ id: appId, verify_key: verifyKey }),
								location: null,
								content_type: "application/json",
							}),
						file: () => Effect.die("A Discord interaction carries no files."),
					})
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(ChannelNetwork, async (input, init) => {
									const request = new Request(input, init)
									const ids = [...(await request.text()).matchAll(/"custom_id":"([^"]+)"/gu)].map(
										([, id]) => id,
									)
									const buttons = ids.length > 0
									const token = /interaction-token-\d+/u.exec(request.url)?.[0] ?? ""
									calls.push({ token, sent: buttons ? ids.join(" ") : "text" })
									const answer = buttons ? answers.get(token) : undefined
									if (buttons) {
										answers.delete(token)
									}
									if (answer === null) {
										throw new Error("The answer was lost.")
									}
									return answer ?? Response.json({ id: "1500000000000000001" })
								}),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, vault),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const create = Effect.fnUntraced(function* (path: string, input: unknown) {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path,
							body: input,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
						const body = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(body)).toBe(201)
						return body as { id: string; path: string }
					})
					const agent = yield* create("/v1/agents", {
						name: "Discord approvals",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "reports", url: "https://reports.mcp.example/mcp" }],
					})
					const environment = yield* create("/v1/environments", { name: "Discord approvals" })
					const binding = yield* create("/v1/inbound_channels", {
						type: "discord",
						agent_id: agent.id,
						environment_id: environment.id,
						credential: { vault_id: "vault-fixture", credential_id: "discord-bot-fixture" },
					})
					let asked = 0
					/**
					 * What the chat is sent for one call that waits for a person, when Discord answers the first
					 * buttons so and takes what follows. It waits for `sends` requests, however slow the machine is.
					 */
					const ask = Effect.fnUntraced(function* (answer: Response | null, sends = 1) {
						asked += 1
						const token = `interaction-token-${asked}`
						answers.set(token, answer)
						const sent = () => calls.flatMap((call) => (call.token === token ? [call.sent] : []))
						const body = JSON.stringify({
							type: 2,
							id: `140000000000000000${asked}`,
							application_id: appId,
							guild_id: "1200000000000000001",
							channel_id: `130000000000000000${asked}`,
							context: 0,
							token,
							data: { type: 1, name: "ask", options: [{ name: "text", type: 3, value: "Report" }] },
						})
						const timestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1000))
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							rawBody: body,
							headers: {
								"x-signature-timestamp": timestamp,
								"x-signature-ed25519": sign(
									null,
									Buffer.from(timestamp + body),
									privateKey,
								).toString("hex"),
							},
						})
						expect(yield* Effect.promise(() => response.json())).toEqual({ type: 5 })
						for (let step = 0; step < 400 && sent().length < sends; step += 1) {
							yield* host.fire
							yield* Effect.sleep("50 millis")
						}
						const [first] = sent()
						expect(first).toMatch(/^y:\S+ n:\S+$/u)
						return sent().map((each) => (each === first ? "buttons" : each))
					})
					const posted = { id: "1500000000000000001" }
					const once = ["buttons"]
					expect(yield* ask(Response.json(posted))).toEqual(once)
					expect(yield* ask(null)).toEqual(once)
					expect(yield* ask(Response.json(posted, { status: 401 }))).toEqual(once)
					// Put off, the same buttons are sent again, and no text.
					const again = ["buttons", "buttons"]
					expect(yield* ask(Response.json(posted, { status: 429 }), 2)).toEqual(again)
					expect(yield* ask(Response.json(posted, { status: 503 }), 2)).toEqual(again)
					const inText = ["buttons", "text"]
					expect(yield* ask(Response.json({}), 2)).toEqual(inText)
					expect(yield* ask(Response.json(posted, { status: 400 }), 2)).toEqual(inText)
					// Only a 200 stands for a posted message here.
					expect(yield* ask(Response.json(posted, { status: 201 }), 2)).toEqual(inText)
					// Nothing more is sent for any of them, though every wait of a retry is over.
					const before = [...calls]
					const now = Date.now.bind(Date)
					const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 10 * 60 * 1000)
					yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
					for (let step = 0; step < 10; step += 1) {
						yield* host.fire
						yield* Effect.sleep("20 millis")
					}
					expect(calls).toEqual(before)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"binds Google Chat with a service account key and replies in the direct message's thread",
	{ timeout: 120_000 },
	async () => {
		const projectNumber = "123456789012"
		const tokenUrl = "https://oauth2.googleapis.com/token"
		const keysUrl =
			"https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com"
		const keys = await channelSigningKeys("google-chat")
		if (keys === null) {
			throw new Error("Google Chat has no token proof.")
		}
		const minted = "minted-chat-bearer"
		const service = fakeService(googleChat, {
			credentials: { service_account: { access_token: minted } },
		})
		const grants: Array<Record<string, string>> = []
		let signer: { readonly type: "jwt_bearer" } | { readonly type: "basic" } = {
			type: "basic",
		}
		// What Google answers to the next messages, in order; null loses the answer.
		const answers: Array<Response | null> = []
		let posted = 0
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			if (request.url.startsWith("https://chat.googleapis.com/")) {
				posted += 1
				const answer = answers.shift()
				if (answer === null) {
					throw new Error("The answer was lost.")
				}
				if (answer !== undefined) {
					return answer
				}
			}
			return request.url === keysUrl
				? new Response(keys.keyDocument, { headers: { "content-type": "application/json" } })
				: service(request)
		}
		const messages: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			const text = extractLastUserText(context)
			messages.push(text)
			return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const vault = makeInboundChannelVault({
						sendRule: (_workspace, _credential, destination) =>
							Effect.succeed(
								destination !== tokenUrl
									? null
									: signer.type === "jwt_bearer"
										? signer
										: { type: "basic", username: "client", password: "{token}" },
							),
						hasCredential: (_workspace, _credential, destination) =>
							Effect.succeed(destination === undefined || destination === tokenUrl),
						authorization: () => Effect.succeed("chat-revision"),
						send: (_credential, request) =>
							Effect.sync(() => {
								expect(request).toMatchObject({ url: tokenUrl, method: "POST" })
								grants.push(Object.fromEntries(new URLSearchParams(request.body)))
								return {
									ok: true,
									status: 200,
									body: JSON.stringify({
										token_type: "Bearer",
										expires_in: 3599,
										access_token: minted,
									}),
									location: null,
									content_type: "application/json",
								}
							}),
						file: () => Effect.die("A token-proven delivery carries no files."),
					})
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(ChannelNetwork, network),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, vault),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const create = Effect.fnUntraced(function* (path: string, input: unknown) {
						const response = yield* api("POST", path, input)
						const body = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(body)).toBe(201)
						return body as { id: string; path: string; bot_user_id: string }
					})
					const agent = yield* create("/v1/agents", { name: "Chat agent", model: "gpt-4o-mini" })
					const environment = yield* create("/v1/environments", { name: "Chat environment" })
					const input = {
						type: "google-chat",
						agent_id: agent.id,
						environment_id: environment.id,
						space: projectNumber,
						settings: { project_number: projectNumber },
						credential: { vault_id: "vault-fixture", credential_id: "chat-key-fixture" },
					}
					const refusal = Effect.fnUntraced(function* (body: unknown) {
						const response = yield* api("POST", "/v1/inbound_channels", body)
						expect(response.status).toBe(400)
						return yield* Effect.promise(() => response.text())
					})
					for (const refused of [
						{ ...input, settings: undefined },
						{ ...input, settings: { project_number: "my-project-id" } },
						{ ...input, settings: { project_number: projectNumber, tenant: "fixture" } },
						{ ...input, space: "987654321098" },
					]) {
						expect(yield* refusal(refused)).toContain("project_number")
					}
					expect(yield* refusal(input)).toContain("jwt_bearer service account key")
					expect(grants).toHaveLength(0)
					signer = { type: "jwt_bearer" }
					const binding = yield* create("/v1/inbound_channels", input)
					expect(binding.bot_user_id).toBe(projectNumber)
					expect(grants).toEqual([
						{
							grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
							scope: "https://www.googleapis.com/auth/chat.bot",
						},
					])

					const deliver = Effect.fnUntraced(function* (text: string, audience = projectNumber) {
						const signed = yield* Effect.promise(() =>
							signedChannelDelivery(
								"google-chat",
								{
									text,
									id: `spaces/dm-fixture/messages/${text}`,
									space: "dm-fixture",
									thread: "spaces/dm-fixture/threads/t1",
								},
								"",
								{ jwt: { keys, audience } },
							),
						)
						if (!signed.ok) {
							return yield* Effect.die(new Error(signed.reason))
						}
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							rawBody: yield* Effect.promise(() => signed.request.text()),
							headers: Object.fromEntries(signed.request.headers),
						})
						return response.status
					})
					expect(yield* deliver("Hello Chat", "987654321098")).toBe(401)
					expect(yield* deliver("Hello Chat")).toBe(200)
					for (let step = 0; step < 60 && service.calls.length < 1; step += 1) {
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					expect(messages).toEqual(["Hello Chat"])
					expect(service.calls).toEqual([
						expect.objectContaining({
							kind: "reply",
							credential: "service_account",
							method: "POST",
							url: "https://chat.googleapis.com/v1/spaces/dm-fixture/messages?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD",
							body: {
								text: "Reply to Hello Chat",
								thread: { name: "spaces/dm-fixture/threads/t1" },
							},
						}),
					])
					expect(grants).toHaveLength(1)

					const listed = yield* api("GET", `/v1/inbound_channels/${binding.id}/conversations`)
					const { data } = (yield* Effect.promise(() => listed.json())) as {
						readonly data: ReadonlyArray<{ readonly id: string }>
					}
					const taken = { name: "spaces/dm-fixture/messages/m1" }
					const sent = Effect.fnUntraced(function* (answer: Response | null) {
						answers.push(answer)
						const before = posted
						const response = yield* api(
							"POST",
							`/v1/inbound_channels/${binding.id}/conversations/${data[0]?.id}/messages`,
							{ text: "Status" },
						)
						expect(posted).toBe(before + 1)
						const body = yield* Effect.promise(() => response.text())
						return response.status === 201
							? "sent"
							: body.includes("may have been posted")
								? "uncertain"
								: "refused"
					})
					// An answer is read whatever its success status says.
					expect(yield* sent(Response.json(taken, { status: 201 }))).toBe("sent")
					expect(yield* sent(Response.json({}))).toBe("refused")
					expect(yield* sent(null)).toBe("uncertain")
					expect(grants).toHaveLength(1)
					// A refused token is not used again.
					expect(yield* sent(Response.json(taken, { status: 401 }))).toBe("refused")
					expect(yield* sent(Response.json(taken))).toBe("sent")
					expect(grants).toHaveLength(2)

					const before = posted
					answers.push(
						Response.json(taken, { status: 429, headers: { "retry-after": "1" } }),
						Response.json(taken, { status: 503, headers: { "retry-after": "1" } }),
					)
					expect(yield* deliver("Hello again")).toBe(200)
					for (let step = 0; step < 120 && posted < before + 3; step += 1) {
						yield* host.fire
						yield* Effect.sleep("50 millis")
					}
					expect(posted).toBe(before + 3)
					expect(service.calls.at(-1)).toMatchObject({ body: { text: "Reply to Hello again" } })

					answers.push(Response.json(taken, { status: 400 }))
					expect(yield* deliver("Hello refused")).toBe(200)
					const refusedReplies = Effect.map(channelEvents(api, binding.id), (events) =>
						events.filter((event) => event === "failed reply_refused"),
					)
					let refusedReply: ReadonlyArray<string> = []
					for (let step = 0; step < 60 && refusedReply.length === 0; step += 1) {
						yield* host.fire
						yield* Effect.sleep("50 millis")
						refusedReply = yield* refusedReplies
					}
					expect(refusedReply).toHaveLength(1)
					expect(posted).toBe(before + 4)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	},
)

type ChannelBody = Readonly<
	Record<string, string | { readonly type: string; readonly ids?: ReadonlyArray<string> }>
>

const afterCall =
	<Args extends ReadonlyArray<unknown>, A, E>(
		call: (...args: Args) => Effect.Effect<A, E>,
		after: (value: A) => Effect.Effect<unknown>,
	) =>
	(...args: Args) =>
		Effect.tap(call(...args), after)

const enrollmentHost = Effect.gen(function* () {
	const base = yield* callbackHost
	const directory = yield* callbackHost
	const missing = yield* callbackHost
	const gap = "inc_000000000000000000000000"
	const enrolled = yield* Deferred.make<void>()
	const bind = yield* Deferred.make<void>()
	const read = yield* Deferred.make<void>()
	const resume = yield* Deferred.make<void>()
	let active = false
	const layer = Layer.succeed(ObjectHost, {
		declare: (_name, implementation) =>
			Effect.gen(function* () {
				const index = yield* directory.build(implementation)
				const empty = yield* missing.build(implementation)
				const channel = yield* base.build(implementation)
				return {
					getByName: (key: string) => {
						if (key === gap) {
							return empty
						}
						const methods = key.startsWith("directory:") ? index : channel
						if (!active) {
							return methods
						}
						const { enroll, get } = methods
						if (enroll === undefined || get === undefined) {
							throw new Error("Missing channel object methods")
						}
						return {
							...methods,
							enroll: afterCall(enroll, () =>
								Effect.andThen(Deferred.succeed(enrolled, undefined), Deferred.await(bind)),
							),
							get: afterCall(get, (value) =>
								value === null
									? Effect.andThen(Deferred.succeed(read, undefined), Deferred.await(resume))
									: Effect.void,
							),
						}
					},
				}
			}),
	})
	const during = <A extends { id: string }>(
		create: Effect.Effect<A>,
		channels: typeof InboundChannels.Service,
	) =>
		Effect.gen(function* () {
			if (channels === null) {
				throw new Error("No channel service")
			}
			active = true
			const creating = yield* Effect.forkChild(create)
			yield* Deferred.await(enrolled)
			const listing = yield* Effect.forkChild(channels.list(DEFAULT_WORKSPACE_ID, undefined, 1))
			yield* Deferred.await(read)
			yield* Deferred.succeed(bind, undefined)
			const created = yield* Fiber.join(creating)
			yield* Deferred.succeed(resume, undefined)
			expect(yield* Fiber.join(listing)).toEqual({ data: [], next: null })
			expect((yield* channels.get(created.id, DEFAULT_WORKSPACE_ID))?.id).toBe(created.id)
			expect(
				(yield* channels.list(DEFAULT_WORKSPACE_ID, undefined, 1)).data.map((row) => row.id),
			).toEqual([created.id])
			if ((yield* channels.get(created.id, DEFAULT_WORKSPACE_ID))?.credential) {
				expect(
					yield* channels.replyingWith(DEFAULT_WORKSPACE_ID, { vault_id: "vault-fixture" }),
				).toBe(created.id)
			}
			active = false
			const other = WorkspaceId.make("ws_other")
			expect(yield* channels.list(other, undefined, 1)).toEqual({ data: [], next: null })
			expect(yield* channels.replyingWith(other, { vault_id: "vault-fixture" })).toBeNull()
			yield* Effect.orDie(directory.storage.put("enrolled:" + gap, true))
			expect(yield* channels.list(DEFAULT_WORKSPACE_ID, undefined, 1)).toEqual({
				data: [],
				next: gap,
			})
			expect(yield* channels.list(DEFAULT_WORKSPACE_ID, gap, 1)).toMatchObject({
				data: [{ id: created.id }],
				next: null,
			})
			yield* Effect.orDie(directory.storage.delete("enrolled:" + gap))
			return created
		})
	return { ...base, layer, during, directory: directory.storage }
})

const channelPoll = (fire: Effect.Effect<void>, timeoutMs: number) =>
	Effect.gen(function* () {
		vi.useFakeTimers({ toFake: ["Date"] })
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				vi.useRealTimers()
			}),
		)
		const tick = 150
		return (done: (elapsedMs: number) => boolean, withinMs = timeoutMs) =>
			Effect.gen(function* () {
				yield* fire
				for (let elapsed = 0; !done(elapsed); elapsed += tick) {
					if (elapsed >= withinMs) {
						return yield* Effect.die(new Error("Channel did not reach the expected state"))
					}
					// Only Date is simulated. Give pending model I/O a timer turn before moving it forward.
					yield* Effect.sleep("1 milli")
					vi.advanceTimersByTime(tick)
					yield* fire
				}
			})
	})

const installationFixture =
	(
		run: (fixture: {
			readonly interleaved: (
				body: ChannelBody,
			) => Effect.Effect<{ id: string; path: string; receiver_url?: string }>
			readonly inputs: Array<string>
			readonly replies: Array<string>
			readonly post: (path: string, delivery: WebhookRequest) => Effect.Effect<Response>
			readonly create: (
				body: ChannelBody,
			) => Effect.Effect<{ id: string; path: string; receiver_url?: string }>
			readonly refused: (body: ChannelBody) => Effect.Effect<number>
			readonly sessions: (id: string) => Effect.Effect<ReadonlyArray<string>>
			readonly settle: (count: number) => Effect.Effect<void>
			readonly api: (method: string, path: string, body?: unknown) => Effect.Effect<Response>
			/** What the vendor answers to the next replies, in order; it takes every other one. */
			readonly outcomes: Array<ChannelSendOutcome | "crash">
			readonly attempts: Array<string>
			readonly events: Array<WebhookEventPublication>
			readonly until: (done: () => boolean, withinMs?: number) => Effect.Effect<void>
			readonly channels: NonNullable<typeof InboundChannels.Service>
			readonly storage: ReturnType<typeof makeMemoryObjectStorage>
		}) => Effect.Effect<void>,
		messages: Readonly<Record<string, { readonly sender: string; readonly text: string }>> = {},
		/** Holds the model's answer to a message. Given, a message sent into a running turn steers it. */
		held?: (text: string) => Promise<void>,
	) =>
	async () => {
		const inputs: Array<string> = []
		const replies: Array<string> = []
		const outcomes: Array<ChannelSendOutcome | "crash"> = []
		const attempts: Array<string> = []
		const events: Array<WebhookEventPublication> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				inputs.push(text)
				await held?.(text)
				return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
			},
			held === undefined ? {} : { steer: "pi" as const },
		)
		const unexpected = () => Effect.die("Unexpected Vault call in the installation fixture.")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* enrollmentHost
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								ConfigProvider.layer(
									ConfigProvider.fromUnknown({
										CHECKFU_INBOUND_REGISTRATION_ORIGIN: "https://hooks.example.test",
									}),
								),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: unexpected,
										setup: unexpected,
										subscription: unexpected,
										discover: unexpected,
										read: unexpected,
										reply: unexpected,
									},
									checkShared: () =>
										Effect.succeed({ identity: "U_bot", authorization: "revision" }),
									check: unexpected,
									checkCustom: unexpected,
									tokenSigner: unexpected,
									call: unexpected,
									post: unexpected,
									file: unexpected,
									checkForm: (_, __, address) =>
										Effect.succeed({ identity: address.account, authorization: "revision" }),
									checkPrivate: (_, __, identity) =>
										Effect.succeed(
											identity === undefined ? null : { identity, authorization: "revision" },
										),
									active: () => Effect.succeed("active"),
									readForm: (_, __, prepared) => {
										const message = messages[prepared.resourceId]
										return Effect.succeed({
											status: "ok",
											message:
												message === undefined
													? null
													: {
															kind: "direct",
															id: prepared.resourceId,
															route: prepared.recipient,
															space: message.sender,
															sender: message.sender,
															text: message.text,
															thread: null,
														},
										} as const)
									},
									replyForm: (_, __, address, sender, text) =>
										Effect.sync(() => {
											replies.push(`${address.recipient} ${sender} ${text}`)
											return { status: "sent" } as const
										}),
									typing: () => Effect.succeed(false),
									update: () => Effect.die(new Error("Unexpected message update.")),
									reply: (_, __, address, content) =>
										Effect.sync(() => {
											const text = typeof content === "string" ? content : content.text
											attempts.push(text)
											const outcome = outcomes.shift() ?? ({ status: "sent" } as const)
											if (outcome === "crash") {
												throw new Error("The channel stopped during the send.")
											}
											if (outcome.status === "sent") {
												replies.push(`${address.route} ${address.space} ${text}`)
											}
											return outcome
										}),
								}),
								Layer.succeed(WebhookEvents, {
									publish: (event) => Effect.sync(() => void events.push(event)),
								}),
							]),
						),
					)
					const channels = Context.get(context, InboundChannels)
					if (channels === null) {
						throw new Error("No channel service")
					}
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, channels),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const resource = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						const created = yield* Effect.promise(() => response.json())
						expect(response.status, JSON.stringify(created)).toBe(201)
						return created as { id: string; path: string; receiver_url?: string }
					})
					const agent = yield* resource("/v1/agents", {
						name: "Installation agent",
						model: "gpt-4o-mini",
					})
					const environment = yield* resource("/v1/environments", {
						name: "Installation environment",
					})
					const target = (body: ChannelBody) => ({
						agent_id: agent.id,
						environment_id: environment.id,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						...body,
					})
					const until = yield* channelPoll(host.fire, 6750)
					yield* run({
						inputs,
						replies,
						outcomes,
						attempts,
						events,
						until,
						api,
						storage: host.storage,
						channels,
						interleaved: (body) =>
							host.during(resource("/v1/inbound_channels", target(body)), channels),
						create: (body) => resource("/v1/inbound_channels", target(body)),
						refused: (body) =>
							Effect.map(
								api("POST", "/v1/inbound_channels", target(body)),
								(response) => response.status,
							),
						post: (path, delivery) =>
							sendRequest(fetch, {
								method: "POST",
								path,
								rawBody: new TextDecoder().decode(delivery.body),
								headers: Object.fromEntries(delivery.headers),
							}),
						sessions: (id) =>
							Effect.gen(function* () {
								const listed = yield* api("GET", `/v1/inbound_channels/${id}/conversations`)
								const page = (yield* Effect.promise(() => listed.json())) as {
									readonly data: ReadonlyArray<{ readonly session_id: string }>
								}
								return page.data.map(({ session_id }) => session_id)
							}),
						settle: (count) => until(() => replies.length === count),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}

it(
	"gives each sender to a signed number its own session and replies from that number to that sender",
	{ timeout: 90_000 },
	installationFixture(({ create, refused, post, sessions, settle, inputs, replies }) =>
		Effect.gen(function* () {
			const number = "106540352242922"
			const secret = "fixture-signed-number-secret"
			const input = {
				type: "whatsapp",
				identity_id: number,
				signing_secret: secret,
				verification_token: "fixture-signed-number-setup",
			}
			expect(yield* refused({ ...input, space: "US.1" })).toBe(400)
			const binding = yield* create(input)
			const deliver = (sender: string, account = number) =>
				Effect.flatMap(
					Effect.promise(() =>
						signedRequest(
							"whatsapp",
							JSON.stringify({
								object: "whatsapp_business_account",
								entry: [
									{
										id: "fixture-account",
										changes: [
											{
												field: "messages",
												value: {
													messaging_product: "whatsapp",
													metadata: { phone_number_id: account },
													messages: [
														{
															id: "wamid.Zmlyc3Q=",
															from_user_id: sender,
															type: "text",
															text: { body: `From ${sender}` },
														},
													],
												},
											},
										],
									},
								],
							}),
							secret,
						),
					),
					(delivery) =>
						Effect.flatMap(post(binding.path, delivery), (response) =>
							Effect.promise(() => response.json()),
						),
				)
			expect(yield* deliver("US.1", "106540352242921")).toEqual({ status: "ignored" })
			expect(yield* deliver("US.1")).toEqual({ status: "accepted" })
			expect(yield* deliver("US.1")).toEqual({ status: "accepted" })
			expect(yield* deliver("US.2")).toEqual({ status: "accepted" })
			yield* settle(2)
			expect(inputs.toSorted()).toEqual(["From US.1", "From US.2"])
			expect(replies.toSorted()).toEqual([
				`${number} US.1 Reply to From US.1`,
				`${number} US.2 Reply to From US.2`,
			])
			expect(new Set(yield* sessions(binding.id)).size).toBe(2)
		}),
	),
)

it(
	"lists a workspace's bound channels without secrets until they are revoked",
	{ timeout: 90_000 },
	installationFixture(({ interleaved, refused, api }) =>
		Effect.gen(function* () {
			const list = (query = "") =>
				Effect.flatMap(api("GET", `/v1/inbound_channels${query}`), (response) =>
					Effect.promise(() => response.json()),
				)
			const input = {
				type: "whatsapp",
				identity_id: "106540352242922",
				signing_secret: "fixture-signed-number-secret",
				verification_token: "fixture-signed-number-setup",
			}
			expect(yield* list()).toEqual({ data: [], next_page: null })
			expect(yield* refused({ ...input, space: "US.1" })).toBe(400)
			expect(yield* list()).toEqual({ data: [], next_page: null })
			const binding = yield* interleaved(input)
			const { signing_secret: _, verification_token: __, ...shown } = input
			expect(yield* list("?limit=1")).toEqual({
				data: [{ ...binding, ...shown, has_session_inputs: false }],
				next_page: null,
			})
			expect(yield* list(`?page=${binding.id}`)).toEqual({ data: [], next_page: null })
			expect((yield* api("GET", "/v1/inbound_channels?limit=0")).status).toBe(400)
			expect((yield* api("DELETE", `/v1/inbound_channels/${binding.id}`)).status).toBe(200)
			expect(yield* list()).toEqual({ data: [], next_page: null })
		}),
	),
)

it("compares a stored latest activity time with two pages of conversation rows", async () => {
	await Effect.runPromise(
		Effect.gen(function* () {
			const store = makeMemoryObjectStorage()
			const admitted: Array<number> = []
			const seen = new Set<string>()
			const summary = "latest"
			const listSummary = () => store.get<number | null>(summary)
			expect(yield* listSummary()).toBeUndefined()
			yield* store.put(summary, null)
			expect(yield* listSummary()).toBeNull()
			let reads = 0
			let writes = 0
			const record = Effect.fnUntraced(function* (
				id: string,
				thread: number,
				at: number,
				accepted = true,
			) {
				if (!accepted || seen.has(id)) {
					return
				}
				seen.add(id)
				admitted.push(at)
				yield* store.transaction(
					Effect.gen(function* () {
						yield* store.put("conversation:" + String(thread).padStart(3, "0"), {
							lastActivityAt: at,
						})
						const previous = yield* listSummary()
						reads++
						if (previous === null || (previous !== undefined && at > previous)) {
							yield* store.put(summary, at)
							writes++
						}
					}),
				)
			})
			const lazyLatest = Effect.gen(function* () {
				const first = yield* store.list<{ lastActivityAt: number }>({
					prefix: "conversation:",
					limit: 101,
				})
				const entries = [...first]
				if (entries.length > 100) {
					const cursor = entries[99]?.[0]
					if (cursor === undefined) {
						throw new Error("Missing conversation cursor")
					}
					entries.length = 100
					const next = yield* store.list<{ lastActivityAt: number }>({
						prefix: "conversation:",
						startAfter: cursor,
						limit: 101,
					})
					if (next.size > 100) {
						return undefined
					}
					entries.push(...next)
				}
				return entries.length === 0
					? null
					: Math.max(...entries.map(([, row]) => row.lastActivityAt))
			})
			expect(yield* lazyLatest).toBeNull()
			for (let index = 1; index <= 101; index++) {
				yield* record(String(index), index, index)
			}
			expect(yield* lazyLatest).toBe(Math.max(...admitted))
			yield* record("late retry", 101, 5)
			yield* record("101", 101, 150)
			yield* record("rejected", 101, 200, false)
			expect(admitted).toHaveLength(102)
			expect(yield* listSummary()).toBe(Math.max(...admitted))
			expect(yield* lazyLatest).toBe(100)
			expect({ reads, writes }).toEqual({ reads: 102, writes: 101 })
			for (let index = 102; index <= 201; index++) {
				yield* record(String(index), index, index)
			}
			expect(yield* lazyLatest).toBeUndefined()
			expect(yield* listSummary()).toBe(Math.max(...admitted))
			expect(yield* store.delete(summary)).toBe(true)
			expect(yield* listSummary()).toBeUndefined()
			yield* record("legacy", 201, 1)
			expect(yield* listSummary()).toBeUndefined()
		}),
	)
})

const signedNumber = "106540352242922"
const signedNumberSecret = "fixture-signed-number-secret"
const signedNumberInput = {
	type: "whatsapp",
	identity_id: signedNumber,
	signing_secret: signedNumberSecret,
	verification_token: "fixture-signed-number-setup",
}
const signedNumberText = (id: string, text: string, sender = "US.1") =>
	Effect.promise(() =>
		signedRequest(
			"whatsapp",
			JSON.stringify({
				object: "whatsapp_business_account",
				entry: [
					{
						id: "fixture-account",
						changes: [
							{
								field: "messages",
								value: {
									messaging_product: "whatsapp",
									metadata: { phone_number_id: signedNumber },
									messages: [{ id, from_user_id: sender, type: "text", text: { body: text } }],
								},
							},
						],
					},
				],
			}),
			signedNumberSecret,
		),
	)

const channelEvents = (
	api: (method: string, path: string) => Effect.Effect<Response>,
	channel: string,
) =>
	Effect.gen(function* () {
		const listed = yield* api("GET", `/v1/inbound_channels/${channel}/events`)
		const { data } = (yield* Effect.promise(() => listed.json())) as {
			readonly data: ReadonlyArray<{ readonly outcome: string; readonly reason?: string }>
		}
		return data.map(({ outcome, reason }) =>
			reason === undefined ? outcome : `${outcome} ${reason}`,
		)
	})

it(
	"takes one of two copies of a message that arrive at once",
	{ timeout: 90_000 },
	installationFixture(({ api, create, post, settle, inputs }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const copy = Effect.flatMap(signedNumberText("wamid.Y29weQ==", "Once"), (delivery) =>
				post(binding.path, delivery),
			)
			const answers = yield* Effect.all([copy, copy], { concurrency: 2 })
			expect(answers.map(({ status }) => status)).toEqual([200, 200])
			yield* settle(1)
			expect(inputs).toEqual(["Once"])
			expect((yield* channelEvents(api, binding.id)).toSorted()).toEqual([
				"deduplicated",
				"received",
				"replied",
			])
		}),
	),
)

/** A new comment on one issue, as the repository's webhook sends it. */
const issueComment = (index: number) =>
	Effect.promise(() =>
		signedRequest(
			"github",
			JSON.stringify({
				action: "created",
				repository: { node_id: "R_fixture" },
				issue: { node_id: "I_fixture" },
				comment: { node_id: `IC_${index}`, body: `Comment ${index}` },
				sender: { node_id: "U_person", type: "User" },
			}),
			signedNumberSecret,
		),
	)

it(
	"takes every comment of a burst on one issue, in order, since the platform sends none again",
	{ timeout: 90_000 },
	installationFixture(({ api, create, post, until, inputs }) =>
		Effect.gen(function* () {
			const binding = yield* create({
				type: "github",
				identity_id: "R_fixture",
				space: "I_fixture",
				signing_secret: signedNumberSecret,
			})
			const comments = Array.from({ length: 12 }, (_, index) => index + 1)
			const answers = yield* Effect.forEach(comments, (index) =>
				Effect.flatMap(issueComment(index), (delivery) => post(binding.path, delivery)),
			)
			expect(answers.map(({ status }) => status)).toEqual(comments.map(() => 200))
			// Jobs run in delivery ID order. A job polled before the head can sleep two seconds
			// per predecessor, even if all those predecessors are admitted in the same pass.
			yield* until(() => inputs.length === comments.length, 6750 + 2000 * (comments.length - 1))
			expect(inputs).toEqual(comments.map((index) => `Comment ${index}`))
			expect(yield* channelEvents(api, binding.id)).not.toContain("failed queue_full")
		}),
	),
)

it(
	"answers 429 to a message past 32 waiting in a conversation or 128 in the channel, says why, and takes it when it is sent again",
	{ timeout: 90_000 },
	installationFixture(({ api, create, post, until, inputs }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const send = (sender: string, index: number) =>
				Effect.flatMap(
					signedNumberText(
						`wamid.${btoa(`${sender}-${index}`)}`,
						`Message ${index}`,
						`US.${sender}`,
					),
					(delivery) => Effect.map(post(binding.path, delivery), ({ status }) => status),
				)
			const refusals = Effect.map(channelEvents(api, binding.id), (events) =>
				events.filter((event) => event !== "received"),
			)
			for (const sender of ["1", "2", "3", "4"]) {
				for (let index = 1; index <= 32; index++) {
					expect(yield* send(sender, index)).toBe(200)
				}
				if (sender === "1") {
					expect(yield* send(sender, 33)).toBe(429)
					expect(yield* refusals).toEqual(["failed queue_full"])
				}
			}
			expect(yield* send("5", 1)).toBe(429)
			yield* until(() => inputs.length > 0)
			expect(yield* send("5", 1)).toBe(200)
		}),
	),
)

it(
	"says once that an admitted sender's message was over the text limit, and takes one at the limit",
	{ timeout: 90_000 },
	installationFixture(({ api, create, post, until, events, inputs, replies, sessions }) =>
		Effect.gen(function* () {
			const binding = yield* create({
				...signedNumberInput,
				senders: { type: "listed", ids: ["US.1"] },
			})
			const send = (id: string, text: string, sender?: string) =>
				Effect.gen(function* () {
					const answer = yield* post(binding.path, yield* signedNumberText(id, text, sender))
					expect(answer.status).toBe(200)
					const body: unknown = yield* Effect.promise(() => answer.json())
					return body
				})
			const long = "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)
			expect(yield* send("wamid.c3RyYW5nZXI=", long, "US.2")).toEqual({ status: "ignored" })
			expect(events).toEqual([])
			for (const _ of [1, 2]) {
				expect(yield* send("wamid.bG9uZw==", long)).toEqual({ status: "ignored" })
			}
			yield* until(() => events.length > 0)
			expect(yield* channelEvents(api, binding.id)).toEqual([
				"deduplicated",
				"failed message_too_long",
				"ignored sender_not_admitted",
			])
			expect(events).toMatchObject([
				{ event_type: "inbound_channel.delivery_failed", data: { reason: "message_too_long" } },
			])
			expect([...inputs, ...replies, ...(yield* sessions(binding.id))]).toEqual([])

			expect(yield* send("wamid.bGltaXQ=", long.slice(1))).toEqual({ status: "accepted" })
			yield* until(() => replies.length > 0)
			expect(inputs).toEqual([long.slice(1)])
			expect(events).toHaveLength(1)
		}),
	),
)

it(
	"accepts a message for a paused workspace, starts nothing and says why",
	{ timeout: 90_000 },
	installationFixture(({ api, create, post, until, events, inputs, replies }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const paused = yield* api("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
				admission: { new_work: "paused" },
			})
			expect(paused.status).toBe(200)
			const answer = yield* post(binding.path, yield* signedNumberText("wamid.cGF1c2U=", "Hello"))
			expect(answer.status).toBe(200)
			yield* until(() => events.length === 1)
			expect(yield* channelEvents(api, binding.id)).toEqual(["failed workspace_paused", "received"])
			expect(events).toMatchObject([{ data: { reason: "workspace_paused" } }])
			expect([...inputs, ...replies]).toEqual([])
		}),
	),
)

it(
	"sends a long reply as parts cut at paragraph breaks, in order, and sends a part the vendor put off once",
	{ timeout: 90_000 },
	installationFixture(({ create, post, settle, replies, outcomes, attempts, events }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const first = "a".repeat(3000)
			const second = "b".repeat(3000)
			yield* post(binding.path, yield* signedNumberText("wamid.bG9uZw==", `${first}\n\n${second}`))
			yield* settle(2)
			expect(replies).toEqual([
				`${signedNumber} US.1 Reply to ${first}\n\n`,
				`${signedNumber} US.1 ${second}`,
			])

			outcomes.push(
				{ status: "throttled", retryAfterMs: 300 },
				{ status: "sent" },
				{ status: "unavailable" },
			)
			yield* post(binding.path, yield* signedNumberText("wamid.d2FpdA==", `${first}\n\n${second}`))
			yield* settle(4)
			expect(replies.slice(2)).toEqual(replies.slice(0, 2))
			expect(attempts.slice(2)).toEqual([
				`Reply to ${first}\n\n`,
				`Reply to ${first}\n\n`,
				second,
				second,
			])
			expect(events).toEqual([])
		}),
	),
)

it(
	"refuses to take the replies to a message where the platform starts no thread for it, and leaves the conversation with its session",
	{ timeout: 90_000 },
	installationFixture(({ create, post, settle, sessions, api, attempts, channels }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			yield* post(binding.path, yield* signedNumberText("wamid.Zmlyc3Q=", "First"))
			yield* settle(1)
			const own = yield* sessions(binding.id)
			const listed = yield* api("GET", `/v1/inbound_channels/${binding.id}/conversations`)
			const { data } = (yield* Effect.promise(() => listed.json())) as {
				readonly data: ReadonlyArray<{ readonly id: string }>
			}
			expect(
				yield* channels.send(
					binding.id,
					DEFAULT_WORKSPACE_ID,
					data[0]?.id ?? "",
					"Daily report",
					null,
					SessionId.make(`sess_${"0".repeat(24)}`),
				),
			).toEqual({ status: "no_thread" })
			expect(attempts).toEqual(["Reply to First"])
			yield* post(binding.path, yield* signedNumberText("wamid.c2Vjb25k", "Second"))
			yield* settle(2)
			expect(yield* sessions(binding.id)).toEqual(own)
		}),
	),
)

it(
	"tells the workspace's webhooks once about each sender who gets an identity, however it is made",
	{ timeout: 90_000 },
	installationFixture(({ create, post, api, until, events }) =>
		Effect.gen(function* () {
			const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
			const made = () =>
				events.filter(({ event_type }) => event_type === "inbound_channel.identity_created")
			const created = (channel: string, identity: string) => ({
				event_id: expect.stringMatching(/^evt_inbound_channel_[0-9a-f]{32}$/u),
				event_type: "inbound_channel.identity_created",
				resource_type: "inbound_channel",
				resource_id: channel,
				workspace_id: expect.any(String),
				occurred_at: expect.any(Number),
				data: { identity_id: identity },
			})
			const identities = (channel: string) =>
				Effect.gen(function* () {
					const page = yield* json<{ data: ReadonlyArray<{ id: string; sender: string }> }>(
						yield* api("GET", `/v1/inbound_channels/${channel}/identities`),
					)
					return page.data
				})
			const binding = (yield* create(signedNumberInput)) as { id: string; path: string }
			const at = `/v1/inbound_channels/${binding.id}`
			const vault = yield* json<{ id: string }>(
				yield* api("POST", "/v1/vaults", { display_name: "One person" }),
			)
			const { code } = yield* json<{ code: string }>(
				yield* api("POST", `${at}/pairing_codes`, { vault_ids: [vault.id] }),
			)
			const typed = yield* signedNumberText("wamid.Y29kZQ==", code)
			yield* post(binding.path, typed)
			yield* post(binding.path, typed)
			yield* until(() => made().length > 0)
			const [paired] = yield* identities(binding.id)
			expect(made()).toEqual([created(binding.id, paired?.id ?? "")])

			// The same person linked again is a new event.
			expect((yield* api("DELETE", `${at}/identities/${paired?.id}`)).status).toBe(200)
			const link = { sender: paired?.sender, vault_ids: [vault.id] }
			expect((yield* api("POST", `${at}/identities`, link)).status).toBe(201)
			expect((yield* api("POST", `${at}/identities`, link)).status).toBe(409)
			yield* until(() => made().length > 1)
			expect(made()).toHaveLength(2)
			expect(made()[1]).toEqual(created(binding.id, paired?.id ?? ""))

			// A channel that gives each sender a vault makes the identity on the first message.
			expect((yield* api("DELETE", `${at}/identities/${paired?.id}`)).status).toBe(200)
			expect((yield* api("POST", at, { sender_vaults: { type: "create" } })).status).toBe(200)
			yield* post(binding.path, yield* signedNumberText("wamid.Zmlyc3Q=", "Hello"))
			yield* until(() => made().length > 2)
			expect(yield* identities(binding.id)).toHaveLength(1)
			expect(made().slice(2)).toEqual([created(binding.id, paired?.id ?? "")])
			expect(new Set(made().map(({ event_id }) => event_id)).size).toBe(3)
		}),
	),
)

it(
	"repeats the same event, records it once and answers once when linking a sender is cut after its event was queued",
	{ timeout: 90_000 },
	installationFixture(({ create, post, api, until, events, replies, storage }) =>
		Effect.gen(function* () {
			const made = () =>
				events.filter(({ event_type }) => event_type === "inbound_channel.identity_created")
			const binding = yield* create(signedNumberInput)
			const at = `/v1/inbound_channels/${binding.id}`
			const stored = yield* api("POST", "/v1/vaults", { display_name: "One person" })
			const vault = (yield* Effect.promise(() => stored.json())) as { id: string }
			const offered = yield* api("POST", `${at}/pairing_codes`, { vault_ids: [vault.id] })
			const { code } = (yield* Effect.promise(() => offered.json())) as { code: string }

			const put = storage.put
			let queued = false
			let cuts = 0
			Object.assign(storage, {
				put: (key: string, value: unknown) => {
					queued ||= key.startsWith("webhook-event:")
					return key.startsWith("pairing-reply:") && queued && cuts++ === 0
						? Effect.die(new Error("The channel stopped after the event was queued."))
						: put(key, value)
				},
			})
			yield* post(binding.path, yield* signedNumberText("wamid.Y3V0", code))
			yield* until(() => replies.length > 0 && made().length > 1)

			expect(cuts).toBeGreaterThan(0)
			expect(made()).toHaveLength(2)
			expect(made()[1]?.event_id).toBe(made()[0]?.event_id)
			expect(made()[1]?.data).toEqual(made()[0]?.data)
			expect(replies).toHaveLength(1)
			const listed = yield* api("GET", `${at}/identities`)
			expect(yield* Effect.promise(() => listed.json())).toMatchObject({
				data: [{ id: made()[0]?.data?.["identity_id"] }],
			})
			const audit = yield* api("GET", "/v1/audit?action=channel_identity.created")
			expect(yield* Effect.promise(() => audit.json())).toMatchObject({
				data: [{ resource_id: made()[0]?.data?.["identity_id"] }],
			})
		}),
	),
)

it(
	"tells the workspace's webhooks why a reply was not sent or a message was dropped, without their text",
	{ timeout: 90_000 },
	installationFixture(({ create, post, api, until, replies, outcomes, attempts, events }) =>
		Effect.gen(function* () {
			const binding = (yield* create(signedNumberInput)) as { id: string; path: string } & {
				readonly agent_id: string
			}
			const failure = (
				reason: string,
				conversation: { readonly conversation_id?: string } = {},
			) => ({
				event_id: expect.stringMatching(/^evt_inbound_channel_[0-9a-f]{32}$/u),
				event_type: "inbound_channel.delivery_failed",
				resource_type: "inbound_channel",
				resource_id: binding.id,
				workspace_id: expect.any(String),
				occurred_at: expect.any(Number),
				data: { reason, ...conversation },
			})
			const stored = { conversation_id: expect.stringMatching(/^chc_[0-9a-f]{48}$/u) }

			outcomes.push({ status: "refused" })
			yield* post(binding.path, yield* signedNumberText("wamid.cmVmdXNlZA==", "Refused secret"))
			yield* until(() => events.length === 1)
			expect(events).toEqual([failure("reply_refused", stored)])

			outcomes.push(
				...Array.from({ length: 11 }, () => ({ status: "throttled", retryAfterMs: 1 }) as const),
			)
			yield* post(binding.path, yield* signedNumberText("wamid.bGltaXRlZA==", "Limited secret"))
			yield* until(() => attempts.length === 2)
			const now = Date.now
			let skipped = 0
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skipped)
			yield* until(() => {
				skipped += 5 * 60_000
				return events.length === 2
			}).pipe(Effect.ensuring(Effect.sync(() => clock.mockRestore())))
			expect(events.at(-1)).toEqual(failure("reply_throttled", stored))
			expect(attempts).toHaveLength(12)

			outcomes.push({ status: "uncertain" })
			yield* post(binding.path, yield* signedNumberText("wamid.bG9zdA==", "Lost secret"))
			yield* until(() => events.length === 3)
			expect(events.at(-1)).toEqual(failure("reply_unconfirmed", stored))
			expect(attempts).toHaveLength(13)

			expect((yield* api("POST", `/v1/agents/${binding.agent_id}/archive`)).status).toBe(200)
			yield* post(
				binding.path,
				yield* signedNumberText("wamid.ZHJvcHBlZA==", "Dropped secret", "US.2"),
			)
			yield* until(() => events.length === 4)
			expect(events.at(-1)).toEqual(failure("agent_archived"))
			expect(new Set(events.map(({ event_id }) => event_id)).size).toBe(4)
			expect(JSON.stringify(events)).not.toContain("secret")
			expect(replies).toEqual([])
		}),
	),
)

it(
	"reports a reply whose send was cut off as unconfirmed, and does not send it again",
	{ timeout: 90_000 },
	installationFixture(({ create, post, until, outcomes, attempts, events }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			outcomes.push("crash")
			yield* post(binding.path, yield* signedNumberText("wamid.Y3Jhc2g=", "Cut off"))
			yield* until(() => events.length === 1)
			expect(events).toMatchObject([
				{ event_type: "inbound_channel.delivery_failed", data: { reason: "reply_unconfirmed" } },
			])
			yield* post(binding.path, yield* signedNumberText("wamid.bmV4dA==", "Next"))
			yield* until(() => attempts.length === 2)
			expect(attempts).toEqual(["Reply to Cut off", "Reply to Next"])
		}),
	),
)

const firstAnswered = Promise.withResolvers<void>()
it(
	"answers a message that came while its conversation's turn was answering, in the turn it moved to",
	{ timeout: 90_000 },
	installationFixture(
		({ create, post, api, sessions, until, settle, inputs, replies, events }) =>
			Effect.gen(function* () {
				const binding = yield* create(signedNumberInput)
				yield* post(binding.path, yield* signedNumberText("wamid.Zmlyc3Q=", "First"))
				yield* until(() => inputs.length === 1)
				const sent = Effect.gen(function* () {
					const [session] = yield* sessions(binding.id)
					if (session === undefined) {
						return 0
					}
					const listed = yield* api("GET", `/v1/sessions/${session}/events?limit=100`)
					const page = (yield* Effect.promise(() => listed.json())) as {
						readonly data: ReadonlyArray<{ readonly type: string }>
					}
					return page.data.filter(({ type }) => type === "user.message").length
				})
				// The turn is in its only model call, so it ends without reading the second message.
				yield* post(binding.path, yield* signedNumberText("wamid.c2Vjb25k", "Second"))
				yield* Effect.andThen(
					until(() => true),
					sent,
				).pipe(
					Effect.repeat({
						times: 45,
						schedule: Schedule.spaced("150 millis"),
						until: (count) => count === 2,
					}),
				)
				expect(replies).toEqual([])
				firstAnswered.resolve()
				yield* settle(2)
				expect(replies).toEqual([
					`${signedNumber} US.1 Reply to First`,
					`${signedNumber} US.1 Reply to Second`,
				])
				expect(events).toEqual([])
			}),
		{},
		// The hold ends by itself, so a failure before its release does not keep the model call open.
		(text) =>
			text === "First"
				? Promise.race([
						firstAnswered.promise,
						new Promise<void>((resolve) => {
							setTimeout(resolve, 30_000)
						}),
					])
				: Promise.resolve(),
	),
)

interface FollowedChannel {
	readonly agent_updates: string
	readonly refused_agent_update?: {
		readonly session_id: string
		readonly agent_version: number
		readonly message: string
	}
}

const followedChannel = (
	api: (method: string, path: string, body?: unknown) => Effect.Effect<Response>,
	channelId: string,
) => {
	const read = <A>(method: string, path: string, body?: unknown) =>
		Effect.flatMap(api(method, path, body), (response) =>
			Effect.promise(async () => {
				const answer: unknown = await response.json()
				expect(response.ok, JSON.stringify(answer)).toBe(true)
				return answer as A
			}),
		)
	const path = `/v1/inbound_channels/${channelId}`
	return {
		read,
		channel: read<FollowedChannel>("GET", path),
		change: (body: unknown) => read<FollowedChannel>("POST", path, body),
		publish: (agentId: string, body: unknown) =>
			read<{ readonly version: number }>("POST", `/v1/agents/${agentId}`, body),
		version: (sessionId: string) =>
			Effect.map(
				read<{ readonly agent: { readonly version: number } }>("GET", `/v1/sessions/${sessionId}`),
				({ agent }) => agent.version,
			),
		moves: (sessionId: string) =>
			Effect.map(
				read<{
					readonly data: ReadonlyArray<{
						readonly type: string
						readonly from_version?: number
						readonly to_version?: number
					}>
				}>("GET", `/v1/sessions/${sessionId}/events?limit=100`),
				({ data }) =>
					data
						.filter(({ type }) => type === "session.agent_updated")
						.map(({ from_version, to_version }) => [from_version, to_version]),
			),
	}
}

it(
	"moves an open conversation to its agent's published version before the next message, unless the channel keeps versions",
	{ timeout: 90_000 },
	installationFixture(({ create, post, api, sessions, settle, replies }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const { read, channel, change, publish, version, moves } = followedChannel(api, binding.id)
			expect((yield* channel).agent_updates).toBe("follow")
			const { agent_id: agentId } = yield* read<{ readonly agent_id: string }>(
				"GET",
				`/v1/inbound_channels/${binding.id}`,
			)

			yield* post(binding.path, yield* signedNumberText("wamid.b25l", "One"))
			yield* settle(1)
			const [session = ""] = yield* sessions(binding.id)
			expect(yield* version(session)).toBe(1)

			yield* publish(agentId, { system: "Answer in German." })
			expect(yield* version(session)).toBe(1)
			yield* post(binding.path, yield* signedNumberText("wamid.dHdv", "Two"))
			yield* settle(2)
			expect(yield* sessions(binding.id)).toEqual([session])
			expect(yield* version(session)).toBe(2)
			expect(yield* moves(session)).toEqual([[1, 2]])
			const replay = yield* read<{ readonly agent: { readonly version: number } }>(
				"POST",
				`/v1/sessions/${session}/replay`,
				{ turn: 1 },
			)
			expect(replay.agent.version).toBe(1)

			expect((yield* change({ agent_updates: "keep" })).agent_updates).toBe("keep")
			yield* publish(agentId, { system: "Answer in French." })
			yield* post(binding.path, yield* signedNumberText("wamid.dGhyZWU=", "Three"))
			yield* settle(3)
			expect(yield* version(session)).toBe(2)

			expect((yield* change({ agent_updates: "follow" })).agent_updates).toBe("follow")
			yield* post(binding.path, yield* signedNumberText("wamid.Zm91cg==", "Four"))
			yield* settle(4)
			expect(yield* version(session)).toBe(3)
			expect(yield* moves(session)).toEqual([
				[1, 2],
				[2, 3],
			])
			expect(replies.at(-1)).toBe(`${signedNumber} US.1 Reply to Four`)
			expect(yield* channel).not.toHaveProperty("refused_agent_update")
		}),
	),
)

it(
	"answers on the old version when a conversation cannot move, says why once, and moves it with the next version",
	{ timeout: 90_000 },
	installationFixture(({ create, post, api, sessions, settle, replies }) =>
		Effect.gen(function* () {
			const binding = yield* create(signedNumberInput)
			const { read, channel, change, publish, version, moves } = followedChannel(api, binding.id)
			const { agent_id: agentId } = yield* read<{ readonly agent_id: string }>(
				"GET",
				`/v1/inbound_channels/${binding.id}`,
			)
			yield* post(binding.path, yield* signedNumberText("wamid.b25l", "One"))
			yield* settle(1)
			const [session = ""] = yield* sessions(binding.id)

			const store = yield* read<{ readonly id: string }>("POST", "/v1/memory_stores", {
				name: "Gone",
			})
			yield* publish(agentId, {
				memory_stores: [{ type: "memory_store", memory_store_id: store.id }],
			})
			yield* read("POST", `/v1/memory_stores/${store.id}/archive`)
			yield* post(binding.path, yield* signedNumberText("wamid.dHdv", "Two"))
			yield* settle(2)
			expect(replies.at(-1)).toBe(`${signedNumber} US.1 Reply to Two`)
			expect(yield* version(session)).toBe(1)
			const refused = (yield* channel).refused_agent_update
			expect(refused).toMatchObject({ session_id: session, agent_version: 2 })
			expect(refused?.message).toContain("cannot run on version 2 of its Agent")
			expect(yield* read("GET", `/v1/sessions/${session}`)).not.toHaveProperty(
				"refused_agent_update",
			)

			yield* post(binding.path, yield* signedNumberText("wamid.dGhyZWU=", "Three"))
			yield* settle(3)
			expect((yield* channel).refused_agent_update).toEqual(refused)
			expect((yield* change({ agent_updates: "follow" })).refused_agent_update).toEqual(refused)
			expect(yield* change({ agent_updates: "keep" })).not.toHaveProperty("refused_agent_update")
			expect(yield* change({ agent_updates: "follow" })).not.toHaveProperty("refused_agent_update")

			yield* publish(agentId, { memory_stores: [] })
			yield* post(binding.path, yield* signedNumberText("wamid.Zm91cg==", "Four"))
			yield* settle(4)
			expect(yield* version(session)).toBe(3)
			expect(yield* moves(session)).toEqual([[1, 3]])
			expect(yield* channel).not.toHaveProperty("refused_agent_update")
		}),
	),
)

it.each(["the channel", "a request"])(
	"moves a conversation to a version once its refusal is repaired, when %s makes the move",
	{ timeout: 90_000 },
	(mover) =>
		installationFixture(({ create, post, api, sessions, settle }) =>
			Effect.gen(function* () {
				const binding = yield* create(signedNumberInput)
				const { read, channel, publish, version, moves } = followedChannel(api, binding.id)
				const { agent_id: agentId, environment_id: environmentId } = yield* read<{
					readonly agent_id: string
					readonly environment_id: string
				}>("GET", `/v1/inbound_channels/${binding.id}`)
				yield* post(binding.path, yield* signedNumberText("wamid.b25l", "One"))
				yield* settle(1)
				const [session = ""] = yield* sessions(binding.id)

				yield* publish(agentId, { tools: [{ type: "browser_toolset" }] })
				yield* post(binding.path, yield* signedNumberText("wamid.dHdv", "Two"))
				yield* settle(2)
				const refused = (yield* channel).refused_agent_update
				expect(refused).toMatchObject({ session_id: session, agent_version: 2 })
				expect(refused?.message).toContain("environment has no browser")

				yield* read("POST", `/v1/environments/${environmentId}`, {
					config: { type: "cloud", browser: { type: "cloud" } },
				})
				if (mover === "a request") {
					yield* read("POST", `/v1/sessions/${session}`, { agent_version: 2 })
				} else {
					yield* post(binding.path, yield* signedNumberText("wamid.dGhyZWU=", "Three"))
					yield* settle(3)
					expect(yield* version(session)).toBe(1)
					const now = Date.now.bind(Date)
					const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 60 * 60 * 1000)
					yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
				}
				expect((yield* channel).refused_agent_update).toEqual(refused)
				yield* post(binding.path, yield* signedNumberText("wamid.Zm91cg==", "Four"))
				yield* settle(mover === "a request" ? 3 : 4)
				expect(yield* version(session)).toBe(2)
				expect(yield* moves(session)).toEqual([[1, 2]])
				expect(yield* channel).not.toHaveProperty("refused_agent_update")
			}).pipe(Effect.scoped),
		)(),
)

const textAccount = `AC${"0".repeat(32)}`
const textMessage = (index: number) => `SM${String(index).padStart(32, "0")}`

it(
	"gives each listed sender to a text message number its own session and reply",
	{ timeout: 90_000 },
	installationFixture(
		({ api, create, refused, post, sessions, settle, events, inputs, replies }) =>
			Effect.gen(function* () {
				const recipient = "+15550001111"
				const secret = "fixture-text-message-auth-token0"
				const input = {
					type: "twilio",
					identity_id: textAccount,
					recipient,
					signing_secret: secret,
					senders: { type: "listed", ids: ["+15550002222", "+15550003333"] },
				}
				expect(yield* refused({ ...input, space: "sender" })).toBe(400)
				const binding = yield* create(input)
				const deliver = (index: number) =>
					Effect.flatMap(
						Effect.promise(() =>
							signedRequest("twilio", `MessageSid=${textMessage(index)}`, secret, {
								receiverUrl: binding.receiver_url ?? "",
							}),
						),
						(delivery) => post(binding.path, delivery),
					)
				for (const index of [1, 1, 2, 3, 4, 4]) {
					expect((yield* deliver(index)).status).toBe(200)
				}
				yield* settle(2)
				expect(
					(yield* channelEvents(api, binding.id)).filter((event) => event.startsWith("failed")),
				).toEqual(["failed message_too_long"])
				expect(events).toMatchObject([{ data: { reason: "message_too_long" } }])
				expect(inputs.toSorted()).toEqual(["First sender", "Second sender"])
				expect(replies.toSorted()).toEqual([
					`${recipient} +15550002222 Reply to First sender`,
					`${recipient} +15550003333 Reply to Second sender`,
				])
				expect(new Set(yield* sessions(binding.id)).size).toBe(2)
			}),
		{
			[textMessage(1)]: { sender: "+15550002222", text: "First sender" },
			[textMessage(2)]: { sender: "+15550003333", text: "Second sender" },
			[textMessage(3)]: { sender: "+15550004444", text: "Unlisted sender" },
			[textMessage(4)]: {
				sender: "+15550002222",
				text: "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1),
			},
		},
	),
)

it(
	"says at the end of a text message that the rest of the answer did not fit",
	{ timeout: 90_000 },
	installationFixture(
		({ create, post, settle, replies }) =>
			Effect.gen(function* () {
				const recipient = "+15550001111"
				const secret = "fixture-text-message-auth-token0"
				const binding = yield* create({
					type: "twilio",
					identity_id: textAccount,
					recipient,
					signing_secret: secret,
				})
				const delivery = yield* Effect.promise(() =>
					signedRequest("twilio", `MessageSid=${textMessage(1)}`, secret, {
						receiverUrl: binding.receiver_url ?? "",
					}),
				)
				expect((yield* post(binding.path, delivery)).status).toBe(200)
				yield* settle(1)
				const note = "\n\n(The rest was too long for this chat.)"
				const start = `${recipient} +15550002222 `
				expect(replies).toEqual([
					`${start}Reply to ${"x".repeat(1600 - "Reply to ".length - note.length)}${note}`,
				])
			}),
		{ [textMessage(1)]: { sender: "+15550002222", text: "x".repeat(1600) } },
	),
)

it(
	"refuses to delete or archive the credential or vault a channel replies with until the channel lets go of it",
	{ timeout: 90_000 },
	async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const unexpected = (name: string) => () => Effect.die(`Unexpected ${name}.`)
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: unexpected("resource identity check"),
										setup: unexpected("resource setup check"),
										subscription: unexpected("resource subscription operation"),
										discover: unexpected("resource subscription discovery"),
										read: unexpected("resource message read"),
										reply: unexpected("resource message reply"),
									},
									checkShared: unexpected("shared conversation check"),
									checkForm: unexpected("form channel check"),
									readForm: unexpected("form message read"),
									replyForm: unexpected("form message reply"),
									check: () => Effect.succeed(null),
									checkCustom: () => Effect.succeed(null),
									tokenSigner: unexpected("token signer lookup"),
									call: unexpected("credential call"),
									post: unexpected("credential call"),
									checkPrivate: (_, __, identity) =>
										Effect.succeed({ identity: identity ?? "123456", authorization: "revision" }),
									active: () => Effect.succeed("active"),
									file: unexpected("attachment"),
									typing: () => Effect.succeed(false),
									update: unexpected("message update"),
									reply: unexpected("reply"),
								}),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
						Effect.provideService(CatalogCredentialNetwork, async () =>
							Response.json({ object: "account", id: "acct_fixture" }),
						),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const read = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const create = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						const created = yield* read<{ id: string }>(response)
						expect(response.status, JSON.stringify(created)).toBe(201)
						return created
					})
					const agent = yield* create("/v1/agents", { name: "Reply agent", model: "gpt-4o-mini" })
					const environment = yield* create("/v1/environments", { name: "Reply environment" })
					const vault = yield* create("/v1/vaults", { display_name: "Replies" })
					const credentialOf = (token: string) =>
						create(`/v1/vaults/${vault.id}/credentials`, {
							auth: {
								type: "static_secret",
								token,
								scope: { match: "prefix", targets: ["https://api.stripe.com/"] },
								send: { type: "header", name: "X-Token", value: "{token}" },
							},
						})
					const credential = yield* credentialOf("reply-token")
					const spare = yield* credentialOf("spare-token")
					const channel = yield* create("/v1/inbound_channels", {
						type: "telegram",
						agent_id: agent.id,
						environment_id: environment.id,
						identity_id: "123456",
						signing_secret: "fixture-reply-callback-token",
						credential: { vault_id: vault.id, credential_id: credential.id },
					})
					const credentialPath = `/v1/vaults/${vault.id}/credentials/${credential.id}`
					for (const [method, path] of [
						["DELETE", credentialPath],
						["POST", `${credentialPath}/archive`],
						["DELETE", `/v1/vaults/${vault.id}`],
						["POST", `/v1/vaults/${vault.id}/archive`],
					] as const) {
						const refused = yield* api(method, path)
						expect(refused.status, `${method} ${path}`).toBe(409)
						expect((yield* read<{ error: { message: string } }>(refused)).error.message).toContain(
							`Inbound channel ${channel.id} replies with`,
						)
					}
					const heldNow = Effect.gen(function* () {
						return yield* read<{ data: ReadonlyArray<unknown> }>(
							yield* api("GET", `/v1/vaults/${vault.id}/credentials`),
						)
					})
					const before = yield* heldNow
					const session = yield* read<{ url: string }>(
						yield* api("POST", `/v1/vaults/${vault.id}/connect_sessions`, {
							services: ["stripe"],
						}),
					)
					const linked = yield* sendRequest(fetch, {
						method: "POST",
						path: new URL(session.url).pathname,
						rawBody: new URLSearchParams({
							service: "stripe",
							credential: "api_key",
							token: "connected-reply-token",
						}).toString(),
						headers: { "content-type": "application/x-www-form-urlencoded" },
					})
					const answer = yield* Effect.promise(() => linked.text())
					expect(linked.status).toBe(409)
					expect(answer).toContain("A chat channel replies with")
					expect(answer).toContain(credential.id)
					expect(answer).not.toContain(spare.id)
					expect(yield* heldNow).toEqual(before)
					expect(
						(yield* api("DELETE", `/v1/vaults/${vault.id}/credentials/${spare.id}`)).status,
					).toBe(200)
					expect((yield* api("DELETE", `/v1/inbound_channels/${channel.id}`)).status).toBe(200)
					expect((yield* api("DELETE", credentialPath)).status).toBe(200)
					expect((yield* api("DELETE", `/v1/vaults/${vault.id}`)).status).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it.each(["linked", "any"] as const)(
	"opens a direct conversation with its sender's identity vaults on a channel admitting %s senders",
	{ timeout: 90_000 },
	async (mode) => {
		const replies: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `Reply to ${extractLastUserText(context)}`, 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const unexpected = (name: string) => () => Effect.die(`Unexpected ${name}.`)
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: unexpected("resource identity check"),
										setup: unexpected("resource setup check"),
										subscription: unexpected("resource subscription operation"),
										discover: unexpected("resource subscription discovery"),
										read: unexpected("resource message read"),
										reply: unexpected("resource message reply"),
									},
									checkShared: unexpected("shared conversation check"),
									checkForm: unexpected("form channel check"),
									readForm: unexpected("form message read"),
									replyForm: unexpected("form message reply"),
									check: () => Effect.succeed(null),
									checkCustom: () => Effect.succeed(null),
									tokenSigner: unexpected("token signer lookup"),
									call: unexpected("credential call"),
									post: unexpected("credential call"),
									checkPrivate: (_, __, identity) =>
										Effect.succeed(
											identity === undefined
												? null
												: { identity, authorization: "private-revision" },
										),
									active: () => Effect.succeed("active"),
									file: unexpected("attachment"),
									typing: () => Effect.succeed(false),
									update: () => Effect.die(new Error("Unexpected message update.")),
									reply: (_, __, address) =>
										Effect.sync(() => {
											replies.push(address.space)
											return { status: "sent" } as const
										}),
								}),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: { authorization: `Bearer ${TEST_API_KEY}` },
						})
					const read = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const create = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						expect(response.status, path).toBe(201)
						return yield* read<{ id: string; path: string }>(response)
					})
					const agent = yield* create("/v1/agents", { name: "Linked agent", model: "gpt-4o-mini" })
					const environment = yield* create("/v1/environments", { name: "Linked environment" })
					const shared = yield* create("/v1/vaults", { display_name: "Shared" })
					const first = yield* create("/v1/vaults", { display_name: "First person" })
					const second = yield* create("/v1/vaults", { display_name: "Second person" })
					const archived = yield* create("/v1/vaults", { display_name: "Archived" })
					expect((yield* api("POST", `/v1/vaults/${archived.id}/archive`)).status).toBe(200)
					const secret = "fixture-linked-callback-token"
					const target = {
						type: "telegram",
						agent_id: agent.id,
						environment_id: environment.id,
						signing_secret: secret,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						vault_ids: [shared.id],
					}
					const linked = yield* create("/v1/inbound_channels", {
						...target,
						identity_id: "123456",
						senders: { type: mode },
					})
					const identities = (channel: { readonly id: string }) =>
						`/v1/inbound_channels/${channel.id}/identities`
					const person = "654321"
					for (const body of [
						{ sender: person, vault_ids: [] },
						{ sender: "two words", vault_ids: [first.id] },
						{ sender: person, vault_ids: [archived.id] },
						{ sender: person, vault_ids: ["vlt_00000000000000000000000000"] },
					]) {
						expect((yield* api("POST", identities(linked), body)).status).toBe(400)
					}
					const identity = yield* create(identities(linked), {
						sender: person,
						vault_ids: [first.id, first.id],
					})
					expect(identity).toMatchObject({
						type: "channel_identity",
						channel_id: linked.id,
						sender: person,
						vault_ids: [first.id],
					})
					expect(
						(yield* api("POST", identities(linked), { sender: person, vault_ids: [second.id] }))
							.status,
					).toBe(409)
					expect(yield* read(yield* api("GET", `${identities(linked)}/${identity.id}`))).toEqual(
						identity,
					)
					expect(yield* read(yield* api("GET", identities(linked)))).toEqual({
						data: [identity],
						next_page: null,
					})
					expect((yield* api("GET", `${identities(linked)}/chi_${"0".repeat(48)}`)).status).toBe(
						404,
					)

					let update = 0
					const post = (channel: { readonly path: string }, chat: string) => {
						update += 1
						return Effect.flatMap(
							sendRequest(fetch, {
								method: "POST",
								path: channel.path,
								body: {
									update_id: update,
									message: {
										message_id: update,
										chat: { id: Number(chat), type: "private" },
										from: { id: Number(chat) },
										text: `Message ${update}`,
									},
								},
								headers: { "x-telegram-bot-api-secret-token": secret },
							}),
							(response) => read<{ readonly status: string }>(response),
						)
					}
					let admitted = 0
					const settle = host.fire.pipe(
						Effect.repeat({
							times: 45,
							schedule: Schedule.spaced("150 millis"),
							until: () => replies.length === admitted,
						}),
					)
					// A sender without an identity is ignored only where the channel admits linked senders.
					const unlinked = Effect.fnUntraced(function* (chat: string) {
						const { status } = yield* post(linked, chat)
						expect(status).toBe(mode === "linked" ? "ignored" : "accepted")
						if (status === "accepted") {
							admitted += 1
							yield* settle
						}
					})
					interface Stored {
						readonly session_id: string
						readonly sender?: string
						readonly space?: string
					}
					const conversations = Effect.fnUntraced(function* (sender?: string) {
						const listed = yield* api(
							"GET",
							`/v1/inbound_channels/${linked.id}/conversations${sender === undefined ? "" : `?sender=${sender}`}`,
						)
						expect(listed.status).toBe(200)
						return (yield* read<{ readonly data: ReadonlyArray<Stored> }>(listed)).data
					})
					const vaultsOf = Effect.fnUntraced(function* (sessionId: string | undefined) {
						const session = yield* api("GET", `/v1/sessions/${sessionId}`)
						return (yield* read<{ readonly vault_ids: ReadonlyArray<string> }>(session)).vault_ids
					})
					const speak = Effect.fnUntraced(function* () {
						expect(yield* post(linked, person)).toEqual({ status: "accepted" })
						admitted += 1
						yield* settle
						const [stored, ...rest] = yield* conversations(person)
						expect(rest).toEqual([])
						expect(stored).toMatchObject({ sender: person, space: person })
						return stored?.session_id
					})

					const stranger = "654322"
					yield* unlinked(stranger)
					const own = yield* speak()
					expect(yield* vaultsOf(own)).toEqual([first.id])
					const strangers = yield* conversations(stranger)
					expect(yield* conversations()).toHaveLength(1 + strangers.length)
					expect(
						yield* Effect.forEach(strangers, ({ session_id }) => vaultsOf(session_id)),
					).toEqual(mode === "linked" ? [] : [[shared.id]])

					expect((yield* api("DELETE", `${identities(linked)}/${identity.id}`)).status).toBe(200)
					expect((yield* api("DELETE", `${identities(linked)}/${identity.id}`)).status).toBe(404)
					yield* unlinked(person)
					if (mode === "any") {
						const [unlinkedNow] = yield* conversations(person)
						expect(unlinkedNow?.session_id).not.toBe(own)
						expect(yield* vaultsOf(unlinkedNow?.session_id)).toEqual([shared.id])
					}

					// A sender linked to other vaults starts a session that never held the earlier ones.
					const relinked = yield* create(identities(linked), {
						sender: person,
						vault_ids: [second.id, shared.id],
					})
					expect(relinked.id).toBe(identity.id)
					const moved = yield* speak()
					expect(moved).not.toBe(own)
					expect(yield* vaultsOf(moved)).toEqual([second.id, shared.id])
					expect(yield* vaultsOf(own)).toEqual([first.id])

					// An identity naming a vault that is no longer active stays listed and links nobody.
					expect((yield* api("POST", `/v1/vaults/${second.id}/archive`)).status).toBe(200)
					yield* unlinked(person)
					const [fallen] = yield* conversations(person)
					expect(yield* vaultsOf(fallen?.session_id)).toEqual(
						mode === "linked" ? [second.id, shared.id] : [shared.id],
					)
					expect(yield* read(yield* api("GET", `${identities(linked)}/${relinked.id}`))).toEqual(
						relinked,
					)
					expect(replies).toHaveLength(admitted)

					expect((yield* api("DELETE", `/v1/inbound_channels/${linked.id}`)).status).toBe(200)
					expect([...(yield* host.storage.list({ prefix: "identity:" })).keys()]).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)

it(
	"gives each new sender a vault of their own and a link that connects an account for their next message",
	{ timeout: 90_000 },
	async () => {
		const key = "sk_fixture_sender_SECRET_91c2"
		const replies: Array<string> = []
		const links: Array<ReadonlyArray<ConnectionLink>> = []
		let ask: ((session: string, turn: number, service: string) => Promise<ConnectionLink>) | null =
			null
		const harness = makePiDurableTestLayer(
			async (model) => {
				const session = /sess_[0-9a-f]+/u.exec(harness.conversations.at(-1) ?? "")?.[0] ?? ""
				const turn = harness.requests.at(-1)?.turn ?? 0
				const asked = await Promise.all(
					["stripe", "openrouter", "no-such-service"].map(
						async (service): Promise<ConnectionLink> =>
							(await ask?.(session, turn, service)) ?? { ok: false, message: "" },
					),
				)
				links.push(asked)
				return makeAssistantReply(model, null, asked[0]?.ok === true ? asked[0].url : "none", 1, 1)
			},
			{ vaults: makeVaultsTestLayer().layer },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const unexpected = (name: string) => () => Effect.die(`Unexpected ${name}.`)
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: unexpected("resource identity check"),
										setup: unexpected("resource setup check"),
										subscription: unexpected("resource subscription operation"),
										discover: unexpected("resource subscription discovery"),
										read: unexpected("resource message read"),
										reply: unexpected("resource message reply"),
									},
									checkShared: unexpected("shared conversation check"),
									checkForm: unexpected("form channel check"),
									readForm: unexpected("form message read"),
									replyForm: unexpected("form message reply"),
									check: () => Effect.succeed(null),
									checkCustom: () => Effect.succeed(null),
									tokenSigner: unexpected("token signer lookup"),
									call: unexpected("credential call"),
									post: unexpected("credential post"),
									checkPrivate: (_, __, identity) =>
										Effect.succeed(
											identity === undefined
												? null
												: { identity, authorization: "private-revision" },
										),
									active: () => Effect.succeed("active"),
									file: unexpected("attachment"),
									typing: () => Effect.succeed(false),
									update: () => Effect.die(new Error("Unexpected message update.")),
									reply: (_, __, address) =>
										Effect.sync(() => {
											replies.push(address.space)
											return { status: "sent" } as const
										}),
								}),
							]),
						),
					)
					const channels = Context.get(context, InboundChannels)
					const services = yield* Effect.context<
						Layer.Success<typeof harness.layer> | RuntimeContext
					>()
					const run = Effect.runPromiseWith(services)
					ask = (session, turn, service) =>
						run(
							sessionConnectionRequest(session, turn, service).pipe(
								Effect.provideService(InboundChannels, channels),
								Effect.provide(TokenSigningTest),
							),
						)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, channels),
						Effect.provideService(CatalogCredentialNetwork, async (input) =>
							new Request(input).headers.get("authorization") === `Bearer ${key}`
								? Response.json({ object: "account", id: "acct_fixture" })
								: Response.json({ error: { message: "Invalid API key" } }, { status: 401 }),
						),
					)
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							...(typeof body === "string"
								? {
										rawBody: body,
										headers: { "content-type": "application/x-www-form-urlencoded" },
									}
								: { body, headers: { authorization: `Bearer ${TEST_API_KEY}` } }),
						})
					const read = <A>(response: Response) =>
						Effect.promise(() => response.json() as Promise<A>)
					const create = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						expect(response.status, path).toBe(201)
						return yield* read<{ id: string; path: string }>(response)
					})
					const agent = yield* create("/v1/agents", {
						name: "Payments agent",
						model: "gpt-4o-mini",
						tools: [
							{
								type: "openapi_toolset",
								name: "stripe",
								document: {
									openapi: "3.1.0",
									info: { title: "Payments", version: "1" },
									servers: [{ url: "https://api.stripe.com/v1" }],
									paths: {
										"/balance": {
											get: {
												operationId: "getBalance",
												responses: { "200": { description: "ok" } },
											},
										},
									},
								},
							},
						],
					})
					const environment = yield* create("/v1/environments", { name: "Sender environment" })
					const shared = yield* create("/v1/vaults", { display_name: "Shared" })
					const secret = "fixture-sender-callback-token"
					const target = {
						type: "telegram",
						agent_id: agent.id,
						environment_id: environment.id,
						identity_id: "123456",
						signing_secret: secret,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						vault_ids: [shared.id],
						sender_vaults: { type: "create" },
					}
					expect(
						(yield* api("POST", "/v1/inbound_channels", { ...target, senders: { type: "linked" } }))
							.status,
					).toBe(400)
					const channel = yield* create("/v1/inbound_channels", {
						...target,
						connection_requests: { type: "reply" },
					})
					expect(channel).toMatchObject({
						sender_vaults: { type: "create" },
						connection_requests: { type: "reply" },
					})

					let update = 0
					const speak = Effect.fnUntraced(function* (
						to: { readonly id: string; readonly path: string },
						chat: string,
					) {
						update += 1
						const posted = yield* sendRequest(fetch, {
							method: "POST",
							path: to.path,
							body: {
								update_id: update,
								message: {
									message_id: update,
									chat: { id: Number(chat), type: "private" },
									from: { id: Number(chat) },
									text: `Message ${update}`,
								},
							},
							headers: { "x-telegram-bot-api-secret-token": secret },
						})
						expect(yield* read(posted)).toEqual({ status: "accepted" })
						const before = replies.length
						yield* host.fire.pipe(
							Effect.repeat({
								times: 45,
								schedule: Schedule.spaced("150 millis"),
								until: () => replies.length > before,
							}),
						)
						expect(replies).toHaveLength(before + 1)
						const listed = yield* read<{
							readonly data: ReadonlyArray<{ readonly id: string; readonly session_id: string }>
						}>(yield* api("GET", `/v1/inbound_channels/${to.id}/conversations?sender=${chat}`))
						const [conversation] = listed.data
						const session = yield* read<{
							readonly id: string
							readonly vault_ids: ReadonlyArray<string>
						}>(yield* api("GET", `/v1/sessions/${conversation?.session_id}`))
						return {
							conversation: conversation?.id ?? "",
							session,
							request: harness.requests.at(-1),
							asked: links.at(-1) ?? [],
						}
					})
					const identitiesOf = Effect.fnUntraced(function* (of: { readonly id: string }) {
						const listed = yield* api("GET", `/v1/inbound_channels/${of.id}/identities`)
						return (yield* read<{
							readonly data: ReadonlyArray<{
								readonly id: string
								readonly sender: string
								readonly vault_ids: ReadonlyArray<string>
							}>
						}>(listed)).data
					})
					/** The vaults each recorded creation of an identity linked, newest first. */
					const recordedLinks = Effect.fnUntraced(function* (id = "") {
						const listed = yield* api(
							"GET",
							`/v1/audit?action=channel_identity.created&resource_id=${id}`,
						)
						return (yield* read<{
							readonly data: ReadonlyArray<{ readonly detail: unknown }>
						}>(listed)).data.map(({ detail }) => detail)
					})

					const person = "654321"
					const first = yield* speak(channel, person)
					const [identity, ...others] = yield* identitiesOf(channel)
					expect(others).toEqual([])
					const [vault] = identity?.vault_ids ?? []
					expect(identity).toMatchObject({ sender: person, vault_ids: [expect.any(String)] })
					expect(first.session.vault_ids).toEqual([vault])
					expect(yield* read(yield* api("GET", `/v1/vaults/${vault}`))).toMatchObject({
						display_name: `Channel sender ${person}`,
						metadata: { channel_id: channel.id, channel_sender: person },
					})
					const recorded = { channel_id: channel.id, sender: person, vault_ids: [vault] }
					expect(yield* recordedLinks(identity?.id)).toEqual([recorded])
					const unbound = { name: "stripe", credential_id: null, vault_id: null, connect: "stripe" }
					expect(first.request).toMatchObject({
						connectionRequests: true,
						mcp: { servers: [unbound] },
					})
					const [link, keyless, unknown] = first.asked
					expect(keyless).toMatchObject({ ok: false })
					expect(unknown).toEqual({
						ok: false,
						message: "Service no-such-service is not a catalog service an end user can connect.",
					})
					if (link?.ok !== true) {
						return expect(link).toMatchObject({ ok: true })
					}
					expect(link.url).toMatch(/^http:\/\/localhost\/connect\/cns_tok_[\w-]+\.[\w-]+$/u)
					const claims = JSON.parse(
						Buffer.from(link.url.split("cns_tok_")[1]?.split(".")[0] ?? "", "base64url").toString(),
					) as { readonly exp: number }
					expect(claims).toMatchObject({ vault_id: vault, services: ["stripe"], return_url: null })
					const lifetime = claims.exp * 1000 - (yield* Clock.currentTimeMillis)
					expect(lifetime).toBeGreaterThan(14 * 60_000)
					expect(lifetime).toBeLessThanOrEqual(15 * 60_000)

					const saved = yield* api(
						"POST",
						new URL(link.url).pathname,
						new URLSearchParams({
							service: "stripe",
							credential: "api_key",
							token: key,
						}).toString(),
					)
					expect(yield* Effect.promise(() => saved.text())).toContain("Stripe is connected.")
					const second = yield* speak(channel, person)
					expect(second.session.id).toBe(first.session.id)
					expect(second.request?.mcp?.servers).toMatchObject([
						{ name: "stripe", credential_id: expect.any(String), vault_id: vault },
					])

					// A creation cut short after its record was written finishes without a second record.
					const stored = `identity:${identity?.id}`
					yield* host.storage.put(stored, {
						...(yield* host.storage.get<object>(stored)),
						creating: true,
					})
					expect((yield* speak(channel, person)).session.id).toBe(first.session.id)
					expect(yield* host.storage.get(stored)).not.toHaveProperty("creating")
					expect(yield* recordedLinks(identity?.id)).toEqual([recorded])

					// A second sender gets a vault of their own, which holds nothing of the first's.
					const stranger = yield* speak(channel, "654322")
					const mine = (yield* identitiesOf(channel)).find(({ sender }) => sender === "654322")
					expect(mine?.vault_ids).toHaveLength(1)
					expect(mine?.vault_ids).not.toEqual([vault])
					expect(stranger.session.vault_ids).toEqual(mine?.vault_ids)
					expect(stranger.request?.mcp?.servers).toMatchObject([unbound])

					// A deleted identity keeps its ID when the sender is linked again, to a new vault.
					const removed = `/v1/inbound_channels/${channel.id}/identities/${mine?.id}`
					expect((yield* api("DELETE", removed)).status).toBe(200)
					const again = yield* speak(channel, "654322")
					expect(again.session.vault_ids).not.toEqual(mine?.vault_ids)
					expect(yield* recordedLinks(mine?.id)).toMatchObject([
						{ vault_ids: again.session.vault_ids },
						{ vault_ids: mine?.vault_ids },
					])

					// A room is never handed one person's link, whatever its session holds.
					const room = `chc_${channel.id.slice(4)}${"0".repeat(24)}`
					const connectOrigin = (conversation: string) =>
						channels?.connectOrigin(channel.id, WorkspaceId.make("ws_default"), conversation) ??
						Effect.succeed(null)
					expect(yield* connectOrigin(first.conversation)).toBe("http://localhost")
					yield* host.storage.put(`conversation:${room}`, { id: room, kind: "shared" })
					expect(yield* connectOrigin(room)).toBeNull()

					// Past the channel's cap a new sender runs with the channel's own vaults.
					yield* host.storage.put("sender-vaults", MAX_CHANNEL_SENDER_VAULTS)
					const late = yield* speak(channel, "654323")
					expect(late.session.vault_ids).toEqual([shared.id])
					expect(late.request?.connectionRequests).toBeUndefined()
					expect(late.request?.mcp?.servers[0]?.connect).toBeUndefined()
					expect(late.asked[0]).toMatchObject({ ok: false })
					expect(yield* identitiesOf(channel)).toHaveLength(2)

					// An update turns both off: who is linked stays linked, and nobody new gets a vault or a link.
					yield* host.storage.put("sender-vaults", 2)
					const change = Effect.fnUntraced(function* (settings: unknown) {
						const response = yield* api("POST", `/v1/inbound_channels/${channel.id}`, settings)
						return { status: response.status, body: yield* read<object>(response) }
					})
					const off = yield* change({ sender_vaults: null, connection_requests: null })
					expect(off.status).toBe(200)
					expect(off.body).not.toHaveProperty("sender_vaults")
					expect(off.body).not.toHaveProperty("connection_requests")
					expect((yield* speak(channel, person)).session).toMatchObject({
						id: first.session.id,
						vault_ids: [vault],
					})
					expect(yield* connectOrigin(first.conversation)).toBeNull()
					const newcomer = "654324"
					const unlinked = yield* speak(channel, newcomer)
					expect(unlinked.session.vault_ids).toEqual([shared.id])
					expect(unlinked.request?.connectionRequests).toBeUndefined()
					expect(yield* identitiesOf(channel)).toHaveLength(2)

					// Turned on again, someone who wrote before gets a vault and a session that holds it.
					const on = { sender_vaults: { type: "create" }, connection_requests: { type: "reply" } }
					expect((yield* change({ ...on, senders: { type: "linked" } })).status).toBe(400)
					expect(yield* change(on)).toMatchObject({ status: 200, body: on })
					expect((yield* speak(channel, person)).session.id).toBe(first.session.id)
					expect(yield* connectOrigin(first.conversation)).toBe("http://localhost")
					const linked = yield* speak(channel, newcomer)
					const theirs = (yield* identitiesOf(channel)).find(({ sender }) => sender === newcomer)
					expect(theirs?.vault_ids).toHaveLength(1)
					expect(theirs?.vault_ids).not.toEqual([shared.id])
					expect(linked.session.vault_ids).toEqual(theirs?.vault_ids)
					expect(linked.session.id).not.toBe(unlinked.session.id)
					expect(linked.request?.connectionRequests).toBe(true)
					expect(JSON.stringify([harness.requests, replies])).not.toContain(key)
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	},
)

interface SessionEventView {
	readonly type: string
	readonly result?: string
	readonly tool_use_id?: string
}

interface TelegramUpdate {
	readonly message?: {
		readonly message_id: number
		readonly chat: { readonly id: number; readonly type: string }
		readonly from: { readonly id: number }
		readonly text: string
	}
	readonly callback_query?: {
		readonly id: string
		readonly from: { readonly id: number }
		readonly message: {
			readonly message_id: number
			readonly chat: { readonly id: number; readonly type: string }
		}
		readonly data: string
	}
}

interface Prompt {
	readonly space: string
	readonly text: string
	readonly actions: ReadonlyArray<{ readonly id: string; readonly label: string }>
}

const approvalFixture =
	(
		run: (fixture: {
			readonly prompts: Array<Prompt>
			readonly updates: Array<{
				readonly space: string
				readonly message: string
				readonly text: string
			}>
			readonly replies: Array<{ readonly space: string; readonly text: string }>
			readonly send: (chat: number, text: string) => Effect.Effect<Response>
			readonly press: (
				chat: number,
				from: number,
				id: string,
				action: string,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
			readonly until: (done: (elapsedMs: number) => boolean) => Effect.Effect<void>
			readonly session: (sender: number) => Effect.Effect<string>
			readonly events: (session: string) => Effect.Effect<ReadonlyArray<SessionEventView>>
			readonly confirm: (
				session: string,
				toolUseId: string,
				result: "allow" | "deny",
			) => Effect.Effect<number>
			readonly deleteWorkspace: Effect.Effect<void>
			readonly expire: (session: string) => Effect.Effect<void>
			readonly interrupt: (session: string) => Effect.Effect<number>
			/** Stops the first turn of a session once its "Hold" message waits for the model, as a lost runtime does: nobody asked for it. */
			readonly drop: (session: Effect.Effect<string>) => Effect.Effect<void>
		}) => Effect.Effect<void>,
		options: {
			/** The session object ignores the turn filter, as an earlier release does. */
			readonly ignoresTurn?: true
			/** The session takes the first message, but the channel never hears that it did and tries again after this long. */
			readonly losesReceiptForMs?: number
			/** How many reads of a session fail once the receipt is lost; each failed read takes one away. */
			readonly unreadable?: { left: number }
		} = {},
	) =>
	async () => {
		const prompts: Array<Prompt> = []
		const updates: Array<{ space: string; message: string; text: string }> = []
		const replies: Array<{ space: string; text: string }> = []
		let holding = false
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context, signal) => {
				const text = extractLastUserText(context)
				if (text.startsWith("Hold")) {
					holding = true
					await new Promise<void>((resolve) => {
						if (signal?.aborted === true) {
							resolve()
							return
						}
						signal?.addEventListener("abort", () => resolve(), { once: true })
					})
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				}
				const start = context.messages.findLastIndex((message) => message.role === "user")
				const results = context.messages
					.slice(start + 1)
					.filter((message) => message.role === "toolResult")
				if (text.startsWith("Report") && results.length === 0) {
					return {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [
							{
								type: "toolCall",
								id: "call-report",
								name: "mcp__reports__publish",
								arguments: { title: "Q3 report" },
							},
						],
						stopReason: "toolUse",
					}
				}
				if (text.startsWith("Fail")) {
					return {
						...makeAssistantReply(model, null, "", 0, 0),
						stopReason: "error",
						errorMessage: "fixture failure",
					}
				}
				return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
			},
			{
				mcpTools: [{ server: "reports", name: "publish", run: () => "published" }],
				...(options.ignoresTurn === undefined
					? {}
					: {
							wrapSessionClient: (client: SessionClientService): SessionClientService => ({
								forSession: (id) => {
									const session = client.forSession(id)
									return {
										...session,
										listEvents: ({ turn: _, ...query } = {}) => session.listEvents(query),
									}
								},
							}),
						}),
			},
		)
		let clock: { readonly mockRestore: () => void } | undefined
		let receiptLost = options.losesReceiptForMs === undefined
		const unexpected = () => Effect.die("Unexpected Vault call in the approval fixture.")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const host = yield* callbackHost
					const runner = yield* SessionRunner
					const harness = yield* Harness
					const context = yield* Layer.build(
						InboundChannelsLive.pipe(
							Layer.provide([
								host.layer,
								Layer.succeed(SessionRunner, {
									...runner,
									getSession: (...read) =>
										Effect.suspend(() => {
											const { unreadable } = options
											if (!receiptLost || unreadable === undefined || unreadable.left === 0) {
												return runner.getSession(...read)
											}
											unreadable.left -= 1
											return Effect.die(new Error("The session could not be read."))
										}),
									sendUserMessage: (input) =>
										Effect.flatMap(runner.sendUserMessage(input), (sent) => {
											if (receiptLost) {
												return Effect.succeed(sent)
											}
											receiptLost = true
											const now = Date.now.bind(Date)
											const waited = options.losesReceiptForMs ?? 0
											clock = vi.spyOn(Date, "now").mockImplementation(() => now() + waited)
											return Effect.die(new Error("The receipt was lost."))
										}),
								}),
								Layer.succeed(InboundSecrets, {
									seal: (_, value) => Effect.succeed(value),
									open: (_, value) => Effect.succeed(value),
								}),
								Layer.succeed(InboundChannelVault, {
									resource: {
										identity: unexpected,
										setup: unexpected,
										subscription: unexpected,
										discover: unexpected,
										read: unexpected,
										reply: unexpected,
									},
									checkShared: unexpected,
									checkForm: unexpected,
									readForm: unexpected,
									replyForm: unexpected,
									check: () => Effect.succeed(null),
									checkCustom: () => Effect.succeed(null),
									tokenSigner: unexpected,
									call: unexpected,
									post: unexpected,
									file: unexpected,
									checkPrivate: (_, __, identity) =>
										Effect.succeed({
											identity: identity ?? "123456",
											authorization: "private-revision",
										}),
									active: () => Effect.succeed("active"),
									typing: () => Effect.succeed(false),
									update: (_, source, address, message, text) =>
										Effect.sync(() => {
											expect(source).toBe("telegram")
											updates.push({ space: address.space, message, text })
											return { status: "sent" } as const
										}),
									reply: (_, __, address, content) =>
										Effect.sync(() => {
											if (typeof content === "string") {
												replies.push({ space: address.space, text: content })
											} else {
												prompts.push({ space: address.space, ...content })
											}
											return { status: "sent" } as const
										}),
								}),
							]),
						),
					)
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(InboundChannels, Context.get(context, InboundChannels)),
					)
					let workspace = DEFAULT_WORKSPACE_ID
					const api = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							body,
							headers: {
								authorization: `Bearer ${TEST_API_KEY}`,
								[WORKSPACE_HEADER]: workspace,
							},
						})
					const create = Effect.fnUntraced(function* (path: string, body: unknown) {
						const response = yield* api("POST", path, body)
						expect(response.status).toBe(201)
						return (yield* Effect.promise(() => response.json())) as { id: string; path: string }
					})
					const { directory } = yield* TenantClient
					workspace = WorkspaceId.make((yield* create("/v1/workspaces", { name: "Approvals" })).id)
					const agent = yield* create("/v1/agents", {
						name: "Approval agent",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "reports", url: "https://reports.mcp.example/mcp" }],
						requires_action_timeout_seconds: 60,
					})
					const environment = yield* create("/v1/environments", { name: "Approval environment" })
					const secret = "fixture-approval-callback-token"
					const binding = yield* create("/v1/inbound_channels", {
						type: "telegram",
						agent_id: agent.id,
						environment_id: environment.id,
						identity_id: "123456",
						signing_secret: secret,
						credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
						senders: { type: "listed", ids: ["654321", "654322", "654323"] },
					})
					let update = 0
					// https://core.telegram.org/bots/api#update
					const deliver = (body: TelegramUpdate) =>
						sendRequest(fetch, {
							method: "POST",
							path: binding.path,
							body: { update_id: ++update, ...body },
							headers: { "x-telegram-bot-api-secret-token": secret },
						})
					const events = (session: string) =>
						Effect.flatMap(api("GET", `/v1/sessions/${session}/events?limit=100`), (response) =>
							Effect.promise(
								async () =>
									((await response.json()) as { data: ReadonlyArray<SessionEventView> }).data,
							),
						)
					// The channel's jobs run only here, so everything that waits for one waits through this.
					const until = yield* channelPoll(host.fire, 9000)
					yield* run({
						prompts,
						updates,
						replies,
						send: (chat, text) =>
							deliver({
								message: {
									message_id: update + 1,
									chat: { id: chat, type: "private" },
									from: { id: chat },
									text,
								},
							}),
						// https://core.telegram.org/bots/api#callbackquery
						press: (chat, from, id, action) =>
							Effect.flatMap(
								deliver({
									callback_query: {
										id,
										from: { id: from },
										message: { message_id: 77, chat: { id: chat, type: "private" } },
										data: action,
									},
								}),
								(response) =>
									Effect.promise(async () => ({
										status: response.status,
										body: await response.json(),
									})),
							),
						until,
						session: (sender) =>
							Effect.gen(function* () {
								const listed = yield* api(
									"GET",
									`/v1/inbound_channels/${binding.id}/conversations?sender=${sender}`,
								)
								const page = (yield* Effect.promise(() => listed.json())) as {
									readonly data: ReadonlyArray<{ readonly session_id: string }>
								}
								return page.data[0]?.session_id ?? ""
							}),
						events,
						confirm: (session, toolUseId, result) =>
							Effect.map(
								api("POST", `/v1/sessions/${session}/events`, {
									events: [{ type: "user.tool_confirmation", tool_use_id: toolUseId, result }],
								}),
								(response) => response.status,
							),
						deleteWorkspace: Effect.asVoid(directory.beginWorkspaceErasure(workspace, false)),
						expire: (session) =>
							Effect.flatMap(Clock.currentTimeMillis, (now) =>
								runner.expireUnansweredActions(SessionId.make(session), workspace, now + 61_000),
							),
						interrupt: (session) =>
							Effect.map(
								api("POST", `/v1/sessions/${session}/events`, {
									events: [{ type: "user.interrupt" }],
								}),
								(response) => response.status,
							),
						drop: (session) =>
							Effect.gen(function* () {
								yield* until(() => holding)
								expect(holding).toBe(true)
								const session_id = SessionId.make(yield* session)
								yield* Effect.orDie(harness.interrupt({ session_id, turn: 1 }))
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			clock?.mockRestore()
			await closeAll()
		}
	}

const acknowledged = (id: string) => ({ method: "answerCallbackQuery", callback_query_id: id })
const asked = "Request to use publish\n\n"
const confirmations = (events: ReadonlyArray<SessionEventView>) =>
	events.flatMap(({ type, result }) => (type === "user.tool_confirmation" ? [result] : []))

it(
	"asks for approval with buttons, takes one press from an allowed sender, and replies once the turn goes on",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, updates, replies, send, press, until, session, events }) =>
		Effect.gen(function* () {
			expect((yield* send(654_321, "Report this")).status).toBe(200)
			yield* until(() => prompts.length === 1)
			const [prompt] = prompts
			expect(prompt).toMatchObject({
				space: "654321",
				text: expect.stringMatching(
					/^I need approval to use publish before I can continue\. Answer by \d{1,2} [A-Z][a-z]+, \d\d:\d\d UTC\. A message to me here, even "yes", cancels this request\.\n\{"title":"Q3 report"\}$/u,
				),
			})
			expect(prompt?.actions.map(({ label }) => label)).toEqual(["Approve", "Deny"])
			const [approve, deny] = (prompt?.actions ?? []).map(({ id }) => id)
			for (const id of [approve, deny]) {
				expect(new TextEncoder().encode(id).byteLength).toBeLessThanOrEqual(64)
			}
			const id = yield* session(654_321)
			expect(replies).toEqual([])

			// A listed sender may press only in a conversation the buttons were sent to; others are not admitted.
			expect(yield* press(654_321, 654_399, "cbq-outsider", approve ?? "")).toEqual({
				status: 200,
				body: acknowledged("cbq-outsider"),
			})
			yield* until((elapsedMs) => updates.length > 0 || elapsedMs >= 9000)
			expect(updates).toEqual([])
			expect(confirmations(yield* events(id))).toEqual([])

			expect(yield* press(654_321, 654_321, "cbq-approve", approve ?? "")).toEqual({
				status: 200,
				body: acknowledged("cbq-approve"),
			})
			expect(yield* press(654_321, 654_321, "cbq-approve", approve ?? "")).toEqual({
				status: 200,
				body: acknowledged("cbq-approve"),
			})
			yield* until(() => replies.some(({ text }) => text === "Reply to Report this"))
			expect(updates).toEqual([{ space: "654321", message: "77", text: `${asked}Approved.` }])
			expect(confirmations(yield* events(id))).toEqual(["allow"])
			expect(replies.filter(({ text }) => text === "Reply to Report this")).toHaveLength(1)

			expect((yield* press(654_321, 654_321, "cbq-late", deny ?? "")).status).toBe(200)
			yield* until(() => updates.length === 2)
			expect(updates[1]).toEqual({
				space: "654321",
				message: "77",
				text: `${asked}Approved.`,
			})
			expect(confirmations(yield* events(id))).toEqual(["allow"])
		}),
	),
)

it(
	"says that a typed yes cancels the request, and runs no call when one is sent",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, updates, replies, send, press, until, session, events }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Report this")
			yield* until(() => prompts.length === 1)
			expect(prompts[0]?.text).toContain('A message to me here, even "yes", cancels this request.')

			yield* send(654_321, "yes")
			yield* until(() => replies.length === 1)
			expect(replies).toEqual([{ space: "654321", text: "Reply to yes" }])
			expect(confirmations(yield* events(yield* session(654_321)))).toEqual([])

			yield* press(654_321, 654_321, "cbq-late", prompts[0]?.actions[0]?.id ?? "")
			yield* until(() => updates.length === 1)
			expect(updates).toMatchObject([
				{ text: `${asked}This request ended before anyone answered it. The call did not run.` },
			])
			expect(confirmations(yield* events(yield* session(654_321)))).toEqual([])
		}),
	),
)

it(
	"runs no call approved by a press once the workspace is being deleted",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, updates, replies, send, press, until, deleteWorkspace }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Report this")
			yield* until(() => prompts.length === 1)
			yield* deleteWorkspace
			yield* press(654_321, 654_321, "cbq-gone", prompts[0]?.actions[0]?.id ?? "")
			yield* until(() => updates.length === 1)
			expect(updates).toMatchObject([{ text: "This request can no longer be answered." }])
			expect(replies).toEqual([])
		}),
	),
)

it.each([
	{ result: "allow", said: "approved" },
	{ result: "deny", said: "denied" },
] as const)(
	"denies a call from a press, and says at a later press that another was already $said elsewhere",
	{ timeout: 90_000 },
	({ result, said }) =>
		approvalFixture(({ prompts, updates, replies, send, press, until, session, events, confirm }) =>
			Effect.gen(function* () {
				expect((yield* send(654_322, "Report this")).status).toBe(200)
				expect((yield* send(654_323, "Report that")).status).toBe(200)
				yield* until(() => prompts.length === 2)
				const actionsFor = (space: string) =>
					(prompts.find((prompt) => prompt.space === space)?.actions ?? []).map(({ id }) => id)
				const [, deny] = actionsFor("654322")
				const [approve] = actionsFor("654323")

				expect((yield* press(654_322, 654_322, "cbq-deny", deny ?? "")).status).toBe(200)
				yield* until(() => replies.some(({ space }) => space === "654322"))
				expect(updates).toEqual([{ space: "654322", message: "77", text: `${asked}Denied.` }])
				expect(confirmations(yield* events(yield* session(654_322)))).toEqual(["deny"])

				const elsewhere = yield* session(654_323)
				const waiting = (yield* events(elsewhere)).find((event) => event.type.endsWith("tool_use"))
				expect(yield* confirm(elsewhere, waiting?.tool_use_id ?? "", result)).toBe(200)
				// A press for another conversation's buttons answers nothing there.
				expect((yield* press(654_322, 654_322, "cbq-crossed", approve ?? "")).status).toBe(200)
				expect((yield* press(654_323, 654_323, "cbq-after", approve ?? "")).status).toBe(200)
				yield* until(() => updates.length === 3)
				expect(updates.slice(1)).toEqual(
					expect.arrayContaining([
						{ space: "654322", message: "77", text: "This request can no longer be answered." },
						{ space: "654323", message: "77", text: `${asked}This request was already ${said}.` },
					]),
				)
				expect(confirmations(yield* events(elsewhere))).toEqual([result])
				yield* until(() => replies.some(({ space }) => space === "654323"))
				expect(replies.map(({ space }) => space).toSorted()).toEqual(["654322", "654323"])
			}),
		)(),
)

it(
	"says it stopped when a turn ends without an answer, and answers the next message",
	{ timeout: 90_000 },
	approvalFixture(({ replies, send, until }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Fail this")
			yield* until(() => replies.length === 1)
			expect(replies).toEqual([
				{
					space: "654321",
					text: "I stopped before I could finish that request. You can ask again.",
				},
			])
			yield* send(654_321, "Hello")
			yield* until(() => replies.length === 2)
			expect(replies[1]).toEqual({ space: "654321", text: "Reply to Hello" })
		}),
	),
)

it(
	"says it stopped when a turn was stopped without anyone interrupting it, and answers the next message",
	{ timeout: 90_000 },
	approvalFixture(({ replies, send, session, drop, events, until }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Hold this")
			yield* drop(session(654_321))
			yield* until(() => replies.length === 1)
			expect(replies).toEqual([
				{
					space: "654321",
					text: "I stopped before I could finish that request. You can ask again.",
				},
			])
			// A turn a person interrupts is listed as end_turn; this one is not.
			const listed = yield* events(yield* session(654_321))
			expect(listed.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
				stop_reason: { type: "interrupted" },
			})
			yield* send(654_321, "Hello")
			yield* until(() => replies.length === 2)
			expect(replies[1]).toEqual({ space: "654321", text: "Reply to Hello" })
		}),
	),
)

it(
	"says nothing about a turn that was interrupted, and answers the next message",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, replies, send, session, interrupt, until }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Report this")
			yield* until(() => prompts.length === 1)
			expect(yield* interrupt(yield* session(654_321))).toBe(200)
			let looks = 0
			yield* until(() => ++looks > 20)
			yield* send(654_321, "Hello")
			yield* until(() => replies.length > 0)
			expect(replies).toEqual([{ space: "654321", text: "Reply to Hello" }])
		}),
	),
)

it(
	"answers each message with its own turn when the session returns every turn",
	{ timeout: 90_000 },
	approvalFixture(
		({ replies, send, until }) =>
			Effect.gen(function* () {
				yield* send(654_321, "Hello")
				yield* until(() => replies.length === 1)
				yield* send(654_321, "Again")
				yield* until(() => replies.length === 2)
				expect(replies.map(({ text }) => text)).toEqual(["Reply to Hello", "Reply to Again"])
			}),
		{ ignoresTurn: true },
	),
)

const unreadable = { left: 1 }
it(
	"ends an old message whose session cannot be read, and answers the conversation's next message",
	{ timeout: 90_000 },
	approvalFixture(
		({ replies, send, until }) =>
			Effect.gen(function* () {
				yield* send(654_321, "Hello")
				yield* until(() => unreadable.left === 0)
				yield* send(654_321, "Again")
				yield* until(() => replies.length === 1)
				expect(replies.map(({ text }) => text)).toEqual(["Reply to Again"])
			}),
		{ losesReceiptForMs: 11 * 60 * 1000, unreadable },
	),
)

it.each([
	["tried again soon after", 0],
	["tried again after the time to send it has passed", 11 * 60 * 1000],
])(
	"answers a message once when the session's receipt for it was lost, %s",
	{ timeout: 90_000 },
	(_, losesReceiptForMs) =>
		approvalFixture(
			({ replies, send, until }) =>
				Effect.gen(function* () {
					yield* send(654_321, "Hello")
					yield* until(() => replies.length === 1)
					yield* send(654_321, "Again")
					yield* until(() => replies.length === 2)
					expect(replies.map(({ text }) => text)).toEqual(["Reply to Hello", "Reply to Again"])
				}),
			{ losesReceiptForMs },
		)(),
)

it(
	"takes a press and sends the reply hours after the message",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, updates, replies, send, press, until }) =>
		Effect.gen(function* () {
			yield* send(654_321, "Report this")
			yield* until(() => prompts.length === 1)
			const now = Date.now.bind(Date)
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 3 * 60 * 60 * 1000)
			yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
			yield* until(() => true)
			yield* press(654_321, 654_321, "cbq-hours", prompts[0]?.actions[0]?.id ?? "")
			yield* until(() => replies.length === 1)
			expect(updates).toEqual([{ space: "654321", message: "77", text: `${asked}Approved.` }])
			expect(replies).toEqual([{ space: "654321", text: "Reply to Report this" }])
		}).pipe(Effect.scoped),
	),
)

it(
	"says the call did not run on a press that comes after the approval expired",
	{ timeout: 90_000 },
	approvalFixture(({ prompts, updates, replies, send, press, until, session, events, expire }) =>
		Effect.gen(function* () {
			expect((yield* send(654_321, "Report this")).status).toBe(200)
			yield* until(() => prompts.length === 1)
			const [approve] = (prompts[0]?.actions ?? []).map(({ id }) => id)
			const id = yield* session(654_321)
			yield* expire(id)
			yield* until(() => replies.some(({ text }) => text === "Reply to Report this"))
			expect((yield* press(654_321, 654_321, "cbq-expired", approve ?? "")).status).toBe(200)
			yield* until(() => updates.length === 1)
			expect(updates).toEqual([
				{
					space: "654321",
					message: "77",
					text: `${asked}This request ended before anyone answered it. The call did not run.`,
				},
			])
			expect(confirmations(yield* events(id))).toEqual([])
		}),
	),
)

const mention = (
	id: string,
	text: string,
	{
		thread,
		user = "UHUMAN",
		...envelope
	}: JsonObject & { readonly thread?: string; readonly user?: string } = {},
) =>
	JSON.stringify({
		type: "event_callback",
		api_app_id: "ALOCAL",
		team_id: "TLOCAL",
		event_id: id,
		is_ext_shared_channel: false,
		authorizations: [
			{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
		],
		event: {
			type: "app_mention",
			channel: "CROOM",
			user,
			text: `<@UBOT> ${text}`,
			ts: id,
			...(thread === undefined ? {} : { thread_ts: thread }),
		},
		...envelope,
	})

/** A Slack channel created without its credential, in a channel object of its own. */
const pendingSlackFixture =
	(
		run: (fixture: {
			readonly api: (
				method: string,
				path: string,
				body?: unknown,
				key?: string,
			) => Effect.Effect<Response, never, never>
			readonly created: InboundChannel
			readonly signed: (body: string) => Effect.Effect<Response>
			readonly unsigned: (body: string) => Effect.Effect<Response>
			readonly advance: (ms: number) => Effect.Effect<void>
			readonly replies: ReadonlyArray<string>
			/** The texts Slack takes without naming the message it made of them. */
			readonly unnamed: Set<string>
			/** The texts Slack takes without its answer arriving. */
			readonly unanswered: Set<string>
			/** The messages that joined a running turn. */
			readonly steered: ReadonlyArray<string>
			/** Keeps the turn that answers a prompt running until it is released. */
			readonly hold: (prompt: string) => {
				readonly running: () => boolean
				readonly release: () => void
			}
			/** The next message a session takes loses its receipt, and the channel tries again after the time to send it. */
			readonly loseNextReceipt: () => { readonly lost: () => boolean }
			readonly turnActor: (session: string, turn: number) => Effect.Effect<string | null>
			/** Writes a session's settled runs to the workspace's run index. */
			readonly flushRuns: (session: string) => Effect.Effect<void>
			readonly posts: ReadonlyArray<{
				readonly space: string
				readonly thread: string | null
				readonly ts: string
				readonly text: string
			}>
			/** Runs a session's turn, sending from inside it what the agent's tool would. */
			readonly sendFromTurn: (
				session: string,
				message: {
					readonly prompt: string
					readonly actor?: string
					readonly text: string
					readonly conversation: string
					readonly takeReplies: boolean
				},
			) => Effect.Effect<SentChannelMessage>
			readonly enrolled: Effect.Effect<boolean>
			readonly credentialChecks: () => number
			/** Everything the channel stored, and every log line and span of the test so far. */
			readonly traces: Effect.Effect<string>
		}) => Effect.Effect<void>,
	) =>
	async () => {
		let now = Date.parse("2026-01-05T12:00:00.000Z")
		const duringTurn = new Map<string, () => Promise<void>>()
		const steered: Array<string> = []
		let held = false
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				await duringTurn.get(text)?.()
				return makeAssistantReply(model, null, `Reply to ${text}`, 1, 1)
			},
			{
				steer: (text) => {
					if (!held) {
						return "idle"
					}
					steered.push(text)
					return "steered"
				},
			},
		)
		const replies: Array<string> = []
		const logs: Array<unknown> = []
		const spans: Array<Tracer.NativeSpan> = []
		const posts: Array<{ space: string; thread: string | null; ts: string; text: string }> = []
		const unnamed = new Set<string>()
		const unanswered = new Set<string>()
		let credentialChecks = 0
		let receipt: "kept" | "losing" | "lost" = "kept"
		const secret = "slack-pending-signing-secret"
		const test = Effect.gen(function* () {
			const host = yield* enrollmentHost
			const runner = yield* SessionRunner
			const context = yield* Layer.build(
				InboundChannelsLive.pipe(
					Layer.provide([
						host.layer,
						Layer.succeed(SessionRunner, {
							...runner,
							sendUserMessage: (input) =>
								Effect.flatMap(runner.sendUserMessage(input), (sent) => {
									if (receipt !== "losing") {
										return Effect.succeed(sent)
									}
									receipt = "lost"
									now += 11 * 60 * 1000
									return Effect.die(new Error("The receipt was lost."))
								}),
						}),
						Layer.succeed(InboundSecrets, {
							seal: (id, value) => Effect.succeed(`${id}/${value}`),
							open: (id, sealed) => Effect.succeed(sealed.slice(id.length + 1)),
						}),
						Layer.succeed(InboundChannelVault, {
							resource: {
								identity: () => Effect.die("Unexpected resource identity check."),
								setup: () => Effect.die("Unexpected resource setup check."),
								subscription: () => Effect.die("Unexpected resource subscription operation."),
								discover: () => Effect.die("Unexpected resource subscription discovery."),
								read: () => Effect.die("Unexpected resource message read."),
								reply: () => Effect.die("Unexpected resource message reply."),
							},
							checkShared: () => Effect.die("Unexpected shared conversation check."),
							checkForm: () => Effect.die("Unexpected form channel check."),
							readForm: () => Effect.die("Unexpected form message read."),
							replyForm: () => Effect.die("Unexpected form message reply."),
							check: () =>
								Effect.sync(() => {
									credentialChecks += 1
									return {
										authorization: "bound-vault",
										installation: { team: "TLOCAL", botUser: "UBOT" },
									}
								}),
							checkCustom: () => Effect.succeed(null),
							tokenSigner: () => Effect.die("Unexpected token signer lookup."),
							call: () => Effect.die("Unexpected credential call."),
							post: () => Effect.die("Unexpected credential call."),
							checkPrivate: () => Effect.succeed(null),
							active: () => Effect.succeed("active" as const),
							file: () => Effect.die(new Error("Unexpected attachment in text-only fixture.")),
							typing: () => Effect.succeed(false),
							update: () => Effect.die(new Error("Unexpected message update.")),
							reply: (_scope, _source, { space, thread }, content) =>
								Effect.sync(() => {
									const text = typeof content === "string" ? content : content.text
									const ts = `1760000000.${String(posts.length + 1).padStart(6, "0")}`
									replies.push(text)
									posts.push({ space, thread, ts, text })
									if (unanswered.has(text)) {
										return { status: "uncertain" } as const
									}
									return unnamed.has(text)
										? ({ status: "sent" } as const)
										: ({ status: "sent", messageId: ts } as const)
								}),
						}),
					]),
				),
			)
			const channels = Context.get(context, InboundChannels)
			const runPromise = Effect.runPromiseWith(
				yield* Effect.context<Layer.Success<typeof layer> | RuntimeContext>(),
			)
			const { fetch } = yield* makeApiHandler.pipe(Effect.provideService(InboundChannels, channels))
			const sessions = yield* SessionClient
			const api = (method: string, path: string, body?: unknown, key = TEST_API_KEY) =>
				sendRequest(fetch, {
					method,
					path,
					body,
					headers: { authorization: `Bearer ${key}` },
				})
			const make = Effect.fnUntraced(function* (path: string, body: unknown) {
				const response = yield* api("POST", path, body)
				const resource = (yield* Effect.promise(() => response.json())) as InboundChannel
				expect(response.status, JSON.stringify(resource)).toBe(201)
				return resource
			})
			const agent = yield* make("/v1/agents", { name: "Pending Slack agent", model: "gpt-4o-mini" })
			const environment = yield* make("/v1/environments", { name: "Pending Slack environment" })
			const target = { agent_id: agent.id, environment_id: environment.id }
			const refused = yield* api("POST", "/v1/inbound_channels", { ...target, type: "telegram" })
			expect(refused.status).toBe(400)
			expect(yield* Effect.promise(() => refused.text())).toContain("Provide credential")
			const withSecret = yield* api("POST", "/v1/inbound_channels", {
				...target,
				type: "slack",
				signing_secret: secret,
			})
			expect(withSecret.status).toBe(400)
			expect(yield* Effect.promise(() => withSecret.text())).toContain(
				"created without its credential takes only",
			)
			const created = yield* host.during(
				make("/v1/inbound_channels", { ...target, type: "slack" }),
				channels,
			)
			const signed = (raw: string) => {
				const timestamp = String(Math.floor(now / 1000))
				const digest = createHmac("sha256", secret)
					.update(`v0:${timestamp}:`)
					.update(raw)
					.digest("hex")
				return sendRequest(fetch, {
					method: "POST",
					path: created.path,
					rawBody: raw,
					headers: { "x-slack-signature": `v0=${digest}`, "x-slack-request-timestamp": timestamp },
				})
			}
			const unsigned = (body: string) =>
				sendRequest(fetch, { method: "POST", path: created.path, rawBody: body })
			yield* run({
				api,
				created,
				signed,
				unsigned,
				advance: (ms) =>
					Effect.gen(function* () {
						now += ms
						yield* host.fire
					}),
				replies,
				posts,
				unnamed,
				unanswered,
				steered,
				hold: (prompt) => {
					const released = Promise.withResolvers<void>()
					duringTurn.set(prompt, () => {
						held = true
						return released.promise
					})
					return {
						running: () => held,
						release: () => {
							held = false
							released.resolve()
						},
					}
				},
				loseNextReceipt: () => {
					receipt = "losing"
					return { lost: () => receipt === "lost" }
				},
				turnActor: (session, turn) => sessions.forSession(session).getTurnActor(turn),
				flushRuns: (session) => Effect.asVoid(sessions.forSession(session).flushTenantOutbox()),
				sendFromTurn: (session, { prompt, actor, text, conversation, takeReplies }) =>
					Effect.gen(function* () {
						const done = Promise.withResolvers<SentChannelMessage>()
						duringTurn.set(prompt, () =>
							runPromise(
								Effect.flatMap(sessions.forSession(session).getState(), ({ turn }) =>
									sessionChannelMessage(session, turn, conversation, text, [], takeReplies),
								).pipe(
									Effect.provideService(InboundChannels, channels),
									Effect.provide([WebhookSigningMasterKeyTest, Mac.layerWebCrypto]),
								),
							).then(done.resolve, done.reject),
						)
						const sent = yield* api("POST", `/v1/sessions/${session}/events`, {
							events: [
								{
									type: "user.message",
									content: [{ type: "text", text: prompt }],
									...(actor === undefined ? {} : { actor }),
								},
							],
						})
						expect(sent.status, yield* Effect.promise(() => sent.clone().text())).toBe(200)
						return yield* Effect.promise(() => done.promise)
					}),
				enrolled: host.directory.get("enrolled:" + created.id).pipe(
					Effect.map((value) => value === true),
					Effect.orDie,
				),
				credentialChecks: () => credentialChecks,
				traces: Effect.map(Effect.orDie(host.storage.list()), (stored) =>
					[
						...[...stored].map((entry) => JSON.stringify(entry)),
						...logs.map((line) => (typeof line === "string" ? line : JSON.stringify(line))),
						...spans.map(({ name, attributes, events }) =>
							JSON.stringify([name, [...attributes], events], (_, value: unknown) =>
								typeof value === "bigint" ? String(value) : value,
							),
						),
					].join("\n"),
				),
			})
		})
		try {
			await Effect.runPromise(
				Effect.clockWith((clock) =>
					test.pipe(
						Effect.provideService(Clock.Clock, {
							currentTimeMillisUnsafe: () => now,
							currentTimeMillis: Effect.sync(() => now),
							currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
							currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
							monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
							monotonicTimeNanos: clock.monotonicTimeNanos,
							sleep: (duration) => clock.sleep(duration),
						}),
					),
				).pipe(
					Effect.scoped,
					Effect.provide([
						layer,
						Logger.layer([
							Logger.make(({ message, cause }) => {
								logs.push(message, String(cause))
							}),
						]),
					]),
					Effect.provideService(
						Tracer.Tracer,
						Tracer.make({
							span: (options) => {
								const span = new Tracer.NativeSpan(options)
								spans.push(span)
								return span
							},
						}),
					),
				),
			)
		} finally {
			await closeAll()
		}
	}

const pendingMessage = (id: string, text: string, app = "ALOCAL", user = "UHUMAN") =>
	JSON.stringify({
		type: "event_callback",
		api_app_id: app,
		team_id: "TLOCAL",
		event_id: id,
		is_ext_shared_channel: false,
		authorizations: [
			{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
		],
		event: {
			type: "message",
			channel_type: "im",
			channel: user === "UHUMAN" ? "DLOCAL" : `D${user}`,
			user,
			text,
			ts: id,
		},
	})

it(
	"creates a Slack channel pending, answers only Slack's URL check, and finishes it with its credential and secret",
	{ timeout: 90_000 },
	pendingSlackFixture(({ api, created, signed, unsigned, advance, replies, credentialChecks }) =>
		Effect.gen(function* () {
			expect(created).toMatchObject({
				type: "slack",
				registration: { status: "pending" },
				setup: { values: { receiver_url: created.receiver_url } },
			})
			expect(created).not.toHaveProperty("has_session_inputs")
			expect(created).not.toHaveProperty("bot_user_id")
			expect(credentialChecks()).toBe(0)
			const setup = created.setup ?? { steps: [] }
			expect(setup.steps).toHaveLength(3)
			// A manifest needs an HTTPS receiver; the workerd journey reads it.
			expect(setup).not.toHaveProperty("manifest")
			expect(setup.steps[0]).toContain(
				`needs a public HTTPS receiver URL, and ${created.receiver_url}`,
			)
			expect(setup.steps[2]).toContain(`POST /v1/inbound_channels/${created.id} with credential`)
			const listed = yield* api("GET", "/v1/inbound_channels")
			expect(yield* Effect.promise(() => listed.json())).toMatchObject({
				data: [
					{
						id: created.id,
						credential: null,
						has_session_inputs: false,
						registration: { status: "pending" },
					},
				],
			})

			// Slack checks the request URL while the app is made, before its signing secret exists.
			const handshake = yield* unsigned(
				JSON.stringify({ token: "legacy", challenge: "pending-check_1", type: "url_verification" }),
			)
			expect(handshake.status).toBe(200)
			expect(yield* Effect.promise(() => handshake.text())).toBe("pending-check_1")
			for (const body of [
				JSON.stringify({ challenge: "<script>alert(1)</script>", type: "url_verification" }),
				JSON.stringify({ challenge: "pending-check", type: "event_callback" }),
				JSON.stringify({ challenge: "x".repeat(200), type: "url_verification" }),
				"not json",
			]) {
				expect((yield* unsigned(body)).status).toBe(409)
			}
			expect((yield* signed(pendingMessage("1750000000.000001", "Too early"))).status).toBe(409)
			// A button press is a delivery like any other: refused unread.
			const action = yield* unsigned(
				`payload=${encodeURIComponent(JSON.stringify({ type: "block_actions", actions: [{ action_id: "y:a_1" }] }))}`,
			)
			expect(action.status).toBe(409)
			const tested = yield* api("POST", `/v1/inbound_channels/${created.id}/test`, { text: "hi" })
			expect(tested.status).toBe(409)
			expect(yield* Effect.promise(() => tested.text())).toContain("pending")
			const events = yield* api("GET", `/v1/inbound_channels/${created.id}/events`)
			expect(yield* Effect.promise(() => events.json())).toMatchObject({ data: [] })
			for (const list of ["conversations", "identities"]) {
				const empty = yield* api("GET", `/v1/inbound_channels/${created.id}/${list}`)
				expect(empty.status, list).toBe(200)
				expect(yield* Effect.promise(() => empty.json())).toEqual({ data: [], next_page: null })
				const absent = yield* api("GET", `/v1/inbound_channels/inc_${"0".repeat(24)}/${list}`)
				expect(absent.status, list).toBe(404)
			}
			for (const [link, body] of [
				["identities", { sender: "U1", vault_ids: ["vault-fixture"] }],
				["pairing_codes", { vault_ids: ["vault-fixture"] }],
			] as const) {
				const early = yield* api("POST", `/v1/inbound_channels/${created.id}/${link}`, body)
				expect(early.status, link).toBe(409)
				expect(yield* Effect.promise(() => early.text())).toContain("The channel is pending.")
			}
			const sessions = yield* api("GET", "/v1/sessions")
			expect(yield* Effect.promise(() => sessions.json())).toMatchObject({ data: [] })

			const update = (body: unknown) => api("POST", `/v1/inbound_channels/${created.id}`, body)
			const credential = { vault_id: "vault-fixture", credential_id: "credential-fixture" }
			expect((yield* update({ credential })).status).toBe(400)
			expect((yield* update({ signing_secret: "slack-pending-signing-secret" })).status).toBe(400)
			expect(credentialChecks()).toBe(0)
			const finished = yield* update({ credential, signing_secret: "slack-pending-signing-secret" })
			const channel = yield* Effect.promise(() => finished.json())
			expect(finished.status, JSON.stringify(channel)).toBe(200)
			expect(channel).not.toHaveProperty("has_session_inputs")
			expect(channel).toMatchObject({
				id: created.id,
				credential,
				team_id: "TLOCAL",
				bot_user_id: "UBOT",
				registration: { status: "manual" },
			})
			expect(channel).not.toHaveProperty("application_id")
			expect(credentialChecks()).toBe(1)
			expect(
				(yield* update({ credential, signing_secret: "slack-pending-signing-secret" })).status,
			).toBe(409)

			// The first signed delivery names the app the channel then keeps to.
			const first = yield* signed(pendingMessage("1750000000.000002", "Hello"))
			expect(yield* Effect.promise(() => first.json())).toEqual({ status: "accepted" })
			yield* advance(3001).pipe(
				Effect.repeat({
					times: 30,
					schedule: Schedule.spaced("75 millis"),
					until: () => replies.length > 0,
				}),
			)
			expect(replies).toEqual(["Reply to Hello"])
			const bound = yield* api("GET", `/v1/inbound_channels/${created.id}`)
			expect(yield* Effect.promise(() => bound.json())).toMatchObject({
				has_session_inputs: false,
				credential,
				application_id: "ALOCAL",
			})
			const foreign = yield* signed(pendingMessage("1750000000.000003", "Other app", "AOTHER"))
			expect(yield* Effect.promise(() => foreign.json())).toEqual({ status: "ignored" })
		}),
	),
)

it(
	"deletes a Slack channel left pending for 24 hours",
	{ timeout: 90_000 },
	pendingSlackFixture(({ api, created, unsigned, advance, enrolled }) =>
		Effect.gen(function* () {
			const check = JSON.stringify({ challenge: "pending-check", type: "url_verification" })
			yield* advance(23 * 60 * 60 * 1000)
			expect((yield* api("GET", `/v1/inbound_channels/${created.id}`)).status).toBe(200)
			yield* advance(60 * 60 * 1000 + 1)
			const missing = yield* api("GET", `/v1/inbound_channels/${created.id}`)
			expect([missing.status, yield* Effect.promise(() => missing.json())]).toMatchObject([
				404,
				{
					error: {
						message: `Incoming channel ${created.id} not found.`,
						resource_id: created.id,
					},
				},
			])
			const listed = yield* api("GET", "/v1/inbound_channels")
			expect(yield* Effect.promise(() => listed.json())).toMatchObject({ data: [] })
			expect(yield* enrolled).toBe(false)
			expect((yield* unsigned(check)).status).toBe(404)
			const finished = yield* api("POST", `/v1/inbound_channels/${created.id}`, {
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
				signing_secret: "slack-pending-signing-secret",
			})
			expect(finished.status).toBe(404)
		}),
	),
)

it(
	"deletes a pending Slack channel on request and keeps it deleted when its expiry comes",
	{ timeout: 90_000 },
	pendingSlackFixture(({ api, created, unsigned, advance }) =>
		Effect.gen(function* () {
			expect((yield* api("DELETE", `/v1/inbound_channels/${created.id}`)).status).toBe(200)
			expect((yield* api("GET", `/v1/inbound_channels/${created.id}`)).status).toBe(404)
			yield* advance(24 * 60 * 60 * 1000 + 1)
			expect((yield* api("GET", `/v1/inbound_channels/${created.id}`)).status).toBe(404)
			expect(
				(yield* unsigned(JSON.stringify({ challenge: "late", type: "url_verification" }))).status,
			).toBe(404)
		}),
	),
)

type PendingSlack = Parameters<Parameters<typeof pendingSlackFixture>[0]>[0]

/** A finished Slack channel that admits linked senders only, a vault, and people who write to it. */
const linkedSlack = ({ api, created, signed, advance, replies }: PendingSlack) =>
	Effect.gen(function* () {
		const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
		const channel = `/v1/inbound_channels/${created.id}`
		const finished = yield* api("POST", channel, {
			credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
			signing_secret: "slack-pending-signing-secret",
		})
		expect(finished.status).toBe(200)
		const linked = yield* api("POST", channel, { senders: { type: "linked" } })
		expect(linked.status).toBe(200)
		const vault = yield* json<{ id: string }>(
			yield* api("POST", "/v1/vaults", { display_name: "One person" }),
		)
		const pair = (seconds?: number) =>
			Effect.gen(function* () {
				const response = yield* api("POST", `${channel}/pairing_codes`, {
					vault_ids: [vault.id],
					...(seconds === undefined ? {} : { expires_in_seconds: seconds }),
				})
				const body = yield* json<{ code: string; expires_at: string }>(response)
				expect(response.status, JSON.stringify(body)).toBe(201)
				return body
			})
		let sent = 0
		/** What the channel answers the platform when the person sends the bot a direct message. */
		const say = (user: string, text: string) =>
			Effect.gen(function* () {
				sent += 1
				const id = `1760000000.${String(sent).padStart(6, "0")}`
				const response = yield* signed(pendingMessage(id, text, "ALOCAL", user))
				return (yield* json<{ status: string }>(response)).status
			})
		const heard = (count: number) =>
			advance(3001).pipe(
				Effect.repeat({
					times: 40,
					schedule: Schedule.spaced("75 millis"),
					until: () => replies.length >= count,
				}),
				Effect.andThen(Effect.sync(() => replies.slice(count - 1))),
			)
		const people = Effect.gen(function* () {
			const page = yield* json<{
				data: ReadonlyArray<{ sender: string; vault_ids: ReadonlyArray<string> }>
			}>(yield* api("GET", `${channel}/identities`))
			return page.data.map(({ sender, vault_ids }) => ({ sender, vault_ids }))
		})
		return { channel, vault, pair, say, heard, people, json }
	})

const LINKED = "This account is now linked. Send a message to start."

it(
	"links whoever types a pairing code in a direct message, as shown or with a space or nothing for its hyphen, once, and keeps the code nowhere",
	{ timeout: 90_000 },
	pendingSlackFixture((slack) =>
		Effect.gen(function* () {
			const { api, created, signed, replies, traces } = slack
			const { channel, vault, pair, say, heard, people, json } = yield* linkedSlack(slack)
			const first = yield* pair()
			const typed = first.code.replace("-", "").toLowerCase()
			expect(first).toMatchObject({
				type: "channel_pairing_code",
				channel_id: created.id,
				code: expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/u),
			})
			expect(Date.parse(first.expires_at)).toBe(Date.parse("2026-01-05T12:10:00.000Z"))
			const session = yield* json<{ id: string }>(
				yield* api("POST", "/v1/sessions", {
					agent: created.agent_id,
					environment_id: created.environment_id,
				}),
			)
			const { token } = yield* json<{ token: string }>(
				yield* api("POST", `/v1/sessions/${session.id}/token`, {}),
			)
			const asked = yield* api("POST", `${channel}/pairing_codes`, { vault_ids: [vault.id] }, token)
			expect(asked.status).toBe(403)
			const missing = { vault_ids: [`vlt_${"0".repeat(24)}`] }
			expect((yield* api("POST", `${channel}/pairing_codes`, missing)).status).toBe(400)

			expect(yield* say("UHUMAN", "Hello")).toBe("ignored")
			// Everyone in a room can read a code written there, so it links nobody.
			const leaked = yield* pair()
			const shown = yield* signed(
				JSON.stringify({
					type: "event_callback",
					api_app_id: "ALOCAL",
					team_id: "TLOCAL",
					event_id: "EROOM",
					is_ext_shared_channel: false,
					authorizations: [
						{ team_id: "TLOCAL", user_id: "UBOT", is_bot: true, is_enterprise_install: false },
					],
					event: {
						type: "app_mention",
						channel: "CROOM",
						user: "UHUMAN",
						text: `<@UBOT> ${leaked.code}`,
						ts: "1750000000.000001",
					},
				}),
			)
			expect(yield* json(shown)).toEqual({ status: "ignored" })
			expect(yield* say("UOTHER", leaked.code)).toBe("ignored")
			const quoted = yield* pair()
			expect(yield* say("UHUMAN", `My code is ${quoted.code}.`)).toBe("ignored")
			expect(yield* say("UHUMAN", quoted.code)).toBe("ignored")
			expect(yield* people).toEqual([])

			const delivery = pendingMessage("1750000000.000002", ` ${typed} `)
			expect(yield* json(yield* signed(delivery))).toEqual({ status: "accepted" })
			expect(yield* heard(1)).toEqual([LINKED])
			expect(yield* people).toEqual([{ sender: "UHUMAN", vault_ids: [vault.id] }])
			// The platform's second delivery of the code starts no turn: the next answer is to the next message.
			expect(yield* json(yield* signed(delivery))).toEqual({ status: "accepted" })
			expect(yield* say("UHUMAN", "Hello again")).toBe("accepted")
			expect(yield* heard(2)).toEqual(["Reply to Hello again"])

			// The person who has an account linked leaves the code to the one it was made for.
			const second = yield* pair()
			expect(second.code).not.toBe(first.code)
			const unused = pendingMessage("1750000000.000003", second.code)
			expect(yield* json(yield* signed(unused))).toEqual({ status: "accepted" })
			expect(yield* json(yield* signed(unused))).toEqual({ status: "accepted" })
			expect(yield* heard(3)).toEqual(["This account is already linked, so the code was not used."])
			expect(yield* say("UOTHER", second.code)).toBe("accepted")
			expect(yield* heard(4)).toEqual([LINKED])
			expect(yield* say("UTHIRD", second.code)).toBe("ignored")
			expect((yield* people).map(({ sender }) => sender).toSorted()).toEqual(["UHUMAN", "UOTHER"])

			// Of two people who send one code at the same moment, one is linked.
			const third = yield* pair()
			const raced = yield* Effect.forEach(
				["UFOURTH", "UFIFTH"],
				(user) => say(user, third.code.replace("-", " ")),
				{
					concurrency: "unbounded",
				},
			)
			expect(raced.toSorted()).toEqual(["accepted", "ignored"])
			expect(yield* heard(5)).toEqual([LINKED])
			expect(yield* people).toHaveLength(3)

			const events = yield* json<{
				data: ReadonlyArray<{ outcome: string; paired?: boolean; sender?: string }>
			}>(yield* api("GET", `${channel}/events?limit=100`))
			const paired = events.data.flatMap(({ outcome, paired: byCode, sender }) =>
				byCode === true && outcome === "received" ? [sender] : [],
			)
			expect(paired).toHaveLength(3)
			expect(paired).toEqual(expect.arrayContaining(["UHUMAN", "UOTHER"]))
			const audit = yield* json<{
				data: ReadonlyArray<{
					action: string
					actor_id: string
					resource_id: string
					detail: { sender?: string }
				}>
			}>(yield* api("GET", "/v1/audit?limit=100"))
			const audited = (action: string) => audit.data.filter((row) => row.action === action)
			const made = audited("channel_pairing_code.created")
			expect(made).toHaveLength(5)
			expect(made.at(-1)).toMatchObject({
				resource_id: created.id,
				detail: { vault_ids: [vault.id], expires_at: first.expires_at },
			})
			const links = audited("channel_identity.created")
			expect(links).toHaveLength(3)
			expect(links.at(-1)).toMatchObject({
				actor_id: made.at(-1)?.actor_id,
				detail: { channel_id: created.id, sender: "UHUMAN", vault_ids: [vault.id], paired: true },
			})
			const sessions = yield* json<{ data: ReadonlyArray<{ id: string }> }>(
				yield* api("GET", "/v1/sessions?limit=100"),
			)
			const written = [
				JSON.stringify(events),
				JSON.stringify(audit),
				JSON.stringify(replies),
				yield* traces,
			]
			for (const { id } of sessions.data) {
				const told = yield* api("GET", `/v1/sessions/${id}/events?limit=100`)
				written.push(yield* Effect.promise(() => told.text()))
			}
			const everything = written.join("\n").toUpperCase()
			for (const { code } of [first, second, third, leaked, quoted]) {
				for (const separator of ["-", " ", ""]) {
					expect(everything).not.toContain(code.replace("-", separator))
				}
			}
		}),
	),
)

it(
	"keeps a linked sender's exposed pairing codes out of the conversation even on redelivery",
	{ timeout: 90_000 },
	pendingSlackFixture((slack) =>
		Effect.gen(function* () {
			const { pair, json, say, heard } = yield* linkedSlack(slack)
			expect(yield* say("UHUMAN", (yield* pair()).code)).toBe("accepted")
			expect(yield* heard(1)).toEqual([LINKED])
			const room = yield* pair()
			const direct = yield* pair()
			for (const delivery of [
				mention("1750000000.000001", room.code),
				pendingMessage("1750000000.000002", `My code is ${direct.code}.`),
			]) {
				expect(yield* json(yield* slack.signed(delivery))).toEqual({ status: "ignored" })
				yield* slack.signed(delivery)
			}
			expect(yield* say("UOTHER", room.code)).toBe("ignored")
			expect(yield* say("UOTHER", direct.code)).toBe("ignored")
			expect(yield* say("UHUMAN", "Hello")).toBe("accepted")
			expect(yield* heard(2)).toEqual(["Reply to Hello"])
		}),
	),
)

it(
	"drops what looks like a pairing code after five wrong ones from its sender, and says once when to try again",
	{ timeout: 90_000 },
	pendingSlackFixture((slack) =>
		Effect.gen(function* () {
			const { advance, api } = slack
			const { channel, vault, pair, say, heard, people, json } = yield* linkedSlack(slack)
			const minute = 60_000
			// Without a live code there is nothing to guess, so nothing is counted.
			for (let guess = 0; guess < 6; guess += 1) {
				expect(yield* say("UHUMAN", "BBBB-BBBB")).toBe("ignored")
			}
			const expired = yield* pair(60)
			yield* advance(minute + 1)
			expect(yield* say("UHUMAN", expired.code)).toBe("ignored")

			const held = yield* pair(3600)
			for (let guess = 0; guess < 5; guess += 1) {
				expect(yield* say("UHUMAN", "BBBB-BBBB")).toBe("ignored")
			}
			const paused = expect.stringMatching(/^Too many wrong codes.* Try again in \d+ minutes,/u)
			expect(yield* say("UHUMAN", held.code)).toBe("ignored")
			expect(yield* heard(1)).toEqual([paused])
			expect(yield* say("UHUMAN", held.code)).toBe("ignored")
			expect(yield* people).toEqual([])

			// The agent answers a linked sender's wrong codes until they are paused, and no longer.
			const byHand = yield* api("POST", `${channel}/identities`, {
				sender: "UOTHER",
				vault_ids: [vault.id],
			})
			const identity = yield* json<{ id: string }>(byHand)
			expect(byHand.status).toBe(201)
			for (let guess = 0; guess < 5; guess += 1) {
				expect(yield* say("UOTHER", "CCCC-CCCC")).toBe("accepted")
				expect(yield* heard(guess + 2)).toEqual(["Reply to CCCC-CCCC"])
			}
			expect(yield* say("UOTHER", "CCCC-CCCC")).toBe("ignored")
			expect(yield* heard(7)).toEqual([paused])
			const audit = yield* json<{ data: ReadonlyArray<{ action: string }> }>(
				yield* api("GET", `/v1/audit?resource_id=${identity.id}`),
			)
			expect(audit.data).toMatchObject([
				{
					action: "channel_identity.created",
					detail: { sender: "UOTHER", vault_ids: [vault.id] },
				},
			])

			yield* advance(60 * minute + 1)
			const fresh = yield* pair()
			expect(yield* say("UHUMAN", held.code)).toBe("ignored")
			expect(yield* say("UHUMAN", fresh.code)).toBe("accepted")
			expect(yield* heard(8)).toEqual([LINKED])
			expect((yield* people).map(({ sender }) => sender).toSorted()).toEqual(["UHUMAN", "UOTHER"])
		}),
	),
)

const unpaired: ReadonlyArray<readonly [string, ChannelBody, string]> = [
	[
		"the platform proves no sender",
		{
			type: "twilio",
			identity_id: textAccount,
			recipient: "+15550001111",
			signing_secret: "fixture-text-message-auth-token0",
		},
		"does not prove who wrote",
	],
	[
		"the channel makes each sender a vault",
		{ ...signedNumberInput, sender_vaults: { type: "create" } },
		"a vault of their own",
	],
]
for (const [reason, body, sentence] of unpaired) {
	it(
		`offers no pairing code where ${reason}`,
		{ timeout: 90_000 },
		installationFixture(({ create, api }) =>
			Effect.gen(function* () {
				const { id } = yield* create(body)
				const response = yield* api("POST", `/v1/inbound_channels/${id}/pairing_codes`, {
					vault_ids: [`vlt_${"0".repeat(24)}`],
				})
				expect(response.status).toBe(409)
				expect(yield* Effect.promise(() => response.text())).toContain(sentence)
			}),
		),
	)
}

it(
	"keeps what a pending channel's update turned on when the channel is finished",
	{ timeout: 90_000 },
	pendingSlackFixture(({ api, created }) =>
		Effect.gen(function* () {
			const change = (body: unknown) =>
				Effect.flatMap(api("POST", `/v1/inbound_channels/${created.id}`, body), (response) =>
					Effect.promise(() => response.json() as Promise<object>),
				)
			const vaults = { sender_vaults: { type: "create" } }
			const links = { connection_requests: { type: "reply" } }
			expect(yield* change({ ...vaults, ...links })).toMatchObject({ ...vaults, ...links })
			expect(yield* change({ connection_requests: null })).not.toHaveProperty("connection_requests")
			const finished = yield* change({
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
				signing_secret: "slack-pending-signing-secret",
			})
			expect(finished).toMatchObject({ registration: { status: "manual" }, ...vaults })
			expect(finished).not.toHaveProperty("connection_requests")
		}),
	),
)

it(
	"answers a reply in a thread a session took when its receipt was lost until the time to send it had passed",
	{ timeout: 90_000 },
	pendingSlackFixture(({ api, created, signed, advance, posts, sendFromTurn, loseNextReceipt }) =>
		Effect.gen(function* () {
			const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
			const allowed = yield* api("POST", `/v1/agents/${created.agent_id}`, {
				version: 1,
				tools: [
					{
						type: "agent_toolset",
						configs: [{ name: "send_channel_message", take_replies: true }],
					},
				],
			})
			expect(allowed.status).toBe(200)
			const finished = yield* api("POST", `/v1/inbound_channels/${created.id}`, {
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
				signing_secret: "slack-pending-signing-secret",
			})
			expect(finished.status, yield* Effect.promise(() => finished.clone().text())).toBe(200)
			const ask = (body: string) =>
				Effect.gen(function* () {
					const before = posts.length
					expect(yield* json(yield* signed(body))).toEqual({ status: "accepted" })
					yield* advance(3001).pipe(
						Effect.repeat({
							times: 40,
							schedule: Schedule.spaced("75 millis"),
							until: () => posts.length > before,
						}),
					)
					expect(posts).toHaveLength(before + 1)
					return posts.at(-1)
				})
			yield* ask(mention("1750000000.000001", "Hello"))
			const rooms = yield* json<{ data: ReadonlyArray<{ id: string }> }>(
				yield* api("GET", `/v1/inbound_channels/${created.id}/conversations`),
			)
			const opened = yield* api("POST", "/v1/sessions", {
				agent: created.agent_id,
				environment_id: created.environment_id,
			})
			expect(opened.status).toBe(201)
			const session = yield* json<{ id: string }>(opened)
			const report = yield* sendFromTurn(session.id, {
				prompt: "Send Monday report",
				text: "Monday report",
				conversation: rooms.data[0]?.id ?? "",
				takeReplies: true,
			})
			expect(report).toMatchObject({ ok: true, takes_replies: true })
			const thread = posts.find(({ text }) => text === "Monday report")?.ts ?? ""
			const listed = yield* api("POST", `/v1/inbound_channels/${created.id}`, {
				senders: { type: "listed", ids: ["UHUMAN"] },
			})
			expect(listed.status).toBe(200)
			// The session that took the thread has the message; the sender's own conversation does not.
			const receipt = loseNextReceipt()
			expect(yield* ask(mention("1770000000.000001", "Why Monday?", { thread }))).toMatchObject({
				thread,
				text: "Reply to <@UBOT> Why Monday?",
			})
			expect(receipt.lost()).toBe(true)
		}),
	),
)

it(
	"answers a mention in a Slack room, starts a thread there for a message that takes its replies, and sends the replies in it to the session that posted it",
	{ timeout: 90_000 },
	pendingSlackFixture((slack) =>
		Effect.gen(function* () {
			const { api, created, signed, advance, posts, unnamed, unanswered, sendFromTurn } = slack
			const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)
			const agentPath = `/v1/agents/${created.agent_id}`
			const allow = (name: string) => ({
				version: 1,
				tools: [{ type: "agent_toolset", configs: [{ name, take_replies: true }] }],
			})
			expect((yield* api("POST", agentPath, allow("bash"))).status).toBe(400)
			expect((yield* api("POST", agentPath, allow("send_channel_message"))).status).toBe(200)
			const finished = yield* api("POST", `/v1/inbound_channels/${created.id}`, {
				credential: { vault_id: "vault-fixture", credential_id: "credential-fixture" },
				signing_secret: "slack-pending-signing-secret",
			})
			expect(finished.status, yield* Effect.promise(() => finished.clone().text())).toBe(200)
			/** Delivers a message and waits for the channel to post its answer. */
			const ask = (body: string) =>
				Effect.gen(function* () {
					const before = posts.length
					expect(yield* json(yield* signed(body))).toEqual({ status: "accepted" })
					yield* advance(3001).pipe(
						Effect.repeat({
							times: 40,
							schedule: Schedule.spaced("75 millis"),
							until: () => posts.length > before,
						}),
					)
					expect(posts).toHaveLength(before + 1)
					return posts.at(-1)
				})
			const conversations = Effect.gen(function* () {
				const page = yield* json<{
					data: ReadonlyArray<{ id: string; session_id: string; space: string }>
				}>(yield* api("GET", `/v1/inbound_channels/${created.id}/conversations`))
				return page.data
			})
			const holderOf = (conversation: string) =>
				Effect.map(conversations, (held) => held.find(({ id }) => id === conversation)?.session_id)
			const heard = (session: string) =>
				Effect.gen(function* () {
					const page = yield* json<{
						data: ReadonlyArray<{
							type: string
							actor?: string
							content?: ReadonlyArray<{ text?: string }>
						}>
					}>(yield* api("GET", `/v1/sessions/${session}/events?limit=100`))
					return page.data.flatMap(({ type, actor, content }) =>
						type === "user.message" ? [[actor, content?.[0]?.text]] : [],
					)
				})
			for (const refused of [
				{ is_ext_shared_channel: true },
				{ team_id: "TOTHER" },
				{ authorizations: [] },
			]) {
				const response = yield* signed(mention("1740000000.000001", "Hello", refused))
				expect(yield* json(response)).toEqual({ status: "ignored" })
			}
			expect(yield* ask(mention("1750000000.000001", "Hello"))).toMatchObject({
				space: "CROOM",
				thread: "1750000000.000001",
			})
			const foreign = yield* signed(mention("1750000000.000002", "Hello", { api_app_id: "AOTHER" }))
			expect(yield* json(foreign)).toEqual({ status: "ignored" })
			const [first] = yield* conversations
			expect(first).toMatchObject({ kind: "shared", sender: "UHUMAN", space: "CROOM" })
			const room = first?.id ?? ""

			const open = (
				input: {
					readonly agent?: { readonly type: string; readonly id: string; readonly version: number }
					readonly vault_ids?: ReadonlyArray<string>
					readonly connect?: { readonly vault_id: string }
				} = {},
				key?: string,
			) =>
				Effect.gen(function* () {
					const response = yield* api(
						"POST",
						"/v1/sessions",
						{ agent: created.agent_id, environment_id: created.environment_id, ...input },
						key,
					)
					const session = yield* json<{ id: string }>(response)
					expect(response.status, JSON.stringify(session)).toBe(201)
					return session.id
				})
			const take = (session: string, text: string, conversation = room, actor?: string) =>
				sendFromTurn(session, {
					prompt: `Send ${text}`,
					...(actor === undefined ? {} : { actor }),
					text,
					conversation,
					takeReplies: true,
				})

			// Neither an agent that was not allowed to, nor a session that may hold one person's things.
			const vault = yield* json<{ id: string }>(
				yield* api("POST", "/v1/vaults", { display_name: "One person" }),
			)
			const quiet = posts.length
			const older = yield* open({ agent: { type: "agent", id: created.agent_id, version: 1 } })
			expect(yield* take(older, "Not allowed")).toMatchObject({
				ok: false,
				message: expect.stringContaining("take_replies is not set to true"),
			})
			const personal = { ok: false, message: expect.stringContaining("speak for one person") }
			expect(yield* take(yield* open({ vault_ids: [vault.id] }), "With a vault")).toMatchObject(
				personal,
			)
			const connecting = yield* open({ vault_ids: [vault.id], connect: { vault_id: vault.id } })
			expect(yield* take(connecting, "With a vault to connect")).toMatchObject(personal)
			const member = yield* json<{ id: string }>(
				yield* api("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}/members`, {
					identifier: "member@example.test",
					display_name: "Member",
					role: "member",
				}),
			)
			const key = yield* json<{ secret: string }>(
				yield* api("POST", "/v1/api_keys", {
					name: "Member",
					workspace_id: DEFAULT_WORKSPACE_ID,
					member_id: member.id,
				}),
			)
			expect(yield* take(yield* open({}, key.secret), "From a member")).toMatchObject(personal)
			expect(yield* take(yield* open(), "For a person", room, "user_1")).toMatchObject(personal)
			expect(posts).toHaveLength(quiet)
			expect(yield* take(first?.session_id ?? "", "From a chat")).toMatchObject(personal)
			expect(posts.map(({ text }) => text)).not.toContain("From a chat")

			const report = (day: string, conversation = room) =>
				Effect.gen(function* () {
					const session = yield* open()
					const sent = yield* take(session, `${day} report`, conversation)
					if (!sent.ok) {
						throw new Error(sent.message)
					}
					const post = posts.find(({ text }) => text === `${day} report`)
					expect(post).toMatchObject({ thread: null })
					return { ...sent, session, ts: post?.ts ?? "", space: post?.space }
				})
			const monday = yield* report("Monday")
			const tuesday = yield* report("Tuesday")
			for (const { session, conversation_id, space, takes_replies } of [monday, tuesday]) {
				expect({ space, takes_replies }).toEqual({ space: "CROOM", takes_replies: true })
				expect(yield* holderOf(conversation_id)).toBe(session)
			}
			expect(yield* holderOf(room)).toBe(first?.session_id)

			// A post Slack does not name is a post all the same: it takes no replies and is not refused.
			unnamed.add("Unnamed report")
			expect(yield* report("Unnamed")).toMatchObject({
				conversation_id: room,
				takes_replies: false,
			})
			expect(yield* holderOf(room)).toBe(first?.session_id)

			// Without Slack's answer nobody knows whether it was posted, so the agent is not told it was not.
			unanswered.add("Lost report")
			const lost = yield* take(yield* open(), "Lost report")
			expect(lost).toMatchObject({
				ok: false,
				message: expect.stringContaining("may have been posted"),
			})
			expect(JSON.stringify(lost)).not.toContain("refused")

			// In a direct conversation the post starts a thread too, and the person keeps their own.
			yield* ask(pendingMessage("1750000000.000003", "In private"))
			const direct = (yield* conversations).find(({ space }) => space === "DLOCAL")
			const inPrivate = yield* report("Private", direct?.id)
			expect(inPrivate).toMatchObject({ space: "DLOCAL", takes_replies: true })
			expect(inPrivate.conversation_id).not.toBe(direct?.id)
			expect(yield* holderOf(direct?.id ?? "")).toBe(direct?.session_id)

			// A reply there from a sender no identity could name does not reach the session.
			const privately = (ts: string, text: string, user: string) =>
				mention(ts, text, {
					event: {
						type: "message",
						channel_type: "im",
						channel: "DLOCAL",
						user,
						text,
						ts,
						thread_ts: inPrivate.ts,
					},
				})
			const nameless = yield* signed(privately("1750000000.000004", "Who am I?", "U HUMAN"))
			expect(yield* json(nameless)).toEqual({ status: "ignored" })
			expect(yield* ask(privately("1750000000.000005", "It is me", "UHUMAN"))).toMatchObject({
				text: "Reply to It is me",
			})
			expect(yield* heard(inPrivate.session)).toEqual([
				[undefined, "Send Private report"],
				["UHUMAN", "It is me"],
			])

			// A sender's ID can be longer than an actor a request may name; the session's reads show it whole.
			const long = `U${"A".repeat(219)}`
			yield* ask(privately("1750000000.000006", "A long name", long))
			const runs = yield* api("GET", `/v1/sessions/${inPrivate.session}/runs`)
			expect(runs.status).toBe(200)
			const { data } = yield* json<{ data: ReadonlyArray<{ id: string; actor: string | null }> }>(
				runs,
			)
			const run = data.find(({ actor }) => actor === long)
			expect(run).toBeDefined()
			const single = yield* api("GET", `/v1/sessions/${inPrivate.session}/runs/${run?.id}`)
			expect(yield* json(single)).toMatchObject({ actor: long })
			yield* slack.flushRuns(inPrivate.session)
			const people = yield* api("GET", "/v1/people")
			expect(people.status).toBe(200)
			const listedPeople = yield* json<{ data: ReadonlyArray<{ actor: string; runs: number }> }>(
				people,
			)
			expect(listedPeople.data).toContainEqual(expect.objectContaining({ actor: long, runs: 1 }))
			expect(yield* heard(inPrivate.session)).toContainEqual([long, "A long name"])

			const senders = { type: "listed", ids: ["UHUMAN", "UCOLLEAGUE"] }
			expect((yield* api("POST", `/v1/inbound_channels/${created.id}`, { senders })).status).toBe(
				200,
			)
			const reply = (id: string, text: string, user = "UHUMAN", thread = monday.ts) =>
				mention(id, text, { thread, user })
			expect(yield* ask(reply("1770000000.000001", "Why Monday?"))).toMatchObject({
				thread: monday.ts,
				text: "Reply to <@UBOT> Why Monday?",
			})
			yield* ask(reply("1770000000.000002", "And who?", "UCOLLEAGUE"))
			const stranger = yield* signed(reply("1770000000.000003", "Let me in", "USTRANGER"))
			expect(yield* json(stranger)).toEqual({ status: "ignored" })
			const answered = [
				[undefined, "Send Monday report"],
				["UHUMAN", "<@UBOT> Why Monday?"],
				["UCOLLEAGUE", "<@UBOT> And who?"],
			]
			expect(yield* heard(monday.session)).toEqual(answered)
			expect(yield* heard(tuesday.session)).toHaveLength(1)

			const fork = yield* json<{ id: string }>(
				yield* api("POST", `/v1/sessions/${monday.session}/fork`, {}),
			)
			expect(yield* take(fork.id, "From a fork")).toMatchObject(personal)
			expect(posts.map(({ text }) => text)).not.toContain("From a fork")

			// A reply joins a running turn only when that turn is its writer's; another person's waits.
			yield* advance(60_001)
			const wednesday = yield* report("Wednesday")
			const settle = (done: Effect.Effect<boolean>) =>
				Effect.gen(function* () {
					const settled = yield* advance(3001).pipe(
						Effect.andThen(done),
						Effect.repeat({
							times: 40,
							schedule: Schedule.spaced("75 millis"),
							until: (ready) => ready,
						}),
					)
					expect(settled).toBe(true)
				})
			const question = slack.hold("<@UBOT> Long question")
			const write = (id: string, text: string, user: string) =>
				Effect.gen(function* () {
					const response = yield* signed(reply(id, text, user, wednesday.ts))
					expect(yield* json(response)).toEqual({ status: "accepted" })
				})
			yield* write("1770000000.000011", "Long question", "UHUMAN")
			yield* settle(Effect.sync(question.running))
			yield* write("1770000000.000012", "From a colleague", "UCOLLEAGUE")
			yield* settle(Effect.map(heard(wednesday.session), (messages) => messages.length === 3))
			yield* write("1770000000.000013", "One more thing", "UHUMAN")
			yield* settle(Effect.sync(() => slack.steered.length > 0))
			expect(slack.steered).toEqual(["<@UBOT> One more thing"])
			question.release()
			yield* settle(
				Effect.sync(() => posts.some(({ text }) => text === "Reply to <@UBOT> From a colleague")),
			)
			expect(yield* slack.turnActor(wednesday.session, 2)).toBe("UHUMAN")
			expect(yield* slack.turnActor(wednesday.session, 3)).toBe("UCOLLEAGUE")

			// A session that ended gives its thread back, and the next message there opens another.
			expect((yield* api("POST", `/v1/sessions/${monday.session}/archive`)).status).toBe(200)
			expect(yield* ask(reply("1770000000.000004", "Still there?"))).toMatchObject({
				thread: monday.ts,
				text: "Reply to <@UBOT> Still there?",
			})
			expect(yield* heard(monday.session)).toEqual(answered)
			expect((yield* api("DELETE", `/v1/sessions/${tuesday.session}`)).status).toBe(200)
			yield* ask(reply("1770000000.000005", "And you?", "UHUMAN", tuesday.ts))
			for (const { session, conversation_id } of [monday, tuesday]) {
				const next = yield* holderOf(conversation_id)
				expect(next).toEqual(expect.any(String))
				expect(next).not.toBe(session)
			}
		}),
	),
)
