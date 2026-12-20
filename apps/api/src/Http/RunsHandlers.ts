import { SessionRunStatus } from "@checkfu/sdk/Api"
import type { ListRunIndexResponse, RunIndexGroupBy } from "@checkfu/sdk/Api"
import { AgentId, SessionId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantRunIndexFilter, TenantRunIndexRow } from "../Tenant/TenantRunIndex.ts"
import { reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const RunCursor = Schema.fromJsonString(
	Schema.Struct({ finished_at: Schema.Int, id: Schema.String }),
)
const decodeCursor = Schema.decodeUnknownOption(RunCursor)
const encodeCursor = Schema.encodeSync(RunCursor)
const isRunStatus = Schema.is(SessionRunStatus)

const runItem = (row: TenantRunIndexRow) => ({
	type: "run" as const,
	id: row.id,
	session_id: SessionId.make(row.session_id),
	agent_id: AgentId.make(row.agent_id),
	agent_version: row.agent_version,
	turn: row.turn,
	status: isRunStatus(row.status) ? row.status : ("stopped" as const),
	stop_reason: row.stop_reason,
	error_type: row.error_type,
	actor: row.actor,
	cost_micro_usd: row.cost_micro_usd,
	input_tokens: row.input_tokens,
	output_tokens: row.output_tokens,
	tool_calls: row.tool_calls,
	started_at: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
	finished_at: DateTime.makeUnsafe(row.finished_at),
	first_token_ms: row.first_token_ms,
	first_tool_ms: row.first_tool_ms,
})

// A day group's key is the start of its UTC day in milliseconds; it is answered as the day.
const groupKey = (groupBy: RunIndexGroupBy, key: string | null): string | null =>
	groupBy !== "day" || key === null
		? key
		: DateTime.formatIsoDateUtc(DateTime.makeUnsafe(Number(key)))

/** Lists the workspace's settled runs, and groups them when asked. */
export const makeListRunIndex = Effect.map(
	TenantClient,
	(tenants) =>
		(query: {
			readonly from?: DateTime.Utc
			readonly to?: DateTime.Utc
			readonly session_id?: string
			readonly agent_id?: string
			readonly agent_version?: number
			readonly status?: SessionRunStatus
			readonly stop_reason?: string
			readonly error_type?: string
			readonly actor?: string
			readonly group_by?: RunIndexGroupBy
			readonly limit?: number
			readonly page?: string
		}) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const tenant = tenants.forTenant(workspaceId)
				const after =
					query.page === undefined ? null : Option.getOrUndefined(decodeCursor(query.page))
				if (after === undefined) {
					return yield* reject(400, "Use the next_page of an earlier answer as page.")
				}
				if (query.agent_version !== undefined && query.agent_id === undefined) {
					return yield* reject(400, "Specify agent_id when filtering by agent_version.")
				}
				if (
					query.from !== undefined &&
					query.to !== undefined &&
					DateTime.isGreaterThan(query.from, query.to)
				) {
					return yield* reject(400, "from must not be after to.")
				}
				const filter: TenantRunIndexFilter = {
					workspace_id: workspaceId,
					...(query.session_id === undefined ? {} : { session_id: query.session_id }),
					...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
					...(query.agent_version === undefined ? {} : { agent_version: query.agent_version }),
					...(query.status === undefined ? {} : { status: query.status }),
					...(query.stop_reason === undefined ? {} : { stop_reason: query.stop_reason }),
					...(query.error_type === undefined ? {} : { error_type: query.error_type }),
					...(query.actor === undefined ? {} : { actor: query.actor }),
					...(query.from === undefined
						? {}
						: { finished_after_ms: DateTime.toEpochMillis(query.from) }),
					...(query.to === undefined
						? {}
						: { finished_before_ms: DateTime.toEpochMillis(query.to) }),
				}
				const page = yield* tenant.listRunIndex(filter, after, query.limit ?? 50)
				const groupBy = query.group_by
				const groups =
					groupBy === undefined ? undefined : yield* tenant.groupRunIndex(filter, groupBy)
				return {
					data: page.data.map(runItem),
					next_page: page.next === null ? null : encodeCursor(page.next),
					...(groups === undefined || groupBy === undefined
						? {}
						: { groups: groups.map((group) => ({ ...group, key: groupKey(groupBy, group.key) })) }),
				} satisfies ListRunIndexResponse
			}),
)
