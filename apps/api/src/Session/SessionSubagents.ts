import { SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { toolUseId } from "@checkfu/pi/session-protocol"
import * as Digest from "effect/crypto/Digest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import { decodeAgentSubagents } from "@checkfu/domain/Agent"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import { RepoClient } from "../Repo/RepoClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { SessionClient } from "./SessionClient.ts"
import { keyedSessionId } from "./SessionKey.ts"
import { SessionRunner, reportToRun } from "./SessionRunner.ts"
import { toolTraceparent } from "./TurnTrace.ts"
import { mountsForCopy } from "./SessionMountChange.ts"
import { decodeSessionExtendedContext, decodeSessionResourcesJson } from "./SessionSnapshotCodec.ts"
import { isStoppedBySpend, sameAgentAs } from "./SessionState.ts"
import type { SessionEventRow, SessionSnapshot, SpentLimit } from "./SessionStore.ts"
import {
	SUBAGENT_MESSAGE_PREFIX,
	SUBAGENT_PARENT_KEY,
	SUBAGENT_TASK_PREFIX,
} from "./SubagentIds.ts"
import { subagentParentOf } from "./SubagentSpend.ts"
import { isObjectUpdating } from "../Placement.ts"
import { settledVersion } from "./UnpinnedVersion.ts"
import { workspaceModelToOpen } from "../Workspaces/WorkspaceModels.ts"
import {
	DEFAULT_SUBAGENT_WAIT_SECONDS,
	MAX_SUBAGENT_SESSIONS,
	OneSubagent,
	SubagentToolArguments,
} from "../Workspace/SubagentTools.ts"

const subagentMessageId = (turn: number, taskId: number) =>
	`${SUBAGENT_MESSAGE_PREFIX}${turn}_${taskId}`

const MAX_READ_EVENTS = 50
const MAX_ANSWER_LENGTH = 16_384
const MAX_EVENT_TEXT_LENGTH = 2000

const statusText = (view: SessionViewSnapshot | null) =>
	view?.requires_action === true
		? "not finished: a tool call waits for an approval or an answer that you cannot give; a message from you ends its turn and drops the call"
		: (view?.status ?? "idle")

const withOp = <Op extends string, Fields extends Schema.Struct.Fields>(
	op: Op,
	args: Schema.Struct<Fields>,
) => Schema.Struct({ op: Schema.Literal(op), ...args.fields })

/** What one subagent tool asks of the session that called it. */
export const SubagentRequest = Schema.Union([
	withOp("start", SubagentToolArguments.subagent_start),
	withOp("read", SubagentToolArguments.subagent_read),
	withOp("message", SubagentToolArguments.subagent_message),
	withOp("wait", SubagentToolArguments.subagent_wait),
	withOp("diff", OneSubagent),
	withOp("merge", OneSubagent),
	withOp("stop", OneSubagent),
	withOp("list", SubagentToolArguments.subagent_list),
])
/** Decoded request of one subagent tool. */
export type SubagentRequest = typeof SubagentRequest.Type

/** The text a subagent tool answers the model with. */
export const SubagentReply = Schema.Struct({
	text: Schema.String,
	is_error: Schema.Boolean,
	subagent_session_id: Schema.optionalKey(Schema.String),
	/** The subagent whose saved files the caller's workspace reads itself. */
	workspace: Schema.optionalKey(
		Schema.Struct({ subagent_id: Schema.String, ref_name: Schema.String }),
	),
})
/** Decoded reply of one subagent tool. */
export type SubagentReply = typeof SubagentReply.Type

/** The ApiWorker call the session's workspace makes for a subagent tool. */
export const SessionSubagentCalls = {
	sessionSubagent: {
		args: Schema.Tuple([
			Schema.String,
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
			Schema.String,
		]),
		result: SubagentReply,
	},
}

const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(SubagentRequest))
const isSessionId = Schema.is(SessionId)

const TURN_ENDED = "The turn is no longer running."
const COPIED_WORKSPACE = "It works on its own copy of the workspace as this session last saved it."
const NOTHING_SAVED = "It starts with an empty workspace: this session has saved none yet."
const NO_COPY =
	"It starts with an empty workspace: a copy of this session's workspace could not be made."

const limitText = ({ limit, reason }: SpentLimit): string =>
	reason === "budget_reached"
		? `This ${limit}'s model spend limit is spent, its subagents' spend counted`
		: `This ${limit} has a model spend limit and an earlier request whose price is unknown`

const RUN_BUDGET_TEXT = {
	budget_reached: "The budget of the Automation run this session works for is spent",
	budget_unavailable:
		"The budget of the Automation run this session works for holds a request whose cost is unknown",
	unread: "The budget of the Automation run this session works for could not be read",
}

// A parent object still on v0.0.9 cannot say; it lets the subagent's requests go too.
const unlessUpdating = <A>(answer: Effect.Effect<A>): Effect.Effect<A | null> =>
	Effect.catchDefect(answer, (defect) =>
		isObjectUpdating(defect) ? Effect.succeed(null) : Effect.die(defect),
	)

const isRunningTurn = ({ state, details }: SessionSnapshot, turn: number): boolean =>
	state.status === "running" &&
	state.turn === turn &&
	!details.interrupted &&
	!isStoppedBySpend(state)

const failed = (text: string): SubagentReply => ({ text, is_error: true })
const answered = (text: string): SubagentReply => ({ text, is_error: false })

const unknownChild = (id: string): SubagentReply =>
	failed(`No subagent ${id} was started by this session. subagent_list names them.`)

const TextPart = Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })
const decodeEventText = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			content: Schema.optionalKey(Schema.Array(TextPart)),
			name: Schema.optionalKey(Schema.String),
			stop_reason: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
		}),
	),
)

const clip = (text: string, length: number): string =>
	text.length <= length ? text : `${text.slice(0, length)}…`

const eventText = (event: SessionEventRow): string => {
	const decoded = Option.getOrUndefined(decodeEventText(event.payloadJson))
	const text = (decoded?.content ?? []).flatMap((part) =>
		part.text === undefined ? [] : [part.text],
	)
	const detail =
		text.length > 0
			? text.join("\n")
			: decoded?.name !== undefined
				? decoded.name
				: decoded?.stop_reason !== undefined
					? decoded.stop_reason.type
					: ""
	return `#${event.seq} ${event.type}${detail.length === 0 ? "" : `: ${clip(detail, MAX_EVENT_TEXT_LENGTH)}`}`
}

/** Answers one subagent tool call of `sessionId`'s turn `turn`. */
export const sessionSubagent = (sessionId: string, turn: number, taskId: number, body: string) =>
	Effect.gen(function* () {
		const request = Option.getOrUndefined(decodeRequest(body))
		if (request === undefined || !isSessionId(sessionId)) {
			return failed("The subagent tool's arguments are not valid.")
		}
		const sessions = yield* SessionClient
		const runner = yield* SessionRunner
		const parent = sessions.forSession(sessionId)
		const parentSnapshot = yield* parent.getSnapshot()
		if (parentSnapshot === null || parentSnapshot.details.deleted) {
			return failed("The session has ended.")
		}
		if (!isRunningTurn(parentSnapshot, turn)) {
			return failed(TURN_ENDED)
		}
		// Spend is counted by the parent of a subagent, and by nobody above it.
		if (subagentParentOf(parentSnapshot) !== undefined) {
			return failed("A subagent has no subagents of its own.")
		}
		const workspaceId = WorkspaceId.make(parentSnapshot.meta.tenantId)
		const children = yield* parent.listSubagentSessions()
		const childOf = (id: string) => children.find((child) => child.sessionId === id)
		const traceparent = Digest.Digest.use((digest) =>
			toolTraceparent(digest, parent, sessionId, turn, toolUseId(turn, taskId)),
		).pipe(Effect.provide(Digest.layerWebCrypto))

		const lastAnswer = (childId: string) =>
			Effect.map(
				sessions
					.forSession(childId)
					.listEvents({ types: ["agent.message"], order: "desc", limit: 1 }),
				(page) => {
					const last = page.data[0]
					return last === undefined
						? ""
						: clip(eventText(last).replace(/^#\d+ agent\.message: /u, ""), MAX_ANSWER_LENGTH)
				},
			)

		const describe = (childId: string) =>
			Effect.gen(function* () {
				const view = yield* runner.getSession(childId, workspaceId)
				return view === null
					? `${childId}: gone`
					: `${childId}: ${statusText(view)} (turn ${view.turn})`
			})

		const tenants = Option.getOrUndefined(yield* Effect.serviceOption(TenantClient))
		const tenant = tenants?.forTenant(workspaceId)
		const { meta } = parentSnapshot
		const own =
			tenant === undefined ? null : yield* tenant.getAgentVersionV2(meta.agentId, meta.agentVersion)
		const subagents = own === null ? null : decodeAgentSubagents(own.subagents)

		// A listed agent runs as its own active, pinned version; a copy of the parent's agent otherwise.
		const startedAgent = (name: string | undefined) =>
			Effect.gen(function* () {
				if (name === undefined) {
					return sameAgentAs(meta)
				}
				const listed = subagents?.agents ?? []
				const names: Array<string> = []
				for (const entry of listed) {
					const head = tenant === undefined ? null : yield* tenant.getAgentV2(entry.agent_id)
					if (head === null || head.workspace_id !== workspaceId) {
						continue
					}
					const version =
						tenant === undefined
							? null
							: yield* tenant.getAgentVersionV2(
									entry.agent_id,
									entry.version ?? settledVersion(head),
								)
					if (version === null) {
						continue
					}
					names.push(version.name)
					if (version.name !== name) {
						continue
					}
					if (head.status !== "active") {
						return failed(`The agent ${name} is archived, so it cannot run.`)
					}
					if (version.replies_only) {
						return failed(`The agent ${name} only replies, so it cannot run as a subagent.`)
					}
					return sameAgentAs({
						...version,
						agentId: entry.agent_id,
						agentVersion: version.version,
						environmentId: meta.environmentId,
						model: version.model_id,
					})
				}
				return failed(
					names.length === 0
						? `There is no agent named ${name}. Leave out agent for a copy of you.`
						: `There is no agent named ${name}. Name one of: ${names.join(", ")}, or leave out agent.`,
				)
			})

		switch (request.op) {
			case "start": {
				const agent = yield* startedAgent(request.agent)
				if ("is_error" in agent) {
					return agent
				}
				const childId = yield* keyedSessionId(
					`subagent:${sessionId}:${turn}:${taskId}`,
					workspaceId,
				)
				if (childOf(childId) === undefined) {
					if (children.length >= MAX_SUBAGENT_SESSIONS) {
						return failed(`A session starts at most ${MAX_SUBAGENT_SESSIONS} subagents.`)
					}
					const limit = subagents?.max_concurrent
					const running =
						limit === undefined
							? 0
							: (yield* Effect.forEach(
									children,
									(child) => runner.getSession(child.sessionId, workspaceId),
									{ concurrency: 8 },
								)).filter((view) => view?.status === "running").length
					if (limit !== undefined && running >= limit) {
						return failed(
							`At most ${limit} subagents run at once. Wait for one with subagent_wait or stop one with subagent_stop, then start another.`,
						)
					}
					const spent = yield* unlessUpdating(parent.spentLimit(turn))
					if (spent !== null) {
						return failed(`${limitText(spent)}, so no subagent starts.`)
					}
					const run = yield* reportToRun(
						yield* unlessUpdating(parent.getRunBudgetReport(toolUseId(turn, taskId), turn)),
					)
					if (run !== "open" && run !== "within") {
						return failed(`${RUN_BUDGET_TEXT[run]}, so no subagent starts.`)
					}
				}
				const existing = yield* runner.getSession(childId, workspaceId)
				const ext = decodeSessionExtendedContext(parentSnapshot.details.system_context_json)
				const inherited = request.agent === undefined ? ext.workspace_model : undefined
				const workspaceModel =
					inherited !== undefined || existing !== null || tenants === undefined
						? inherited
						: yield* workspaceModelToOpen(tenants, workspaceId, agent.model)
				yield* parent.recordSubagentSession(childId, turn)
				let startedWith = COPIED_WORKSPACE
				let headCommitId: string | undefined
				if (existing === null) {
					const { details } = parentSnapshot
					const refName = `refs/heads/subagent/${childId}`
					const repos = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
					// What the parent last saved, read as a fork of its whole log reads it.
					const { commitIdAtSeq: saved, endedTurnAtSeq } = yield* parent.exportForkSnapshot(
						undefined,
						{ limit: 1 },
					)
					if (saved === null) {
						startedWith = NOTHING_SAVED
					} else if (repos === undefined) {
						startedWith = NO_COPY
					} else {
						yield* repos
							.forLineage(meta.lineageId)
							.forkRef({ sourceCommitId: saved, newRefName: refName })
						headCommitId = saved
					}
					yield* runner.openSession({
						session_id: childId,
						workspace_id: workspaceId,
						...agent,
						// A subagent session is opened by its parent's turn and takes no default limit of its own.
						agent_default_model_spend_limit_micro_usd: null,
						title: clip(request.task.split("\n")[0] ?? "", 120),
						// GET /v1/sessions?metadata=parent_session_id=<id> lists a session's subagents.
						metadata_json: JSON.stringify({ [SUBAGENT_PARENT_KEY]: sessionId }),
						// The child's turns start at 1 again, so the turn its parent saved in says nothing about them.
						resources: mountsForCopy(
							decodeSessionResourcesJson(details.resources_json),
							endedTurnAtSeq,
						).map((mount) =>
							mount.type === "artifact" ? Struct.omit(mount, ["saved_in_turn"]) : mount,
						),
						// The parent's settings and server choices are for its own agent. A listed agent keeps its
						// own settings, and its servers bind from the same vaults.
						...(request.agent === undefined
							? {
									overrides_json: details.overrides_json,
									mcp_server_credentials: ext.mcp_server_credentials,
								}
							: { mcp_server_credentials: [] }),
						...(workspaceModel === undefined ? {} : { workspace_model: workspaceModel }),
						...(ext.unattended === undefined ? {} : { unattended: ext.unattended }),
						...(ext.budget_run_id === undefined
							? {}
							: { budget_run_id: ext.budget_run_id, parent_turn: turn }),
						machine_credentials: ext.machine_credentials,
						vault_ids: ext.vault_ids,
						lineage_id: meta.lineageId,
						ref_name: refName,
						parent_session_id: sessionId,
						...(headCommitId === undefined ? {} : { head_commit_id: headCommitId }),
					})
				}
				// A parent that ended before its subagent opened could not archive it.
				const parentNow = yield* parent.getSnapshot()
				if (parentNow === null || !isRunningTurn(parentNow, turn)) {
					if (existing === null || existing.turn === 0) {
						yield* runner.archiveSession(childId, workspaceId)
					}
					return failed(TURN_ENDED)
				}
				const person = yield* parent.getTurnActor(turn)
				// Also when the session was there: an earlier try of this call may have ended before it sent the task.
				const sent = yield* runner.sendUserMessage({
					session_id: childId,
					workspace_id: workspaceId,
					text: request.task,
					event_id: `${SUBAGENT_TASK_PREFIX}${taskId}`,
					...(person === null ? {} : { started_for: person }),
					traceparent: yield* traceparent,
				})
				if (sent.status !== "ok") {
					return failed(
						sent.status === "terminated"
							? `Subagent ${childId} ended before it got its task. Start another with subagent_start.`
							: `Subagent ${childId} was created, but its first turn did not start: ${sent.status}. Send it the task later with subagent_message; another subagent_start makes a second subagent.`,
					)
				}
				return {
					...answered(
						`Started subagent ${childId}. ${startedWith} Read it with subagent_read, wait for it with subagent_wait.`,
					),
					subagent_session_id: childId,
				}
			}
			case "list": {
				if (children.length === 0) {
					return answered("This session has started no subagents.")
				}
				const lines = yield* Effect.forEach(children, (child) => describe(child.sessionId))
				return answered(lines.join("\n"))
			}
			case "read": {
				if (childOf(request.subagent_id) === undefined) {
					return unknownChild(request.subagent_id)
				}
				const page = yield* sessions.forSession(request.subagent_id).listEvents({
					afterSeq: request.after_seq ?? 0,
					limit: MAX_READ_EVENTS,
				})
				const status = yield* describe(request.subagent_id)
				const lines = page.data.map(eventText)
				return answered(
					[
						status,
						...lines,
						page.hasMore
							? `More events follow; read again with after_seq ${page.data.at(-1)?.seq ?? 0}.`
							: "",
					]
						.filter((line) => line.length > 0)
						.join("\n"),
				)
			}
			case "message": {
				if (childOf(request.subagent_id) === undefined) {
					return unknownChild(request.subagent_id)
				}
				const person = yield* parent.getTurnActor(turn)
				yield* parent.recordSubagentSession(request.subagent_id, turn)
				const sent = yield* runner.sendUserMessage({
					session_id: SessionId.make(request.subagent_id),
					workspace_id: workspaceId,
					text: request.text,
					event_id: subagentMessageId(turn, taskId),
					...(person === null ? {} : { started_for: person }),
					traceparent: yield* traceparent,
				})
				return sent.status === "ok"
					? answered(
							sent.started
								? `Sent; subagent ${request.subagent_id} started turn ${sent.turn} with it.`
								: `Sent; subagent ${request.subagent_id} reads it after its current model call.`,
						)
					: failed(`The message was not delivered: ${sent.status}.`)
			}
			case "diff":
			case "merge": {
				if (childOf(request.subagent_id) === undefined) {
					return unknownChild(request.subagent_id)
				}
				const child = yield* sessions.forSession(request.subagent_id).getSnapshot()
				if (child === null || child.details.deleted || child.meta.lineageId !== meta.lineageId) {
					return failed(`The workspace of subagent ${request.subagent_id} is gone.`)
				}
				return {
					...answered(
						child.state.status === "running"
							? `Subagent ${request.subagent_id} is still running, so this covers only what it had saved by its last ended turn.`
							: "",
					),
					workspace: { subagent_id: request.subagent_id, ref_name: child.meta.refName },
				}
			}
			case "stop": {
				if (childOf(request.subagent_id) === undefined) {
					return unknownChild(request.subagent_id)
				}
				const stopped = yield* runner.sendUserInterrupt({
					session_id: SessionId.make(request.subagent_id),
					workspace_id: workspaceId,
					event_id: `subagent_stop_${turn}_${taskId}`,
				})
				return stopped.status === "ok"
					? answered(`Subagent ${request.subagent_id} is stopped.`)
					: failed(`Subagent ${request.subagent_id} could not be stopped: ${stopped.status}.`)
			}
			case "wait": {
				const missing = request.subagent_ids.filter((id) => childOf(id) === undefined)
				if (missing.length > 0) {
					return unknownChild(missing.join(", "))
				}
				const deadline = Duration.seconds(request.timeout_seconds ?? DEFAULT_SUBAGENT_WAIT_SECONDS)
				const results = yield* Effect.forEach(
					request.subagent_ids,
					(id) =>
						Effect.gen(function* () {
							const view = yield* runner.getSession(id, workspaceId)
							if (view === null) {
								return `${id}: gone`
							}
							const settled =
								view.status === "running"
									? yield* runner.waitForTurnSettlement(id, view.turn, deadline)
									: { settled: true, snapshot: view }
							if (!settled.settled) {
								return `${id}: still running`
							}
							const answer = yield* lastAnswer(id)
							return `${id}: ${statusText(settled.snapshot)}\n${answer}`
						}),
					{ concurrency: "unbounded" },
				)
				return answered(results.join("\n\n"))
			}
		}
	}).pipe(Effect.catchTag("WorkspaceModelUnset", ({ message }) => Effect.succeed(failed(message))))
