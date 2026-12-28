import { SessionRunStatus } from "@checkfu/sdk/Api"
import type {
	IssueResource,
	IssueStatus,
	ListIssuesResponse,
	ListRunIndexResponse,
	RunIndexGroupBy,
	UpdateIssueBody,
} from "@checkfu/sdk/Api"
import { AgentId, SessionId } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantFailureIssue } from "../Tenant/TenantFailureIssues.ts"
import { MAX_RUN_GROUPS } from "../Tenant/TenantRunIndex.ts"
import type { TenantRunIndexFilter, TenantRunIndexRow } from "../Tenant/TenantRunIndex.ts"
import { reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

// A page token is the last row's time and ID, such as 1797757301974:srun_sess_1_2: URL-safe as it is.
const PageCursor = Schema.TemplateLiteralParser([
	Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	":",
	Schema.NonEmptyString,
])
const decodePageCursor = Schema.decodeUnknownOption(PageCursor)
const encodePageCursor = Schema.encodeSync(PageCursor)
const pageToken = (at: number, id: string) => encodePageCursor([at, ":", id])

const decodeCursor = (page: string) => {
	const ascending = page.startsWith("asc:")
	return Option.map(decodePageCursor(ascending ? page.slice(4) : page), ([finished_at, , id]) => ({
		finished_at,
		id,
		order: ascending ? ("asc" as const) : ("desc" as const),
	}))
}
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
	unpriced_requests: row.unpriced_requests,
	input_tokens: row.input_tokens,
	output_tokens: row.output_tokens,
	tool_calls: row.tool_calls,
	started_at: row.started_at === null ? null : DateTime.makeUnsafe(row.started_at),
	finished_at: DateTime.makeUnsafe(row.finished_at),
	first_token_ms: row.first_token_ms,
	first_tool_ms: row.first_tool_ms,
	handed_off: row.handed_off,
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
			readonly handed_off?: boolean
			readonly group_by?: RunIndexGroupBy
			readonly order?: "asc" | "desc"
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
				if (after !== null && query.order !== undefined && query.order !== after.order) {
					return yield* reject(400, "Keep the page’s sort order or omit order.")
				}
				const order = after?.order ?? query.order ?? "desc"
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
					...(query.handed_off === undefined ? {} : { handed_off: query.handed_off }),
					...(query.from === undefined
						? {}
						: { finished_after_ms: DateTime.toEpochMillis(query.from) }),
					...(query.to === undefined
						? {}
						: { finished_before_ms: DateTime.toEpochMillis(query.to) }),
				}
				const groupBy = query.group_by
				const page = yield* tenant.listRunIndex(filter, after, query.limit ?? 50, order, groupBy)
				const { groups } = page
				// A tenant still on the previous release ignores the group key and returns only the page.
				if (groupBy !== undefined && groups === undefined) {
					return yield* reject(503, "The service is updating to a new release. Retry shortly.")
				}
				return {
					data: page.data.map(runItem),
					next_page:
						page.next === null
							? null
							: (order === "asc" ? "asc:" : "") + pageToken(page.next.finished_at, page.next.id),
					...(groups === undefined || groupBy === undefined
						? {}
						: {
								groups: groups.slice(0, MAX_RUN_GROUPS).map((group) => ({
									...group,
									key: groupKey(groupBy, group.key),
								})),
								...(groups.length > MAX_RUN_GROUPS ? { groups_truncated: true as const } : {}),
							}),
				} satisfies ListRunIndexResponse
			}),
)

const decodeIssueCursor = (page: string) =>
	Option.map(decodePageCursor(page), ([last_seen_at, , id]) => ({ last_seen_at, id }))

const issueResource = (issue: TenantFailureIssue): IssueResource => ({
	type: "issue",
	id: issue.id,
	agent_id: AgentId.make(issue.agent_id),
	agent_version: issue.agent_version,
	error_type: issue.error_type,
	title: `${issue.error_type} in version ${issue.agent_version}`,
	status: issue.status,
	resolution_note: issue.resolution_note,
	occurrences: issue.occurrences,
	first_seen_at: DateTime.makeUnsafe(issue.first_seen_at),
	last_seen_at: DateTime.makeUnsafe(issue.last_seen_at),
	status_changed_at:
		issue.status_changed_at === null ? null : DateTime.makeUnsafe(issue.status_changed_at),
	created_at: DateTime.makeUnsafe(issue.created_at),
	example_runs: issue.examples.map((example) => ({
		run_id: example.run_id,
		session_id: SessionId.make(example.session_id),
		finished_at: DateTime.makeUnsafe(example.finished_at),
	})),
})

/** Lists, reads and updates the workspace's failure issues. */
export const makeIssueHandlers = Effect.map(TenantClient, (tenants) => ({
	list: (query: {
		readonly agent_id?: string
		readonly agent_version?: number
		readonly status?: IssueStatus
		readonly limit?: number
		readonly page?: string
	}) =>
		Effect.gen(function* () {
			const workspaceId = yield* CurrentWorkspace
			const after =
				query.page === undefined ? null : Option.getOrUndefined(decodeIssueCursor(query.page))
			if (after === undefined) {
				return yield* reject(400, "Use the next_page of an earlier answer as page.")
			}
			if (query.agent_version !== undefined && query.agent_id === undefined) {
				return yield* reject(400, "Specify agent_id when filtering by agent_version.")
			}
			const page = yield* tenants.forTenant(workspaceId).listFailureIssues(
				{
					workspace_id: workspaceId,
					...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
					...(query.agent_version === undefined ? {} : { agent_version: query.agent_version }),
					...(query.status === undefined ? {} : { status: query.status }),
				},
				after,
				query.limit ?? 50,
			)
			return {
				data: page.data.map(issueResource),
				next_page: page.next === null ? null : pageToken(page.next.last_seen_at, page.next.id),
			} satisfies ListIssuesResponse
		}),
	retrieve: (id: string) =>
		Effect.gen(function* () {
			const workspaceId = yield* CurrentWorkspace
			const issue = yield* tenants.forTenant(workspaceId).getFailureIssue(workspaceId, id)
			return issue === null
				? yield* reject(404, `Issue ${id} not found.`, { resource_id: id })
				: issueResource(issue)
		}),
	update: (id: string, body: UpdateIssueBody) =>
		Effect.gen(function* () {
			const workspaceId = yield* CurrentWorkspace
			const tenant = tenants.forTenant(workspaceId)
			const updated = yield* tenant.updateFailureIssue(workspaceId, id, {
				status: body.status,
				...(body.resolution_note === undefined ? {} : { note: body.resolution_note }),
			})
			switch (updated.type) {
				case "updated":
					return issueResource(updated.issue)
				case "not_found":
					return yield* reject(404, `Issue ${id} not found.`, { resource_id: id })
			}
		}),
}))
