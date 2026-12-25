import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { sumRewrapResults } from "../Connection/CustodyCipher.ts"
import type { CustodyRewrapDirection, CustodyRewrapResult } from "../Connection/CustodyCipher.ts"
import { CustodyRewrapper } from "../Connection/CustodyRewrapper.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { CALLER_SIGNING_KEYS } from "../Connection/CallerSigning.ts"
import { OAUTH_CLIENT_REGISTRY } from "../Connection/OAuthClientRegistry.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { TraceTransport } from "../Webhooks/TraceTransport.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, reject } from "./HttpHelpers.ts"

const PAGE = 25

type Phase =
	| { readonly kind: "providers" }
	| { readonly kind: "signing_keys" }
	| { readonly kind: "oauth_clients" }
	| {
			readonly kind: "vault"
			/** Where the workspace listing stands, the workspace it gave there, and its last vault done. */
			readonly page: string
			readonly workspace: string
			readonly after: string
	  }
	| { readonly kind: "session"; readonly after: string }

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
	if (cursor.startsWith("session:")) {
		return { kind: "session", after: cursor.slice("session:".length) }
	}
	if (cursor === "vault:") {
		return { kind: "vault", page: "", workspace: "", after: "" }
	}
	const [page, workspace, after, ...rest] = cursor.startsWith("vault:")
		? cursor.slice("vault:".length).split("|")
		: []
	return page === undefined || workspace === undefined || after === undefined || rest.length > 0
		? null
		: { kind: "vault", page, workspace, after }
}

const rewrapEach = (
	holders: ReadonlyArray<string>,
	rewrap: (id: string) => Effect.Effect<CustodyRewrapResult>,
) => Effect.map(Effect.forEach(holders, rewrap, { concurrency: 6 }), sumRewrapResults)

export const CustodyLive = HttpApiBuilder.group(CheckfuApi, "custody", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const rewrapper = yield* CustodyRewrapper
		const traces = yield* TraceTransport

		const rewrapExporters = (workspace: string, direction: CustodyRewrapDirection) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspace)
				const totals = { updated: 0, skipped: 0, locked: 0 }
				for (const { id } of yield* tenant.listExporters(workspace)) {
					const [exporter] = yield* tenant.listExporters(workspace, id)
					if (exporter === undefined) {
						continue
					}
					const { config, sealed } = exporter
					const next = yield* traces.rewrapTraceHeaders(
						workspace,
						id,
						config.endpoint,
						sealed,
						direction,
					)
					if (next.status === "updated") {
						yield* tenant.resealExporter(workspace, id, sealed, next.value)
					}
					totals[next.status] += 1
				}
				return totals
			})

		return handlers.handle("rewrap", ({ payload }) =>
			handled(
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
					} else if (phase.kind === "vault") {
						// Each workspace's own list, because the directory learns of a vault only after it exists.
						const listed = yield* tenants.directory.listWorkspaces({
							include_archived: true,
							order: "asc",
							limit: 1,
							...(phase.page === "" ? {} : { cursor: phase.page }),
						})
						const workspace = listed.data[0]?.id
						const holders =
							workspace === undefined
								? []
								: yield* tenants.forTenant(workspace).listCustodyHolders({
										kind: "vault",
										after: workspace === phase.workspace ? phase.after : "",
										limit: PAGE,
									})
						result = sumRewrapResults([
							yield* rewrapEach(holders, (id) => rewrapper.vault(id, payload.direction)),
							// On the workspace's last page, so that a sweep resumed inside a workspace covers them.
							...(workspace === undefined || holders.length === PAGE
								? []
								: [yield* rewrapExporters(workspace, payload.direction)]),
						])
						next =
							holders.length === PAGE
								? `vault:${phase.page}|${workspace}|${holders.at(-1)}`
								: listed.next_cursor === null
									? "session:"
									: `vault:${listed.next_cursor}||`
					} else {
						const holders = yield* tenants.directory.listCustodyHolders({
							kind: "session",
							after: phase.after,
							limit: PAGE,
						})
						result = yield* rewrapEach(holders, (id) => rewrapper.session(id, payload.direction))
						next = holders.length === PAGE ? `session:${holders.at(-1)}` : null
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
			),
		)
	}),
)
