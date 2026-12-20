import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { sumRewrapResults } from "../Connection/CustodyCipher.ts"
import type { CustodyRewrapResult } from "../Connection/CustodyCipher.ts"
import { CustodyRewrapper } from "../Connection/CustodyRewrapper.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { CALLER_SIGNING_KEYS } from "../Connection/CallerSigning.ts"
import { OAUTH_CLIENT_REGISTRY } from "../Connection/OAuthClientRegistry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { rootOnly } from "./ApiKeyAuth.ts"
import { reject } from "./HttpHelpers.ts"

const PAGE = 25

type Phase =
	| { readonly kind: "providers" }
	| { readonly kind: "signing_keys" }
	| { readonly kind: "oauth_clients" }
	| { readonly kind: "vault" | "session"; readonly after: string }

const phaseOf = (cursor: string | undefined): Phase | null => {
	if (cursor === undefined) {
		return { kind: "providers" }
	}
	if (cursor === "signing_keys:") {
		return { kind: "signing_keys" }
	}
	if (cursor === "oauth_clients:") {
		return { kind: "oauth_clients" }
	}
	const colon = cursor.indexOf(":")
	const kind = cursor.slice(0, colon)
	return colon > 0 && (kind === "vault" || kind === "session")
		? { kind, after: cursor.slice(colon + 1) }
		: null
}

export const CustodyLive = HttpApiBuilder.group(CheckfuApi, "custody", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const rewrapper = yield* CustodyRewrapper

		return handlers.handle("rewrap", ({ payload }) =>
			rootOnly(
				Effect.gen(function* () {
					const phase = phaseOf(payload.cursor)
					if (phase === null) {
						return yield* reject(400, "The cursor is not one this route returned.")
					}
					let result: CustodyRewrapResult
					let next: string | null
					if (phase.kind === "providers") {
						result = yield* rewrapper.vault(PROVIDER_CREDENTIAL_REGISTRY, payload.direction)
						next = "signing_keys:"
					} else if (phase.kind === "signing_keys") {
						result = yield* rewrapper.vault(CALLER_SIGNING_KEYS, payload.direction)
						next = "oauth_clients:"
					} else if (phase.kind === "oauth_clients") {
						result = yield* rewrapper.vault(OAUTH_CLIENT_REGISTRY, payload.direction)
						next = "vault:"
					} else {
						const holders = yield* tenants.directory.listCustodyHolders({
							kind: phase.kind,
							after: phase.after,
							limit: PAGE,
						})
						const rewrap = phase.kind === "vault" ? rewrapper.vault : rewrapper.session
						result = sumRewrapResults(
							yield* Effect.forEach(holders, (id) => rewrap(id, payload.direction), {
								concurrency: 6,
							}),
						)
						const last = holders.at(-1)
						next =
							holders.length === PAGE && last !== undefined
								? `${phase.kind}:${last}`
								: phase.kind === "vault"
									? "session:"
									: null
					}
					if (result.updated > 0 || result.locked > 0) {
						yield* appendWorkspaceAudit({
							workspace_id: DEFAULT_WORKSPACE_ID,
							action: "custody.rewrapped",
							resource_id: payload.cursor ?? "start",
							detail: { direction: payload.direction, ...result },
						})
					}
					return { type: "custody_rewrap" as const, ...result, next_cursor: next }
				}),
				"rewrap stored secrets",
			),
		)
	}),
)
