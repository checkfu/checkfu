import * as Cloudflare from "@alchemy.run/cloudflare"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import {
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RevokeMcpEventSubscription,
} from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import type { CreateMcpEventSubscriptionBody } from "@checkfu/sdk/Api"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { mcpEventSubscribeRequest } from "@checkfu/integrations/mcp-events"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { idempotentId } from "../Http/HttpHelpers.ts"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Inbound.ts"
import { makeMcpEventCallbacks } from "./McpEventCallbacks.ts"
import { McpEventDiscovery } from "./McpEventDiscovery.ts"
import { McpEventSigning } from "./McpEventSigning.ts"
import { verifyBoundMcpEventCallback } from "./VerifyMcpEventCallback.ts"

export const McpEventManagedAddress = Context.Reference<(address: string) => boolean>(
	"@checkfu/api/Incoming/McpEventManagedAddress",
	{ defaultValue: () => () => false },
)

const makeIngress = Effect.gen(function* () {
	const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
	const subscriptions = yield* McpEventSubscription
	const automations = yield* Automation
	const deriveSecret = yield* McpEventSigning
	const discovery = yield* McpEventDiscovery
	const managed = yield* McpEventManagedAddress
	const digest = yield* Digest.Digest
	const configuredOrigin = yield* Config.option(Config.String(INBOUND_REGISTRATION_ORIGIN_ENV))
	const publicUrl = Option.flatMap(configuredOrigin, (value) =>
		Option.fromNullOr(parsePublicHttpsWebhookUrl(value)),
	)
	const origin = Option.flatMap(publicUrl, (value) => {
		const url = new URL(value)
		return url.pathname === "/" && url.search === "" ? Option.some(url.origin) : Option.none()
	})
	const callbacks = yield* makeMcpEventCallbacks({
		secrets: (id) => Effect.map(deriveSecret(id), (secret) => [secret]),
		authorization: (vault, credential) => host.toolAuthorization(vault, credential),
		verify: verifyBoundMcpEventCallback,
	})
	const retrieve = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
		const state = yield* subscriptions.get(id)
		const { configuration } = state
		if (configuration === null || configuration.workspace_id !== workspace) {
			return null
		}
		return {
			id,
			automation_id: configuration.automation_id,
			path: new URL(configuration.callback_url).pathname,
			event: configuration.event,
			status: state.status,
			cleanup: state.cleanup,
		}
	})
	const known = Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		id: string,
		payload: CreateMcpEventSubscriptionBody,
	) {
		const { configuration } = yield* subscriptions.get(id)
		if (configuration === null) {
			return null
		}
		if (
			configuration.workspace_id !== workspace ||
			configuration.automation_id !== payload.automation_id ||
			configuration.address !== payload.mcp_server_url ||
			configuration.credential_id !== payload.credential.credential_id ||
			configuration.vault_id !== payload.credential.vault_id ||
			configuration.event !== payload.event ||
			configuration.arguments_json !== canonicalJson(payload.arguments ?? {})
		) {
			return "conflict" as const
		}
		return yield* retrieve(workspace, id)
	})

	const create = Effect.fnUntraced(function* (
		workspace: WorkspaceId,
		randomId: string,
		payload: CreateMcpEventSubscriptionBody,
		key?: string,
	) {
		const id =
			key === undefined
				? randomId
				: (yield* idempotentId(digest, "inb", ["mcp-event-subscription", workspace, key])).slice(
						0,
						28,
					)
		const existing = yield* known(workspace, id, payload)
		if (existing !== null) {
			return existing
		}
		if (Option.isNone(origin) || discovery === null) {
			return "unavailable" as const
		}
		if (!managed(payload.mcp_server_url)) {
			return "unsupported" as const
		}
		const workflow = yield* automations.get(payload.automation_id)
		if (
			workflow.workspace_id !== workspace ||
			workflow.status === "" ||
			workflow.status === "archived" ||
			workflow.awaiting_session_receipt === true
		) {
			return "missing" as const
		}
		const listed = yield* discovery(workspace, payload.credential, payload.mcp_server_url, id)
		if (listed.status !== "listed" || !listed.events.includes(payload.event)) {
			return "unsupported" as const
		}
		const { vault_id, credential_id } = payload.credential
		const credential_revision = yield* host.toolAuthorization(vault_id, credential_id)
		if (credential_revision === null) {
			return "unsupported" as const
		}
		const args = payload.arguments ?? {}
		const callbackUrl = origin.value + `/v1/incoming/${id}`
		const secret = yield* deriveSecret(id)
		const valid = yield* Effect.option(
			Effect.try({
				try: () =>
					mcpEventSubscribeRequest(id, {
						name: payload.event,
						args,
						callbackUrl,
						secret: Redacted.value(secret),
					}),
				catch: () => "unsupported" as const,
			}),
		)
		if (Option.isNone(valid)) {
			return "unsupported" as const
		}
		yield* subscriptions.send(
			new ConfigureMcpEventSubscription({
				subscription_id: id,
				configuration: {
					workspace_id: workspace,
					automation_id: payload.automation_id,
					vault_id,
					credential_id,
					credential_revision,
					address: payload.mcp_server_url,
					callback_url: callbackUrl,
					event: payload.event,
					arguments_json: canonicalJson(args),
					reconcile_by_subscribe: true,
				},
			}),
		)
		return yield* known(workspace, id, payload)
	})
	const revoke = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
		if ((yield* retrieve(workspace, id)) === null) {
			return null
		}
		yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id: id }))
		return yield* retrieve(workspace, id)
	})
	const receive = Effect.fnUntraced(function* (id: string, headers: Headers, bytes: Uint8Array) {
		const { configuration } = yield* subscriptions.get(id)
		return configuration === null ? null : yield* callbacks(id, headers, bytes)
	})
	return { create, retrieve, revoke, receive }
})

export const McpEventIngress = Context.Reference<Effect.Success<typeof makeIngress> | null>(
	"@checkfu/api/Incoming/McpEventIngress",
	{ defaultValue: () => null },
)
export const McpEventIngressLive = Layer.effect(McpEventIngress, makeIngress)
