import { VaultId } from "@checkfu/domain/Vault"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Clock from "effect/Clock"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Option from "effect/Option"
import { mintConnectToken } from "../Connection/ConnectToken.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"
import { CheckfuApi } from "./Api.ts"
import { upsertEndUserVault } from "./EndUserVaults.ts"
import { handled, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const loadCatalog = Effect.promise(() => import("../Connection/Catalog.ts"))

const connectSigningSecret = Effect.gen(function* () {
	const mac = yield* Mac.Mac
	const { key } = yield* WebhookSigningMasterKey
	return () =>
		Effect.flatMap(key, (master) =>
			deriveWebhookSigningSecret(mac, master, {
				webhookId: "connect-session",
				secretRevision: 1,
				secretSalt: "connect-session-token",
			}),
		)
})

export const ConnectSessionsLive = HttpApiBuilder.group(
	CheckfuApi,
	"connect_sessions",
	(handlers) =>
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
			const random = yield* SecureRandom.SecureRandom
			const signingSecret = yield* connectSigningSecret
			return handlers.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if ((payload.end_user === undefined) === (payload.vault_id === undefined)) {
						return yield* reject(400, "Send exactly one of end_user and vault_id.")
					}
					const returnUrl =
						payload.return_url === undefined ? null : parsePublicHttpsWebhookUrl(payload.return_url)
					if (payload.return_url !== undefined && returnUrl === null) {
						return yield* reject(400, "return_url must be an HTTPS URL on a public host.")
					}
					const services = payload.services === undefined ? null : [...new Set(payload.services)]
					if (services !== null) {
						const { connectableService } = yield* loadCatalog
						const refused = services.find((id) => connectableService(id) === null)
						if (refused !== undefined) {
							return yield* reject(400, `Service ${refused} has no key an end user can connect.`)
						}
					}
					const vault =
						payload.vault_id === undefined
							? (yield* upsertEndUserVault(
									{ tenants, webhookEvents, random },
									{ workspace_id: workspaceId, end_user: payload.end_user ?? "" },
								)).vault
							: yield* tenants.forTenant(workspaceId).getVault(payload.vault_id)
					if (vault === null || vault.status === "deleted" || vault.workspace_id !== workspaceId) {
						return yield* reject(404, `Vault ${payload.vault_id} not found.`)
					}
					if (vault.status === "archived") {
						return yield* reject(409, "Vault is archived and cannot be modified.")
					}
					const request = yield* HttpServerRequest.HttpServerRequest
					const url =
						URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request))
					if (url === null) {
						return yield* reject(400, "Invalid request URL.")
					}
					const exp =
						Math.floor((yield* Clock.currentTimeMillis) / 1000) + (payload.expires_in ?? 900)
					const secret = yield* signingSecret()
					const vault_id = VaultId.make(vault.id)
					const token = yield* Effect.promise(() =>
						mintConnectToken(
							{
								workspace_id: workspaceId,
								vault_id,
								services,
								return_url: returnUrl,
								exp,
							},
							secret,
						),
					)
					return {
						type: "connect_session" as const,
						token,
						url: `${url.origin}/v1/connect/${token}`,
						vault_id,
						end_user: vault.end_user,
						expires_at: DateTime.makeUnsafe(exp * 1000),
					}
				}).pipe(handled),
			)
		}),
)
