import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Automation,
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RevokeMcpEventSubscription,
} from "@checkfu/domain/Automation"
import { catalog } from "@checkfu/integrations/catalog"
import { connectors } from "@checkfu/integrations/connectors"
import type { ConnectorDefinition } from "@checkfu/integrations/connectors"
import {
	canReconcileMcpEventSubscribe,
	mcpEventProfile,
	mcpEventSubscribeRequest,
	validateMcpEventArguments,
} from "@checkfu/integrations/mcp-events"
import type { McpEventProfile } from "@checkfu/integrations/mcp-events"
import { validateDefinition } from "@checkfu/integrations/validate"
import type { CreateMcpEventSubscriptionBody } from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import { idempotentId } from "../Http/HttpHelpers.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Inbound.ts"
import { makeMcpEventCallbacks } from "./McpEventCallbacks.ts"
import { McpEventDiscovery } from "./McpEventDiscovery.ts"
import { McpEventSigning } from "./McpEventSigning.ts"
import { verifyBoundMcpEventCallback } from "./VerifyMcpEventCallback.ts"

const normalizeHttpsUrl = (value: string): string | null => {
	try {
		const parsed = new URL(value)
		return parsed.protocol === "https:" &&
			parsed.username === "" &&
			parsed.password === "" &&
			parsed.hash === ""
			? parsed.href
			: null
	} catch {
		return null
	}
}

const matchesUrlTemplate = (template: string, address: string): boolean => {
	const normalized = normalizeHttpsUrl(address)
	if (normalized === null) {
		return false
	}
	const pattern = template
		.split(/(\{[A-Za-z0-9_.-]+\})/u)
		.map((part) =>
			part.startsWith("{") && part.endsWith("}")
				? "[^/?#]+"
				: part.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`),
		)
		.join("")
	return new RegExp(`^${pattern}$`, "u").test(normalized)
}

const matchesMcpTarget = (
	target: { readonly url?: string; readonly urlTemplate?: string },
	address: string,
): boolean => {
	const normalized = normalizeHttpsUrl(address)
	if (normalized === null) {
		return false
	}
	if (target.url !== undefined && normalizeHttpsUrl(target.url) === normalized) {
		return true
	}
	return target.urlTemplate !== undefined && matchesUrlTemplate(target.urlTemplate, normalized)
}

const connectorRecord: Readonly<Record<string, ConnectorDefinition>> = connectors

const mcpTargetOf = (
	mcp: ConnectorDefinition["mcp"],
): {
	readonly url?: string
	readonly urlTemplate?: string
} =>
	"url_template" in mcp && typeof mcp.url_template === "string"
		? { urlTemplate: mcp.url_template }
		: "url" in mcp && typeof mcp.url === "string"
			? { url: mcp.url }
			: {}

const resolveValidatedMcpEventProfile = (
	payload: Pick<CreateMcpEventSubscriptionBody, "mcp_server_url" | "source" | "definition">,
): McpEventProfile | null => {
	if (payload.source !== undefined && payload.definition !== undefined) {
		return null
	}
	if (payload.source !== undefined) {
		const entry = Object.hasOwn(connectorRecord, payload.source)
			? connectorRecord[payload.source]
			: undefined
		if (entry === undefined) {
			return null
		}
		const profile = mcpEventProfile(payload.source)
		if (profile === null) {
			return null
		}
		return matchesMcpTarget(mcpTargetOf(entry.mcp), payload.mcp_server_url) ? profile : null
	}
	if (payload.definition !== undefined) {
		const checked = validateDefinition(payload.definition, { issues: true })
		if (!checked.ok || !("surfaces" in checked.definition.reference)) {
			return null
		}
		const mcp = checked.definition.reference.surfaces.mcp
		if (mcp === undefined) {
			return null
		}
		const profile = mcpEventProfile(checked.definition)
		if (profile === null) {
			return null
		}
		return matchesMcpTarget(mcpTargetOf(mcp), payload.mcp_server_url) ? profile : null
	}
	for (const entry of catalog) {
		const profile = mcpEventProfile(entry.id)
		if (profile === null) {
			continue
		}
		const target = Object.hasOwn(connectorRecord, entry.id) ? connectorRecord[entry.id] : undefined
		if (target === undefined) {
			continue
		}
		if (matchesMcpTarget(mcpTargetOf(target.mcp), payload.mcp_server_url)) {
			return profile
		}
	}
	return null
}

const makeIngress = Effect.gen(function* () {
	const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
	const subscriptions = yield* McpEventSubscription
	const automations = yield* Automation
	const deriveSecret = yield* McpEventSigning
	const discovery = yield* McpEventDiscovery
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
		if (state.sealed || configuration === null || configuration.workspace_id !== workspace) {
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
		const state = yield* subscriptions.get(id)
		const { configuration } = state
		if (state.sealed || configuration === null) {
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
		const profile = resolveValidatedMcpEventProfile(payload)
		if (profile === null) {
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
		const args = payload.arguments ?? {}
		const checkedArgs = yield* Effect.option(
			Effect.try({
				try: () => validateMcpEventArguments(profile, payload.event, args),
				catch: () => "unsupported" as const,
			}),
		)
		if (Option.isNone(checkedArgs)) {
			return "unsupported" as const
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
		const callbackUrl = origin.value + `/v1/incoming/${id}`
		const secret = yield* deriveSecret(id)
		const valid = yield* Effect.option(
			Effect.try({
				try: () =>
					mcpEventSubscribeRequest(id, {
						name: payload.event,
						args: checkedArgs.value,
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
					arguments_json: canonicalJson(checkedArgs.value),
					reconcile_by_subscribe: canReconcileMcpEventSubscribe(profile),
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
		const { configuration, sealed } = yield* subscriptions.get(id)
		return sealed || configuration === null ? null : yield* callbacks(id, headers, bytes)
	})
	return { create, retrieve, revoke, receive }
})

export const McpEventIngress = Context.Reference<Effect.Success<typeof makeIngress> | null>(
	"@checkfu/api/Incoming/McpEventIngress",
	{ defaultValue: () => null },
)
export const McpEventIngressLive = Layer.effect(McpEventIngress, makeIngress)
