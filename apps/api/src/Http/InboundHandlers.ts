import { channelAppManifest, interactionVerificationHeaders } from "@checkfu/integrations/channels"
import { manualWebhookSetup } from "@checkfu/integrations/webhook-setup"
import { allWebhookHeaders, setupSteps, webhookPollEvent } from "@checkfu/integrations/webhooks"
import { inboundWebhookEvents } from "@checkfu/sdk/InboundEventChoices"
import { isEndpointWebhookSource } from "@checkfu/sdk/InboundSources"
import { InboundChannelId } from "@checkfu/sdk/Api"
import type { CreateInboundChannel, InboundChannel } from "@checkfu/sdk/Api"
import { submittedSessionEventId } from "@checkfu/domain/Session"
import { SessionId } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { LIST_PAGE_MAX } from "@checkfu/domain/Listing"
import * as ByteSize from "effect/ByteSize"
import * as Cache from "effect/Cache"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { AuditActor, appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { channelCreation, channelRegistration, tokenChannel } from "../Incoming/CatalogChannels.ts"
import { catalogWebhookSetupOptions } from "../Incoming/CatalogWebhookPolicy.ts"
import { readCustomWebhook } from "../Incoming/CustomWebhook.ts"
import { Inbound, MAX_INBOUND_BYTES } from "../Incoming/Inbound.ts"
import type { InboundBindingRecord } from "../Incoming/Inbound.ts"
import { makeWithFileLinks } from "../Incoming/ChatFiles.ts"
import { conversationChannel, InboundChannels } from "../Incoming/InboundChannels.ts"
import type {
	ChannelCreateRefusal,
	ChannelIdentity,
	ChannelRecord,
	ChannelReply,
} from "../Incoming/InboundChannels.ts"
import { McpEventIngress } from "../Incoming/McpEventIngress.ts"
import { McpEventDiscovery } from "../Incoming/McpEventDiscovery.ts"
import { McpEventProfiles } from "../Incoming/McpEventProfile.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { SessionEventBus } from "../Session/SessionEventBus.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { CheckfuApi } from "./Api.ts"
import { requireBranchNames } from "./AutomationSessionInputs.ts"
import { publicOrigin } from "./PublicOrigin.ts"
import { runSessionPrompt } from "./SessionsHandlers.ts"
import {
	RetryHint,
	randomId,
	rateLimited,
	reject,
	retryAfterSeconds,
	rejectWorkspaceErasing,
	reusedKey,
	sha256Json,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { tooMuchMetadata } from "./ResourceMetadata.ts"
import { newWebhookSecretSalt } from "../Webhooks/WebhookSigning.ts"
import { CurrentWorkspace, keepOnlyInWorkspace, requireWorkspace } from "./WorkspaceContext.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { TenantClient, keepUsableFile } from "../Tenant/TenantClient.ts"

const service = Effect.gen(function* () {
	const inbound = yield* Inbound
	return inbound === null ? yield* reject(503, "Inbound integrations are unavailable.") : inbound
})

const mcpSubscriptions = Effect.gen(function* () {
	const ingress = yield* McpEventIngress
	return ingress === null ? yield* reject(503, "MCP event management is unavailable.") : ingress
})

const resource = <A extends InboundBindingRecord>(record: A) => ({
	...record,
	created_at: record.created_at === null ? null : DateTime.makeUnsafe(record.created_at),
	updated_at: record.updated_at === null ? null : DateTime.makeUnsafe(record.updated_at),
})

const found = <A extends InboundBindingRecord>(record: A | null) =>
	record === null ? reject(404, "Incoming endpoint not found.") : Effect.succeed(resource(record))

export const InboundBindingsLive = HttpApiBuilder.group(
	CheckfuApi,
	"inbound_bindings",
	(handlers) =>
		Effect.gen(function* () {
			const random = yield* SecureRandom.SecureRandom
			const automations = yield* AutomationClient
			const { directory } = yield* TenantClient
			const targetStatus = (workspaceId: WorkspaceId, id: string) =>
				Effect.map(automations.forAutomation(id).getConfig(), (config) =>
					config?.tenantId === workspaceId ? config.status : undefined,
				)
			return handlers
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const page = yield* inbound.list(query.page, workspaceId)
						const ids = new Set(page.data.map((binding) => binding.automation_id))
						const statuses = new Map(
							yield* Effect.forEach(
								ids,
								(id) =>
									Effect.map(targetStatus(workspaceId, id), (status) => [id, status] as const),
								{ concurrency: 4 },
							),
						)
						return {
							data: page.data.map((binding) => {
								const status = statuses.get(binding.automation_id)
								return {
									...resource(binding),
									...(status === undefined ? {} : { automation_status: status }),
								}
							}),
							next_page: page.next_page,
						}
					}),
				)
				.handle("get", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const binding = yield* found(yield* inbound.get(params.binding_id, workspaceId))
						const status = yield* targetStatus(workspaceId, binding.automation_id)
						return status === undefined ? binding : { ...binding, automation_status: status }
					}),
				)
				.handle("update", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const updated = yield* inbound.update(params.binding_id, payload.metadata, workspaceId)
						if (updated === "invalid") {
							return yield* tooMuchMetadata
						}
						return yield* found(updated)
					}),
				)
				.handle("create", ({ payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						if (payload.type === "webhook") {
							if (payload.verification !== undefined) {
								if (payload.catalog_source !== undefined || payload.source_account !== undefined) {
									return yield* reject(
										400,
										"verification is for a private webhook: leave out catalog_source and source_account.",
									)
								}
								const { kind, options } = payload.verification
								const read = readCustomWebhook(kind, options, payload.event)
								if (typeof read === "string") {
									return yield* reject(400, `verification.options: ${read}`)
								}
							} else if (payload.catalog_source === undefined) {
								if (payload.event !== undefined || payload.source_account !== undefined) {
									return yield* reject(400, "Choose a catalog source to pin an event or account.")
								}
							} else {
								const setup = manualWebhookSetup(payload.catalog_source, catalogWebhookSetupOptions)
								const pollEvent = webhookPollEvent(payload.catalog_source)
								if (
									payload.event === undefined ||
									(payload.event !== pollEvent && setup?.events.includes(payload.event) !== true)
								) {
									return yield* reject(400, "Choose a supported catalog source and an event.")
								}
								if ((setup?.requiresAccount === true) !== (payload.source_account !== undefined)) {
									return yield* reject(
										400,
										"Check the account field for the selected webhook source.",
									)
								}
							}
						}
						if ("event" in payload && isEndpointWebhookSource(payload.type)) {
							const events: ReadonlyArray<string> = inboundWebhookEvents[payload.type]
							if (!events.includes(payload.event)) {
								return yield* reject(
									400,
									"Choose an event supported by the selected webhook source.",
								)
							}
						}
						const binding = yield* inbound.create(
							yield* randomId(random, "inb"),
							payload,
							workspaceId,
						)
						if (binding === null) {
							return yield* reject(404, "Active deployment not found.")
						}
						yield* keepOnlyInWorkspace(directory, workspaceId, () =>
							inbound.revoke(binding.id, workspaceId),
						)
						yield* appendWorkspaceAudit({
							workspace_id: workspaceId,
							action: "inbound_binding.created",
							resource_id: binding.id,
							detail: { type: payload.type, automation_id: payload.automation_id },
						})
						return resource(binding)
					}),
				)
				.handle("setup", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const setup = yield* inbound.setup(params.binding_id, workspaceId)
						return setup === null ? yield* reject(404, "Setup not found.") : setup
					}),
				)
				.handle("confirm", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const confirmed = yield* inbound.confirm(
							params.binding_id,
							Redacted.value(payload.verification_token),
							workspaceId,
						)
						if (confirmed === null) {
							return yield* reject(409, "The verification token is unavailable or does not match.")
						}
						return resource(confirmed)
					}),
				)
				.handle("set_signing_secret", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const saved = yield* inbound.setSigningSecret(
							params.binding_id,
							Redacted.value(payload.signing_secret),
							workspaceId,
						)
						if (saved === "managed") {
							return yield* reject(409, "This endpoint uses a Vault-managed subscription.")
						}
						if (saved === "invalid") {
							return yield* reject(
								400,
								"Use the signing secret from the settings of the selected webhook endpoint.",
							)
						}
						if (saved !== null) {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "inbound_binding.signing_secret_set",
								resource_id: params.binding_id,
							})
						}
						return yield* found(saved)
					}),
				)
				.handle("list_mcp_event_profiles", () =>
					Effect.gen(function* () {
						const profiles = yield* McpEventProfiles
						return {
							profiles: profiles.list().map((entry) => ({
								id: entry.id,
								name: entry.name,
								mcp_server_url: entry.address,
								reconcile_by_subscribe: entry.reconcileBySubscribe,
								editor_hints: entry.profile.arguments.editorHints,
							})),
						}
					}),
				)
				.handle("discover_mcp_events", ({ payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const discover = yield* McpEventDiscovery
						if (discover === null) {
							return yield* reject(503, "MCP event discovery is unavailable.")
						}
						const result = yield* discover(
							workspace,
							payload.credential,
							payload.mcp_server_url,
							yield* randomId(random, "mcp_events"),
						)
						switch (result.status) {
							case "listed":
								return { events: result.events }
							case "uncertain":
								return yield* reject(503, "The MCP server could not list webhook events.")
							case "refused":
								return yield* reject(
									400,
									"Choose a webhook-capable MCP server and a workspace Vault credential scoped to it.",
								)
						}
					}),
				)
				.handle("list_mcp_event_subscriptions", ({ query }) =>
					Effect.gen(function* () {
						const ingress = yield* McpEventIngress
						if (ingress === null) {
							return { data: [] }
						}
						return {
							data: yield* ingress.list(yield* CurrentWorkspace, query.automation_id),
						}
					}),
				)
				.handle("create_mcp_event_subscription", ({ payload, headers }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const ingress = yield* mcpSubscriptions
						const result = yield* ingress.create(
							workspace,
							yield* randomId(random, "inb"),
							payload,
							headers["idempotency-key"],
						)
						if (result === null || result === "missing") {
							return yield* reject(404, "Automation not found.")
						}
						if (result === "erasing") {
							yield* requireWorkspace(directory, workspace)
							return yield* rejectWorkspaceErasing(workspace)
						}
						if (result === "conflict") {
							return yield* reusedKey
						}
						if (result === "unavailable") {
							return yield* reject(503, "MCP event management is unavailable.")
						}
						if (result === "unsupported") {
							return yield* reject(
								400,
								"Choose a supported MCP event and a scoped workspace credential.",
							)
						}
						return result
					}),
				)
				.handle("get_mcp_event_subscription", ({ params }) =>
					Effect.gen(function* () {
						const ingress = yield* mcpSubscriptions
						const resource = yield* ingress.retrieve(yield* CurrentWorkspace, params.binding_id)
						return resource ?? (yield* reject(404, "MCP event subscription not found."))
					}),
				)
				.handle("revoke_mcp_event_subscription", ({ params }) =>
					Effect.gen(function* () {
						const ingress = yield* mcpSubscriptions
						const resource = yield* ingress.revoke(yield* CurrentWorkspace, params.binding_id)
						return resource ?? (yield* reject(404, "MCP event subscription not found."))
					}),
				)
				.handle("register_subscription", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const result = yield* inbound.registerSubscription(
							params.binding_id,
							payload,
							workspaceId,
						)
						if (result === "unavailable") {
							return yield* reject(
								503,
								"Automatic webhook setup requires the deployment's public API origin.",
							)
						}
						if (result === "refused") {
							return yield* reject(
								400,
								"Choose a supported subscription and an available workspace Vault credential.",
							)
						}
						if (result === "uncertain") {
							return yield* reject(409, "Check the vendor's subscription before trying again.")
						}
						return yield* found(result)
					}),
				)
				.handle("revoke", ({ params }) =>
					Effect.gen(function* () {
						const workspaceId = yield* CurrentWorkspace
						const inbound = yield* service
						const revocation = yield* inbound.revoke(params.binding_id, workspaceId)
						if (revocation === null) {
							return yield* reject(404, "Incoming endpoint not found.")
						}
						const { revoked, ...cleanup } = revocation
						if (revoked !== "before") {
							yield* appendWorkspaceAudit({
								workspace_id: workspaceId,
								action: "inbound_binding.revoked",
								resource_id: params.binding_id,
							})
						}
						return { id: params.binding_id, type: "inbound_binding_deleted" as const, ...cleanup }
					}),
				)
		}),
)

const deliveryHeaders = [
	...allWebhookHeaders.filter((name) => name !== "authorization"),
	...interactionVerificationHeaders,
]

const channelService = Effect.gen(function* () {
	const channels = yield* InboundChannels
	return channels === null ? yield* reject(503, "Incoming channels are unavailable.") : channels
})

const channelNotFound = (id: typeof InboundChannelId.Type) =>
	reject(404, `Incoming channel ${id} not found.`, { resource_id: id })

const rejectPending = (action: string) =>
	reject(
		409,
		`The channel is pending. Finish it with its credential and signing secret before ${action}.`,
	)

// A keyed create can replay through a read. Keep read-only metadata out of every write receipt.
const writeReceipt = ({ has_session_inputs: _, ...channel }: ChannelRecord) => channel

const presentChannel = (channel: ChannelRecord, origin: string | undefined): InboundChannel => {
	const { refused_agent_update: refused, agent_updates = "keep", ...stored } = channel
	const receiverUrl =
		channel.receiver_url ?? (origin === undefined ? undefined : new URL(channel.path, origin).href)
	// A channel whose subscription the server keeps reports it in resource_state instead.
	const registration =
		channel.registration ??
		(channel.resource_state === undefined ? { status: "manual" as const } : undefined)
	// What is left at the vendor, and whether the receiver URL is among the values to paste.
	const steps = (status: NonNullable<InboundChannel["registration"]>["status"], url: string) => {
		switch (status) {
			case "manual":
				return { steps: setupSteps(channel.type, { url }), paste: true }
			case "pending":
				return { steps: pendingSteps(channel, url), paste: true }
			case "registered":
				return { steps: setupSteps(channel.type, { url, registered: true }), paste: false }
			case "failed":
				return null
		}
	}
	const remaining =
		registration === undefined || receiverUrl === undefined
			? null
			: steps(registration.status, receiverUrl)
	return {
		...stored,
		agent_updates,
		...(refused === undefined
			? {}
			: {
					refused_agent_update: {
						...refused,
						refused_at: DateTime.makeUnsafe(refused.refused_at),
					},
				}),
		...(receiverUrl === undefined ? {} : { receiver_url: receiverUrl }),
		...(registration === undefined ? {} : { registration }),
		setup:
			remaining === null || receiverUrl === undefined
				? { steps: [], values: {} }
				: {
						steps: remaining.steps,
						values: remaining.paste ? { receiver_url: receiverUrl } : {},
					},
	}
}

/** The longest app name a vendor manifest takes, in code points. */
const MAX_APP_NAME = 35

/** An app manifest pointing at the channel's receiver URL, named for its agent. */
const appManifest = (type: string, receiverUrl: string, agentName: string) => {
	const name = Array.from(agentName.trim()).slice(0, MAX_APP_NAME).join("").trim()
	if (name === "") {
		return null
	}
	try {
		return channelAppManifest(type, { name, eventsUrl: receiverUrl })
	} catch {
		return null
	}
}

/** Why a channel could not be created or finished, as the caller is told. */
const createRefusal = (
	refusal: ChannelCreateRefusal,
	input: Pick<CreateInboundChannel, "type" | "identity_id" | "resource_subscription">,
): string => {
	const resource = input.resource_subscription !== undefined
	const token = !resource && tokenChannel(input.type) !== undefined
	switch (refusal) {
		case "invalid_credential":
			return resource
				? "Choose a Vault credential authorized for the resource subscription."
				: token
					? "Choose a Vault credential scoped to the channel's token address that the address accepts: the bot's app ID and password as Basic auth, or a jwt_bearer service account key."
					: input.type === "discord"
						? "Choose the Discord application's bot token, scoped to https://discord.com/api/ and sent as Bot {token}. When given, space must be its application ID and signing_secret its public key."
						: input.type === "custom"
							? "Choose a Vault credential scoped to the custom reply URL."
							: input.identity_id === undefined
								? "Choose a bot credential in this workspace that answers for the installation, and for team_id when it is given."
								: "Choose a credential in this workspace that answers for the installation in identity_id."
		case "registration_unavailable":
			return "Automatic webhook setup requires the deployment's public API origin. Provide signing_secret and register the webhook yourself."
		case "unsupported_channel":
			return "This catalog channel does not support direct-message binding."
		case "invalid_resource_coordinates":
			return "Choose a catalog resource subscription and its exact coordinates. The server needs a public callback origin."
		case "invalid_form_coordinates":
			return "Choose a catalog channel with a message lookup, an account and a receiving number. The server also needs a public callback origin."
		case "invalid_coordinates":
			return input.type === "discord"
				? "A Discord channel takes only its application ID as space, and reads it from the bot token when space is omitted."
				: "Name the installation with an application, whose team the credential check reads when team_id is omitted, or with an identity, which a private conversation channel's bot check reads when it is omitted. Give space only for a channel proven by the vendor's signed token or one that follows a shared thread."
		case "invalid_public_key":
			return "Provide the Discord application's public key, 64 hex characters, as signing_secret."
		case "invalid_custom_options":
			return "Provide a signed direct-message definition for a custom channel."
		case "invalid_reply_signing_secret":
			return "Provide two distinct Standard Webhooks keys for a signed custom channel."
		case "invalid_settings":
			return "Settings apply only to a channel proven by the vendor's signed token. Provide each setting its sign-in address names, such as the tenant, and the ID its tokens are addressed to when the credential does not name it, such as project_number, which space must then repeat."
		case "invalid_verification_token":
			return "Provide a separate verification token for a channel that uses query verification."
	}
}

/** The steps left for a pending channel, whose app is made from its manifest. */
const pendingSteps = (channel: ChannelRecord, receiverUrl: string) => [
	receiverUrl.startsWith("https:")
		? `Create the app from setup.manifest: open create_url, or paste body into a new app's manifest. Its request URLs are already ${receiverUrl}.`
		: `The app needs a public HTTPS receiver URL, and ${receiverUrl} is not one. Read this channel through the deployment's public HTTPS address to get its app manifest.`,
	"Install the app to your workspace. Save its bot token as a Vault credential and copy its signing secret.",
	`Finish the channel: POST /v1/inbound_channels/${channel.id} with credential and signing_secret.${channel.registration?.detail === undefined ? "" : ` ${channel.registration.detail}`}`,
]

const identityResource = (channelId: string, identity: ChannelIdentity) => ({
	type: "channel_identity" as const,
	id: identity.id,
	channel_id: channelId,
	sender: identity.sender,
	vault_ids: identity.vaultIds,
	created_at: DateTime.makeUnsafe(identity.createdAt),
})

export const InboundChannelsHandlersLive = HttpApiBuilder.group(
	CheckfuApi,
	"inbound_channels",
	(handlers) =>
		Effect.gen(function* () {
			const digest = yield* Digest.Digest
			const random = yield* SecureRandom.SecureRandom
			const sessions = yield* SessionClient
			const runner = yield* SessionRunner
			const eventBus = yield* SessionEventBus
			const tenants = yield* TenantClient
			const withFileLinks = yield* makeWithFileLinks
			/** The names of a workspace's agents, each read once by the request that asks. */
			const agentNames = (workspace: WorkspaceId) =>
				Cache.make({
					capacity: LIST_PAGE_MAX,
					lookup: (agentId: InboundChannel["agent_id"]) =>
						Effect.map(tenants.forTenant(workspace).getAgentV2(agentId), (agent) =>
							agent === null || agent.workspace_id !== workspace ? null : agent.name,
						),
				})
			/** The channel as answered, with an app manifest in its setup when its vendor takes one. */
			const present = Effect.fnUntraced(function* (
				channel: ChannelRecord,
				origin: string | undefined,
				workspace: WorkspaceId,
				names?: Effect.Success<ReturnType<typeof agentNames>>,
			) {
				const presented = presentChannel(channel, origin)
				const receiverUrl = presented.receiver_url
				if (
					presented.setup === undefined ||
					presented.setup.steps.length === 0 ||
					receiverUrl === undefined ||
					channelCreation(channel.type)?.manifest !== true
				) {
					return presented
				}
				const name = yield* Cache.get(names ?? (yield* agentNames(workspace)), channel.agent_id)
				const manifest = name === null ? null : appManifest(channel.type, receiverUrl, name)
				return manifest === null
					? presented
					: {
							...presented,
							setup: {
								...presented.setup,
								manifest: {
									format: manifest.format,
									body: manifest.body,
									...(manifest.createUrl === undefined ? {} : { create_url: manifest.createUrl }),
								},
							},
						}
			})
			return handlers
				.handle("create", ({ payload, headers }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const {
							signing_secret,
							reply_signing_secret,
							verification_token,
							credential,
							...given
						} = payload
						const rest = { ...given, agent_updates: given.agent_updates ?? ("follow" as const) }
						if (rest.sender_vaults !== undefined && rest.senders?.type === "linked") {
							return yield* reject(
								400,
								"sender_vaults gives every new sender an identity, so senders.linked would admit everyone. Choose one of them.",
							)
						}
						if (
							rest.resources?.some(
								(resource) => resource.type === "artifact" && resource.access === "read_write",
							)
						) {
							return yield* reject(
								400,
								"A channel's sessions answer people who cannot save artifacts, so mount the artifact read_only.",
							)
						}
						yield* requireBranchNames(rest.resources ?? [])
						for (const resource of rest.resources ?? []) {
							if (
								resource.type === "file" &&
								(yield* keepUsableFile(
									tenants.forTenant(workspace),
									workspace,
									resource.file_id,
								)) === null
							) {
								return yield* reject(404, `File ${resource.file_id} not found.`, {
									resource_id: resource.file_id,
								})
							}
						}
						const origin = yield* publicOrigin
						const { id, options } = yield* createIdentity(digest, random, {
							resource: "inbound_channel",
							key: headers["idempotency-key"],
							scope: workspaceCreationScope(workspace),
							body: {
								...given,
								...(credential === undefined ? {} : { credential }),
								secrets: yield* sha256Json(digest, [
									"inbound_channel.secrets",
									...[signing_secret, reply_signing_secret, verification_token].map((secret) =>
										secret === undefined ? null : Redacted.value(secret),
									),
								]),
							},
						})
						if (credential === undefined) {
							if (channelCreation(rest.type)?.create_without_credential !== true) {
								return yield* reject(
									400,
									"Provide credential for this channel. Only a channel whose catalog entry offers channel.create_without_credential is created without it.",
								)
							}
							if (
								signing_secret !== undefined ||
								reply_signing_secret !== undefined ||
								verification_token !== undefined ||
								rest.application_id !== undefined ||
								rest.team_id !== undefined ||
								rest.identity_id !== undefined ||
								rest.space !== undefined ||
								rest.recipient !== undefined ||
								rest.settings !== undefined ||
								rest.options !== undefined ||
								rest.resource_subscription !== undefined
							) {
								return yield* reject(
									400,
									"A channel created without its credential takes only its type, agent, environment, senders and session inputs. Give credential, signing_secret and any installation IDs to update when you finish it.",
								)
							}
							const pending = yield* channels.createPending(
								id,
								rest,
								workspace,
								origin,
								options?.commandId,
							)
							if (pending === "reused_key") {
								return yield* reusedKey
							}
							if (pending === "deleted") {
								return yield* channelNotFound(InboundChannelId.make(id))
							}
							return pending === null
								? yield* reject(404, "Active agent or environment not found.")
								: yield* present(writeReceipt(pending), yield* publicOrigin, workspace)
						}
						const input = { ...rest, credential }
						const resource = input.resource_subscription !== undefined
						const token = !resource && tokenChannel(input.type) !== undefined
						// A Discord channel reads its public key from the application its bot token belongs to,
						// and a channel whose webhook the server registers with a secret it makes gets one.
						const readsSecret =
							!resource &&
							!token &&
							(input.type === "discord" || channelRegistration(input.type)?.secret === "generated")
						if (
							signing_secret === undefined ? !(resource || token || readsSecret) : resource || token
						) {
							return yield* reject(
								400,
								resource
									? "Managed resource registration generates its signing proof."
									: token
										? "This channel is proven by the vendor's signed token and takes no signing secret."
										: "Provide a signing secret for this channel.",
							)
						}
						const created = yield* channels.create(
							id,
							signing_secret === undefined && readsSecret
								? { ...input, generated_secret: true }
								: input,
							signing_secret === undefined
								? yield* newWebhookSecretSalt(random)
								: Redacted.value(signing_secret),
							workspace,
							verification_token === undefined ? undefined : Redacted.value(verification_token),
							resource ? yield* newWebhookSecretSalt(random) : undefined,
							reply_signing_secret === undefined ? undefined : Redacted.value(reply_signing_secret),
							origin,
							options?.commandId,
						)
						if (created === "reused_key") {
							return yield* reusedKey
						}
						if (created === "deleted") {
							return yield* channelNotFound(InboundChannelId.make(id))
						}
						if (typeof created === "string") {
							return yield* reject(400, createRefusal(created, input))
						}
						return created === null
							? yield* reject(404, "Active agent or environment not found.")
							: yield* present(writeReceipt(created), yield* publicOrigin, workspace)
					}),
				)
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const page = yield* channels.list(workspace, query.page, query.limit ?? 50)
						const origin = yield* publicOrigin
						const names = yield* agentNames(workspace)
						return {
							data: yield* Effect.forEach(
								page.data,
								(channel) => present(channel, origin, workspace, names),
								{ concurrency: 10 },
							),
							next_page: page.next,
						}
					}),
				)
				.handle("get", ({ params }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const channel = yield* channels.get(params.channel_id, workspace)
						return channel === null
							? yield* channelNotFound(params.channel_id)
							: yield* present(channel, yield* publicOrigin, workspace)
					}),
				)
				.handle("update", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const { signing_secret, ...changes } = payload
						const origin = yield* publicOrigin
						const patch = {
							...changes,
							...(origin === undefined ? {} : { api_origin: origin }),
						}
						if (
							[changes.agent_updates, changes.sender_vaults, changes.connection_requests].some(
								(setting) => setting !== undefined,
							)
						) {
							// A channel object of v0.0.9 would drop these and answer that it saved. It lacks this
							// method, so reading it first ends the request with a retry before anything is stored.
							yield* channels.apiOrigin(params.channel_id, workspace)
						}
						const updated = yield* channels.update(
							params.channel_id,
							workspace,
							signing_secret === undefined
								? patch
								: { ...patch, signing_secret: Redacted.value(signing_secret) },
						)
						if (updated === "invalid_finish") {
							return yield* reject(
								400,
								"Give credential and signing_secret together to finish a pending channel.",
							)
						}
						if (updated === "not_pending") {
							return yield* reject(
								409,
								"Only a pending channel takes credential, signing_secret, application_id or team_id. Delete the channel and create it again to change them.",
							)
						}
						if (updated !== null && typeof updated === "object" && "refused" in updated) {
							return yield* reject(400, createRefusal(updated.refused, updated))
						}
						if (updated === "invalid_senders") {
							return yield* reject(
								400,
								"sender_vaults gives every new sender an identity, so senders.linked would admit everyone.",
							)
						}
						if (updated === "invalid_target") {
							return yield* reject(404, "Active agent or environment not found.")
						}
						return updated === null
							? yield* channelNotFound(params.channel_id)
							: yield* present(writeReceipt(updated), yield* publicOrigin, workspace)
					}),
				)
				.handle("revoke", ({ params }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						return (yield* channels.revoke(params.channel_id, workspace))
							? { id: params.channel_id, type: "inbound_channel_deleted" as const }
							: yield* channelNotFound(params.channel_id)
					}),
				)
				.handle("list_conversations", ({ params, query }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const page = yield* channels.conversations(
							params.channel_id,
							workspace,
							query.page,
							query.limit ?? 50,
							query.sender,
						)
						if (page === null) {
							return yield* channelNotFound(params.channel_id)
						}
						return {
							data: page.data.map(({ session_id, last_activity_at, ...conversation }) => ({
								type: "channel_conversation" as const,
								...conversation,
								channel_id: params.channel_id,
								session_id: SessionId.make(session_id),
								last_activity_at: DateTime.makeUnsafe(last_activity_at),
							})),
							next_page: page.next,
						}
					}),
				)
				.handle("list_events", ({ params, query }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const page = yield* channels.events(
							params.channel_id,
							workspace,
							query.page,
							query.limit ?? 50,
						)
						if (page === null) {
							return yield* channelNotFound(params.channel_id)
						}
						return {
							data: page.data.map(({ at, session_id, ...event }) => ({
								type: "channel_event" as const,
								...event,
								channel_id: params.channel_id,
								...(session_id === undefined ? {} : { session_id: SessionId.make(session_id) }),
								created_at: DateTime.makeUnsafe(at),
							})),
							next_page: page.next,
						}
					}),
				)
				.handle("test", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const session = yield* channels.openTest(params.channel_id, workspace)
						if (session === null) {
							return yield* channelNotFound(params.channel_id)
						}
						if (session === "pending") {
							return yield* rejectPending("testing it")
						}
						if (session === "unavailable") {
							return yield* reject(
								409,
								"The channel's agent, environment or session inputs are not available.",
							)
						}
						// Each request opens a session of its own.
						;(yield* RetryHint).retry = false
						return yield* runSessionPrompt(runner, eventBus, sessions, tenants, {
							sessionId: session,
							workspaceId: workspace,
							prompt: payload.text,
							eventId: submittedSessionEventId(session, yield* randomId(random, "run")),
							admission: "reject",
							waitMs: payload.timeout_ms ?? 30_000,
						})
					}),
				)
				.handle("create_identity", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const created = yield* channels.createIdentity(
							params.channel_id,
							workspace,
							payload.sender,
							payload.vault_ids,
						)
						if (created === null) {
							return yield* channelNotFound(params.channel_id)
						}
						if (created === "pending") {
							return yield* rejectPending("linking a sender")
						}
						if (created === "conflict") {
							return yield* reject(
								409,
								"This sender already has an identity on the channel. Delete it before linking the sender again.",
							)
						}
						if ("inactive_vault" in created) {
							return yield* reject(400, `Vault ${created.inactive_vault} is not an active vault.`)
						}
						yield* appendWorkspaceAudit({
							workspace_id: workspace,
							action: "channel_identity.created",
							resource_id: created.id,
							detail: {
								channel_id: params.channel_id,
								sender: created.sender,
								vault_ids: created.vaultIds,
							},
						})
						return identityResource(params.channel_id, created)
					}),
				)
				.handle("create_pairing_code", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const created = yield* channels.createPairingCode(
							params.channel_id,
							workspace,
							payload.vault_ids,
							yield* AuditActor,
							payload.expires_in_seconds,
						)
						if (created === null) {
							return yield* channelNotFound(params.channel_id)
						}
						if (created === "pending") {
							return yield* rejectPending("creating a pairing code")
						}
						if (created === "unvouched") {
							return yield* reject(
								409,
								"This channel's platform does not prove who wrote a direct message, so it takes no pairing codes. Link the sender with POST /v1/inbound_channels/{channel_id}/identities.",
							)
						}
						if (created === "sender_vaults") {
							return yield* reject(
								409,
								"This channel gives each sender a vault of their own, so there is nothing to link with a pairing code.",
							)
						}
						if (created === "too_many") {
							return yield* reject(
								409,
								"The channel already has 100 pairing codes nobody has used. Wait for one to expire.",
							)
						}
						if ("inactive_vault" in created) {
							return yield* reject(400, `Vault ${created.inactive_vault} is not an active vault.`)
						}
						const expiresAt = DateTime.makeUnsafe(created.expiresAt)
						yield* appendWorkspaceAudit({
							workspace_id: workspace,
							action: "channel_pairing_code.created",
							resource_id: params.channel_id,
							detail: {
								vault_ids: payload.vault_ids,
								expires_at: DateTime.formatIso(expiresAt),
							},
						})
						return {
							type: "channel_pairing_code" as const,
							channel_id: params.channel_id,
							code: created.code,
							expires_at: expiresAt,
						}
					}),
				)
				.handle("list_identities", ({ params, query }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const page = yield* channels.identities(
							params.channel_id,
							workspace,
							query.page,
							query.limit ?? 50,
						)
						return page === null
							? yield* channelNotFound(params.channel_id)
							: {
									data: page.data.map((identity) => identityResource(params.channel_id, identity)),
									next_page: page.next,
								}
					}),
				)
				.handle("get_identity", ({ params }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const identity = yield* channels.identity(
							params.channel_id,
							workspace,
							params.identity_id,
						)
						return identity === null
							? yield* reject(404, `Channel identity ${params.identity_id} not found.`, {
									resource_id: params.identity_id,
								})
							: identityResource(params.channel_id, identity)
					}),
				)
				.handle("delete_identity", ({ params }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						return (yield* channels.deleteIdentity(
							params.channel_id,
							workspace,
							params.identity_id,
						))
							? { id: params.identity_id, type: "channel_identity_deleted" as const }
							: yield* reject(404, `Channel identity ${params.identity_id} not found.`, {
									resource_id: params.identity_id,
								})
					}),
				)
				.handle("send_message", ({ params, payload }) =>
					Effect.gen(function* () {
						const workspace = yield* CurrentWorkspace
						const channels = yield* channelService
						const text = yield* withFileLinks(
							workspace,
							yield* publicOrigin,
							payload.text,
							(payload.files ?? []).map(({ file_id }) => file_id),
						)
						const sent =
							conversationChannel(params.conversation_id) === params.channel_id
								? yield* channels.send(
										params.channel_id,
										workspace,
										params.conversation_id,
										text,
										null,
										null,
									)
								: ({ status: "not_found" } as const)
						switch (sent.status) {
							case "sent":
								return {
									type: "channel_message" as const,
									id: sent.id,
									conversation_id: params.conversation_id,
									created_at: DateTime.makeUnsafe(sent.createdAt),
								}
							case "too_long":
								return yield* reject(
									400,
									`The message is longer than the ${sent.limit} characters this channel accepts.`,
								)
							case "rate_limited":
								return yield* rateLimited(
									"This conversation has had too many messages in the last minute.",
									sent.retryAt,
								)
							case "unavailable":
								return yield* reject(503, "The channel's credential is unavailable.")
							case "uncertain":
								return yield* reject(
									409,
									"The channel did not answer, so the message may have been posted. Look at the conversation before sending it again.",
								)
							case "refused":
								return yield* reject(
									409,
									"The channel refused the message or could not be reached. The bot may have been removed from the conversation.",
								)
							default:
								return yield* reject(
									404,
									`Channel conversation ${params.conversation_id} not found.`,
									{ resource_id: params.conversation_id },
								)
						}
					}),
				)
		}),
)

const isChannelId = Schema.is(InboundChannelId)
const channelResponse = (reply: ChannelReply) =>
	"text" in reply
		? HttpServerResponse.text(reply.text, { status: reply.status, headers: reply.headers })
		: HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })

const selectHeaders = (
	request: HttpServerRequest.HttpServerRequest,
	names: ReadonlyArray<string>,
) =>
	Object.fromEntries(
		names.flatMap((name) => {
			const value = request.headers[name]
			return typeof value === "string" && Object.hasOwn(request.headers, name)
				? [[name, value]]
				: []
		}),
	)

export const InboundDeliveriesLive = HttpApiBuilder.group(
	CheckfuApi,
	"inbound_deliveries",
	(handlers) =>
		handlers
			.handleRaw("receiveResource", ({ params, request }) =>
				Effect.gen(function* () {
					const url =
						URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request))
					if (url === null) {
						return yield* reject(400, "Invalid resource callback URL.")
					}
					const body = yield* request.arrayBuffer.pipe(
						Effect.provideService(
							HttpIncomingMessage.MaxBodySize,
							ByteSize.bytes(MAX_INBOUND_BYTES),
						),
						Effect.option,
					)
					if (Option.isNone(body)) {
						return yield* reject(413, `Request body exceeds ${MAX_INBOUND_BYTES} bytes.`)
					}
					const channels = yield* channelService
					return channelResponse(
						yield* channels.receiveResource(
							params.binding_id,
							url.href,
							new Uint8Array(body.value),
						),
					)
				}),
			)
			.handleRaw("challenge", ({ params, request }) =>
				Effect.gen(function* () {
					if (!isChannelId(params.binding_id)) {
						const inbound = yield* service
						const names = yield* (
							inbound.customVerificationHeaders?.(params.binding_id, "GET") ?? Effect.succeed([])
						)
						if (names.length === 0 || inbound.challengeActivation === undefined) {
							return yield* reject(404, "Inbound endpoint not found.")
						}
						const body = yield* request.arrayBuffer.pipe(
							Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1)),
							Effect.option,
						)
						if (Option.isNone(body) || body.value.byteLength !== 0) {
							return yield* reject(400, "Invalid verification request.")
						}
						const reply = yield* inbound.challengeActivation(
							params.binding_id,
							selectHeaders(request, names),
						)
						return HttpServerResponse.jsonUnsafe(reply.body, {
							status: reply.status,
							headers: { "cache-control": "no-store" },
						})
					}
					const url = HttpServerRequest.toURL(request)
					if (Option.isNone(url)) {
						return yield* reject(400, "Invalid verification request.")
					}
					const channels = yield* channelService
					return channelResponse(yield* channels.challenge(params.binding_id, url.value.search))
				}),
			)
			.handleRaw("receive", ({ params, request }) =>
				Effect.gen(function* () {
					const buffer = yield* request.arrayBuffer.pipe(
						Effect.provideService(
							HttpIncomingMessage.MaxBodySize,
							ByteSize.bytes(MAX_INBOUND_BYTES),
						),
						Effect.orDie,
					)
					const bytes = new Uint8Array(buffer)
					if (isChannelId(params.binding_id)) {
						const channels = yield* channelService
						const extraHeaders = yield* channels.customVerificationHeaders(params.binding_id)
						const reply = yield* channels.receive(
							params.binding_id,
							selectHeaders(request, [...deliveryHeaders, ...extraHeaders]),
							bytes,
						)
						return channelResponse(reply)
					}
					const mcp = yield* McpEventIngress
					const receipt = yield* (
						mcp?.receive(params.binding_id, new Headers(request.headers), bytes) ??
						Effect.succeed(null)
					)
					if (receipt !== null) {
						if (receipt.retry_at !== undefined) {
							const hint = yield* RetryHint
							hint.after = retryAfterSeconds(receipt.retry_at, yield* Clock.currentTimeMillis)
						}
						return HttpServerResponse.jsonUnsafe(receipt.body, { status: receipt.status })
					}
					const inbound = yield* service
					const extraHeaders = yield* (
						inbound.customVerificationHeaders?.(params.binding_id) ?? Effect.succeed([])
					)
					const reply = yield* inbound.receive(
						params.binding_id,
						selectHeaders(request, [...deliveryHeaders, ...extraHeaders]),
						bytes,
					)
					if (reply.retry_at !== undefined) {
						const hint = yield* RetryHint
						hint.after = retryAfterSeconds(reply.retry_at, yield* Clock.currentTimeMillis)
					}
					return reply.status === 204 || reply.empty === true
						? HttpServerResponse.empty({ status: reply.status })
						: HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })
				}),
			),
)
