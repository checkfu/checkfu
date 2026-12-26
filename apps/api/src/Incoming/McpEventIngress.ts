import * as Cloudflare from "@alchemy.run/cloudflare"
import { AutomationId } from "@checkfu/domain/Automation"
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
import { TenantClient } from "../Tenant/TenantClient.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Inbound.ts"
import { makeMcpEventCallbacks } from "./McpEventCallbacks.ts"
import { McpEventDiscovery } from "./McpEventDiscovery.ts"
import { McpEventProfiles, validateMcpEventSubscriptionArgs } from "./McpEventProfile.ts"
import { McpEventRunner } from "./McpEventRunner.ts"
import { McpEventSigning } from "./McpEventSigning.ts"
import { verifyBoundMcpEventCallback } from "./VerifyMcpEventCallback.ts"

interface PortableMcpEventArgumentHint {
	readonly type: "string" | "boolean" | "integer" | "number"
	readonly description?: string
	readonly required?: boolean
	readonly enum?: ReadonlyArray<string | number | boolean>
}

interface PortableMcpEventEditorHint {
	readonly name: string
	readonly summary?: string
	readonly arguments?: Readonly<Record<string, PortableMcpEventArgumentHint>>
}

export interface McpEventProfileSummary {
	readonly id: string
	readonly name: string
	readonly mcp_server_url: string
	readonly reconcile_by_subscribe: boolean
	readonly editor_hints: ReadonlyArray<PortableMcpEventEditorHint>
}

export const makeMcpEventIngress = (
	authorization: (vaultId: string, credentialId: string) => Effect.Effect<string | null>,
) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const runner = yield* McpEventRunner
		const automations = yield* AutomationClient
		const deriveSecret = yield* McpEventSigning
		const discovery = yield* McpEventDiscovery
		const profiles = yield* McpEventProfiles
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
			authorization,
			verify: verifyBoundMcpEventCallback,
		})
		const retrieve = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
			const state = yield* tenants.forTenant(workspace).getMcpEventSubscription(id)
			if (
				state === null ||
				state.status === "erased" ||
				state.configuration === null ||
				state.configuration.workspace_id !== workspace
			) {
				return null
			}
			const { configuration } = state
			return {
				id,
				automation_id: AutomationId.make(configuration.automation_id),
				mcp_server_url: configuration.address,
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
			normalizedAddress: string,
		) {
			const state = yield* tenants.forTenant(workspace).getMcpEventSubscription(id)
			const configuration = state?.configuration ?? null
			if (configuration === null) {
				return null
			}
			if (
				configuration.workspace_id !== workspace ||
				configuration.automation_id !== payload.automation_id ||
				configuration.address !== normalizedAddress ||
				configuration.credential_id !== payload.credential.credential_id ||
				configuration.vault_id !== payload.credential.vault_id ||
				configuration.event !== payload.event ||
				configuration.arguments_json !== canonicalJson(payload.arguments ?? {})
			) {
				return "conflict" as const
			}
			return yield* retrieve(workspace, id)
		})

		// These follow the stored row in other objects, so a repeated create runs them again.
		const start = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
			yield* tenants.directory.registerMcpEventSubscriptionDirectory(id, workspace)
			yield* runner.onConfigured(workspace, id)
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
			const parsedAddress = parsePublicHttpsWebhookUrl(payload.mcp_server_url)
			const normalizedAddress =
				parsedAddress === null ? payload.mcp_server_url : new URL(parsedAddress).href
			const existing = yield* known(workspace, id, payload, normalizedAddress)
			if (existing !== null) {
				if (existing !== "conflict" && existing.status === "ready") {
					yield* start(workspace, id)
				}
				return existing
			}
			if (Option.isNone(origin) || discovery === null) {
				return "unavailable" as const
			}
			const profile = profiles.byAddress(normalizedAddress)
			if (profile === null) {
				return "unsupported" as const
			}
			const args = payload.arguments ?? {}
			if (!validateMcpEventSubscriptionArgs(profile, payload.event, args)) {
				return "unsupported" as const
			}
			const workflow = yield* automations.forAutomation(payload.automation_id).getConfig()
			if (workflow === null || workflow.tenantId !== workspace || workflow.status === "archived") {
				return "missing" as const
			}
			const listed = yield* discovery(workspace, payload.credential, profile.address, id)
			if (listed.status !== "listed" || !listed.events.includes(payload.event)) {
				return "unsupported" as const
			}
			const { vault_id, credential_id } = payload.credential
			const credential_revision = yield* authorization(vault_id, credential_id)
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
							args,
							callbackUrl,
							secret: Redacted.value(secret),
							...(profile.defaultTtlMs === undefined ? {} : { ttlMs: profile.defaultTtlMs }),
						}),
					catch: () => "unsupported" as const,
				}),
			)
			if (Option.isNone(valid)) {
				return "unsupported" as const
			}
			const { subscription } = yield* tenants.forTenant(workspace).configureMcpEventSubscription({
				id,
				configuration: {
					workspace_id: workspace,
					automation_id: payload.automation_id,
					vault_id,
					credential_id,
					credential_revision,
					address: profile.address,
					callback_url: callbackUrl,
					event: payload.event,
					arguments_json: canonicalJson(args),
					reconcile_by_subscribe: profile.reconcileBySubscribe,
				},
			})
			if (subscription === null) {
				return "erasing" as const
			}
			yield* start(workspace, id)
			return yield* known(workspace, id, payload, profile.address)
		})
		const revoke = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
			if ((yield* retrieve(workspace, id)) === null) {
				return null
			}
			const { subscription } = yield* tenants.forTenant(workspace).revokeMcpEventSubscription(id)
			// A repeated revoke starts the cleanup that an earlier one stored and did not start.
			if (
				subscription?.status === "revoked" &&
				subscription.cleanup === "unclaimed" &&
				subscription.lease !== null
			) {
				yield* runner.onRevoked(workspace, id)
			}
			return yield* retrieve(workspace, id)
		})
		/** Revokes a subscription and waits for the server. False when it may still hold a lease. */
		const end = Effect.fnUntraced(function* (workspace: WorkspaceId, id: string) {
			const tenant = tenants.forTenant(workspace)
			yield* tenant.revokeMcpEventSubscription(id)
			yield* runner.endRevoked(workspace, id)
			const ended = yield* tenant.getMcpEventSubscription(id)
			return (
				ended === null ||
				ended.cleanup === "removed" ||
				(ended.lease === null && ended.settle_by === 0)
			)
		})
		const list = Effect.fnUntraced(function* (workspace: WorkspaceId, automationId?: string) {
			const rows = yield* tenants.forTenant(workspace).listMcpEventSubscriptions({
				workspace_id: workspace,
				...(automationId === undefined ? {} : { automation_id: automationId }),
			})
			const results: Array<NonNullable<Effect.Success<ReturnType<typeof retrieve>>>> = []
			for (const state of rows) {
				if (state.status === "erased" || state.configuration === null) {
					continue
				}
				results.push({
					id: state.id,
					automation_id: AutomationId.make(state.configuration.automation_id),
					mcp_server_url: state.configuration.address,
					path: new URL(state.configuration.callback_url).pathname,
					event: state.configuration.event,
					status: state.status,
					cleanup: state.cleanup,
				})
			}
			return results
		})
		const listProfiles = (): ReadonlyArray<McpEventProfileSummary> =>
			profiles.list().map((entry) => ({
				id: entry.id,
				name: entry.name,
				mcp_server_url: entry.address,
				reconcile_by_subscribe: entry.reconcileBySubscribe,
				editor_hints: entry.profile.arguments.editorHints,
			}))
		const receive = Effect.fnUntraced(function* (id: string, headers: Headers, bytes: Uint8Array) {
			const state = yield* tenants.getMcpEventSubscriptionById(id)
			return state === null || state.status === "erased" || state.configuration === null
				? null
				: yield* callbacks(id, headers, bytes)
		})
		return { create, retrieve, list, listProfiles, revoke, end, receive }
	})

export const McpEventIngress = Context.Reference<Effect.Success<
	ReturnType<typeof makeMcpEventIngress>
> | null>("@checkfu/api/Incoming/McpEventIngress", { defaultValue: () => null })

export const McpEventIngressLive = Layer.effect(
	McpEventIngress,
	Effect.gen(function* () {
		const host = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return yield* makeMcpEventIngress((vault, credential) =>
			host.toolAuthorization(vault, credential),
		)
	}),
)
