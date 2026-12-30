import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import type { TenantAutomationResourceClaimResult } from "../Tenant/TenantResourceStore.ts"
import {
	answerDecision,
	AutomationId,
	DEFAULT_DECIDE_MODEL,
	DEFAULT_GRAPH,
	Judgment,
	MAX_AUTOMATION_DELIVERY_BODY_LENGTH,
	NO_SESSION_INPUTS,
	PAUSED_MANUALLY,
	SCHEDULE_EXHAUSTED,
	WorkflowOutputs,
	automationRunId,
	automationRunPosition,
	automationWaitDeadline,
	calibrateDecision,
	criteriaArtifactRead,
	decodeAutomationPolling,
	decodeGraph,
	encodeAutomationPolling,
	encodePlatformAutomationConfig,
	hasAutomationSessionInputs,
	hasWorkflowTemplateReference,
	absentReferences,
	automationScheduleProblem,
	isWorkflowResource,
	overrideAutomationSessionInputs,
	questionExits,
	renderTemplate,
	runProbabilities,
	scheduleFromPublic,
	sessionIdOfNextRun,
	triggerContext,
} from "@checkfu/domain/Automation"
import type {
	AutomationDelivery,
	AutomationGraph,
	AutomationSessionInputs,
} from "@checkfu/domain/Automation"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { containsListingTime, listingCursor, parseListingCursor } from "@checkfu/domain/Listing"
import type { ListingEntry } from "@checkfu/domain/Listing"
import { EMPTY_RESOURCE_METADATA, encodeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import { SessionId } from "@checkfu/domain/Session"
import { automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Iterable from "effect/Iterable"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import { budgetRefusalStatus, makeBudgetedJudgment } from "../Judgment/BudgetedJudgment.ts"
import { SystemOneJudgmentLive } from "../Judgment/SystemOne.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { profileVersion } from "./AgentProfiles.ts"
import { TenantClient, keepFile } from "../Tenant/TenantClient.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import {
	decisionAnswersKey,
	parseDecisionAnswers,
	parseDecisionLabels,
} from "../Workflow/DecisionAnswers.ts"
import type { DecisionLabel } from "../Workflow/DecisionAnswers.ts"
import {
	CREATE_CMD_KEY,
	RUN_IDEM_KEY,
	RUN_WITH_INPUT_SCOPE,
	runInputFingerprint,
	encodeAutomationScheduleJson,
	parseAutomationScheduleJson,
	parseRunOutcome,
	openWaitOf,
	parseRunPosition,
	parseRunProgress,
	parseRunRecovery,
	parseRunTrigger,
	readAutomationRecord,
	readAutomationStats,
	readAutomationUserState,
	resetAutomationUserState,
	storedTriggerContext,
	withoutRunContents,
	withoutStepContents,
	nodeVisitKey,
	withOpeningError,
} from "../Workflow/AutomationRunRecords.ts"
import { deterministicScheduleSlotId, withoutItemContents } from "../Workflow/AutomationStore.ts"
import {
	AUTOMATION_AT_CAPACITY,
	AutomationRunExecutor,
} from "../Workflow/AutomationRunExecutorService.ts"
import type { StartAutomationRunResult } from "../Workflow/AutomationRunExecutorService.ts"
import { runStanding, savedAnswer, waitRefusal } from "../Workflow/WaitRefusal.ts"
import {
	makeWorkflowResourceAccess,
	workflowResourceId,
} from "../Workflow/WorkflowResourceAccess.ts"
import { CheckfuApi } from "./Api.ts"
import type {
	AutomationRun,
	AutomationRunFirstTurn,
	CreateAutomationBody,
	CreateBatchRunBody,
	HandlerError,
	RestoreAutomationDraftBody,
	SaveAutomationDraftBody,
	UnpauseAutomationBody,
	UpdateAutomationBody,
} from "./Api.ts"
import { checkOutputSchema } from "./AgentToolInputs.ts"
import {
	AutomationDraftDefinition,
	draftDefinitionOfVersion,
	emptyDraft,
	parseStoredDraftEnvelope,
	savedDraft,
} from "./AutomationDrafts.ts"
import type { StoredDraftEnvelope } from "./AutomationDrafts.ts"
import {
	graphOf,
	graphOfSnapshot,
	requireJudgment,
	storedGraph,
	validateCatalogPoll,
	validateGraph,
	workflowCredentialValidation,
} from "./AutomationGraphValidation.ts"
import {
	RUN_HISTORY_BATCH_SIZE,
	RUN_HISTORY_MAX_BATCHES,
	automationVersionResource,
	present,
	presentAutomationRun,
	presentWithIncoming,
	queuedRun,
	retainedRunDelivery,
	runNumbers,
	runWait,
} from "./AutomationResources.ts"
import type { AutomationRecordData } from "./AutomationResources.ts"
import {
	agentOf,
	environmentOf,
	givesSessionInputs,
	isDefaultSessionInputs,
	requireBranchNames,
	sameSessionInputs,
	sessionInputsOf,
	sessionInputsOfSnapshot,
	storedSessionInputs,
	textOf,
} from "./AutomationSessionInputs.ts"
import { testAutomation, testAutomationTools } from "./AutomationTesting.ts"
import type { WorkflowResourceCheck } from "./AutomationTesting.ts"
import {
	handled,
	idempotentCommandId,
	rateLimited,
	reject,
	RetryHint,
	requireEmptyBody,
	rejectWorkspacePaused,
	reusedKey,
	rejectArchived,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { byResourceName, creationTimeRange, hydratePage, listPage } from "./Listing.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { requireMountScopes, requireScope } from "./ApiKeyAuth.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { makeSessionInputs } from "../Session/SessionInputs.ts"
import { settledVersion } from "../Session/UnpinnedVersion.ts"
import { sha256Hex } from "../Sha256Hex.ts"
import { announceSaved } from "../ResourceEvents.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const AutomationReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AutomationReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const MAX_DECISION_LABELS = 500
const CALIBRATION_GROUP = 20
const ASKING_AGAIN_NEEDS_WRITE =
	"Asking the decision model again needs automations:write; saved answers can be read with automations:read. A workspace member, admin or owner, or an API key with automations:write, can ask."
const BATCH_NODE = "batch"
const DONE_ITEMS_PAGE = 200

const AUTOMATION_LIMIT_MESSAGE =
	"The limit of automations is reached. Archive one to create another."

const draftChanged = reject(
	409,
	"The draft or the published workflow changed during this request. Read both and try again.",
)

const requireCurrentBase = (base: number, current: number) =>
	base === current
		? Effect.void
		: reject(
				409,
				`The published workflow is at revision ${current}, not ${base}. Compare it with the draft, then save or restore the draft with base_revision ${current}.`,
			)

const recoveryInProgress = () =>
	reject(409, "Wait for the recovery run to finish before deleting its source delivery.")

const rejectUnavailableReference = (status: 404 | 409, description: string) =>
	reject(status, description, {
		code: ERROR_CODES.automationReferenceUnavailable,
	})

const rejectUnusableSchedule = (problem: string) =>
	reject(400, problem, {
		code: ERROR_CODES.automationScheduleUnusable,
	})

interface StoredSamplePin {
	readonly revision: number
	readonly status: "empty" | "pinned"
	readonly run: number | null
}

const StoredSamplePinJson = Schema.fromJsonString(
	Schema.Struct({
		revision: Schema.optionalKey(Schema.Finite),
		status: Schema.optionalKey(Schema.Union([Schema.Literal("empty"), Schema.Literal("pinned")])),
		run: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	}),
)
const decodeSamplePin = Schema.decodeUnknownOption(StoredSamplePinJson)

const parseSamplePin = (raw: string | null): StoredSamplePin => {
	if (raw === null || raw === "") {
		return { revision: 0, status: "empty", run: null }
	}
	const parsed = decodeSamplePin(raw)
	if (Option.isNone(parsed)) {
		return { revision: 0, status: "empty", run: null }
	}
	const value = parsed.value
	const run = value.run ?? null
	return {
		revision: value.revision ?? 0,
		status: value.status === "pinned" && run !== null ? "pinned" : "empty",
		run,
	}
}

const RunIdempotencyRecordSchema = Schema.Struct({
	run: Schema.Finite,
	session_id: Schema.String,
	fingerprint: Schema.String,
})
type RunIdempotencyRecord = typeof RunIdempotencyRecordSchema.Type

const decodeRunIdempotencyMapJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Record(Schema.String, RunIdempotencyRecordSchema)),
)

const parseRunIdempotencyMap = (
	raw: string | null,
): Readonly<Record<string, RunIdempotencyRecord>> => {
	if (raw === null || raw === "") {
		return {}
	}
	return Option.getOrElse(decodeRunIdempotencyMapJson(raw), () => ({}))
}

/** A run opens its own session only when it reaches an agent node with no exits. */
const receipt = (id: AutomationId, graph: AutomationGraph, run: number) =>
	queuedRun(
		id,
		run,
		Object.values(graph.nodes).some((node) => node.type === "agent" && node.then === undefined)
			? sessionIdOfNextRun(id, run - 1)
			: null,
	)

const batchStep = (graph: AutomationGraph, requested: string | undefined) => {
	if (requested !== undefined) {
		return requested
	}
	const batches = Object.keys(graph.nodes).filter((id) => graph.nodes[id]?.type === "batch")
	return batches.length === 1 ? batches[0] : undefined
}

/** Another request can reach the run before the first one saves its receipt. */
const admittedRequest = (id: AutomationId, triggerJson: string) => {
	const trigger = parseRunTrigger(triggerJson)
	if (trigger === null) {
		return undefined
	}
	if (trigger.recovery !== undefined) {
		return trigger.recovery.run_id
	}
	if (trigger.rerun_of !== undefined) {
		return JSON.stringify([automationRunId(id, trigger.rerun_of), trigger.start_node])
	}
	return trigger.delivery?.body ?? "manual"
}

const decodeRunIdempotencyRecordJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(RunIdempotencyRecordSchema),
)

/** Each keyed run's record is its own row, so however many runs follow, a retry finds it. */
const runIdempotencyKey = (commandId: string): string => `${RUN_IDEM_KEY}:${commandId}`

const readRunIdempotency = (
	stub: { readonly getPollingCursor: (key: string) => Effect.Effect<string | null> },
	commandId: string,
): Effect.Effect<RunIdempotencyRecord | undefined> =>
	Effect.gen(function* () {
		const own = yield* stub.getPollingCursor(runIdempotencyKey(commandId))
		if (own !== null) {
			return Option.getOrUndefined(decodeRunIdempotencyRecordJson(own))
		}
		// Records written before each had its own row.
		return parseRunIdempotencyMap(yield* stub.getPollingCursor(RUN_IDEM_KEY))[commandId]
	})

const IdleTurnPayload = Schema.fromJsonString(
	Schema.Struct({
		stop_reason: Schema.Struct({ type: Schema.String }),
		interrupted_by_user: Schema.optionalKey(Schema.Boolean),
	}),
)
const decodeIdleTurnPayload = Schema.decodeUnknownOption(IdleTurnPayload)
const pausedTurn = (payloadJson: string): boolean =>
	Option.getOrUndefined(decodeIdleTurnPayload(payloadJson))?.stop_reason.type === "requires_action"

const decisionFeedbackKey = (id: AutomationId, node: string): string => `${id}:${node}`

export const AutomationsLive = HttpApiBuilder.group(CheckfuApi, "automations", (handlers) =>
	Effect.gen(function* () {
		const automations = yield* AutomationClient
		const executor = yield* AutomationRunExecutor
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
		const digest = yield* Digest.Digest
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		const publishAutomationEvent = (
			event_type: WebhookPublicationEventType,
			id: AutomationId,
			workspace_id: WorkspaceId,
			// Names the change; a transition that can repeat at the same revision is named by its time.
			change?: string,
		) =>
			webhookEvents === undefined
				? Effect.void
				: Effect.flatMap(Clock.currentTimeMillis, (occurred_at) =>
						announceSaved(webhookEvents.publish)({
							event_id: `evt_automation_${id}_${change ?? `${event_type.slice("automation.".length)}_${occurred_at}`}`,
							event_type,
							resource_type: "automation",
							resource_id: id,
							workspace_id,
							automation_id: id,
							occurred_at,
						}),
					)
		const random = yield* SecureRandom.SecureRandom
		const budgeted = makeBudgetedJudgment({ tenants, random, webhookEvents })
		const sessionInputs = yield* makeSessionInputs
		const canUseWorkflowResource = yield* makeWorkflowResourceAccess
		const checkWorkflowCredentials = workflowCredentialValidation(
			yield* makeWorkspaceCredentialCheck,
		)

		const checkWorkflowResources: WorkflowResourceCheck = Effect.fnUntraced(function* (
			graph: AutomationGraph,
			workspace: WorkspaceId,
		) {
			for (const [id, node] of Object.entries(graph.nodes)) {
				if (node.type === "batch" && node.output_schema !== undefined) {
					yield* checkOutputSchema(node.output_schema, `${id}: output_schema`)
				}
				const candidate = node.type === "each" ? node.do : node
				const source = node.type === "agent" ? node.criteria?.source : undefined
				const action = source === undefined ? candidate : criteriaArtifactRead(source)
				const branches =
					node.type === "parallel"
						? Object.entries(node.branches).flatMap(([name, branch]) =>
								"start" in branch ? [] : [[`${id}.${name}`, branch.automation_id] as const],
							)
						: action.type === "run"
							? [[id, action.automation_id] as const]
							: []
				for (const [step, childId] of branches) {
					const child = yield* automations.forAutomation(childId).getConfig()
					if (child === null || child.tenantId !== workspace || child.status === "archived") {
						return yield* reject(
							400,
							`${step}: choose an available child Automation in this workspace.`,
							{
								code: ERROR_CODES.automationGraphUnusable,
							},
						)
					}
				}
				if (!isWorkflowResource(action)) {
					continue
				}
				const resource = workflowResourceId(action)
				if (
					resource !== null &&
					!hasWorkflowTemplateReference(resource) &&
					!(yield* canUseWorkflowResource(workspace, action))
				) {
					return yield* reject(400, `${id}: choose an available resource in this workspace.`, {
						code: ERROR_CODES.automationGraphUnusable,
					})
				}
			}
		})

		const loadAutomation = (
			id: AutomationId,
			workspaceId?: WorkspaceId,
		): Effect.Effect<AutomationRecordData, HandlerError> =>
			Effect.gen(function* () {
				const ws = workspaceId ?? (yield* CurrentWorkspace)
				const { config, details, stats, awaitingReceipt } = yield* readAutomationRecord(
					automations.forAutomation(id),
				)
				if (config === null || config.tenantId !== ws || awaitingReceipt) {
					return yield* reject(404, `Automation ${id} not found.`, { resource_id: id })
				}
				return { config, details, stats }
			})

		const checkClaim = Effect.fnUntraced(function* (
			claimed: Exclude<TenantAutomationResourceClaimResult, { status: "ok" }>,
		) {
			switch (claimed.status) {
				case "at_capacity":
					return yield* reject(429, AUTOMATION_LIMIT_MESSAGE, {
						code: ERROR_CODES.automationCapacityReached,
					})
				case "stale":
					return yield* reject(409, "The automation changed.")
				case "agent_not_found":
					return yield* rejectUnavailableReference(404, `Agent ${claimed.id} not found.`)
				case "agent_archived":
					return yield* rejectUnavailableReference(409, `Agent ${claimed.id} is archived.`)
				case "environment_not_found":
					return yield* rejectUnavailableReference(404, "Environment does not exist.")
				case "environment_archived":
					return yield* rejectUnavailableReference(409, `Environment ${claimed.id} is archived.`)
				case "memory_store_not_found":
					return yield* rejectUnavailableReference(404, `Memory store ${claimed.id} not found.`)
				case "memory_store_archived":
					return yield* rejectUnavailableReference(409, `Memory store ${claimed.id} is archived.`)
				case "artifact_not_found":
					return yield* rejectUnavailableReference(404, `Artifact ${claimed.id} not found.`)
			}
		})

		const validateAgentAndEnvironment = Effect.fnUntraced(function* (
			workspaceId: WorkspaceId,
			agentId: string | null,
			agentVersion: number | null,
			environmentId: string | null,
			/** `saved` is for what the Automation names already: an Environment of it may even be deleted. */
			accept: "live" | "archived" | "saved",
			step?: string,
		) {
			const at = step === undefined ? "" : `${step}: `
			const tenant = tenants.forTenant(workspaceId)
			let resolvedAgentVersion = agentVersion
			if (agentId !== null && agentId !== "") {
				const agent = yield* tenant.getAgentV2(agentId)
				if (agent === null || agent.workspace_id !== workspaceId) {
					return yield* rejectUnavailableReference(404, `${at}Agent ${agentId} not found.`)
				}
				if (accept === "live" && agent.status === "archived") {
					return yield* rejectUnavailableReference(409, `Agent ${agentId} is archived.`)
				}
				const pinned = agentVersion ?? settledVersion(agent)
				if (pinned < 1 || pinned > agent.version) {
					return yield* rejectUnavailableReference(
						404,
						`${at}Agent ${agentId} has no version ${pinned}.`,
					)
				}
				resolvedAgentVersion = pinned
			}
			if (environmentId !== null && environmentId !== "" && accept !== "saved") {
				const env = yield* tenant.getEnvironmentV2(environmentId)
				if (env === null || env.workspace_id !== workspaceId || env.status === "deleted") {
					return yield* rejectUnavailableReference(404, "Environment does not exist.")
				}
				if (accept === "live" && env.status === "archived") {
					return yield* rejectUnavailableReference(409, `Environment ${environmentId} is archived.`)
				}
			}
			return { resolvedAgentVersion }
		})

		const checkSessionInputs = (
			id: AutomationId,
			agent_id: AgentId | null,
			agent_version: number | null,
			environment_id: EnvironmentId | null,
			inputs: AutomationSessionInputs,
			workspaceId: WorkspaceId,
			purpose?: "automation-create",
		) =>
			isDefaultSessionInputs(inputs) || agent_id === null || environment_id === null
				? Effect.void
				: sessionInputs
						.resolve(id, agent_id, agent_version, environment_id, inputs, purpose, workspaceId)
						.pipe(Effect.asVoid)

		const checkWorkflowAgents = Effect.fnUntraced(function* (
			graph: AutomationGraph,
			id: AutomationId,
			defaults: {
				readonly agent_id: AgentId | null
				readonly agent_version: number | null
				readonly environment_id: EnvironmentId | null
			},
			inputs: AutomationSessionInputs,
			workspaceId: WorkspaceId,
			purpose?: "automation-create",
		) {
			const nodes = Object.entries(graph.nodes)
			const resources = [
				...inputs.resources,
				...nodes.flatMap(([, node]) => (node.type === "agent" ? (node.resources ?? []) : [])),
			]
			yield* requireMountScopes(resources)
			yield* requireBranchNames(resources)
			if (
				nodes.some(([, node]) => {
					const step = node.type === "each" ? node.do : node
					return step.type === "artifact" && step.action === "save"
				})
			) {
				yield* requireScope(
					"artifacts:write",
					"Saving an Artifact version in a workflow step needs artifacts:write.",
				)
			}
			yield* Effect.forEach(
				resources,
				(resource) =>
					resource.type === "file"
						? keepFile(tenants.forTenant(workspaceId), resource.file_id)
						: Effect.void,
				{ discard: true },
			)
			if (
				!isDefaultSessionInputs(inputs) &&
				(defaults.agent_id === null || defaults.environment_id === null) &&
				!nodes.some(([, node]) => node.type === "agent")
			) {
				return yield* reject(
					400,
					"Session inputs need an Agent node or a default Agent and Environment.",
				)
			}
			yield* checkSessionInputs(
				id,
				defaults.agent_id,
				defaults.agent_version,
				defaults.environment_id,
				inputs,
				workspaceId,
				purpose,
			)
			for (const [nodeId, node] of nodes) {
				if (node.type === "batch" && node.agent !== undefined) {
					const { agent_id, agent_version } = yield* agentOf(node.agent)
					yield* validateAgentAndEnvironment(
						workspaceId,
						agent_id,
						agent_version,
						null,
						"saved",
						nodeId,
					)
				}
				if (
					node.type !== "agent" ||
					(node.agent === undefined &&
						node.environment_id === undefined &&
						!hasAutomationSessionInputs(node))
				) {
					continue
				}
				const selected = node.agent === undefined ? defaults : yield* agentOf(node.agent)
				const environment =
					node.environment_id === undefined
						? defaults.environment_id
						: yield* environmentOf(node.environment_id)
				if (selected.agent_id === null || environment === null) {
					return yield* reject(400, `${nodeId}: choose an Agent and an Environment.`, {
						code: ERROR_CODES.automationGraphUnusable,
					})
				}
				yield* sessionInputs.resolve(
					id,
					selected.agent_id,
					selected.agent_version,
					environment,
					overrideAutomationSessionInputs(inputs, node),
					purpose,
					workspaceId,
				)
			}
		})

		const firstTurn = Effect.fnUntraced(function* (
			id: SessionId,
		): Effect.fn.Return<AutomationRunFirstTurn | undefined> {
			const page = yield* sessions
				.forSession(id)
				.listEvents({
					turn: 1,
					order: "desc",
					limit: 2,
					types: ["session.status_running", "session.status_idle", "session.status_terminated"],
				})
				.pipe(
					Effect.catchDefect(() =>
						Effect.succeed({ data: [], nextAfterSeq: null, hasMore: false }),
					),
				)
			const [last, before] = page.data.filter((ev) => ev.turn === 1)
			// Archiving a session adds a termination to its latest turn, also when that turn had ended.
			const latest =
				last?.type === "session.status_terminated" &&
				before?.type === "session.status_idle" &&
				!pausedTurn(before.payloadJson)
					? before
					: last
			if (latest === undefined) {
				return undefined
			}
			const source = {
				event_seq: latest.seq,
				updated_at: DateTime.makeUnsafe(latest.createdAt),
			}
			switch (latest.type) {
				case "session.status_running":
					return { ...source, status: "running", stop_reason: null }
				case "session.status_terminated":
					return { ...source, status: "terminated", stop_reason: null }
				case "session.status_idle": {
					const payload = Option.getOrUndefined(decodeIdleTurnPayload(latest.payloadJson))
					if (payload === undefined) {
						return undefined
					}
					const rawReason =
						payload.interrupted_by_user === true ? "interrupted" : payload.stop_reason.type
					const stopReason: AutomationRunFirstTurn["stop_reason"] =
						rawReason === "budget_reached" ||
						rawReason === "budget_unavailable" ||
						rawReason === "end_turn" ||
						rawReason === "interrupted" ||
						rawReason === "refusal" ||
						rawReason === "requires_action" ||
						rawReason === "retries_exhausted" ||
						rawReason === "tool_limit"
							? rawReason
							: null
					const status: AutomationRunFirstTurn["status"] =
						stopReason === "end_turn"
							? "completed"
							: stopReason === "interrupted" || stopReason === "requires_action"
								? stopReason
								: "failed"
					return { ...source, status, stop_reason: stopReason }
				}
				default:
					return undefined
			}
		})

		const MAX_BRANCH_TRAVERSAL_DEPTH = 16
		const MAX_BRANCH_TRAVERSAL_VISITS = 256

		const loadBranchWaits = Effect.fnUntraced(function* (
			branchIds: ReadonlyArray<string> | undefined,
			workspaceId?: WorkspaceId,
		): Effect.fn.Return<NonNullable<AutomationRun["branch_waits"]>> {
			if (branchIds === undefined || branchIds.length === 0) {
				return []
			}
			const ws = workspaceId ?? (yield* CurrentWorkspace)
			const waits: Array<NonNullable<AutomationRun["branch_waits"]>[number]> = []
			// A stack of branches yet to read, so waits are listed in the order the branches are declared.
			const pending = branchIds.toReversed()
			const seen = new Set<string>()
			while (pending.length > 0 && seen.size < MAX_BRANCH_TRAVERSAL_VISITS) {
				const branchId = pending.pop()
				if (branchId === undefined || seen.has(branchId)) {
					continue
				}
				seen.add(branchId)
				const { meta, details } = yield* automations.forRun(branchId).getRecord()
				if (
					meta === null ||
					meta.tenantId !== ws ||
					meta.status === "completed" ||
					meta.status === "failed" ||
					meta.status === "cancelled" ||
					details.cancel_requested
				) {
					continue
				}
				const pos = parseRunPosition(details.position_json)
				const wait = openWaitOf(meta, pos)
				if (wait !== null) {
					waits.push({
						branch_id: branchId,
						...runWait(wait, pos.execution_deadline),
					})
				}
				pending.push(...(pos.branch_ids ?? []).toReversed())
			}
			return waits
		})

		const loadRunRecord = Effect.fnUntraced(function* (raw: string, workspaceId?: WorkspaceId) {
			const ws = workspaceId ?? (yield* CurrentWorkspace)
			const position = automationRunPosition(raw)
			if (position === undefined) {
				const session = raw.startsWith("srun_")
					? raw.slice("srun_".length, raw.lastIndexOf("_"))
					: undefined
				return yield* reject(
					404,
					session === undefined
						? `Automation run ${raw} not found.`
						: `Automation run ${raw} not found. The ID names a run of a session: read it at GET /v1/sessions/${session}/runs/${raw}.`,
					{ resource_id: raw },
				)
			}
			const { meta, details } = yield* automations.forRun(raw).getRecord()
			if (meta === null || meta.tenantId !== ws || meta.automationId !== position.id) {
				return yield* reject(404, `Automation run ${raw} not found.`, { resource_id: raw })
			}
			if (!details.delivery_sealed) {
				return { position, meta, details }
			}
			// sealed first and marked erased last, and v0.0.9 marked a run without removing anything
			const kept = withoutRunContents(meta, details)
			return {
				position,
				meta: { ...meta, ...kept.meta },
				details: { ...details, ...kept.details, delivery_erased: true },
			}
		})

		type RunRecord = Effect.Success<ReturnType<typeof loadRunRecord>>
		const expandRun = Effect.fnUntraced(function* ({ meta, details }: RunRecord) {
			const pos = parseRunPosition(details.position_json)
			const branchWaits =
				meta.status === "running" || meta.status === "waiting"
					? yield* loadBranchWaits(pos.branch_ids, WorkspaceId.make(meta.tenantId))
					: []
			const base = presentAutomationRun(meta, details, { branchWaits })
			if (base.status === "started" && base.session_id !== null) {
				const turn = yield* firstTurn(SessionId.make(base.session_id))
				return turn === undefined ? base : { ...base, first_turn: turn }
			}
			return base
		})

		const findRunById = (raw: string, workspaceId?: WorkspaceId) =>
			Effect.flatMap(loadRunRecord(raw, workspaceId), expandRun)
		const withOutputPreviews = Effect.fnUntraced(function* (run: AutomationRun) {
			if (outputs === undefined || !run.steps.some((step) => step.stored_output !== undefined)) {
				return run
			}
			const workspace_id = yield* CurrentWorkspace
			const owner = {
				workspace_id,
				automation_id: AutomationId.make(run.automation_id),
				run_id: run.id,
			}
			const steps = yield* Effect.forEach(
				run.steps,
				Effect.fnUntraced(function* (step) {
					const reference = step.stored_output
					if (reference === undefined) {
						return step
					}
					const { preview } = yield* outputs
						.preview({ ...owner, reference })
						.pipe(Effect.orElseSucceed(() => ({ preview: undefined })))
					return preview === undefined
						? step
						: { ...step, stored_output: { ...reference, preview } }
				}),
				{ concurrency: 4 },
			)
			return { ...run, steps }
		})

		const readBranchSteps = (
			runId: string,
			rootDetails: RunRecord["details"],
			branchId: string,
			workspaceId: WorkspaceId,
		) =>
			findBranch(runId, rootDetails, branchId, workspaceId).pipe(
				Effect.map(({ steps }) =>
					rootDetails.delivery_erased ? steps.map(withoutStepContents) : steps,
				),
			)

		type RunState = Pick<RunRecord, "meta" | "details">
		const isEnding = ({ meta, details }: RunState) =>
			details.cancel_requested ||
			meta.status === "completed" ||
			meta.status === "failed" ||
			meta.status === "cancelled"

		/** A branch's steps, and the first branch between it and the run that has ended or is being cancelled. */
		const findBranch = Effect.fnUntraced(function* (
			runId: string,
			rootDetails: RunRecord["details"],
			branchId: string,
			workspaceId: WorkspaceId,
		): Effect.fn.Return<
			{
				readonly steps: ReadonlyArray<AutomationRun["steps"][number]>
				readonly endingAbove?: RunState | undefined
			},
			HandlerError
		> {
			const rootProgress = parseRunProgress(rootDetails.progress_json)
			if (
				rootProgress.branch_steps !== undefined &&
				Object.hasOwn(rootProgress.branch_steps, branchId)
			) {
				const embedded = rootProgress.branch_steps[branchId]
				if (embedded !== undefined) {
					return { steps: embedded }
				}
			}
			const visited = new Set<string>([runId])
			const queue: Array<{
				readonly id: string
				readonly depth: number
				readonly endingAbove: RunState | undefined
			}> = []
			const enqueueChildren = (
				positionJson: string,
				progress: ReturnType<typeof parseRunProgress>,
				depth: number,
				endingAbove?: RunState,
			) => {
				const pos = parseRunPosition(positionJson)
				const ids = new Set<string>(pos.branch_ids ?? [])
				if (pos.pending_join?.kind === "parallel") {
					for (const branch of pos.pending_join.branches) {
						if (branch.kind !== "child" && branch.run_id !== undefined) {
							ids.add(branch.run_id)
						}
					}
				}
				for (const step of progress.steps) {
					if (step.branch_runs !== undefined) {
						for (const childId of Object.values(step.branch_runs)) {
							ids.add(childId)
						}
					}
				}
				if (progress.branch_steps !== undefined) {
					for (const childId of Object.keys(progress.branch_steps)) {
						ids.add(childId)
					}
				}
				if (ids.has(branchId) && !visited.has(branchId)) {
					visited.add(branchId)
					queue.push({ id: branchId, depth, endingAbove })
				}
				for (const childId of ids) {
					if (!visited.has(childId)) {
						visited.add(childId)
						queue.push({ id: childId, depth, endingAbove })
					}
				}
			}
			enqueueChildren(rootDetails.position_json, rootProgress, 1)
			let visits = 0
			let index = 0
			while (index < queue.length && visits < MAX_BRANCH_TRAVERSAL_VISITS) {
				const current = queue[index++]
				if (current === undefined) {
					continue
				}
				visits += 1
				const branchStub = automations.forRun(current.id)
				const branchMeta = yield* branchStub.getRun()
				if (branchMeta === null || branchMeta.tenantId !== workspaceId) {
					continue
				}
				const branchDetails = yield* branchStub.getDetails()
				const branchProgress = parseRunProgress(branchDetails.progress_json)
				if (current.id === branchId) {
					return {
						steps: withOpeningError(
							branchProgress.steps,
							parseRunOutcome(branchMeta.outputsJson)?.error,
						),
						endingAbove: current.endingAbove,
					}
				}
				const state = { meta: branchMeta, details: branchDetails }
				const endingAbove = current.endingAbove ?? (isEnding(state) ? state : undefined)
				if (
					branchProgress.branch_steps !== undefined &&
					Object.hasOwn(branchProgress.branch_steps, branchId)
				) {
					const nestedEmbedded = branchProgress.branch_steps[branchId]
					if (nestedEmbedded !== undefined) {
						return { steps: nestedEmbedded, endingAbove }
					}
				}
				if (current.depth >= MAX_BRANCH_TRAVERSAL_DEPTH) {
					continue
				}
				enqueueChildren(branchDetails.position_json, branchProgress, current.depth + 1, endingAbove)
			}
			return yield* reject(404, "This run has no branch with that ID.")
		})

		const withRecoveryCandidate = Effect.fnUntraced(function* (
			run: AutomationRun,
			meta: RunRecord["meta"],
			details: RunRecord["details"],
		) {
			if (
				run.status !== "failed" ||
				run.recovered_from !== undefined ||
				details.delivery_erased ||
				details.delivery_sealed
			) {
				return run
			}
			const recoveryMeta = parseRunRecovery(details.recovery_json)
			if (recoveryMeta.recovery_run_id !== undefined) {
				return run
			}
			const autoConfig = yield* automations.forAutomation(meta.automationId).getConfig()
			if (autoConfig === null || autoConfig.status === "archived") {
				return run
			}
			const point = yield* executor.findRecoverableStep({ run_id: meta.runId })
			if (point === undefined) {
				return run
			}
			return {
				...run,
				recoverable_step: {
					node: point.node,
					position: point.position,
					...(point.branch === undefined ? {} : { branch: point.branch }),
				},
			}
		})

		// A run without a workflow only opens its Session, so a read waits briefly for that to settle.
		const awaitSessionOpening = Effect.fnUntraced(function* (raw: string) {
			const timeout = Duration.toMillis(Duration.fromInputUnsafe(yield* AutomationReadWaitTimeout))
			const deadline = (yield* Clock.currentTimeMillis) + timeout
			while (true) {
				const record = yield* loadRunRecord(raw)
				const { status, graphJson } = record.meta
				if (
					graphJson !== "" ||
					status === "completed" ||
					status === "failed" ||
					status === "cancelled"
				) {
					return record
				}
				if ((yield* Clock.currentTimeMillis) >= deadline) {
					return yield* reject(503, `Automation run ${raw} is still starting.`)
				}
				yield* Effect.sleep("100 millis")
			}
		})

		const retrieveRunTrace = Effect.fnUntraced(function* (
			raw: string,
			branch_id: string | undefined,
		) {
			const record = yield* awaitSessionOpening(raw)
			const { meta, details } = record
			const base = yield* expandRun(record)
			const withRec = yield* withRecoveryCandidate(base, meta, details)
			const limited = Option.exists(
				decodeGraph(meta.graphJson || undefined),
				(graph) => graph.run_budget_micro_usd !== undefined,
			)
			const budget = limited ? yield* automations.forRun(meta.runId).getBudgetUse() : null
			const run = yield* withOutputPreviews(budget === null ? withRec : { ...withRec, budget })
			if (branch_id === undefined) {
				const outcome = parseRunOutcome(meta.outputsJson)
				const hasStored =
					outputs !== undefined &&
					(run.steps.some((s) => s.stored_output?.preview !== undefined) ||
						outcome?.stored_outputs === true)
				return hasStored ? { ...run, stored_outputs_available: !details.delivery_erased } : run
			}
			const steps = yield* readBranchSteps(raw, details, branch_id, yield* CurrentWorkspace)
			const detail = yield* withOutputPreviews({ ...run, steps })
			return { ...run, branch_steps: { branch_id, steps: detail.steps } }
		})

		const getStepOutput = Effect.fnUntraced(function* (
			raw: string,
			position: number,
			branch: string | undefined,
		) {
			const workspace_id = yield* CurrentWorkspace
			const record = yield* loadRunRecord(raw, workspace_id)
			const run = yield* expandRun(record)
			const steps =
				branch === undefined
					? run.steps
					: yield* readBranchSteps(raw, record.details, branch, workspace_id)
			const step = steps[position - 1]
			if (step?.output !== undefined) {
				return { output: step.output }
			}
			const reference = step?.stored_output
			if (reference === undefined || outputs === undefined) {
				return yield* reject(404, "This step has no available output.")
			}
			const { stored } = yield* outputs
				.get({
					workspace_id,
					automation_id: AutomationId.make(run.automation_id),
					run_id: raw,
					reference,
				})
				.pipe(
					Effect.catchTag("WorkflowOutputRefused", () =>
						reject(503, "The stored workflow output is temporarily unavailable."),
					),
				)
			return stored ?? (yield* reject(404, "This step has no available output."))
		})

		const getDelivery = Effect.fnUntraced(function* (raw: string) {
			const { meta, details } = yield* loadRunRecord(raw)
			return (
				retainedRunDelivery(meta, details) ??
				(yield* reject(404, `No incoming delivery was recorded for run ${raw}.`))
			)
		})

		const eraseContents = (runId: string): Effect.Effect<void> =>
			Effect.flatMap(automations.forRun(runId).eraseContents(), (branches) =>
				Effect.forEach(branches, eraseContents, { discard: true }),
			)

		const eraseDelivery = Effect.fnUntraced(function* (raw: string) {
			const record = yield* loadRunRecord(raw)
			const { position, meta, details } = record
			const run = yield* expandRun(record)
			const trigger = parseRunTrigger(meta.triggerJson)
			const progress = parseRunProgress(details.progress_json)
			const hasStoredBranchOutput = Object.values(progress.branch_steps ?? {}).some((steps) =>
				steps.some((step) => step.stored_output !== undefined),
			)
			if (
				trigger?.delivery === undefined &&
				!details.delivery_erased &&
				run.result === undefined &&
				!run.steps.some((step) => (step.output ?? step.stored_output) !== undefined) &&
				!hasStoredBranchOutput &&
				// what an unjoined branch stored is in the branch's own steps
				(parseRunPosition(details.position_json).branch_ids ?? []).length === 0
			) {
				return yield* reject(
					404,
					`No incoming delivery or stored output was recorded for run ${raw}.`,
				)
			}
			if (run.status === "queued" || run.status === "running" || run.status === "waiting") {
				return yield* reject(
					409,
					"Wait for the automation run to finish before deleting its delivery.",
				)
			}
			const recoveryMeta = parseRunRecovery(details.recovery_json)
			if (recoveryMeta.recovery_run_id !== undefined) {
				const recMeta = yield* automations.forRun(recoveryMeta.recovery_run_id).getRun()
				if (recMeta !== null && (recMeta.status === "running" || recMeta.status === "waiting")) {
					return yield* recoveryInProgress()
				}
			}
			if (trigger?.parent_run_id !== undefined) {
				const parentMeta = yield* automations.forRun(trigger.parent_run_id).getRun()
				// a parent cut after it started this run comes back for its result, and holds a copy until it ends
				if (parentMeta?.status === "running" || parentMeta?.status === "waiting") {
					return yield* reject(
						409,
						"Wait for the run that started this one to finish before deleting its delivery.",
					)
				}
			}
			if (outputs !== undefined) {
				yield* outputs
					.eraseRun({
						workspace_id: WorkspaceId.make(meta.tenantId),
						automation_id: position.id,
						run_id: raw,
					})
					.pipe(
						Effect.catchTag("WorkflowOutputRefused", () =>
							reject(503, "The stored workflow outputs could not be erased. Retry the request."),
						),
					)
			}
			yield* eraseContents(raw)
			yield* automations.forAutomation(position.id).forgetRunInput(raw)
			yield* automations.forRun(raw).patchDetails({ delivery_erased: true })
			return { deleted: true as const }
		})

		const retrieveSample = Effect.fnUntraced(function* (id: AutomationId) {
			yield* loadAutomation(id)
			const raw = yield* automations.forAutomation(id).getSamplePin()
			const pin = parseSamplePin(raw)
			if (pin.status !== "pinned" || pin.run === null) {
				return { automation_id: id, revision: pin.revision, sample: null }
			}
			const runId = automationRunId(id, pin.run)
			const runStub = automations.forRun(runId)
			const meta = yield* runStub.getRun()
			if (meta === null) {
				return { automation_id: id, revision: pin.revision, sample: null }
			}
			const details = yield* runStub.getDetails()
			const delivery = retainedRunDelivery(meta, details)
			return {
				automation_id: id,
				revision: pin.revision,
				sample: delivery === undefined ? null : { run_id: runId, run: pin.run, delivery },
			}
		})

		const updateSample = Effect.fnUntraced(function* (
			id: AutomationId,
			revision: number,
			runId: string | null,
		) {
			const { details: autoDetails } = yield* loadAutomation(id)
			const stub = automations.forAutomation(id)
			const currentPin = parseSamplePin(yield* stub.getSamplePin())
			if (currentPin.revision !== revision) {
				return yield* reject(409, "The sample changed. Reload the workflow sample.")
			}
			let run: number | null = null
			if (runId !== null) {
				const position = automationRunPosition(runId)
				if (position?.id !== id || position.run > autoDetails.runs_count) {
					return yield* reject(404, "The sample run was not found in this Automation.")
				}
				const runStub = automations.forRun(runId)
				const meta = yield* runStub.getRun()
				if (meta === null) {
					return yield* reject(404, "The sample run was not found in this Automation.")
				}
				const runDetails = yield* runStub.getDetails()
				if (retainedRunDelivery(meta, runDetails) === undefined) {
					return yield* reject(409, "The sample run has no retained delivery.")
				}
				run = position.run
			}
			const nextPin: StoredSamplePin = {
				revision: revision + 1,
				status: run === null ? "empty" : "pinned",
				run,
			}
			yield* stub.setSamplePin(JSON.stringify(nextPin))
			return yield* retrieveSample(id)
		})

		const decisionObservation = Effect.fnUntraced(function* (raw: string, node: string) {
			const record = yield* loadRunRecord(raw)
			const { position, meta, details } = record
			const trigger = parseRunTrigger(meta.triggerJson)
			const graph = graphOfSnapshot(meta.graphJson === "" ? undefined : meta.graphJson)
			const decision = graph.nodes[node]
			const run = yield* expandRun(record)
			const index = run.steps.findLastIndex((step) => step.node === node && step.type === "decide")
			const step = run.steps[index]
			if (
				decision?.type !== "decide" ||
				step === undefined ||
				!("probabilities" in step) ||
				step.probabilities === undefined
			) {
				return yield* reject(404, "This run has no recorded decision at the named node.")
			}
			return {
				id: position.id,
				run: position.run,
				trigger,
				deliveryErased: details.delivery_erased,
				decision,
				steps: run.steps.slice(0, index),
				probabilities: step.probabilities,
			}
		})

		const labelDecision = Effect.fnUntraced(function* (
			run_id: string,
			node: string,
			expected_exit: string,
		) {
			const observed = yield* decisionObservation(run_id, node)
			if (observed.deliveryErased) {
				return yield* reject(409, "The run’s delivery was deleted and can no longer be labelled.")
			}
			const exits = questionExits(observed.decision.question).filter((exit) => exit !== "unsure")
			if (!exits.includes(expected_exit)) {
				return yield* reject(400, `Choose a labelled answer from ${exits.join(", ")}.`)
			}
			const stub = automations.forAutomation(observed.id)
			const key = decisionFeedbackKey(observed.id, node)
			const current = parseDecisionLabels(yield* stub.getDecisionFeedback(key))
			const filtered = current.filter((item) => item.run !== observed.run)
			const next = [...filtered, { run: observed.run, expected_exit }].slice(-MAX_DECISION_LABELS)
			yield* stub.setDecisionFeedback(key, JSON.stringify(next))
			return { run_id, node, expected_exit }
		})

		const calibration = Effect.fnUntraced(function* (id: AutomationId, node: string) {
			const workspaceId = yield* CurrentWorkspace
			const { config } = yield* loadAutomation(id)
			const decision = graphOfSnapshot(config.graphJson === "" ? undefined : config.graphJson)
				.nodes[node]
			if (decision?.type !== "decide") {
				return yield* reject(404, "The automation has no typed decision at the named node.")
			}
			const stub = automations.forAutomation(id)
			const key = decisionFeedbackKey(id, node)
			const labels = parseDecisionLabels(yield* stub.getDecisionFeedback(key))
			const exits = new Set(questionExits(decision.question))
			const judge = budgeted(yield* Judgment, workspaceId)
			const mayAsk = yield* Effect.cached(
				Effect.gen(function* () {
					yield* requireScope("automations:write", ASKING_AGAIN_NEEDS_WRITE)
					const workspace = yield* tenants.directory.getWorkspace(workspaceId)
					if (workspace?.status === "archived") {
						return yield* rejectArchived(
							`Workspace ${workspaceId} is archived, so the decision model is not asked again until it is restored.`,
							workspaceId,
						)
					}
					if (yield* tenants.workspacePaused(workspaceId)) {
						return yield* rejectWorkspacePaused(workspaceId)
					}
				}),
			)
			const identity = (item: typeof decision) => {
				const { sure_at: _threshold, ...question } = item.question
				return canonicalJson({
					question,
					model: item.model ?? DEFAULT_DECIDE_MODEL,
					credential: item.provider_credential_id ?? null,
				})
			}
			const currentIdentity = identity(decision)
			const question = yield* Effect.promise(() => sha256Hex(currentIdentity))
			const stored = parseDecisionAnswers(yield* stub.getDecisionFeedback(decisionAnswersKey(key)))
				.questions[question]
			const observe = Effect.fnUntraced(function* ({ run, expected_exit }: DecisionLabel) {
				if (!exits.has(expected_exit)) {
					return null
				}
				const sample = yield* decisionObservation(automationRunId(id, run), node)
				if (sample.deliveryErased || sample.trigger === null) {
					return null
				}
				const recorded =
					currentIdentity === identity(sample.decision)
						? runProbabilities(decision.question, sample.probabilities)
						: null
				const known = recorded ?? runProbabilities(decision.question, stored?.[run] ?? {})
				if (known !== null) {
					return { run, expected_exit, probabilities: known, asked: false }
				}
				yield* mayAsk
				// The answer is paid when it is given and kept only afterwards.
				;(yield* RetryHint).retry = false
				const result = yield* judge
					.ask({
						automation_id: id,
						run,
						node,
						model: decision.model ?? DEFAULT_DECIDE_MODEL,
						state: renderTemplate(
							sample.decision.input,
							storedTriggerContext(sample.trigger),
							sample.steps,
						),
						question: decision.question,
						...(decision.provider_credential_id === undefined
							? {}
							: { provider_credential_id: decision.provider_credential_id }),
					})
					.pipe(
						Effect.catch((error) => {
							const budgetStatus = budgetRefusalStatus(error)
							return budgetStatus === undefined
								? reject(503, "The decision provider could not replay a labelled example.")
								: reject(budgetStatus, error.message)
						}),
					)
				return { run, expected_exit, probabilities: result.probabilities, asked: true }
			})
			const examples: Array<NonNullable<Effect.Success<ReturnType<typeof observe>>>> = []
			// Every answer of a group is kept before one that failed ends the call.
			for (let at = 0; at < labels.length; at += CALIBRATION_GROUP) {
				const group = yield* Effect.forEach(
					labels.slice(at, at + CALIBRATION_GROUP),
					(label) => Effect.exit(observe(label)),
					{ concurrency: 4 },
				)
				const known = group.flatMap((exit) =>
					Exit.isSuccess(exit) && exit.value !== null ? [exit.value] : [],
				)
				const answers = known.filter(({ asked }) => asked)
				if (answers.length > 0) {
					yield* stub.recordDecisionAnswers(
						key,
						question,
						Object.fromEntries(
							answers.map(({ run, probabilities }) => [
								run,
								answerDecision(decision.question, probabilities).probabilities,
							]),
						),
					)
				}
				const failed = group.find(Exit.isFailure)
				if (failed !== undefined) {
					return yield* Effect.failCause(failed.cause)
				}
				examples.push(...known)
			}
			return {
				...calibrateDecision(decision.question, examples),
				ignored: labels.length - examples.length,
			}
		})

		const clearDecisionLabels = Effect.fnUntraced(function* (id: AutomationId, node: string) {
			yield* loadAutomation(id)
			yield* automations.forAutomation(id).setDecisionFeedback(decisionFeedbackKey(id, node), "[]")
			return { cleared: true as const }
		})

		const validateDraftReferences = Effect.fnUntraced(function* (
			id: AutomationId,
			definition: AutomationDraftDefinition,
			workspaceId: WorkspaceId,
		) {
			const graph = graphOfSnapshot(definition.graph === "" ? undefined : definition.graph)
			const { agent_id, agent_version, environment_id } = definition
			yield* validateAgentAndEnvironment(
				workspaceId,
				agent_id === "" ? null : agent_id,
				agent_version === 0 ? null : agent_version,
				environment_id === "" ? null : environment_id,
				"archived",
			)
			yield* checkWorkflowResources(graph, workspaceId)
			yield* checkWorkflowCredentials(
				graph,
				workspaceId,
				decodeAutomationPolling(definition.polling || undefined)?.credential,
			)
			yield* checkWorkflowAgents(
				graph,
				id,
				{
					agent_id: agent_id === "" ? null : AgentId.make(agent_id),
					agent_version: agent_version === 0 ? null : agent_version,
					environment_id: environment_id === "" ? null : EnvironmentId.make(environment_id),
				},
				sessionInputsOfSnapshot(definition.session_inputs || undefined),
				workspaceId,
			)
			return graph
		})

		/** The stored draft of an Automation that is not archived, at `revision` when the caller named one. */
		const loadDraft = Effect.fnUntraced(function* (id: AutomationId, revision?: number) {
			const workspace_id = yield* CurrentWorkspace
			const { config, details } = yield* loadAutomation(id, workspace_id)
			if (config.status === "archived") {
				return yield* rejectArchived(`Automation ${id} is archived.`, id)
			}
			const stub = automations.forAutomation(id)
			const record = yield* stub.getDraft()
			const draft = parseStoredDraftEnvelope(record?.definition_json, record?.base_version)
			if (revision !== undefined && draft.revision !== revision) {
				return yield* reject(
					409,
					`The draft is at revision ${draft.revision}, not ${revision}. Read it and try again.`,
				)
			}
			return { workspace_id, details, stub, record, draft }
		})

		const retrieveDraft = Effect.fnUntraced(function* (id: AutomationId) {
			const { draft } = yield* loadDraft(id)
			return draft.status === "empty"
				? emptyDraft(id, draft.revision)
				: savedDraft(
						id,
						draft.revision,
						draft.base_revision,
						draft.definition,
						draft.source_revision,
					)
		})

		const writeDraft = Effect.fnUntraced(function* (
			id: AutomationId,
			{ workspace_id, details, stub, record }: Effect.Success<ReturnType<typeof loadDraft>>,
			{ revision, base_revision }: RestoreAutomationDraftBody | SaveAutomationDraftBody,
			definition: AutomationDraftDefinition,
			source_revision: number | undefined,
		) {
			const graph = yield* validateDraftReferences(id, definition, workspace_id)
			yield* requireJudgment(graph, workspace_id)
			const envelope: StoredDraftEnvelope = {
				status: "saved",
				revision: revision + 1,
				base_revision,
				...(source_revision === undefined ? {} : { source_revision }),
				definition,
			}
			const changed = yield* stub.changeDraft({
				workspace: workspace_id,
				revision: details.revision,
				expected: record,
				base: base_revision,
				next: JSON.stringify(envelope),
			})
			return changed
				? savedDraft(id, envelope.revision, base_revision, definition, source_revision)
				: yield* draftChanged
		})

		const saveDraft = Effect.fnUntraced(function* (
			id: AutomationId,
			payload: SaveAutomationDraftBody,
		) {
			const loaded = yield* loadDraft(id, payload.revision)
			const { workspace_id, details } = loaded
			yield* requireCurrentBase(payload.base_revision, details.revision)
			const document = payload.definition
			const selected = document.agent === undefined ? null : yield* agentOf(document.agent)
			const agent_profile =
				typeof document.agent === "object" ? (document.agent.profile ?? null) : null
			const agentHead =
				selected === null
					? null
					: yield* tenants.forTenant(workspace_id).getAgentV2(selected.agent_id)
			const agent_version =
				selected === null
					? 0
					: agent_profile
						? yield* profileVersion(
								tenants,
								workspace_id,
								selected.agent_id,
								agent_profile,
								selected.agent_version,
							)
						: (selected.agent_version ?? (agentHead === null ? 0 : settledVersion(agentHead)))
			const environment_id =
				document.environment_id === undefined ? "" : yield* environmentOf(document.environment_id)
			const graph = yield* graphOf(document, DEFAULT_GRAPH)
			const inputs = yield* sessionInputsOf(document, NO_SESSION_INPUTS)
			const definition = yield* Schema.decodeEffect(AutomationDraftDefinition)({
				name: document.name,
				description: document.description ?? null,
				agent_id: selected?.agent_id ?? "",
				agent_profile,
				agent_version,
				environment_id,
				text: document.initial_events === undefined ? null : yield* textOf(document.initial_events),
				schedule: scheduleFromPublic(document.schedule ?? null),
				...(yield* storedGraph(graph)),
				...(yield* storedSessionInputs(inputs)),
				platform_triggers: encodePlatformAutomationConfig(document.platform_triggers ?? []) ?? "",
				...(document.polling === undefined || document.polling === null
					? {}
					: { polling: encodeAutomationPolling(document.polling) }),
			}).pipe(Effect.catchTag("SchemaError", (error) => reject(400, requestSchemaMessage(error))))
			const { draft } = loaded
			return yield* writeDraft(
				id,
				loaded,
				payload,
				definition,
				draft.status === "saved" ? draft.source_revision : undefined,
			)
		})

		const restoreDraft = Effect.fnUntraced(function* (
			id: AutomationId,
			payload: RestoreAutomationDraftBody,
		) {
			const loaded = yield* loadDraft(id, payload.revision)
			const { details, stub, draft: existing } = loaded
			if (existing.status === "saved") {
				return yield* rejectUnavailableReference(
					409,
					"Discard the existing draft before restoring a version.",
				)
			}
			yield* requireCurrentBase(payload.base_revision, details.revision)
			if (payload.source_revision >= payload.base_revision) {
				return yield* rejectUnavailableReference(
					409,
					"Choose an earlier published Automation revision.",
				)
			}
			const version = yield* stub.getVersion(payload.source_revision)
			if (version === null) {
				return yield* reject(404, `Automation ${id} version ${payload.source_revision} not found.`)
			}
			const definition = draftDefinitionOfVersion(version)
			return yield* writeDraft(id, loaded, payload, definition, version.version)
		})

		const discardDraft = Effect.fnUntraced(function* (id: AutomationId, revision: number) {
			const {
				workspace_id,
				details,
				stub,
				record,
				draft: existing,
			} = yield* loadDraft(id, revision)
			const nextRevision = existing.status === "saved" ? revision + 1 : revision
			const envelope: StoredDraftEnvelope = { status: "empty", revision: nextRevision }
			if (
				!(yield* stub.changeDraft({
					workspace: workspace_id,
					revision: details.revision,
					expected: record,
					base: 0,
					next: JSON.stringify(envelope),
				}))
			) {
				return yield* draftChanged
			}
			return emptyDraft(id, nextRevision)
		})

		const publishDraft = Effect.fnUntraced(function* (id: AutomationId, revision: number) {
			const { workspace_id, details, stub, record, draft } = yield* loadDraft(id, revision)
			if (draft.status !== "saved") {
				return yield* reject(409, `Automation ${id} has no draft to publish. Save one first.`)
			}
			yield* requireCurrentBase(draft.base_revision, details.revision)
			const { definition } = draft
			const graph = yield* validateDraftReferences(id, definition, workspace_id)
			yield* validateGraph(graph, definition.text, {
				agent_id: definition.agent_id || null,
				environment_id: definition.environment_id || null,
			})
			const draftProblem = automationScheduleProblem(
				definition.schedule,
				definition.graph || undefined,
			)
			if (draftProblem !== null) {
				return yield* rejectUnusableSchedule(draftProblem)
			}
			const scheduleJson = encodeAutomationScheduleJson(definition.schedule)
			if (
				scheduleJson !==
				encodeAutomationScheduleJson(parseAutomationScheduleJson(details.schedule_json))
			) {
				const passed = automationScheduleProblem(
					definition.schedule,
					definition.graph || undefined,
					yield* Clock.currentTimeMillis,
				)
				if (passed !== null) {
					return yield* rejectUnusableSchedule(
						`${passed} Save it in the draft, or save schedule: null, then publish.`,
					)
				}
			}
			yield* validateCatalogPoll(decodeAutomationPolling(definition.polling || undefined))
			yield* requireJudgment(graph, workspace_id)
			yield* validateAgentAndEnvironment(
				workspace_id,
				definition.agent_id || null,
				definition.agent_version || null,
				definition.environment_id || null,
				"live",
			).pipe(
				Effect.catch(() =>
					rejectUnavailableReference(409, "A default Agent or Environment is no longer available."),
				),
			)

			const nextRevision = details.revision + 1
			const nextDraftRevision = draft.revision + 1
			const graphJson = definition.graph
			const pollingJson = definition.polling === "" ? null : definition.polling
			const platformJson = definition.platform_triggers === "" ? null : definition.platform_triggers
			const sessionInputsJson = definition.session_inputs === "" ? "{}" : definition.session_inputs
			const result = yield* stub.publishRevision({
				workspace: workspace_id,
				revision: details.revision,
				allowArchived: false,
				scheduleCron: definition.schedule?.type === "cron" ? definition.schedule.expression : null,
				draft: {
					expected: record,
					next: JSON.stringify({
						status: "empty",
						revision: nextDraftRevision,
					} satisfies StoredDraftEnvelope),
				},
				definition: {
					name: definition.name,
					description: definition.description,
					agent_id: definition.agent_id,
					agent_version: definition.agent_version,
					agent_profile: definition.agent_profile ?? null,
					environment_id: definition.environment_id,
					text: definition.text ?? "",
					schedule_json: scheduleJson,
					graph_json: graphJson,
					polling_json: pollingJson,
					platform_config_json: platformJson,
					session_inputs_json: sessionInputsJson,
				},
			})
			if (result.kind === "unavailable") {
				return yield* checkClaim(result.claimed)
			}
			if (result.kind === "conflict") {
				return yield* draftChanged
			}
			yield* publishAutomationEvent("automation.updated", id, workspace_id, `r${nextRevision}`)
			return { automation_id: id, revision: nextRevision, draft_revision: nextDraftRevision }
		})

		const create = Effect.fnUntraced(function* (
			payload: CreateAutomationBody,
			idempotencyKey: string | undefined,
		) {
			const workspaceId = yield* CurrentWorkspace
			const agent = payload.agent === undefined ? null : yield* agentOf(payload.agent)
			const agent_id = agent?.agent_id ?? null
			const agent_profile =
				typeof payload.agent === "object" ? (payload.agent.profile ?? null) : null
			const agent_version = agent?.agent_version ?? null
			const environment_id =
				payload.environment_id === undefined ? null : yield* environmentOf(payload.environment_id)
			const inputs = yield* sessionInputsOf(payload, NO_SESSION_INPUTS)
			const graph = yield* graphOf(payload, DEFAULT_GRAPH)
			const text =
				payload.initial_events === undefined ? null : yield* textOf(payload.initial_events)
			yield* validateGraph(graph, text, { agent_id, environment_id })
			const platform_triggers = encodePlatformAutomationConfig(payload.platform_triggers ?? [])
			const polling =
				payload.polling === undefined || payload.polling === null
					? undefined
					: encodeAutomationPolling(payload.polling)
			const schedule = scheduleFromPublic(payload.schedule ?? null)
			const storedGraphFields = yield* storedGraph(graph)
			const storedInputsFields = yield* storedSessionInputs(inputs)
			const stored = {
				...storedInputsFields,
				...storedGraphFields,
				...(platform_triggers === undefined ? {} : { platform_triggers }),
				...(polling === undefined ? {} : { polling }),
			}
			const commandBody = {
				name: payload.name,
				description: payload.description ?? null,
				agent_id,
				agent_version,
				...(agent_profile ? { agent_profile } : {}),
				environment_id,
				text,
				schedule,
				...stored,
				...(payload.metadata === undefined
					? {}
					: { metadata: encodeResourceMetadata(payload.metadata) }),
			}
			const identity = yield* createIdentity(digest, random, {
				resource: "automation",
				key: idempotencyKey,
				scope: workspaceCreationScope(workspaceId),
				body: commandBody,
			})
			const id = AutomationId.make(identity.id)
			const commandId = identity.options?.commandId
			const autoStub = automations.forAutomation(id)
			const presentCreated = Effect.gen(function* () {
				const storedCmd = yield* autoStub.getPollingCursor(CREATE_CMD_KEY)
				if (commandId === undefined || (storedCmd !== null && storedCmd !== commandId)) {
					const problem = automationScheduleProblem(schedule, storedGraphFields.graph)
					return yield* problem === null ? reusedKey : rejectUnusableSchedule(problem)
				}
				return yield* present(yield* loadAutomation(id, workspaceId))
			})
			const existingConfig = yield* autoStub.getConfig()
			if (existingConfig !== null) {
				return yield* existingConfig.tenantId === workspaceId ? presentCreated : reusedKey
			}

			const createProblem = automationScheduleProblem(
				schedule,
				storedGraphFields.graph,
				yield* Clock.currentTimeMillis,
			)
			if (createProblem !== null) {
				return yield* rejectUnusableSchedule(createProblem)
			}
			yield* validateCatalogPoll(payload.polling)
			yield* checkWorkflowResources(graph, workspaceId)
			yield* checkWorkflowCredentials(graph, workspaceId, payload.polling?.credential)
			yield* requireJudgment(graph, workspaceId)
			const { resolvedAgentVersion } = yield* validateAgentAndEnvironment(
				workspaceId,
				agent_id,
				agent_profile && agent_id
					? yield* profileVersion(tenants, workspaceId, agent_id, agent_profile, agent_version)
					: agent_version,
				environment_id,
				"live",
			)
			yield* checkWorkflowAgents(
				graph,
				id,
				{ agent_id, agent_version: resolvedAgentVersion, environment_id },
				inputs,
				workspaceId,
				"automation-create",
			)

			const scheduleJson = encodeAutomationScheduleJson(schedule)
			const graphJson = storedGraphFields.graph ?? ""
			const sessionInputsJson = storedInputsFields.session_inputs ?? "{}"
			const metadataJson =
				payload.metadata === undefined
					? EMPTY_RESOURCE_METADATA
					: encodeResourceMetadata(payload.metadata)
			const created = yield* autoStub.create({
				automationId: id,
				workspace: workspaceId,
				parentSessionId: null,
				scheduleCron: schedule?.type === "cron" ? schedule.expression : null,
				metadata: metadataJson,
				definition: {
					name: payload.name,
					description: payload.description ?? null,
					agent_id: agent_id ?? "",
					agent_profile,
					agent_version: resolvedAgentVersion ?? 0,
					environment_id: environment_id ?? "",
					text: text ?? "",
					schedule_json: scheduleJson,
					graph_json: graphJson,
					polling_json: polling ?? null,
					platform_config_json: platform_triggers ?? null,
					session_inputs_json: sessionInputsJson,
				},
				marks: commandId === undefined ? {} : { [CREATE_CMD_KEY]: commandId },
			})
			if (created.kind === "exists") {
				return yield* presentCreated
			}
			if (created.kind === "erasing") {
				return yield* rejectWorkspaceErasing(workspaceId)
			}
			if (created.kind === "unavailable") {
				return yield* checkClaim(created.claimed)
			}
			yield* publishAutomationEvent("automation.created", id, workspaceId, "created")
			const stats = yield* readAutomationStats(autoStub)
			return yield* present({ config: created.config, details: created.details, stats })
		})

		const tryUpdate = Effect.fnUntraced(function* (
			id: AutomationId,
			payload: UpdateAutomationBody,
		) {
			const workspaceId = yield* CurrentWorkspace
			const current = yield* loadAutomation(id, workspaceId)
			const agent =
				payload.agent === undefined || payload.agent === null
					? payload.agent
					: yield* agentOf(payload.agent)
			const environment_id =
				payload.environment_id === undefined || payload.environment_id === null
					? payload.environment_id
					: yield* environmentOf(payload.environment_id)
			const text =
				payload.initial_events === undefined || payload.initial_events === null
					? payload.initial_events
					: yield* textOf(payload.initial_events)

			const currentSchedule = parseAutomationScheduleJson(current.details.schedule_json)
			const currentCron = currentSchedule?.type === "cron" ? currentSchedule : undefined
			const requestedSchedule = payload.schedule
			const schedule =
				requestedSchedule === undefined
					? currentSchedule
					: requestedSchedule === null
						? null
						: requestedSchedule.type === "once"
							? scheduleFromPublic(requestedSchedule)
							: {
									type: "cron" as const,
									expression: requestedSchedule.expression ?? currentCron?.expression ?? "",
									timezone: requestedSchedule.timezone ?? currentCron?.timezone ?? "",
								}

			const currentInputsText =
				current.details.session_inputs_json === "" || current.details.session_inputs_json === "{}"
					? undefined
					: current.details.session_inputs_json
			const currentInputs = sessionInputsOfSnapshot(currentInputsText)
			const inputs = yield* sessionInputsOf(payload, currentInputs)
			const currentGraph = graphOfSnapshot(
				current.config.graphJson === "" ? undefined : current.config.graphJson,
			)
			const graph = yield* graphOf(payload, currentGraph)
			const graphChanged = canonicalJson(graph) !== canonicalJson(currentGraph)
			const platform_triggers =
				payload.platform_triggers === undefined
					? (current.details.platform_config_json ?? undefined)
					: encodePlatformAutomationConfig(payload.platform_triggers)
			const polling =
				payload.polling === undefined
					? (current.details.polling_json ?? undefined)
					: payload.polling === null
						? undefined
						: encodeAutomationPolling(payload.polling)

			yield* validateCatalogPoll(payload.polling)
			yield* checkWorkflowResources(graph, workspaceId)
			yield* checkWorkflowCredentials(
				graph,
				workspaceId,
				decodeAutomationPolling(polling)?.credential,
			)
			if (graphChanged) {
				yield* requireJudgment(graph, workspaceId)
			}

			const nextAgentId =
				agent === undefined
					? current.details.agent_id === ""
						? null
						: AgentId.make(current.details.agent_id)
					: (agent?.agent_id ?? null)
			const nextProfile =
				payload.agent === undefined
					? (current.details.agent_profile ?? null)
					: typeof payload.agent === "object"
						? (payload.agent?.profile ?? null)
						: null
			const nextAgentVersionInput =
				agent === undefined
					? current.details.agent_version === 0
						? null
						: current.details.agent_version
					: (agent?.agent_version ?? null)
			const nextEnvId =
				environment_id === undefined
					? current.details.environment_id === ""
						? null
						: EnvironmentId.make(current.details.environment_id)
					: environment_id
			const nextText =
				text === undefined ? (current.details.text === "" ? null : current.details.text) : text
			const nextName = payload.name ?? current.config.name
			const nextDescription =
				payload.description === undefined ? current.details.description : payload.description

			yield* validateGraph(graph, nextText, {
				agent_id: nextAgentId,
				environment_id: nextEnvId,
			})
			const graphFields = yield* storedGraph(graph)
			const scheduleJson = encodeAutomationScheduleJson(schedule)
			const updateProblem = automationScheduleProblem(
				schedule,
				graphFields.graph,
				scheduleJson === encodeAutomationScheduleJson(currentSchedule)
					? undefined
					: yield* Clock.currentTimeMillis,
			)
			if (updateProblem !== null) {
				return yield* rejectUnusableSchedule(updateProblem)
			}
			const metadata =
				payload.metadata === undefined
					? current.details.metadata_json
					: yield* applyMetadataPatch(current.details.metadata_json, payload.metadata)

			const { resolvedAgentVersion } = yield* validateAgentAndEnvironment(
				workspaceId,
				nextAgentId,
				nextProfile && nextAgentId && agent !== undefined
					? yield* profileVersion(
							tenants,
							workspaceId,
							nextAgentId,
							nextProfile,
							nextAgentVersionInput,
						)
					: nextAgentVersionInput,
				nextEnvId,
				agent === undefined && environment_id === undefined ? "saved" : "live",
			)

			if (
				graphChanged ||
				givesSessionInputs(payload) ||
				agent !== undefined ||
				environment_id !== undefined
			) {
				yield* checkWorkflowAgents(
					graph,
					id,
					{
						agent_id: nextAgentId,
						agent_version: resolvedAgentVersion,
						environment_id: nextEnvId,
					},
					inputs,
					workspaceId,
				)
			}

			const storedInputs = yield* storedSessionInputs(inputs)
			if (current.config.status === "archived") {
				return yield* rejectArchived(`Automation ${id} is archived.`, id)
			}
			if (payload.revision !== undefined && payload.revision !== current.details.revision) {
				return yield* reject(
					409,
					`The automation changed (revision conflict: expected ${payload.revision}, current is ${current.details.revision}).`,
				)
			}
			const graphJson = graphFields.graph ?? ""
			const sessionInputsJson = storedInputs.session_inputs ?? "{}"
			const nextRevision = current.details.revision + 1
			const changed =
				metadata !== current.details.metadata_json ||
				nextName !== current.config.name ||
				nextDescription !== current.details.description ||
				(nextText ?? "") !== current.details.text ||
				!sameSessionInputs(inputs, currentInputs) ||
				graphChanged ||
				(platform_triggers ?? null) !== current.details.platform_config_json ||
				(polling ?? null) !== current.details.polling_json ||
				scheduleJson !== current.details.schedule_json ||
				(nextAgentId ?? "") !== current.details.agent_id ||
				nextProfile !== (current.details.agent_profile ?? null) ||
				(resolvedAgentVersion ?? 0) !== current.details.agent_version ||
				(nextEnvId ?? "") !== current.details.environment_id

			if (!changed) {
				return yield* present(current)
			}

			const result = yield* automations.forAutomation(id).publishRevision({
				workspace: workspaceId,
				revision: current.details.revision,
				allowArchived: agent === undefined && environment_id === undefined && !graphChanged,
				scheduleCron: schedule?.type === "cron" ? schedule.expression : null,
				metadata,
				definition: {
					name: nextName,
					description: nextDescription,
					agent_id: nextAgentId ?? "",
					agent_profile: nextProfile,
					agent_version: resolvedAgentVersion ?? 0,
					environment_id: nextEnvId ?? "",
					text: nextText ?? "",
					schedule_json: scheduleJson,
					graph_json: graphJson,
					polling_json: polling ?? null,
					platform_config_json: platform_triggers ?? null,
					session_inputs_json: sessionInputsJson,
				},
			})
			if (result.kind === "unavailable") {
				return yield* checkClaim(result.claimed)
			}
			if (result.kind === "conflict") {
				if (payload.revision === undefined) {
					return null
				}
				return yield* reject(
					409,
					`The automation changed (revision conflict: expected ${payload.revision}, current is ${result.revision}).`,
				)
			}
			const { config: updatedConfig, details: updatedDetails } = result
			yield* publishAutomationEvent("automation.updated", id, workspaceId, `r${nextRevision}`)
			return yield* present({
				config: updatedConfig,
				details: updatedDetails,
				stats: current.stats,
			})
		})

		const update = Effect.fnUntraced(function* (id: AutomationId, payload: UpdateAutomationBody) {
			for (let attempt = 0; attempt < 4; attempt++) {
				const updated = yield* tryUpdate(id, payload)
				if (updated !== null) {
					return updated
				}
			}
			return yield* reject(409, "The automation changed. Reload it before trying again.")
		})

		const setPaused = Effect.fnUntraced(function* (
			id: AutomationId,
			paused: boolean,
			acceptedOnceAt?: number,
		) {
			const workspaceId = yield* CurrentWorkspace
			const { stats } = yield* loadAutomation(id, workspaceId)
			const changed = yield* automations
				.forAutomation(id)
				.setPauseReason(paused ? PAUSED_MANUALLY : null, acceptedOnceAt)
			if (changed === null) {
				return yield* rejectArchived(`Automation ${id} is archived.`, id)
			}
			const { config, details } = changed
			yield* publishAutomationEvent(
				paused ? "automation.paused" : "automation.unpaused",
				id,
				workspaceId,
			)
			return yield* present({ config, details, stats })
		})

		const unpause = Effect.fnUntraced(function* (id: AutomationId, payload: UnpauseAutomationBody) {
			if (payload.schedule !== undefined) {
				yield* update(id, { schedule: payload.schedule })
			}
			const { config, details } = yield* loadAutomation(id, yield* CurrentWorkspace)
			const schedule = parseAutomationScheduleJson(details.schedule_json)
			if (config.status === "paused" && schedule?.type === "once") {
				const problem = automationScheduleProblem(
					schedule,
					undefined,
					yield* Clock.currentTimeMillis,
				)
				const ran =
					details.pause_reason === SCHEDULE_EXHAUSTED ||
					(yield* automations
						.forAutomation(id)
						.runOfSlot(deterministicScheduleSlotId(id, schedule.at))) !== null
				if (!ran) {
					if (problem !== null) {
						return yield* reject(400, `${problem} Send schedule: null to unpause without one.`)
					}
					return yield* setPaused(id, false, schedule.at)
				}
			}
			return yield* setPaused(id, false)
		})

		const archive = (
			id: AutomationId,
			request: HttpServerRequest.HttpServerRequest,
			revision?: number,
		) =>
			Effect.gen(function* () {
				yield* requireEmptyBody(
					request,
					"Automation archive takes no body. Pass revision in the query string.",
				)
				const workspaceId = yield* CurrentWorkspace
				const current = yield* loadAutomation(id, workspaceId)
				const result = yield* automations
					.forAutomation(id)
					.archive({ workspaceId, expectedRevision: revision })
				if (result.kind === "not_found") {
					return yield* reject(404, `Automation ${id} not found.`, { resource_id: id })
				}
				if (result.kind === "conflict") {
					return yield* reject(
						409,
						`The automation changed (revision conflict: expected ${revision}, current is ${result.revision}).`,
					)
				}
				if (result.changed) {
					yield* publishAutomationEvent("automation.archived", id, workspaceId, "archived")
				}
				return yield* present({
					config: result.config,
					details: result.details,
					stats: current.stats,
				})
			}).pipe(handled)

		const queueRunWithIdempotency = Effect.fnUntraced(function* (params: {
			readonly id: AutomationId
			readonly workspaceId: WorkspaceId
			readonly idempotencyKey: string | undefined
			readonly scopePrefix: string
			readonly fingerprint: (graph: AutomationGraph) => string
			/** what v0.0.9 stored for the same request */
			readonly previousFingerprint?: string
			readonly graphJson: string
			/** Starts the run; a keyed start passes its command as the run's slot, so it starts once. */
			readonly start: (slot: string | null) => Effect.Effect<StartAutomationRunResult, HandlerError>
		}) {
			const stub = automations.forAutomation(params.id)
			const commandId =
				params.idempotencyKey === undefined
					? undefined
					: yield* idempotentCommandId(digest, params.scopePrefix, [
							params.id,
							params.idempotencyKey,
						])
			const replay = Effect.fnUntraced(function* (run: number, recorded?: string) {
				const { meta } = yield* loadRunRecord(automationRunId(params.id, run), params.workspaceId)
				const graph = graphOfSnapshot(meta.graphJson || undefined)
				const saved = recorded ?? admittedRequest(params.id, meta.triggerJson)
				if (
					saved === undefined ||
					(saved !== params.fingerprint(graph) && saved !== params.previousFingerprint)
				) {
					return yield* reusedKey
				}
				return receipt(params.id, graph, run)
			})
			if (commandId !== undefined) {
				const prev = yield* readRunIdempotency(stub, commandId)
				if (prev !== undefined) {
					return yield* replay(prev.run, prev.fingerprint)
				}
			}
			const result = yield* params.start(commandId ?? null)
			if (result.status === "not_found") {
				return yield* reject(404, `Automation ${params.id} not found.`, { resource_id: params.id })
			}
			if (result.status === "archived") {
				return yield* rejectArchived(`Automation ${params.id} is archived.`, params.id)
			}
			if (result.status === "paused") {
				return yield* reject(409, `Automation ${params.id} is paused.`)
			}
			if (result.status === "workspace_paused") {
				return yield* rejectWorkspacePaused(params.workspaceId)
			}
			if (result.status === "at_capacity") {
				return yield* rateLimited(AUTOMATION_AT_CAPACITY, result.retry_at_ms)
			}
			if (result.status === "starting") {
				if (result.revisionChanged) {
					return yield* reject(
						409,
						"The automation changed before the run could start. Review the current workflow and retry.",
					)
				}
				return yield* rateLimited("Another request is still starting this run.", result.retry_at_ms)
			}
			if (result.status === "duplicate") {
				const pos = automationRunPosition(result.run_id)
				if (pos === undefined || pos.id !== params.id) {
					return yield* reusedKey
				}
				return yield* replay(pos.run)
			}
			if (commandId === undefined) {
				return receipt(params.id, graphOfSnapshot(params.graphJson || undefined), result.run_number)
			}
			// The definition can change between the handler's check and admission.
			const { meta } = yield* loadRunRecord(result.run_id, params.workspaceId)
			const graph = graphOfSnapshot(meta.graphJson || undefined)
			yield* stub.setPollingCursor(
				runIdempotencyKey(commandId),
				JSON.stringify({
					run: result.run_number,
					session_id: sessionIdOfNextRun(params.id, result.run_number - 1),
					fingerprint: params.fingerprint(graph),
				} satisfies RunIdempotencyRecord),
			)
			return receipt(params.id, graph, result.run_number)
		})

		const run = Effect.fnUntraced(function* (
			id: AutomationId,
			key: string | undefined,
			request: HttpServerRequest.HttpServerRequest,
		) {
			yield* requireEmptyBody(request, "run takes no body. Send input to run_with_input.")
			const workspaceId = yield* CurrentWorkspace
			const { config, details } = yield* loadAutomation(id, workspaceId)
			return yield* queueRunWithIdempotency({
				id,
				workspaceId,
				idempotencyKey: key,
				scopePrefix: "run-automation",
				fingerprint: () => "manual",
				graphJson: config.graphJson,
				start: (slot) =>
					executor.startRun({
						slot_id: slot,
						expectedRevision: details.revision,
						automation_id: id,
						workspace_id: workspaceId,
						trigger_type: "manual",
					}),
			})
		})

		const hasRunWithInput = Effect.fnUntraced(function* (id: AutomationId, key: string) {
			const commandId = yield* idempotentCommandId(digest, RUN_WITH_INPUT_SCOPE, [id, key])
			return (yield* readRunIdempotency(automations.forAutomation(id), commandId)) !== undefined
		})

		const runWithInput = Effect.fnUntraced(function* (
			id: AutomationId,
			key: string | undefined,
			input: Schema.Json,
			expectedRevision?: number,
		) {
			const workspaceId = yield* CurrentWorkspace
			const { config, details } = yield* loadAutomation(id, workspaceId)
			const body = canonicalJson(input)
			if (new TextEncoder().encode(body).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
				return yield* reject(400, "The automation input exceeds 64 KiB.")
			}
			const delivery: AutomationDelivery = { source: "manual", body }
			const fingerprint = yield* Effect.promise(() => runInputFingerprint(body))
			return yield* queueRunWithIdempotency({
				id,
				workspaceId,
				idempotencyKey: key,
				scopePrefix: RUN_WITH_INPUT_SCOPE,
				fingerprint: () => fingerprint,
				previousFingerprint: body,
				graphJson: config.graphJson,
				start: (slot) =>
					executor.startRun({
						slot_id: slot,
						expectedRevision: expectedRevision ?? details.revision,
						automation_id: id,
						workspace_id: workspaceId,
						trigger_type: "manual",
						delivery,
					}),
			})
		})

		const rerun = Effect.fnUntraced(function* (
			original: string,
			requested: string | undefined,
			key: string | undefined,
		) {
			const workspaceId = yield* CurrentWorkspace
			const { position, meta, details } = yield* loadRunRecord(original, workspaceId)
			if (details.delivery_erased) {
				return yield* reject(409, "The run’s delivery was deleted and can no longer be replayed.")
			}
			const current = yield* loadAutomation(position.id, workspaceId)
			const graph = graphOfSnapshot(
				current.config.graphJson === "" ? undefined : current.config.graphJson,
			)
			return yield* queueRunWithIdempotency({
				id: position.id,
				workspaceId,
				idempotencyKey: key,
				scopePrefix: "rerun-automation",
				fingerprint: (published) => JSON.stringify([original, requested ?? published.start]),
				graphJson: current.config.graphJson,
				start: (slot) =>
					Effect.gen(function* () {
						const start = requested ?? graph.start
						if (!Object.hasOwn(graph.nodes, start)) {
							return yield* reject(
								400,
								`The published workflow has no step ${start}. Send start with one of its steps: ${Object.keys(graph.nodes).join(", ")}.`,
								{ code: ERROR_CODES.automationGraphUnusable },
							)
						}
						const origTrigger = parseRunTrigger(meta.triggerJson)
						return yield* executor.startRun({
							slot_id: slot,
							automation_id: position.id,
							workspace_id: workspaceId,
							trigger_type: "replay",
							resume_from_run_id: original,
							expectedRevision: current.details.revision,
							start_node: start,
							...(origTrigger?.delivery === undefined ? {} : { delivery: origTrigger.delivery }),
						})
					}),
			})
		})

		const rerunFailedItems = Effect.fnUntraced(function* (
			original: string,
			requested: string | undefined,
			key: string | undefined,
		) {
			const workspaceId = yield* CurrentWorkspace
			const { position, meta, details } = yield* loadRunRecord(original, workspaceId)
			if (details.delivery_erased) {
				return yield* reject(409, "The run’s delivery was deleted and can no longer be replayed.")
			}
			if (meta.status === "running" || meta.status === "waiting") {
				return yield* reject(409, "Wait for the run to end before you retry its failed items.")
			}
			const { config, details: published } = yield* loadAutomation(position.id, workspaceId)
			return yield* queueRunWithIdempotency({
				id: position.id,
				workspaceId,
				idempotencyKey: key,
				scopePrefix: "rerun-failed-items",
				fingerprint: (graph) => JSON.stringify([original, batchStep(graph, requested)]),
				graphJson: config.graphJson,
				start: (slot) =>
					Effect.gen(function* () {
						const graph = graphOfSnapshot(config.graphJson || undefined)
						const node = batchStep(graph, requested)
						const { nodes } = graph
						const batch = node === undefined ? undefined : nodes[node]
						if (node === undefined || batch?.type !== "batch") {
							return yield* reject(
								400,
								"Name the batch step whose failed items should run in start.",
								{
									code: ERROR_CODES.automationGraphUnusable,
								},
							)
						}
						const ran = graphOfSnapshot(meta.graphJson === "" ? undefined : meta.graphJson).nodes[
							node
						]
						if (ran?.type !== "batch" || ran.items !== batch.items) {
							return yield* reject(
								409,
								`The items of ${node} changed since this run. Rerun the whole run instead.`,
							)
						}
						const trigger = parseRunTrigger(meta.triggerJson)
						const stub = automations.forRun(original)
						const visit = (yield* stub.latestBatchVisit(node)) ?? 1
						if (
							meta.status === "completed" &&
							(yield* stub.countBatchItems(node, visit)).failed === 0
						) {
							return yield* reject(409, `No item of ${node} failed in this run.`)
						}
						const indexes =
							visit === 1 && trigger?.done_items?.node === node
								? [...trigger.done_items.indexes]
								: []
						let afterIndex = -1
						for (;;) {
							const page = yield* stub.listBatchItems({
								node,
								visit,
								status: "done",
								afterIndex,
								limit: DONE_ITEMS_PAGE,
							})
							indexes.push(...page.map(({ index }) => index))
							const last = page.at(-1)
							if (last === undefined || page.length < DONE_ITEMS_PAGE) {
								break
							}
							afterIndex = last.index
						}
						return yield* executor.startRun({
							slot_id: slot,
							automation_id: position.id,
							workspace_id: workspaceId,
							trigger_type: "replay",
							resume_from_run_id: original,
							expectedRevision: published.revision,
							start_node: node,
							done_items: { node, indexes },
							...(trigger?.delivery === undefined ? {} : { delivery: trigger.delivery }),
						})
					}),
			})
		})

		const createBatchRun = Effect.fnUntraced(function* (
			{
				name = "Batch run",
				agent,
				environment_id,
				items,
				run_budget_micro_usd,
				...step
			}: CreateBatchRunBody,
			key: string | undefined,
		) {
			const workspaceId = yield* CurrentWorkspace
			const { agent_id, agent_version } = yield* agentOf(agent)
			const { resolvedAgentVersion } = yield* validateAgentAndEnvironment(
				workspaceId,
				agent_id,
				agent_version,
				environment_id,
				"live",
			)
			const graph: AutomationGraph = {
				start: BATCH_NODE,
				nodes: {
					[BATCH_NODE]: {
						type: "batch",
						items: "{{trigger.body.items}}",
						...step,
						then: { out: null, error: null },
					},
				},
			}
			const context = triggerContext({
				trigger: "manual",
				scheduled_at: null,
				delivery: { source: "manual", body: JSON.stringify({ items }) },
			})
			const [absent] = absentReferences(graph, context, [{ node: BATCH_NODE, steps: [] }])
			if (absent !== undefined) {
				return yield* reject(
					400,
					`The prompt reads {{${absent.path}}}, which neither an item nor the request has. Correct the name, leave it out, or send the field as null.`,
					{ code: ERROR_CODES.automationGraphUnusable },
				)
			}
			const definition: CreateAutomationBody = {
				name,
				agent,
				environment_id,
				...graph,
				...(run_budget_micro_usd === undefined ? {} : { run_budget_micro_usd }),
			}
			const definitionKey = yield* idempotentCommandId(digest, "batch-run", [
				canonicalJson(definition),
			])
			// A profile names its version when a Session starts.
			const wantedVersion =
				typeof agent === "object" && agent.profile !== undefined ? 0 : (resolvedAgentVersion ?? 0)
			// An automation archived, edited or made for an earlier Agent version no longer runs this
			// definition, so the next copy does. A retried key stays with the copy that took it.
			for (let copy = 1; ; copy++) {
				const automation = yield* create(definition, `${definitionKey}:${copy}`)
				const id = AutomationId.make(automation.id)
				const isCurrent =
					automation.archived_at === null &&
					automation.revision === 1 &&
					(automation.agent?.version ?? 0) >= wantedVersion
				if (isCurrent || (key !== undefined && (yield* hasRunWithInput(id, key)))) {
					return yield* runWithInput(id, key, { items }, 1)
				}
			}
		})

		const recoverFailedRun = Effect.fnUntraced(function* (source: string, key: string | undefined) {
			const workspaceId = yield* CurrentWorkspace
			const { position, meta, details } = yield* loadRunRecord(source, workspaceId)
			yield* loadAutomation(position.id, workspaceId)
			return yield* queueRunWithIdempotency({
				id: position.id,
				workspaceId,
				idempotencyKey: key,
				scopePrefix: "recover-automation-run",
				fingerprint: () => source,
				graphJson: meta.graphJson,
				start: () =>
					Effect.gen(function* () {
						if (details.delivery_erased || details.delivery_sealed) {
							return yield* reject(409, "The original run’s delivery was deleted.")
						}
						const existingRecovery = parseRunRecovery(details.recovery_json)
						if (existingRecovery.recovery_run_id !== undefined) {
							return yield* reject(409, "A recovery was already queued for this run.")
						}
						const runRecord = yield* findRunById(source, workspaceId)
						if (runRecord.status !== "failed") {
							return yield* reject(
								409,
								runRecord.first_turn?.status === "failed" ||
									runRecord.first_turn?.status === "terminated"
									? "The turn failed in the session this run opened, so the run has no step to recover. Rerun it to run the current workflow again with the same delivery."
									: "This run did not fail, so it has no step to recover.",
							)
						}
						const point = yield* executor.findRecoverableStep({ run_id: source })
						if (point === undefined) {
							return yield* reject(
								409,
								"This run has no recoverable failed step. Rerun it to run the current workflow again with the same delivery.",
							)
						}
						return yield* executor.recoverRun({
							automation_id: position.id,
							workspace_id: workspaceId,
							run_id: source,
							...(point.branch === undefined ? {} : { branch_id: point.branch.branch_id }),
						})
					}),
			})
		})

		const waitingTarget = Effect.fnUntraced(function* (raw: string, branch: string | undefined) {
			const root = yield* loadRunRecord(raw)
			const { meta, details } = root
			if (branch === undefined) {
				return {
					targetRunId: raw,
					meta,
					details,
					endingAbove: undefined,
					standing: runStanding("run", meta, details),
				}
			}
			const { endingAbove } = yield* findBranch(raw, details, branch, yield* CurrentWorkspace).pipe(
				Effect.catch(() => reject(409, "This run has no branch with that ID.")),
			)
			const record = yield* automations.forRun(branch).getRecord()
			if (record.meta === null) {
				return yield* reject(409, "This run has no branch with that ID.")
			}
			const target = { targetRunId: branch, meta: record.meta, details: record.details }
			if (isEnding(root)) {
				return { ...target, endingAbove: root, standing: runStanding("run", meta, details) }
			}
			const branchState = endingAbove ?? target
			return {
				...target,
				endingAbove,
				standing: runStanding("branch", branchState.meta, branchState.details),
			}
		})

		const signalToken = Effect.fnUntraced(function* (raw: string, branch: string | undefined) {
			const { meta, details, endingAbove, standing } = yield* waitingTarget(raw, branch)
			const pos = parseRunPosition(details.position_json)
			const wait = endingAbove === undefined ? openWaitOf(meta, pos) : null
			const now = yield* Clock.currentTimeMillis
			if (
				wait === null ||
				wait.kind !== "signal" ||
				wait.token === undefined ||
				details.cancel_requested ||
				now >= automationWaitDeadline(wait.deadline_at, pos.execution_deadline)
			) {
				return yield* reject(409, `This run has no active signal token. ${standing}`)
			}
			return {
				node: wait.node,
				token: wait.token,
				...(wait.visit === undefined ? {} : { visit: wait.visit }),
			}
		})

		// Until the run waits again, repeating the saved answer succeeds, so a client can retry a lost reply.
		const settledAnswer = Effect.fnUntraced(function* <
			Resolution extends "approved" | "declined" | "cancelled" | "received",
		>(
			raw: string,
			node: string,
			resolution: Resolution,
			visit: number | undefined,
			branch: string | undefined,
		) {
			const { targetRunId, meta, standing } = yield* waitingTarget(raw, branch)
			const saved = yield* automations.forRun(targetRunId).getWait(nodeVisitKey(node, visit ?? 1))
			if (
				meta.status !== "waiting" &&
				resolution !== "received" &&
				(resolution === "cancelled" || saved?.kind === "approval") &&
				savedAnswer(saved) === resolution
			) {
				return { run_id: raw, resolution }
			}
			return yield* reject(
				409,
				waitRefusal(
					branch === undefined ? "run" : "branch",
					node,
					saved,
					standing,
					yield* Clock.currentTimeMillis,
				),
			)
		})

		const resolveWaitEndpoint = Effect.fnUntraced(function* <
			Resolution extends "approved" | "declined" | "cancelled" | "received",
		>(
			raw: string,
			node: string,
			resolution: Resolution,
			visit?: number,
			token?: string,
			branch?: string,
		) {
			const { targetRunId, meta, details, endingAbove } = yield* waitingTarget(raw, branch)
			const pos = parseRunPosition(details.position_json)
			const wait =
				details.cancel_requested || endingAbove !== undefined ? null : openWaitOf(meta, pos)
			const expectedKind = resolution === "received" ? "signal" : "approval"
			if (
				wait === null ||
				wait.node !== node ||
				(wait.visit ?? 1) !== (visit ?? 1) ||
				(resolution !== "cancelled" && wait.kind !== expectedKind)
			) {
				return yield* settledAnswer(raw, node, resolution, visit, branch)
			}
			if (resolution === "received" && wait.token !== undefined && token !== wait.token) {
				return yield* reject(400, "The signal token does not match this wait.", {
					code: ERROR_CODES.signalTokenMismatch,
				})
			}
			if (resolution !== "cancelled" && (yield* tenants.workspacePaused(meta.tenantId))) {
				const until = automationWaitDeadline(wait.deadline_at, pos.execution_deadline)
				return yield* reject(
					409,
					`Workspace ${meta.tenantId} is paused, so the answer was not recorded. Answer again after the workspace resumes. The wait still ends at ${DateTime.formatIso(DateTime.makeUnsafe(until))}.`,
					{ code: ERROR_CODES.workspacePaused },
				)
			}
			const res = yield* executor.resolveWait({
				run_id: targetRunId,
				wait_id: wait.wait_id,
				payload: { resolution, ...(token === undefined ? {} : { token }) },
			})
			if (!res.resolved) {
				return yield* settledAnswer(raw, node, resolution, visit, branch)
			}
			return { run_id: raw, resolution }
		})

		const cancelRun = Effect.fnUntraced(function* (
			raw: string,
			node: string | undefined,
			visit: number | undefined,
			branch: string | undefined,
		) {
			if (node !== undefined) {
				return yield* resolveWaitEndpoint(raw, node, "cancelled", visit, undefined, branch)
			}
			if (visit !== undefined || branch !== undefined) {
				return yield* reject(400, "A branch or step visit requires a node.")
			}
			const { meta, details } = yield* loadRunRecord(raw)
			if (meta.status === "completed" || meta.status === "failed") {
				return yield* reject(409, runStanding("run", meta, details))
			}
			const res = yield* executor.requestCancel(raw)
			if (!res.cancelled) {
				return yield* reject(409, "This workflow is no longer running.")
			}
			return { run_id: raw, resolution: "cancelled" as const }
		})

		const listAutomationRunsPage = Effect.fnUntraced(function* (
			id: AutomationId,
			workspaceId: WorkspaceId,
			after: number | undefined,
			order: "asc" | "desc",
			limit: number,
			status: AutomationRun["status"] | undefined,
			outcome: AutomationRunOutcome | undefined,
		) {
			const { details } = yield* loadAutomation(id, workspaceId)
			const budget = RUN_HISTORY_BATCH_SIZE * RUN_HISTORY_MAX_BATCHES
			const candidates = Array.from(
				Iterable.take(runNumbers(details.runs_count, after, order), budget + 1),
			)
			const more = candidates.length > budget
			if (more) {
				candidates.pop()
			}
			const results: Array<AutomationRun> = []
			for (let offset = 0; offset < candidates.length; offset += RUN_HISTORY_BATCH_SIZE) {
				const batch = candidates.slice(offset, offset + RUN_HISTORY_BATCH_SIZE)
				const loaded = yield* Effect.forEach(
					batch,
					(runNum) =>
						findRunById(automationRunId(id, runNum), workspaceId).pipe(
							Effect.orElseSucceed(() => null),
						),
					{ concurrency: 8 },
				)
				for (const item of loaded) {
					if (item === null) {
						continue
					}
					if (status !== undefined && item.status !== status) {
						continue
					}
					if (outcome !== undefined && automationRunOutcome(item) !== outcome) {
						continue
					}
					if (results.length === limit) {
						return listPage(results, String(results.at(-1)?.run))
					}
					results.push(item)
				}
			}
			return listPage(results, more ? String(candidates.at(-1)) : null)
		})

		return handlers
			.handle("testAutomation", ({ payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if (yield* tenants.workspacePaused(workspaceId)) {
						return yield* rejectWorkspacePaused(workspaceId)
					}
					if (payload.automation_id === undefined) {
						return yield* testAutomation(
							payload,
							workspaceId,
							checkWorkflowCredentials,
							checkWorkflowResources,
							digest,
							canUseWorkflowResource,
							budgeted,
						)
					}
					const id = AutomationId.make(payload.automation_id)
					yield* loadAutomation(id, workspaceId)
					const state = yield* readAutomationUserState(automations.forAutomation(id))
					return yield* testAutomation(
						payload,
						workspaceId,
						checkWorkflowCredentials,
						checkWorkflowResources,
						digest,
						canUseWorkflowResource,
						budgeted,
						{
							id: `preview/${yield* random.uuidV4()}`,
							values: state.values,
						},
					)
				}).pipe(Effect.provide(SystemOneJudgmentLive), handled),
			)
			.handle("retrieveSample", ({ params }) => retrieveSample(params.automation_id).pipe(handled))
			.handle("updateSample", ({ params, payload }) =>
				updateSample(params.automation_id, payload.revision, payload.run_id).pipe(handled),
			)
			.handle("retrieveDraft", ({ params }) => handled(retrieveDraft(params.automation_id)))
			.handle("saveDraft", ({ params, payload }) =>
				handled(saveDraft(params.automation_id, payload)),
			)
			.handle("restoreDraft", ({ params, payload }) =>
				handled(restoreDraft(params.automation_id, payload)),
			)
			.handle("discardDraft", ({ params, payload }) =>
				handled(discardDraft(params.automation_id, payload.revision)),
			)
			.handle("publishDraft", ({ params, payload }) =>
				handled(publishDraft(params.automation_id, payload.revision)),
			)
			.handle("retrieveState", ({ params }) =>
				loadAutomation(params.automation_id).pipe(
					Effect.andThen(readAutomationUserState(automations.forAutomation(params.automation_id))),
					handled,
				),
			)
			.handle("resetState", ({ params }) =>
				loadAutomation(params.automation_id).pipe(
					Effect.andThen(resetAutomationUserState(automations.forAutomation(params.automation_id))),
					Effect.as({ cleared: true as const }),
					handled,
				),
			)
			.handle("testTools", ({ payload }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					testAutomationTools(
						payload,
						random,
						workspaceId,
						checkWorkflowCredentials,
						checkWorkflowResources,
					),
				).pipe(handled),
			)
			.handle("create", ({ payload, headers }) =>
				create(payload, headers["idempotency-key"]).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				update(params.automation_id, payload).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const normalized = byResourceName(query)
					const limit = normalized.limit ?? 50
					const afterEntry =
						normalized.page === undefined ? undefined : parseListingCursor(normalized.page)
					const rows = yield* tenants.forTenant(workspaceId).pageListingRows(
						{
							kind: "automation",
							workspace_id: workspaceId,
							include_archived: normalized.include_archived ?? false,
							agent_id: normalized.agent_id ?? null,
							...(normalized.name_contains === undefined
								? {}
								: { name_contains: normalized.name_contains }),
							order: normalized.order ?? "desc",
						},
						afterEntry,
						limit + 1,
					)
					const hasMore = rows.length > limit
					const slice = hasMore ? rows.slice(0, limit) : rows
					const { data, lastHandled, firstOmitted } = yield* hydratePage(slice, (entry) =>
						loadAutomation(AutomationId.make(entry.id), workspaceId).pipe(
							Effect.flatMap(present),
							Effect.orElseSucceed(() => null),
						),
					)
					const lastEntry = slice.at(-1)
					const cursor =
						firstOmitted !== undefined && lastHandled !== undefined
							? listingCursor(lastHandled)
							: hasMore && lastEntry !== undefined
								? listingCursor(lastEntry)
								: null
					return listPage(data, cursor)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(loadAutomation(params.automation_id), presentWithIncoming).pipe(handled),
			)
			.handle("getVersion", ({ params }) =>
				Effect.gen(function* () {
					yield* loadAutomation(params.automation_id)
					const version = yield* automations
						.forAutomation(params.automation_id)
						.getVersion(params.revision)
					if (version === null) {
						return yield* reject(
							404,
							`Automation ${params.automation_id} version ${params.revision} not found.`,
						)
					}
					return automationVersionResource(params.automation_id, version)
				}).pipe(handled),
			)
			.handle("pause", ({ params }) => setPaused(params.automation_id, true).pipe(handled))
			.handle("unpause", ({ params, payload }) =>
				unpause(params.automation_id, payload).pipe(handled),
			)
			.handle("archive", ({ params, query, request }) =>
				archive(params.automation_id, request, query.revision),
			)
			.handle("run", ({ params, headers, request }) =>
				run(params.automation_id, headers["idempotency-key"], request).pipe(handled),
			)
			.handle("runWithInput", ({ params, headers, payload }) =>
				runWithInput(params.automation_id, headers["idempotency-key"], payload.input).pipe(handled),
			)
			.handle("listRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.automation_id
					const after = query.page === undefined ? undefined : Number(query.page)
					const order = query.order ?? "desc"
					const limit = query.limit ?? 50
					const outcome = query.outcome
					const status =
						query.status ??
						(outcome === "queued" || outcome === "skipped" || outcome === "cancelled"
							? outcome
							: undefined)
					return yield* listAutomationRunsPage(
						id,
						workspaceId,
						after,
						order,
						limit,
						status,
						outcome,
					)
				}).pipe(handled),
			)
			.handle("getRun", ({ params }) =>
				retrieveRunTrace(automationRunId(params.automation_id, params.run), undefined).pipe(
					handled,
				),
			)
			.handle("getRunById", ({ params, query }) =>
				retrieveRunTrace(params.automation_run_id, query.branch_id).pipe(handled),
			)
			.handle("getStepOutput", ({ params, query }) =>
				getStepOutput(params.automation_run_id, params.position, query.branch_id).pipe(handled),
			)
			.handle("listBatchItems", ({ params, query }) =>
				Effect.gen(function* () {
					const { details } = yield* loadRunRecord(params.automation_run_id)
					const stub = automations.forRun(params.automation_run_id)
					const after = query.page === undefined ? undefined : Number(query.page)
					if (after !== undefined && !(Number.isSafeInteger(after) && after >= 0)) {
						return yield* reject(400, "page is not a page token this list answered.")
					}
					const visit = query.visit ?? (yield* stub.latestBatchVisit(params.node)) ?? 1
					const limit = query.limit ?? 50
					const items = yield* stub.listBatchItems({
						node: params.node,
						visit,
						...(query.status === undefined ? {} : { status: query.status }),
						...(after === undefined ? {} : { afterIndex: after }),
						limit: limit + 1,
					})
					const kept = items.slice(0, limit)
					const page = details.delivery_sealed ? kept.map(withoutItemContents) : kept
					const last = page.at(-1)
					return {
						data: page.map(({ index, state }) =>
							state.type === "running"
								? { index, status: "running" as const, session_id: SessionId.make(state.sessionId) }
								: state.type === "done"
									? {
											index,
											status: "done" as const,
											session_id: SessionId.make(state.sessionId),
											output: state.output,
										}
									: {
											index,
											status: "failed" as const,
											session_id: state.sessionId === null ? null : SessionId.make(state.sessionId),
											error: { type: state.errorType, message: state.message },
										},
						),
						next_page: items.length > limit && last !== undefined ? String(last.index) : null,
						visit,
						summary: yield* stub.countBatchItems(params.node, visit),
					}
				}).pipe(handled),
			)
			.handle("getRunDelivery", ({ params }) => getDelivery(params.automation_run_id).pipe(handled))
			.handle("deleteRunDelivery", ({ params }) =>
				eraseDelivery(params.automation_run_id).pipe(handled),
			)
			.handle("rerun", ({ params, query, headers }) =>
				query.items === undefined
					? rerun(params.automation_run_id, query.start, headers["idempotency-key"]).pipe(handled)
					: rerunFailedItems(
							params.automation_run_id,
							query.start,
							headers["idempotency-key"],
						).pipe(handled),
			)
			.handle("createBatchRun", ({ payload, headers }) =>
				createBatchRun(payload, headers["idempotency-key"]).pipe(handled),
			)
			.handle("recoverFailedRun", ({ params, headers }) =>
				recoverFailedRun(params.automation_run_id, headers["idempotency-key"]).pipe(handled),
			)
			.handle("labelDecision", ({ params, payload }) =>
				labelDecision(params.automation_run_id, params.node, payload.expected_exit).pipe(handled),
			)
			.handle("calibrateDecision", ({ params }) =>
				calibration(params.automation_id, params.node).pipe(
					Effect.provide(SystemOneJudgmentLive),
					handled,
				),
			)
			.handle("clearDecisionLabels", ({ params }) =>
				clearDecisionLabels(params.automation_id, params.node).pipe(handled),
			)
			.handle("resolveApproval", ({ params, payload }) =>
				resolveWaitEndpoint(
					params.automation_run_id,
					payload.node,
					payload.resolution,
					payload.visit,
					undefined,
					payload.branch_id,
				).pipe(handled),
			)
			.handle("cancelRun", ({ params, query }) =>
				cancelRun(params.automation_run_id, query.node, query.visit, query.branch_id).pipe(handled),
			)
			.handleRaw("getSignalToken", ({ params, query }) =>
				signalToken(params.automation_run_id, query.branch_id).pipe(
					Effect.map((value) =>
						HttpServerResponse.jsonUnsafe(value, { headers: { "cache-control": "no-store" } }),
					),
					handled,
				),
			)
			.handle("resumeRun", ({ params, payload }) =>
				resolveWaitEndpoint(
					params.automation_run_id,
					payload.node,
					"received",
					payload.visit,
					Redacted.value(payload.token),
					payload.branch_id,
				).pipe(handled),
			)
			.handle("listAutomationRuns", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const range = creationTimeRange(query)
					let afterEntry: ReturnType<typeof parseListingCursor> | undefined
					if (query.page !== undefined) {
						const position = parseListingCursor(query.page)
						const runPos = automationRunPosition(position.id)
						if (
							runPos === undefined ||
							(query.automation_id !== undefined && query.automation_id !== runPos.id) ||
							!containsListingTime(position.created_at, range)
						) {
							return yield* reject(
								400,
								"The page cursor is outside the requested automation run history.",
							)
						}
						afterEntry = position
					}
					const { automation_id, status, wait_kind, trigger_type, has_error, outcome } = query
					const runStatus =
						status ??
						(wait_kind !== undefined
							? "waiting"
							: outcome === "queued" || outcome === "skipped" || outcome === "cancelled"
								? outcome
								: undefined)
					const limit = query.limit ?? 20
					const filter = {
						kind: "deployment_run" as const,
						workspace_id: workspaceId,
						include_archived: true,
						agent_id: null,
						...(runStatus === "waiting"
							? { run_statuses: ["queued", "running", "waiting"] as const }
							: runStatus === undefined
								? {}
								: { run_status: runStatus }),
						...(automation_id === undefined ? {} : { deployment_id: automation_id }),
						...(trigger_type === undefined ? {} : { trigger_type }),
						...(has_error === undefined ? {} : { has_error }),
						...range,
						order: query.order ?? "desc",
					}
					const matches = (resource: AutomationRun) =>
						(runStatus === undefined || resource.status === runStatus) &&
						(wait_kind === undefined ||
							resource.wait?.kind === wait_kind ||
							resource.branch_waits?.some(({ kind }) => kind === wait_kind) === true) &&
						(has_error === undefined || (resource.error !== null) === has_error) &&
						(outcome === undefined || automationRunOutcome(resource) === outcome)
					// Listing rows hold a run's status, not its outcome or wait.
					const readsPastRows =
						wait_kind !== undefined || (outcome !== undefined && outcome !== runStatus)
					const budget = RUN_HISTORY_BATCH_SIZE * RUN_HISTORY_MAX_BATCHES
					const found: Array<{ readonly entry: ListingEntry; readonly run: AutomationRun }> = []
					let after = afterEntry
					let scanned = 0
					let lastScanned: ListingEntry | undefined
					let more = false
					while (true) {
						const wanted = limit - found.length
						const take = Math.min(
							readsPastRows ? Math.max(wanted, RUN_HISTORY_BATCH_SIZE) : wanted,
							budget - scanned,
						)
						const rows = yield* tenants
							.forTenant(workspaceId)
							.pageListingRows(filter, after, take + 1)
						const runs = yield* Effect.forEach(
							rows,
							(entry) =>
								findRunById(entry.id, workspaceId).pipe(
									Effect.map((resource) => (matches(resource) ? resource : null)),
									Effect.orElseSucceed(() => null),
								),
							{ concurrency: 8 },
						)
						const window = rows.slice(0, take)
						let index = 0
						for (const entry of window) {
							if (found.length === limit) {
								break
							}
							const resource = runs[index] ?? null
							index++
							lastScanned = entry
							if (resource !== null) {
								found.push({ entry, run: resource })
							}
						}
						scanned += index
						const rest = runs.slice(index)
						if (found.length === limit) {
							more = rows.length > take || rest.some((resource) => resource !== null)
							break
						}
						if (rows.length <= take) {
							break
						}
						if (scanned >= budget) {
							more = true
							break
						}
						after = window.at(-1)
					}
					const { data, lastHandled, firstOmitted } = yield* hydratePage(found, ({ run }) =>
						Effect.succeed(run),
					)
					const cursor =
						firstOmitted !== undefined && lastHandled !== undefined
							? listingCursor(lastHandled.entry)
							: more && lastScanned !== undefined
								? listingCursor(lastScanned)
								: null
					return listPage(data, cursor)
				}).pipe(handled),
			)
	}),
)
