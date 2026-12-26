import type { HistoryStoreConfig } from "@checkfu/sdk/HistoryStore"
import { canonicalJson } from "@checkfu/sdk/Security"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Effect from "effect/Effect"
import { auditSavedChange } from "../Audit/AuditStore.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { readMember, searchMembers } from "../Session/SharedHistory.ts"
import type { PassageRequest } from "../Session/SessionHistory.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const recorded = ({ name, actor, members }: HistoryStoreConfig) => ({
	name,
	actor,
	members: members.map(({ type, id }) => ({ type, id })),
})

/** A workspace administrator grants a single session access to selected prior conversations. */
export const HistoryStoresLive = HttpApiBuilder.group(CheckfuApi, "history_stores", (handlers) =>
	Effect.gen(function* () {
		const sessions = yield* SessionClient
		const tenants = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		const lookup = (id: string, input: PassageRequest) =>
			sessions.forSession(id).historyPassages(input)
		const requireStore = (reader: string) =>
			Effect.gen(function* () {
				const workspace = yield* CurrentWorkspace
				const grant = yield* tenants.forTenant(workspace).getHistoryStore(workspace, reader)
				if (grant === null) {
					return yield* reject(404, "History store not found.")
				}
				return { workspace, actor: grant.store.actor, ...grant }
			})
		return handlers
			.handle("set", ({ params: { history_store_id: id }, payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const snapshot = yield* sessions.forSession(id).getSnapshot()
					if (snapshot?.meta.tenantId !== workspace) {
						return yield* reject(404, "Reader session not found.")
					}
					const tenant = tenants.forTenant(workspace)
					// A search lists the member sessions it could not read; an unknown agent would only find nothing.
					yield* Effect.forEach(
						payload.members.filter(({ type }) => type === "agent"),
						(member) =>
							Effect.gen(function* () {
								const agent = yield* tenant.getAgentV2(member.id)
								if (agent?.workspace_id !== workspace) {
									return yield* reject(404, `Agent ${member.id} not found.`, {
										resource_id: member.id,
									})
								}
							}),
						{ concurrency: 8, discard: true },
					)
					const before = yield* tenant.getHistoryStore(workspace, id)
					yield* tenant.writeHistoryStore(workspace, id, payload)
					if (before === null || canonicalJson(before.store) !== canonicalJson(payload)) {
						yield* auditSavedChange({
							workspace_id: workspace,
							action: "history_store.set",
							resource_id: id,
							change: yield* randomId(random, "set"),
							detail: recorded(payload),
						})
					}
					return { type: "history_store" as const, id, ...payload }
				}).pipe(handled),
			)
			.handle("retrieve", ({ params: { history_store_id: id } }) =>
				Effect.gen(function* () {
					const { store } = yield* requireStore(id)
					return { type: "history_store" as const, id, ...store }
				}).pipe(handled),
			)
			.handle("delete", ({ params: { history_store_id: id } }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspace)
					const before = yield* tenant.getHistoryStore(workspace, id)
					const deleted = yield* tenant.writeHistoryStore(workspace, id, null)
					if (deleted) {
						yield* auditSavedChange({
							workspace_id: workspace,
							action: "history_store.deleted",
							resource_id: id,
							change: yield* randomId(random, "del"),
							detail: before === null ? {} : recorded(before.store),
						})
					}
					return { id, deleted }
				}).pipe(handled),
			)
			.handle("search", ({ params, payload }) =>
				Effect.gen(function* () {
					if (!payload.query.trim()) {
						return yield* reject(400, "Enter words to search for.")
					}
					return yield* searchMembers(
						yield* requireStore(params.history_store_id),
						payload.query,
						lookup,
					)
				}).pipe(handled),
			)
			.handle("read", ({ params, payload }) =>
				Effect.gen(function* () {
					const passage = yield* readMember(
						yield* requireStore(params.history_store_id),
						payload.session_id,
						payload.seq,
						lookup,
					)
					if (passage === null) {
						return yield* reject(404, "History passage not found.")
					}
					return passage
				}).pipe(handled),
			)
	}),
)
