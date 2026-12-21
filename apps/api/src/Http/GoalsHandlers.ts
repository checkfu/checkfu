import { SessionEventTypes } from "@checkfu/sdk/Api"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const isEvent = Schema.is(SessionEventTypes.value)
const cursor = Schema.TemplateLiteralParser([Schema.Int, ":", Schema.Int])
const readCursor = Schema.decodeUnknownOption(cursor)
export const GoalsLive = HttpApiBuilder.group(CheckfuApi, "goals", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		return handlers
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspace)
					const agent = yield* tenant.getAgentV2(payload.agent_id)
					if (agent === null || agent.status !== "active" || agent.workspace_id !== workspace) {
						return yield* reject(404, "Active agent not found.")
					}
					if (payload.matcher.type === "event" && !isEvent(payload.matcher.event_type)) {
						return yield* reject(400, "Use a session event type for event_type.")
					}
					const id = yield* randomId(random, "goal")
					const now = yield* Clock.currentTimeMillis
					if (!(yield* tenant.createGoal(workspace, id, payload, now))) {
						return yield* reject(
							409,
							"This workspace already has 50 goals. Delete a goal before creating another.",
						)
					}
					return { ...payload, id, created_at: DateTime.makeUnsafe(now) }
				}).pipe(handled),
			)
			.handle("list", () =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const goals = yield* tenants.forTenant(workspace).listGoals(workspace)
					return {
						data: goals.map((goal) => ({
							...goal,
							created_at: DateTime.makeUnsafe(goal.created_at),
						})),
					}
				}).pipe(handled),
			)
			.handle("delete", ({ params: { goal_id: id } }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					return { id, deleted: yield* tenants.forTenant(workspace).deleteGoal(workspace, id) }
				}).pipe(handled),
			)
			.handle("rate", ({ params, query }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const after =
						query.page === undefined
							? null
							: Option.getOrUndefined(
									Option.map(readCursor(query.page), ([day, , version]) => ({ day, version })),
								)
					if (after === undefined) {
						return yield* reject(400, "Use next_page from the previous response.")
					}
					const page = yield* tenants
						.forTenant(workspace)
						.goalRate(workspace, params.goal_id, after)
					if (page === null) {
						return yield* reject(404, "Goal not found.")
					}
					const last = page.data.at(-1)
					return {
						data: page.data.map((row) => ({
							...row,
							day: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(row.day * 86_400_000)),
						})),
						next_page: page.more && last !== undefined ? `${last.day}:${last.agent_version}` : null,
					}
				}).pipe(handled),
			)
	}),
)
