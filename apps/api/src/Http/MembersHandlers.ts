import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { auditSavedChange } from "../Audit/AuditStore.ts"

export const MembersLive = HttpApiBuilder.group(CheckfuApi, "workspace_members", (handlers) =>
	Effect.gen(function* () {
		const { directory } = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		type Change = Parameters<typeof directory.changeMembership>[1]
		const prepare = (workspace: WorkspaceId) =>
			workspace === DEFAULT_WORKSPACE_ID
				? Effect.asVoid(directory.ensureDefaultWorkspace())
				: Effect.void
		const read = (workspace: WorkspaceId, change?: Change) =>
			Effect.gen(function* () {
				yield* prepare(workspace)
				const result = yield* change === undefined
					? directory.membership(workspace)
					: directory.changeMembership(workspace, change)
				if (result === null || result === "missing") {
					return yield* reject(404, "Active workspace or member not found.")
				}
				if (result === "stale") {
					return yield* reject(
						409,
						"Read the current revision and supply a newer membership watermark.",
					)
				}
				if (result === "conflict") {
					return yield* reject(
						409,
						change?.type === "create"
							? `${change.member.identifier} is already a member, or the workspace has 100 members.`
							: "Name each person once, and at most 100 people.",
					)
				}
				if (change !== undefined) {
					yield* auditSavedChange({
						workspace_id: workspace,
						action: `membership.${change.type}`,
						resource_id:
							change.type === "sync"
								? workspace
								: change.type === "create"
									? change.member.id
									: change.id,
						change: String(result.revision),
						detail: { revision: result.revision },
					})
				}
				return {
					...result,
					members: result.members.map((m) => ({
						...m,
						created_at: DateTime.makeUnsafe(m.created_at),
					})),
				}
			})
		const input = (member: Omit<Extract<Change, { type: "create" }>["member"], "id">) =>
			Effect.map(randomId(random, "mem"), (id) => ({
				...member,
				identifier: member.identifier.toLowerCase(),
				id,
			}))
		const write = (
			workspace: WorkspaceId,
			change: Extract<Change, { type: "create" | "update" }>,
		) =>
			Effect.gen(function* () {
				const list = yield* read(workspace, change)
				const id = change.type === "create" ? change.member.id : change.id
				const saved = list.members.find((m) => m.id === id)
				return saved ?? (yield* reject(500, "Member was not saved."))
			})
		return handlers
			.handle("list", ({ params }) => read(params.workspace_id).pipe(handled))
			.handle("create", ({ params, payload }) =>
				input(payload).pipe(
					Effect.flatMap((member) => write(params.workspace_id, { type: "create", member })),
					handled,
				),
			)
			.handle("update", ({ params, payload }) =>
				write(params.workspace_id, {
					type: "update",
					id: params.member_id,
					role: payload.role,
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				read(params.workspace_id, { type: "delete", id: params.member_id }).pipe(
					Effect.as({ id: params.member_id, deleted: true }),
					handled,
				),
			)
			.handle("sync", ({ params, payload }) =>
				Effect.forEach(payload.members, input).pipe(
					Effect.flatMap((members) =>
						read(params.workspace_id, { ...payload, type: "sync", members }),
					),
					handled,
				),
			)
	}),
)
