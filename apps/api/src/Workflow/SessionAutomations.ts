import {
	AutomationId,
	AutomationName,
	SessionAutomationCustody,
	decodeGraph,
	encodeGraph,
	graphProblems,
	automationScheduleProblem,
	publicSchedule,
	scheduleFromPublic,
	sessionAutomationGraphProblems,
	upcomingOccurrences,
} from "@checkfu/domain/Automation"
import { ARCHIVED, LISTED } from "@checkfu/domain/Listing"
import {
	decodeSessionOverrides,
	sessionToolConfiguration,
	submittedSessionEventId,
} from "@checkfu/domain/Session"
import type { SessionId } from "@checkfu/domain/Session"
import {
	AutomationGraph,
	AutomationSchedule,
	SESSION_AUTOMATION_MCP_SERVER,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { AutomationCapacityScope } from "../Http/AutomationCapacityScope.ts"
import { createIdentity } from "../Http/ResourceCreation.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { buildSessionViewSnapshot } from "../Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import {
	tenantAgentHeadToVersionSnapshot,
	tenantAgentVersionToSnapshot,
} from "../Tenant/TenantResourceHelpers.ts"
import { AutomationClient } from "./AutomationClient.ts"
import {
	encodeAutomationScheduleJson,
	makeAutomationListingRow,
	parseAutomationScheduleJson,
} from "./AutomationRunExecutor.ts"
import { isSessionAutomationConnector } from "./SessionAutomationConnector.ts"
import {
	sessionAutomationScriptTool,
	sessionAutomationToolProblems,
} from "./SessionAutomationPermissions.ts"

const MAX_SESSION_AUTOMATIONS = 3
const MAX_LIVE_AUTOMATIONS = 100
const CREATE_CMD_KEY = "$internal:create_cmd"
const AWAITING_RECEIPT_KEY = "$internal:awaiting_receipt"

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
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const automations = yield* AutomationClient
	const digest = yield* Digest.Digest
	const random = yield* SecureRandom.SecureRandom
	const credentialAvailable = yield* makeWorkspaceCredentialCheck
	const custody = yield* SessionAutomationCustody

	const recordReceiptEvents = (
		sessionId: SessionId,
		turn: number,
		automationId: AutomationId,
		name: string,
	) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			yield* stub.appendEvent({
				eventId: submittedSessionEventId(sessionId, `followup-use:${automationId}`),
				turn,
				type: "agent.mcp_tool_use",
				payload: {
					type: "agent.mcp_tool_use",
					id: automationId,
					tool_use_id: automationId,
					name: "create_follow_up",
					mcp_server_name: SESSION_AUTOMATION_MCP_SERVER.name,
					input: { name },
					evaluated_permission: "allow",
				},
			})
			yield* stub.appendEvent({
				eventId: submittedSessionEventId(sessionId, `followup-res:${automationId}`),
				turn,
				type: "agent.mcp_tool_result",
				payload: {
					type: "agent.mcp_tool_result",
					mcp_tool_use_id: automationId,
					tool_use_id: automationId,
					content: [{ type: "text", text: automationId }],
					is_error: false,
				},
			})
		})

	const authorize = Effect.fn(function* (sessionId: SessionId, turn: number) {
		const stub = sessions.forSession(sessionId)
		const meta = yield* stub.getMeta().pipe(Effect.catchDefect(() => Effect.succeed(null)))
		if (meta === null) {
			return yield* refused("The Session turn is no longer running.")
		}
		const [state, details] = yield* Effect.all([stub.getState(), stub.getDetails()])
		if (
			details.deleted ||
			details.archived ||
			state.status !== "running" ||
			state.turn !== turn ||
			details.interrupted
		) {
			return yield* refused("The Session turn is no longer running.")
		}
		const workspaceId = WorkspaceId.make(meta.tenantId)
		const owner = buildSessionViewSnapshot(meta, state, details)
		const tenant = tenants.forTenant(workspaceId)
		const agent = yield* tenant.getAgentV2(meta.agentId)
		if (agent === null || agent.status !== "active" || agent.workspace_id !== workspaceId) {
			return yield* refused("The Session's Agent is unavailable.")
		}
		const pinned =
			meta.agentVersion === agent.version
				? tenantAgentHeadToVersionSnapshot(agent)
				: yield* Effect.map(tenant.getAgentVersionV2(meta.agentId, meta.agentVersion), (ver) =>
						ver === null ? null : tenantAgentVersionToSnapshot(ver),
					)
		if (pinned === null || !pinned.mcp_servers.some(isSessionAutomationConnector)) {
			return yield* refused("The Agent has not enabled scheduled Session follow-ups.")
		}
		const effective = sessionToolConfiguration(pinned, decodeSessionOverrides(owner.overrides))
		if (!effective.mcp_servers.some(isSessionAutomationConnector)) {
			return yield* refused("The Session has disabled scheduled follow-ups.")
		}
		return { owner, pinned, effective, workspaceId }
	})

	const ownedAutomation = Effect.fn(function* (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		id: AutomationId,
	) {
		const stub = automations.forAutomation(id)
		const [config, details, awaitingReceipt] = yield* Effect.all([
			stub.getConfig(),
			stub.getDetails(),
			stub.getPollingCursor(AWAITING_RECEIPT_KEY),
		])
		if (
			config === null ||
			config.tenantId !== workspaceId ||
			details.parent_session_id !== sessionId
		) {
			return yield* refused("This Session did not create that follow-up.")
		}
		return { config, details, awaitingReceipt: awaitingReceipt === "1" }
	})

	const invoke = Effect.fn(function* (
		sessionId: SessionId,
		turn: number,
		name: SessionAutomationToolName,
		input: unknown,
	): Effect.fn.Return<Schema.JsonObject, SessionAutomationToolRefused> {
		const { owner, pinned, effective, workspaceId } = yield* authorize(sessionId, turn)
		const tenant = tenants.forTenant(workspaceId)
		switch (name) {
			case "list_follow_ups": {
				yield* Schema.decodeUnknownEffect(ListFollowUps)(input).pipe(Effect.mapError(invalid))
				const rows = yield* tenant.pageListingRows(
					{
						kind: "automation",
						workspace_id: workspaceId,
						include_archived: false,
						agent_id: null,
						session_id: sessionId,
						order: "asc",
					},
					undefined,
					100,
				)
				const data: Array<Schema.JsonObject> = []
				for (const row of rows) {
					const id = AutomationId.make(row.id)
					const stub = automations.forAutomation(id)
					const [config, details, awaitingReceipt] = yield* Effect.all([
						stub.getConfig(),
						stub.getDetails(),
						stub.getPollingCursor(AWAITING_RECEIPT_KEY),
					])
					if (
						config === null ||
						config.tenantId !== workspaceId ||
						config.status === "archived" ||
						details.parent_session_id !== sessionId ||
						awaitingReceipt === "1"
					) {
						continue
					}
					const schedule = parseAutomationScheduleJson(details.schedule_json)
					data.push({
						id,
						name: config.name,
						status: config.status,
						schedule: publicSchedule(schedule),
					})
				}
				return {
					session_id: sessionId,
					data,
				}
			}
			case "get_follow_up": {
				const { automation_id } = yield* Schema.decodeUnknownEffect(FollowUpId)(input).pipe(
					Effect.mapError(invalid),
				)
				const { config, details, awaitingReceipt } = yield* ownedAutomation(
					sessionId,
					workspaceId,
					automation_id,
				)
				if (awaitingReceipt) {
					return yield* refused(
						"The follow-up is still being confirmed. Retry creation with the same idempotency key.",
					)
				}
				const schedule = parseAutomationScheduleJson(details.schedule_json)
				return {
					id: automation_id,
					name: config.name,
					status: config.status,
					schedule: publicSchedule(schedule),
					workflow: Option.getOrNull(decodeGraph(config.graphJson || undefined)),
				}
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
				const { config, details } = yield* ownedAutomation(sessionId, workspaceId, automation_id)
				if (config.status !== "archived") {
					const nowMs = yield* Clock.currentTimeMillis
					const stub = automations.forAutomation(automation_id)
					yield* stub.upsertConfig({
						automationId: config.automationId,
						tenantId: config.tenantId,
						name: config.name,
						status: "archived",
						graphJson: config.graphJson,
						maxConcurrency: config.maxConcurrency,
						reuseKey: config.reuseKey,
						scheduleCron: config.scheduleCron,
					})
					yield* stub.patchDetails({ archived_at: nowMs })
					yield* tenant
						.recordListingRows(
							[
								makeAutomationListingRow({
									id: automation_id,
									workspace_id: workspaceId,
									created_at: config.createdAt,
									name: config.name,
									revision: details.revision,
									agent_id: details.agent_id === "" ? null : details.agent_id,
									status: ARCHIVED,
									parent_session_id: sessionId,
								}),
							],
							[],
						)
						.pipe(Effect.ignore)
				}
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
				const scheduleProblem = automationScheduleProblem(
					schedule,
					graph,
					yield* Clock.currentTimeMillis,
				)
				if (scheduleProblem !== null) {
					return yield* refused(scheduleProblem)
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
				const commandId = identity.options?.commandId ?? ""
				const autoStub = automations.forAutomation(automation_id)
				const [existingConfig, existingDetails, storedCmd, awaitingReceipt] = yield* Effect.all([
					autoStub.getConfig(),
					autoStub.getDetails(),
					autoStub.getPollingCursor(CREATE_CMD_KEY),
					autoStub.getPollingCursor(AWAITING_RECEIPT_KEY),
				])
				if (existingConfig !== null) {
					if (
						existingConfig.tenantId !== workspaceId ||
						existingDetails.parent_session_id !== sessionId ||
						(commandId !== "" && storedCmd !== null && storedCmd !== commandId)
					) {
						return yield* refused(
							"This idempotency key already has a follow-up. Retry with the original arguments.",
						)
					}
					if (awaitingReceipt === "1") {
						if (custody === null) {
							return yield* refused(
								"The follow-up could not be confirmed. Retry using the same idempotency key.",
							)
						}
						if (existingConfig.status === "archived") {
							return yield* refused("The follow-up Session is no longer available.")
						}
						const confirmed = yield* custody.confirm({
							automationId: automation_id,
							sessionId,
							workspaceId,
							name: requested.name,
						})
						if (confirmed === "ended") {
							return yield* refused("The follow-up workspace is no longer available.")
						}
						if (confirmed === "unavailable") {
							return yield* refused(
								"The follow-up could not be confirmed. Retry using the same idempotency key.",
							)
						}
						yield* autoStub.setPollingCursor(AWAITING_RECEIPT_KEY, "0")
						yield* recordReceiptEvents(sessionId, turn, automation_id, requested.name)
					}
					const refreshedConfig = yield* autoStub.getConfig()
					return {
						id: automation_id,
						session_id: sessionId,
						status: refreshedConfig?.status ?? existingConfig.status,
					}
				}

				// Enforce per-session live follow-up limit
				const ownedRows = yield* tenant.pageListingRows(
					{
						kind: "automation",
						workspace_id: workspaceId,
						include_archived: false,
						agent_id: null,
						session_id: sessionId,
						order: "asc",
					},
					undefined,
					MAX_SESSION_AUTOMATIONS + 1,
				)
				if (ownedRows.length >= MAX_SESSION_AUTOMATIONS) {
					return yield* refused(
						`A Session can own up to ${MAX_SESSION_AUTOMATIONS} live follow-ups.`,
					)
				}

				// Enforce workspace automation capacity limit (honoring AutomationCapacityScope if set)
				const capacityScope = yield* AutomationCapacityScope
				const liveCount =
					capacityScope.archiveInventory !== undefined
						? ((yield* capacityScope.archiveInventory)?.length ?? 0)
						: (yield* tenant.pageListingRows(
								{
									kind: "automation",
									workspace_id: workspaceId,
									include_archived: false,
									agent_id: null,
									order: "asc",
								},
								undefined,
								MAX_LIVE_AUTOMATIONS + 1,
							)).length
				if (liveCount >= MAX_LIVE_AUTOMATIONS) {
					return yield* refused("The workspace Automation limit is reached.")
				}

				const scheduleJson = encodeAutomationScheduleJson(schedule)
				const created = yield* autoStub.upsertConfig({
					automationId: automation_id,
					tenantId: workspaceId,
					name: requested.name,
					status: "active",
					graphJson: graph,
					scheduleCron: schedule.type === "cron" ? schedule.expression : null,
				})
				yield* autoStub.patchDetails({
					description: null,
					agent_id: "",
					agent_version: 0,
					environment_id: "",
					text: "",
					schedule_json: scheduleJson,
					polling_json: null,
					platform_config_json: null,
					session_inputs_json: "{}",
					metadata_json: "{}",
					parent_session_id: sessionId,
					runs_count: 0,
					revision: 1,
					pause_reason: null,
					archived_at: null,
				})
				yield* autoStub.recordVersion({
					version: 1,
					name: requested.name,
					description: null,
					agent_id: "",
					agent_version: 0,
					environment_id: "",
					text: "",
					schedule_json: scheduleJson,
					graph_json: graph,
					polling_json: null,
					platform_config_json: null,
					session_inputs_json: "{}",
				})
				if (commandId !== "") {
					yield* autoStub.setPollingCursor(CREATE_CMD_KEY, commandId)
				}
				if (custody !== null) {
					yield* autoStub.setPollingCursor(AWAITING_RECEIPT_KEY, "1")
				}
				yield* tenants.directory.registerAutomationDirectory(automation_id, workspaceId)
				yield* tenant
					.recordListingRows(
						[
							makeAutomationListingRow({
								id: automation_id,
								workspace_id: workspaceId,
								created_at: created.createdAt,
								name: requested.name,
								revision: 1,
								agent_id: null,
								status: LISTED,
								parent_session_id: sessionId,
							}),
						],
						[],
					)
					.pipe(Effect.ignore)

				const nowMs = yield* Clock.currentTimeMillis
				const nextDue =
					schedule.type === "cron"
						? upcomingOccurrences(schedule.expression, schedule.timezone, nowMs, 1)[0]
						: schedule.at > nowMs
							? schedule.at
							: undefined
				if (nextDue !== undefined) {
					yield* autoStub.armNextSchedule(nextDue).pipe(Effect.ignore)
				}

				if (custody !== null) {
					const confirmed = yield* custody.confirm({
						automationId: automation_id,
						sessionId,
						workspaceId,
						name: requested.name,
					})
					if (confirmed === "ended") {
						return yield* refused("The follow-up workspace is no longer available.")
					}
					if (confirmed === "unavailable") {
						return yield* refused(
							"The follow-up could not be confirmed. Retry using the same idempotency key.",
						)
					}
					yield* autoStub.setPollingCursor(AWAITING_RECEIPT_KEY, "0")
				}
				yield* recordReceiptEvents(sessionId, turn, automation_id, requested.name)

				const finalConfig = yield* autoStub.getConfig()
				return { id: automation_id, session_id: sessionId, status: finalConfig?.status ?? "active" }
			}
		}
	})

	return { authorize, invoke }
})
