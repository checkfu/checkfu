import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { AdmitSessionAutomation } from "@checkfu/domain/Automation/AdmitSessionAutomation.command"
import { AdmitSessionAutomationDecision } from "@checkfu/domain/Automation/AdmitSessionAutomation.decision"
import { ArchiveAutomation } from "@checkfu/domain/Automation/ArchiveAutomation.command"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import type { AutomationState } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationName } from "@checkfu/domain/Automation/AutomationTypes"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import { decodeGraph, encodeGraph, graphProblems } from "@checkfu/domain/Automation/Graph"
import { publicSchedule, scheduleFromPublic } from "@checkfu/domain/Automation/Schedule"
import {
	ConfirmSessionAutomation,
	ConfirmSessionAutomationDecision,
} from "@checkfu/domain/Automation/ConfirmSessionAutomation.decision"
import { sessionAutomationGraphProblems } from "@checkfu/domain/Automation/SessionAutomationGraph"
import { SessionAutomationCustody } from "@checkfu/domain/Automation/SessionAutomationCustody"
import {
	sessionAutomationIds,
	SessionAutomationSlots,
} from "@checkfu/domain/Automation/SessionAutomationSlots.aggregate"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import {
	decodeSessionOverrides,
	sessionToolConfiguration,
} from "@checkfu/domain/Session/SessionRuntime"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { AutomationGraph, AutomationSchedule, DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { AutomationCapacityScope } from "../Http/AutomationCapacityScope.ts"
import { createIdentity } from "../Http/ResourceCreation.ts"
import { isSessionAutomationConnector } from "./SessionAutomationConnector.ts"
import {
	sessionAutomationScriptTool,
	sessionAutomationToolProblems,
} from "./SessionAutomationPermissions.ts"

const FollowUpId = Schema.Struct({ automation_id: AutomationId })
const FollowUpKey = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
	Schema.isPattern(/^[A-Za-z0-9_-]+$/u),
)
const CreateFollowUp = Schema.Struct({
	idempotency_key: FollowUpKey,
	name: AutomationName,
	schedule: AutomationSchedule,
	...AutomationGraph.fields,
})
const ListFollowUps = Schema.Struct({})
const ToolName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const ResolveFollowUpTool = Schema.Struct({ toolset: ToolName, name: ToolName })

export const SESSION_AUTOMATION_TOOLS = {
	list_follow_ups: {
		input: ListFollowUps,
		description: "List this Session's active scheduled follow-ups and return this Session's ID.",
		readOnly: true,
	},
	get_follow_up: {
		input: FollowUpId,
		description: "Read one follow-up created by this Session, including its saved workflow.",
		readOnly: true,
	},
	resolve_follow_up_tool: {
		input: ResolveFollowUpTool,
		description:
			"Get the target and Vault references for an automatically allowed MCP tool or OpenAPI operation already configured on this Session. Use the returned object in a code node's tools map.",
		readOnly: true,
	},
	create_follow_up: {
		input: CreateFollowUp,
		description:
			"Create a scheduled workflow with code, if, a single message to this Session, and optional end nodes. List follow-ups for the Session ID and resolve any script tools before creating. Reuse the same idempotency key when retrying.",
		readOnly: false,
	},
	archive_follow_up: {
		input: FollowUpId,
		description: "Archive a follow-up created by this Session and stop its schedule.",
		readOnly: false,
	},
} as const

export type SessionAutomationToolName = keyof typeof SESSION_AUTOMATION_TOOLS

export class SessionAutomationToolRefused extends Data.TaggedError("SessionAutomationToolRefused")<{
	readonly message: string
}> {}

const refused = (message: string) => new SessionAutomationToolRefused({ message })

const invalid = () => refused("The follow-up arguments could not be read.")

export const makeSessionAutomations = Effect.gen(function* () {
	const agents = yield* Agent
	const versions = yield* AgentVersionByNumberView
	const sessions = yield* Session
	const sessionViews = yield* SessionView
	const automations = yield* Automation
	const views = yield* AutomationView
	const ownership = yield* SessionAutomationSlots
	const admission = yield* AdmitSessionAutomationDecision
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom
	const credentialAvailable = yield* makeWorkspaceCredentialCheck
	const custody = yield* SessionAutomationCustody
	const receipts = yield* ConfirmSessionAutomationDecision

	const authorize = Effect.fn(function* (sessionId: SessionId, turn: number) {
		const running = yield* sessions.get(sessionId)
		if (running._tag !== "Running" || running.turn !== turn || running.interrupted) {
			return yield* refused("The Session turn is no longer running.")
		}
		const owner = Option.getOrNull(
			yield* sessionViews
				.get(Session.ref(sessionId))
				.pipe(Effect.catchTag("ConsistencyTimeout", () => Effect.succeedNone)),
		)
		if (owner === null || owner.workspace_id !== running.workspace_id) {
			return yield* refused("The Session configuration could not be read.")
		}
		const agent = yield* agents.get(AgentId.make(owner.agent_id))
		if (agent.status !== "active" || agent.workspace_id !== running.workspace_id) {
			return yield* refused("The Session's Agent is unavailable.")
		}
		const pinned = Option.getOrNull(
			yield* versions
				.get(agentVersionLookupKey(owner.agent_id, owner.agent_version))
				.pipe(Effect.catchTag("ConsistencyTimeout", () => Effect.succeedNone)),
		)
		if (pinned === null || !pinned.mcp_servers.some(isSessionAutomationConnector)) {
			return yield* refused("The Agent has not enabled scheduled Session follow-ups.")
		}
		const effective = sessionToolConfiguration(pinned, decodeSessionOverrides(owner.overrides))
		if (!effective.mcp_servers.some(isSessionAutomationConnector)) {
			return yield* refused("The Session has disabled scheduled follow-ups.")
		}
		return { owner, pinned, effective, workspaceId: running.workspace_id }
	})

	const ownedState = Effect.fn(function* (
		sessionId: SessionId,
		workspaceId: string,
		id: AutomationId,
	) {
		const automation = yield* automations.get(id)
		if (
			automation.creator_session_id !== sessionId ||
			automation.workspace_id !== workspaceId ||
			automation.status === ""
		) {
			return yield* refused("This Session did not create that follow-up.")
		}
		return automation
	})

	const followUpView = Effect.fn(function* (
		id: AutomationId,
		workspaceId: string,
		automation: AutomationState,
	) {
		if (automation.awaiting_session_receipt === true) {
			return yield* refused(
				"The follow-up is still being confirmed. Retry creation with the same idempotency key.",
			)
		}
		const view = yield* views
			.waitFor(
				Automation.ref(id),
				{ revision: { gte: automation.revision } },
				{ timeout: "5 seconds" },
			)
			.pipe(Effect.catchTag("WaitTimeout", () => Effect.succeed(null)))
		if (view === null) {
			return yield* refused("The follow-up is still being recorded; read it again shortly.")
		}
		if (view.workspace_id !== workspaceId) {
			return yield* refused("This Session did not create that follow-up.")
		}
		return {
			id,
			name: view.name,
			status: automation.status,
			schedule: publicSchedule(view.schedule),
			graph: view.graph,
		}
	})

	const invoke = Effect.fn(function* (
		sessionId: SessionId,
		turn: number,
		name: SessionAutomationToolName,
		input: unknown,
	): Effect.fn.Return<Schema.JsonObject, SessionAutomationToolRefused> {
		const { owner, pinned, effective, workspaceId } = yield* authorize(sessionId, turn)
		switch (name) {
			case "list_follow_ups": {
				yield* Schema.decodeUnknownEffect(ListFollowUps)(input).pipe(Effect.mapError(invalid))
				const slots = yield* ownership.get(sessionId)
				const rows = yield* Effect.forEach(sessionAutomationIds(slots), (id) =>
					Effect.gen(function* () {
						const state = yield* ownedState(sessionId, workspaceId, id)
						if (state.status === "archived" || state.awaiting_session_receipt === true) {
							return null
						}
						return yield* followUpView(id, workspaceId, state)
					}),
				)
				return {
					session_id: sessionId,
					data: rows
						.filter((row) => row !== null)
						.map(({ id, name, status, schedule }) => ({
							id,
							name,
							status,
							schedule,
						})),
				}
			}
			case "get_follow_up": {
				const { automation_id } = yield* Schema.decodeUnknownEffect(FollowUpId)(input).pipe(
					Effect.mapError(invalid),
				)
				const state = yield* ownedState(sessionId, workspaceId, automation_id)
				const { graph, ...result } = yield* followUpView(automation_id, workspaceId, state)
				return { ...result, workflow: Option.getOrNull(decodeGraph(graph)) }
			}
			case "resolve_follow_up_tool": {
				const requested = yield* Schema.decodeUnknownEffect(ResolveFollowUpTool)(input).pipe(
					Effect.mapError(invalid),
				)
				const binding = owner.mcp_server_credentials.find(
					(entry) => entry.mcp_server_name === requested.toolset,
				)
				const tool =
					binding === undefined
						? undefined
						: sessionAutomationScriptTool(pinned, effective, binding, requested.name)
				if (tool === undefined || !(yield* credentialAvailable(workspaceId, tool))) {
					return yield* refused(
						"This Session has no available Vault credential for that automatically allowed tool.",
					)
				}
				return tool
			}
			case "archive_follow_up": {
				const { automation_id } = yield* Schema.decodeUnknownEffect(FollowUpId)(input).pipe(
					Effect.mapError(invalid),
				)
				yield* ownedState(sessionId, workspaceId, automation_id)
				yield* automations
					.send(new ArchiveAutomation({ automation_id }))
					.pipe(Effect.mapError(() => refused("The follow-up could not be archived.")))
				return { id: automation_id, status: "archived" }
			}
			case "create_follow_up": {
				const requested = yield* Schema.decodeUnknownEffect(CreateFollowUp)(input).pipe(
					Effect.mapError(invalid),
				)
				const workflow = { start: requested.start, nodes: requested.nodes }
				const problems = [
					...graphProblems(workflow),
					...sessionAutomationGraphProblems(workflow, sessionId),
					...sessionAutomationToolProblems(
						workflow,
						pinned,
						effective,
						owner.mcp_server_credentials,
					),
				]
				if (problems.length > 0) {
					return yield* refused(problems[0] ?? "The workflow is invalid.")
				}
				const schedule = scheduleFromPublic(requested.schedule)
				const graph = encodeGraph(workflow)
				if (graph === undefined || schedule === null) {
					return yield* invalid()
				}
				for (const node of Object.values(workflow.nodes)) {
					if (node.type !== "code") {
						continue
					}
					for (const credential of Object.values(node.tools ?? {})) {
						if (!(yield* credentialAvailable(workspaceId, credential))) {
							return yield* refused("A follow-up tool's Vault credential is unavailable.")
						}
					}
				}
				const identity = yield* createIdentity(digest, random, {
					resource: "automation",
					key: requested.idempotency_key,
					scope: ["session-follow-up", workspaceId, sessionId],
					body: { name: requested.name, schedule, graph },
				})
				const automation_id = AutomationId.make(identity.id)
				const { capacityId } = yield* AutomationCapacityScope
				const existing = yield* automations.get(automation_id)
				// Keep the original command shape when the host was enabled after this ID was created.
				const deferReceipt =
					existing.awaiting_session_receipt !== undefined ||
					(existing.status === "" && custody !== null)
				if (existing.awaiting_session_receipt === true && custody === null) {
					return yield* refused(
						"The follow-up could not be confirmed. Retry using the same idempotency key.",
					)
				}
				const command = new AdmitSessionAutomation({
					automation_id,
					session_id: sessionId,
					turn,
					capacity_id:
						capacityId ??
						(workspaceId === DEFAULT_WORKSPACE_ID ? AUTOMATION_CAPACITY : workspaceId),
					name: requested.name,
					schedule,
					graph,
					...(deferReceipt ? { defer_receipt: true } : {}),
				})
				const read = ownedState(sessionId, workspaceId, automation_id)
				return yield* admission.send(command, identity.options).pipe(
					Effect.andThen(read),
					// A hosted retry with the original arguments uses the durable decision receipt.
					Effect.catchTag("AutomationAlreadyExists", () =>
						read.pipe(
							Effect.filterOrFail(
								(state) => state.awaiting_session_receipt === undefined,
								() =>
									refused(
										"This idempotency key already has a follow-up. Retry with the original arguments.",
									),
							),
						),
					),
					Effect.mapError((error) => {
						if (error._tag === "SessionAutomationToolRefused") {
							return error
						}
						switch (error._tag) {
							case "SessionAutomationUnavailable":
								return refused("The Session turn is no longer running.")
							case "SessionAutomationLimitReached":
								return refused(`A Session can own up to ${error.limit} live follow-ups.`)
							case "AutomationLimitReached":
								return refused("The workspace Automation limit is reached.")
							case "AutomationScheduleUnusable":
								return refused("Use a valid cron or one-time schedule.")
							default:
								return refused("The follow-up workflow could not be saved.")
						}
					}),
					Effect.flatMap((state) =>
						Effect.gen(function* () {
							if (state.awaiting_session_receipt !== true || custody === null) {
								return state
							}
							if (state.status === "archived") {
								return yield* refused("The follow-up Session is no longer available.")
							}
							const owner = yield* custody.confirm({
								automationId: automation_id,
								sessionId,
								workspaceId,
								name: requested.name,
							})
							if (owner === "ended") {
								return yield* refused("The follow-up workspace is no longer available.")
							}
							if (owner === "unavailable") {
								return yield* refused(
									"The follow-up could not be confirmed. Retry using the same idempotency key.",
								)
							}
							yield* receipts
								.send(
									new ConfirmSessionAutomation({
										automation_id,
										session_id: sessionId,
										name: requested.name,
									}),
								)
								.pipe(
									Effect.catchTag("SessionAutomationUnavailable", () =>
										Effect.fail(refused("The follow-up Session is no longer available.")),
									),
								)
							return yield* read
						}),
					),
					Effect.map(({ status }) => ({ id: automation_id, session_id: sessionId, status })),
				)
			}
		}
	})

	return { authorize, invoke }
})
