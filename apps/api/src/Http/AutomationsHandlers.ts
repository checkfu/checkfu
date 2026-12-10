import { automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunOutcome, AutomationRunStep } from "@checkfu/sdk/AutomationRuns"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { AutomationPolling } from "@checkfu/sdk/AutomationPolling"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { pollRequest, pollSetups } from "@checkfu/integrations/polling"
import { criteriaArtifactRead } from "@checkfu/domain/Automation/AgentCriteria"
import {
	ArchiveAutomationIfCurrent,
	ArchiveAutomationIfCurrentDecision,
} from "@checkfu/domain/Automation/GuardedArchives"
import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentNotFound } from "@checkfu/domain/Agent/AgentNotFound.rejection"
import { EnvironmentNotFound } from "@checkfu/domain/Environment/EnvironmentNotFound.rejection"
import { AgentArchivedError } from "@checkfu/domain/Agent/AgentArchived.rejection"
import { EnvironmentArchivedError } from "@checkfu/domain/Environment/EnvironmentArchived.rejection"
import {
	AdmitAutomation,
	AutomationGraphUnusable,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "@checkfu/domain/Automation/AdmitAutomation.command"
import { AdmitAutomationDecision } from "@checkfu/domain/Automation/AdmitAutomation.decision"
import { ArchiveAutomation } from "@checkfu/domain/Automation/ArchiveAutomation.command"
import { AutomationArchivedError } from "@checkfu/domain/Automation/AutomationArchived.rejection"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationDraft } from "@checkfu/domain/Automation/AutomationDraft.aggregate"
import { AutomationDraftDefinition } from "@checkfu/domain/Automation/AutomationDraftDefinition"
import {
	DiscardAutomationDraft,
	DiscardAutomationDraftDecision,
} from "@checkfu/domain/Automation/DiscardAutomationDraft.decision"
import {
	PublishAutomationDraft,
	PublishAutomationDraftDecision,
	PublishAutomationDraftWithAgent,
	PublishAutomationDraftWithAgentDecision,
	PublishAutomationDraftWithDefaults,
	PublishAutomationDraftWithDefaultsDecision,
	PublishAutomationDraftWithEnvironment,
	PublishAutomationDraftWithEnvironmentDecision,
} from "@checkfu/domain/Automation/PublishAutomationDraft.decision"
import {
	AutomationDraftAlreadySaved,
	AutomationDraftSourceNotEarlier,
	RestoreAutomationDraft,
	RestoreAutomationDraftDecision,
} from "@checkfu/domain/Automation/RestoreAutomationDraft.decision"
import {
	SaveAutomationDraft,
	SaveAutomationDraftDecision,
} from "@checkfu/domain/Automation/SaveAutomationDraft.decision"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import {
	AutomationState as WorkflowState,
	automationStateValues,
	ResetAutomationState,
} from "@checkfu/domain/Automation/AutomationState.aggregate"
import { WorkflowCode } from "@checkfu/domain/Automation/WorkflowCode.external"
import { WorkflowOutputs } from "@checkfu/domain/Automation/WorkflowOutputs.external"
import { makeReadFailedInlineWorkflowPath } from "@checkfu/domain/Automation/WorkflowRecoveryInputs"
import { EraseAutomationDelivery } from "@checkfu/domain/Automation/EraseAutomationDelivery.rewrite"
import type { AutomationState } from "@checkfu/domain/Automation/Automation.aggregate"
import {
	AutomationId,
	automationRunId,
	automationRunPosition,
} from "@checkfu/domain/Automation/Automation.id"
import type { AutomationRunPosition } from "@checkfu/domain/Automation/Automation.id"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationCapacityScope } from "./AutomationCapacityScope.ts"
import { AutomationRunView } from "@checkfu/domain/Automation/AutomationRunView.view"
import { runIsPending } from "@checkfu/domain/Automation/AutomationRunLedger"
import { AutomationRunControl } from "@checkfu/domain/Automation/AutomationRunControl.aggregate"
import {
	AutomationRunDelivery,
	SealAutomationRunDelivery,
} from "@checkfu/domain/Automation/AutomationRunDelivery.aggregate"
import { automationWaitDeadline } from "@checkfu/domain/Automation/AutomationRunDeadline"
import { RequestAutomationRunCancellation } from "@checkfu/domain/Automation/AutomationRunLifecycle.command"
import {
	inlineWorkflowChildren,
	makeAutomationRunBranchReader,
	makeAutomationRunProgressReader,
} from "@checkfu/domain/Automation/AutomationRunProgress.view"
import { ResolveAutomationRunWait } from "@checkfu/domain/Automation/AutomationRunWait.command"
import {
	AutomationDecisionFeedback,
	automationDecisionKey,
	LabelAutomationDecision,
	EraseAutomationDecisionLabels,
} from "@checkfu/domain/Automation/AutomationDecisionFeedback.aggregate"
import { calibrateDecision, runProbabilities } from "@checkfu/domain/Automation/DecisionCalibration"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import type { AutomationSnapshot } from "@checkfu/domain/Automation/AutomationView.view"
import {
	AutomationVersionView,
	automationVersionKey,
} from "@checkfu/domain/Automation/AutomationVersionView.view"
import type { AutomationVersionSnapshot } from "@checkfu/domain/Automation/AutomationVersionView.view"
import {
	decodeAutomationPolling,
	encodeAutomationPolling,
} from "@checkfu/domain/Automation/Polling"
import {
	decodePlatformAutomationConfig,
	encodePlatformAutomationConfig,
} from "@checkfu/domain/Automation/PlatformAutomationTrigger"
import {
	DEFAULT_GRAPH,
	DEFAULT_DECIDE_MODEL,
	MAX_AUTOMATION_DELIVERY_BODY_LENGTH,
	decodeGraph,
	decodeRunSteps,
	encodeGraph,
	graphProblems,
	hasWorkflowTemplateReference,
	isWorkflowResource,
	isDefaultGraph,
	renderStartingMessage,
	renderTemplate,
	questionExits,
	automationTriggerType,
	triggerContext,
	walkGraph,
	workflowRecoveryPoint,
} from "@checkfu/domain/Automation/Graph"
import type { AutomationGraph } from "@checkfu/domain/Automation/Graph"
import { Judgment } from "@checkfu/domain/Automation/Judgment.external"
import { PauseAutomation } from "@checkfu/domain/Automation/PauseAutomation.command"
import {
	PrepareFailedBranchRecovery,
	PrepareFailedBranchRecoveryDecision,
} from "@checkfu/domain/Automation/PrepareFailedBranchRecovery.decision"
import {
	RecoverFailedAutomationBranch,
	RecoverFailedAutomationBranchDecision,
} from "@checkfu/domain/Automation/RecoverFailedAutomationBranch.decision"
import {
	RecoverFailedAutomationRun,
	RecoverFailedAutomationRunDecision,
} from "@checkfu/domain/Automation/RecoverFailedAutomationRun.decision"
import {
	workflowForkBranchId,
	workflowForkId,
} from "@checkfu/domain/Automation/SettleWorkflowForkBranch.decision"
import type { AutomationRunFailed } from "@checkfu/domain/Automation/RecordAutomationRunFailed.command"
import type { AutomationRunStarted } from "@checkfu/domain/Automation/RecordAutomationRunStarted.command"
import type {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "@checkfu/domain/Automation/RouteAutomationRun.command"
import {
	decodeAutomationBranchRecovery,
	encodeAutomationBranchRecovery,
	ReplayAutomationRun,
	RunAutomation,
} from "@checkfu/domain/Automation/RunAutomation.command"
import type { AutomationFired } from "@checkfu/domain/Automation/RunAutomation.command"
import { AutomationSamplePin } from "@checkfu/domain/Automation/AutomationSamplePin.aggregate"
import {
	UpdateAutomationSamplePin,
	UpdateAutomationSamplePinDecision,
} from "@checkfu/domain/Automation/UpdateAutomationSamplePin.decision"
import { InboundBindingType } from "@checkfu/sdk/InboundSources"
import {
	UPCOMING_FIRINGS,
	firingsAhead,
	isUsableAutomationSchedule,
	publicSchedule,
	scheduleFromPublic,
	upcomingOccurrences,
} from "@checkfu/domain/Automation/Schedule"
import { ResumeAutomation } from "@checkfu/domain/Automation/ResumeAutomation.command"
import {
	AutomationRevisionConflict,
	UpdateAutomation,
	UpdateAutomationWithAgent,
	UpdateAutomationWithEnvironment,
	UpdateAutomationWithoutDefaults,
} from "@checkfu/domain/Automation/UpdateAutomation.command"
import {
	UpdateAutomationDecision,
	UpdateAutomationWithAgentDecision,
	UpdateAutomationWithEnvironmentDecision,
	UpdateAutomationWithoutDefaultsDecision,
} from "@checkfu/domain/Automation/UpdateAutomation.decision"
import {
	AgentVersionNotFound,
	BoundedAgentId,
	BoundedEnvironmentId,
} from "@checkfu/domain/Session/AdmitSession.command"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { MAX_MESSAGE_TEXT_LENGTH, MessageText } from "@checkfu/domain/Session/SessionTypes"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import {
	AutomationSessionInputs,
	NO_SESSION_INPUTS,
	PAUSED_MANUALLY,
	decodeSessionInputs,
	encodeSessionInputs,
	hasAutomationSessionInputs,
	overrideAutomationSessionInputs,
} from "@checkfu/domain/Automation/AutomationTypes"
import * as Cache from "effect/Cache"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Iterable from "effect/Iterable"
import * as Stream from "effect/Stream"
import { WaitTimeout } from "@alchemy.run/domain"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import { normalizeFileMount } from "@checkfu/sdk/PathSegment"
import * as Schema from "effect/Schema"
import * as Schedule from "effect/Schedule"
import {
	EMPTY_RESOURCE_METADATA,
	encodeResourceMetadata,
	resourceMetadataFields,
} from "@checkfu/domain/ResourceMetadata"
import { CheckfuApi } from "./Api.ts"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import type {
	Automation as AutomationResource,
	AutomationDraft as AutomationDraftResource,
	AutomationDraftDocument,
	AutomationRun,
	AutomationRunFirstTurn,
	AutomationVersion,
	CreateAutomationBody,
	HandlerError,
	RestoreAutomationDraftBody,
	SaveAutomationDraftBody,
	TestAutomationBody,
	UpdateAutomationBody,
} from "./Api.ts"
import { makeSessionInputs } from "./SessionInputs.ts"
import {
	SYSTEM_ONE_KEY_ENV,
	SYSTEM_ONE_KEY_MESSAGE,
	SystemOneJudgmentLive,
} from "../Judgment/SystemOne.ts"
import {
	CLOUDFLARE_DECISION_MESSAGE,
	CloudflareDecisionGateway,
} from "../Judgment/CloudflareDecisionGateway.ts"
import { optionalSecret } from "../Secrets.ts"
import { checkAutomationHttpRequest } from "../Workflow/AutomationHttp.ts"
import { workflowModelPromptProblem } from "../Workflow/AutomationModel.ts"
import { checkWorkflowMemory } from "../Workflow/AutomationResources.ts"
import { checkWorkflowArtifact } from "../Workflow/WorkflowArtifacts.ts"
import { checkWorkflowFileWrite } from "../Workflow/WorkflowFiles.ts"
import {
	AutomationToolCatalog,
	automationMcpTools,
	checkAutomationOpenApiArguments,
	checkAutomationMcpTools,
} from "../Workflow/AutomationTool.ts"
import { Inbound } from "../Incoming/Inbound.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import {
	makeWorkflowResourceAccess,
	workflowResourceId,
	workflowResourceUnavailable,
} from "../Workflow/WorkflowResourceAccess.ts"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import type {
	WorkspaceCredential,
	WorkspaceCredentialCheck,
} from "../Connection/WorkspaceCredentials.ts"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import {
	cloudflareDecisionModel,
	defaultAutomationReplayNode,
	DEFAULT_WORKSPACE_ID,
	isDecisionCredentialProvider,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { byResourceName, creationTimeRange, listPage, makeLister } from "./Listing.ts"
import { containsListingTime, parseListingCursor } from "@checkfu/domain/Listing/ListingStore"
import {
	reusedKey,
	commitForStream,
	handled,
	idempotentCommandId,
	orCommitted,
	recordedAt,
	rateLimited,
	reject,
	retryAfterCommit,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

export const AutomationReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AutomationReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const notReadable = (id: AutomationId) => retryAfterCommit(`Automation ${id} is not readable yet.`)

const recoveryInProgress = () =>
	reject(409, "Wait for the recovery run to finish before deleting its source delivery.")

type IncomingTriggers = NonNullable<AutomationResource["triggers"]>["incoming"]

const agentResource = (id: string | null, version: number | null) =>
	id === null || version === null ? null : { id, version }

const automationResource = (
	snapshot: AutomationSnapshot,
	now: number,
	incoming: IncomingTriggers = [],
): AutomationResource => {
	const {
		workspace_id: _workspaceId,
		agent_id,
		agent_version,
		text,
		runs,
		activation: _activation,
		delivery_erasure_revision: _deliveryErasureRevision,
		replaced_firing: _replacedFiring,
		last_scheduled_run_at: _lastScheduledRunAt,
		upcoming,
		session_inputs,
		metadata,
		graph,
		platform_triggers,
		polling,
		polling_started_at: _pollingStartedAt,
		schedule: domainSchedule,
		...rest
	} = snapshot
	const schedule = publicSchedule(domainSchedule)
	const poll = decodeAutomationPolling(polling)
	const platform = decodePlatformAutomationConfig(platform_triggers)
	return {
		...rest,
		schedule,
		...resourceMetadataFields(metadata),
		...sessionInputsOfSnapshot(session_inputs),
		...graphOfSnapshot(graph),
		...(platform_triggers === undefined ? {} : { platform_triggers: platform }),
		...(poll === undefined ? {} : { polling: poll }),
		triggers: {
			manual: true,
			schedule,
			platform,
			polling: poll !== undefined,
			incoming,
		},
		agent: agentResource(agent_id, agent_version),
		initial_events:
			text === null ? null : [{ type: "user.message", content: [{ type: "text", text }] }],
		run_count: runs,
		upcoming_runs_at:
			snapshot.status === "active"
				? firingsAhead(upcoming, now).map((at) => DateTime.makeUnsafe(at))
				: [],
	}
}

const automationVersionResource = (snapshot: AutomationVersionSnapshot): AutomationVersion => {
	const poll = decodeAutomationPolling(snapshot.polling)
	return {
		type: "automation_version",
		automation_id: snapshot.automation_id,
		revision: snapshot.revision,
		created_at: snapshot.created_at,
		name: snapshot.name,
		description: snapshot.description,
		agent: agentResource(snapshot.agent_id, snapshot.agent_version),
		environment_id: snapshot.environment_id,
		initial_events:
			snapshot.text === null
				? null
				: [{ type: "user.message", content: [{ type: "text", text: snapshot.text }] }],
		schedule: publicSchedule(snapshot.schedule),
		...sessionInputsOfSnapshot(snapshot.session_inputs),
		...graphOfSnapshot(snapshot.graph),
		...(snapshot.platform_triggers === undefined
			? {}
			: { platform_triggers: decodePlatformAutomationConfig(snapshot.platform_triggers) }),
		...(poll === undefined ? {} : { polling: poll }),
	}
}

const runTriggerOf = ({
	trigger,
	scheduled_at,
}: Pick<AutomationFired, "trigger" | "scheduled_at">): AutomationRun["trigger"] =>
	scheduled_at === null
		? { type: trigger === "schedule" ? "manual" : trigger }
		: { type: "schedule", scheduled_at: DateTime.makeUnsafe(scheduled_at) }

const isInboundBindingType = Schema.is(InboundBindingType)
const incomingOf = (fired: AutomationFired | undefined): Pick<AutomationRun, "incoming"> => {
	if (fired?.trigger !== "manual" || fired.delivery_erased === true || fired.replay !== undefined) {
		return {}
	}
	const source = fired.delivery?.source ?? fired.incoming_event?.source
	const event = fired.delivery?.event ?? fired.incoming_event?.event
	return source !== undefined && isInboundBindingType(source)
		? { incoming: { source, ...(event === undefined ? {} : { event }) } }
		: {}
}

type RunFiring = Pick<
	AutomationRun,
	"automation_name" | "automation_revision" | "incoming" | "created_at" | "recovered_from"
>
const summarizeRecovery = (
	id: AutomationId,
	recovery: NonNullable<AutomationFired["recovery"]>,
) => {
	const branch = decodeAutomationBranchRecovery(recovery.branch)
	return {
		run_id: automationRunId(id, recovery.from),
		run: recovery.from,
		node: recovery.node,
		position: recovery.position,
		...(branch === undefined ? {} : { branch }),
	}
}

const summarizeFiring = (
	id: AutomationId,
	event: AutomationFired,
	created_at: DateTime.Utc,
	snapshot: Pick<AutomationSnapshot, "name" | "revision"> | null,
): RunFiring => ({
	created_at,
	...(snapshot === null
		? {}
		: {
				automation_name: snapshot.name,
				automation_revision: event.recovery?.revision ?? snapshot.revision,
			}),
	...(event.recovery === undefined
		? {}
		: { recovered_from: summarizeRecovery(id, event.recovery) }),
	...incomingOf(event),
})

const queuedRun = (id: AutomationId, fired: AutomationFired) => ({
	type: "automation_run" as const,
	id: automationRunId(id, fired.run),
	automation_id: id,
	run: fired.run,
	status: "queued" as const,
	trigger: { type: "manual" as const },
	session_id: fired.session_id,
})

const runLineage = (
	id: AutomationId,
	replayedRun: number | undefined,
	parent: AutomationFired["parent"],
) => ({
	...(replayedRun === undefined ? {} : { rerun_of: automationRunId(id, replayedRun) }),
	...(parent === undefined ? {} : { parent_run_id: parent.run_id }),
})

type AutomationRunEvent =
	| AutomationRunStarted
	| AutomationRunFailed
	| AutomationRunSkipped
	| AutomationRunCompleted
	| AutomationRunCancelled

const withTerminalAgent = (
	steps: AutomationRun["steps"],
	event: AutomationRunEvent,
): AutomationRun["steps"] => {
	const terminal = steps.at(-1)
	if (
		event._tag !== "automation.run_started" ||
		terminal?.type !== "agent" ||
		terminal.exit !== null
	) {
		return steps
	}
	return [
		...steps.slice(0, -1),
		{
			...terminal,
			session_id: event.session_id,
			agent: { id: event.agent_id, version: event.agent_version },
		},
	]
}

const automationRunResource = (
	automation_id: AutomationId,
	entry: {
		readonly event: AutomationRunEvent
		readonly envelope: { readonly at: DateTime.Utc }
	},
): AutomationRun => ({
	type: "automation_run" as const,
	id: automationRunId(automation_id, entry.event.run),
	automation_id,
	run: entry.event.run,
	status:
		entry.event._tag === "automation.run_started"
			? ("started" as const)
			: entry.event._tag === "automation.run_skipped"
				? ("skipped" as const)
				: entry.event._tag === "automation.run_cancelled"
					? ("cancelled" as const)
					: entry.event._tag === "automation.run_completed"
						? ("succeeded" as const)
						: ("failed" as const),
	steps: withTerminalAgent(decodeRunSteps(entry.event.steps), entry.event),
	...runLineage(automation_id, entry.event.rerun_of, entry.event.parent),
	...(entry.event._tag === "automation.run_completed" && entry.event.result !== undefined
		? { result: entry.event.result }
		: {}),
	trigger: runTriggerOf(entry.event),
	agent: agentResource(entry.event.agent_id, entry.event.agent_version),
	session_id: entry.event._tag === "automation.run_started" ? entry.event.session_id : null,
	error: entry.event._tag === "automation.run_failed" ? entry.event.error : null,
	created_at: entry.envelope.at,
})

const agentOf = (agent: string | { readonly id: string; readonly version?: number | undefined }) =>
	Effect.gen(function* () {
		const raw = typeof agent === "string" ? agent : agent.id
		const agent_id = Schema.decodeOption(AgentId)(raw)
		if (Option.isNone(agent_id)) {
			return yield* reject(404, `Agent ${raw} not found.`)
		}
		return {
			agent_id: agent_id.value,
			agent_version: typeof agent === "string" ? null : (agent.version ?? null),
		}
	})

const environmentOf = (raw: string) =>
	Effect.gen(function* () {
		const environment_id = Schema.decodeOption(EnvironmentId)(raw)
		if (Option.isNone(environment_id)) {
			return yield* reject(404, `Environment ${raw} not found.`)
		}
		return environment_id.value
	})

const textOf = (
	events: ReadonlyArray<{
		readonly content: ReadonlyArray<{ readonly text: string }>
	}>,
) =>
	Schema.decodeEffect(MessageText)(
		events
			.flatMap((event) => event.content)
			.map((block) => block.text)
			.join("\n"),
	).pipe(
		Effect.catch(() =>
			reject(
				400,
				`initial_events combined text must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`,
			),
		),
	)

const rejectUnavailableReference = (status: 404 | 409, description: string | undefined) =>
	reject(status, description ?? "Request rejected.", {
		code: ERROR_CODES.automationReferenceUnavailable,
	})

type SessionInputsPayload = Pick<
	UpdateAutomationBody,
	| "resources"
	| "vault_ids"
	| "mcp_server_credentials"
	| "machine_credentials"
	| "custom_tools"
	| "approvals"
>

const givesSessionInputs = (payload: SessionInputsPayload) =>
	[
		payload.resources,
		payload.vault_ids,
		payload.mcp_server_credentials,
		payload.machine_credentials,
		payload.custom_tools,
		payload.approvals,
	].some((given) => given !== undefined)

const sessionInputsOf = (payload: SessionInputsPayload, current: AutomationSessionInputs) =>
	Schema.decodeEffect(AutomationSessionInputs)({
		resources:
			payload.resources?.map((resource) =>
				resource.type === "file" ? normalizeFileMount(resource) : resource,
			) ?? current.resources,
		vault_ids: payload.vault_ids ?? current.vault_ids,
		mcp_server_credentials: payload.mcp_server_credentials ?? current.mcp_server_credentials,
		machine_credentials: payload.machine_credentials ?? current.machine_credentials,
		custom_tools: payload.custom_tools ?? current.custom_tools,
		approvals: payload.approvals ?? current.approvals,
	}).pipe(Effect.catchTag("SchemaError", (error) => reject(400, error.message)))

const isDefaultSessionInputs = (inputs: AutomationSessionInputs) =>
	inputs.resources.length === 0 &&
	inputs.vault_ids.length === 0 &&
	inputs.mcp_server_credentials.length === 0 &&
	inputs.machine_credentials.length === 0 &&
	inputs.custom_tools === "refuse" &&
	inputs.approvals === "refuse"

const sessionInputsOfSnapshot = (text: string | undefined): AutomationSessionInputs =>
	text === undefined
		? NO_SESSION_INPUTS
		: Option.getOrThrowWith(
				decodeSessionInputs(text),
				() => new Error("The automation's stored session inputs cannot be read."),
			)

const storedSessionInputs = (inputs: AutomationSessionInputs) => {
	if (isDefaultSessionInputs(inputs)) {
		return Effect.succeed({})
	}
	const session_inputs = encodeSessionInputs(inputs)
	return session_inputs === undefined
		? reject(400, "The automation's resources and credentials are too long to store.")
		: Effect.succeed({ session_inputs })
}

const retainedDelivery = (fired: AutomationFired) => {
	if (fired.delivery_erased === true) {
		return undefined
	}
	if (fired.delivery !== undefined) {
		const { body, event } = triggerContext(fired)
		return { body, source: fired.delivery.source, event }
	}
	const incoming = fired.incoming_event
	return incoming === undefined
		? undefined
		: { body: incoming, source: incoming.source, event: incoming.event }
}

const graphOfSnapshot = (text: string | undefined): AutomationGraph =>
	Option.getOrThrowWith(
		decodeGraph(text),
		() => new Error("The automation's stored nodes cannot be read."),
	)

const graphOf = (
	payload: Pick<UpdateAutomationBody, "start" | "nodes" | "connections">,
	current: AutomationGraph,
) =>
	Effect.gen(function* () {
		if ((payload.start === undefined) !== (payload.nodes === undefined)) {
			return yield* reject(400, "Send start and nodes together.", {
				code: ERROR_CODES.automationGraphUnusable,
			})
		}
		const connections = payload.connections ?? current.connections
		return {
			start: payload.start ?? current.start,
			nodes: payload.nodes ?? current.nodes,
			...(connections === undefined || Object.keys(connections).length === 0
				? {}
				: { connections }),
		}
	})

const validateGraph = (
	graph: AutomationGraph,
	text?: string | null,
	defaults?: Parameters<typeof graphProblems>[2],
) => {
	const problems = graphProblems(graph, text ?? undefined, defaults)
	return problems.length === 0
		? Effect.void
		: reject(400, problems.join("\n"), { code: ERROR_CODES.automationGraphUnusable })
}

const invalidCatalogPoll = () =>
	reject(400, "Choose an available catalog poll and enter its required settings.")

const validateCatalogPoll = Effect.fnUntraced(function* (polling?: AutomationPolling | null) {
	if (polling === undefined || polling === null || !("kind" in polling)) {
		return
	}
	const setup = pollSetups(polling.source).find(({ id }) => id === polling.poll)
	if (setup === undefined) {
		return yield* invalidCatalogPoll()
	}
	const { settings = {}, inputs = {} } = polling
	if (
		Object.keys(settings).some((key) => !setup.settings.some(({ id }) => id === key)) ||
		Object.keys(inputs).some((key) => !setup.inputs.some(({ id }) => id === key))
	) {
		return yield* invalidCatalogPoll()
	}
	const url = yield* Effect.try({
		try: () =>
			pollRequest(polling.source, polling.poll, {
				settings,
				inputs,
				cursor: null,
				nowMs: 0,
			}).url,
		catch: () => null,
	}).pipe(Effect.option)
	if (Option.isNone(url) || parsePublicHttpsWebhookUrl(url.value) === null) {
		return yield* invalidCatalogPoll()
	}
})

const workflowCredentialValidation = (hasCredential: WorkspaceCredentialCheck) =>
	Effect.fnUntraced(function* (
		graph: AutomationGraph,
		workspaceId: WorkspaceId,
		pollingCredential?: WorkspaceCredential,
	) {
		const check = (location: string, credential: WorkspaceCredential) =>
			Effect.flatMap(hasCredential(workspaceId, credential), (available) =>
				available
					? Effect.void
					: reject(400, `${location}: choose an available workspace vault credential.`, {
							code: ERROR_CODES.automationGraphUnusable,
						}),
			)
		for (const [id, node] of Object.entries(graph.nodes)) {
			if (node.type === "model") {
				const registry = yield* ProviderCredentialRegistry
				const credential =
					registry === null
						? null
						: yield* registry.getProviderCredential(node.provider_credential_id, workspaceId)
				if (credential?.provider !== "openrouter") {
					return yield* reject(
						400,
						`${id}: choose an available OpenRouter provider credential in this workspace.`,
						{
							code: ERROR_CODES.automationGraphUnusable,
						},
					)
				}
			}
			const action = node.type === "each" ? node.do : node
			if (action.type === "tool") {
				yield* check(id, action)
			}
			if (action.type === "code") {
				for (const [name, credential] of Object.entries(action.tools ?? {})) {
					yield* check(`${id}.${name}`, credential)
				}
			}
			if (action.type === "http" && action.credential !== undefined) {
				yield* check(id, action.credential)
			}
		}
		if (pollingCredential !== undefined) {
			yield* check("Polling trigger", pollingCredential)
		}
	})

const requireJudgment = (graph: AutomationGraph, workspaceId: WorkspaceId) =>
	Effect.gen(function* () {
		const decisions = Object.entries(graph.nodes).flatMap(([id, node]) => {
			const config =
				node.type === "decide"
					? node
					: node.type === "http" || node.type === "code" || node.type === "tool"
						? node.guard
						: node.type === "agent"
							? node.criteria
							: undefined
			return config === undefined
				? []
				: [
						{
							id,
							credential: config.provider_credential_id,
							gatewayModel:
								node.type === "decide" ? cloudflareDecisionModel(node.model ?? "") : undefined,
						},
					]
		})
		if (decisions.length === 0) {
			return
		}
		const registry = yield* ProviderCredentialRegistry
		const gatewayDecisions = decisions.filter(({ gatewayModel }) => gatewayModel !== undefined)
		if (
			gatewayDecisions.some(
				({ credential, gatewayModel }) => credential !== undefined || gatewayModel === "",
			)
		) {
			return yield* reject(400, "Use a gateway model ID with the deployment credential.", {
				code: ERROR_CODES.decisionModelUnavailable,
			})
		}
		if (gatewayDecisions.length > 0) {
			const gateway = yield* CloudflareDecisionGateway
			const available = yield* gateway.available.pipe(
				Effect.catch(() => reject(503, "The decision gateway could not be reached.")),
			)
			if (!available) {
				return yield* reject(400, CLOUDFLARE_DECISION_MESSAGE, {
					code: ERROR_CODES.decisionModelUnavailable,
				})
			}
		}
		const needsDeploymentKey = decisions.some(
			({ credential, gatewayModel }) => credential === undefined && gatewayModel === undefined,
		)
		if (
			needsDeploymentKey &&
			(yield* optionalSecret(SYSTEM_ONE_KEY_ENV).pipe(Effect.orDie)) === null
		) {
			return yield* reject(400, SYSTEM_ONE_KEY_MESSAGE, {
				code: ERROR_CODES.decisionModelUnavailable,
			})
		}
		const checked = new Set<string>()
		for (const { id, credential } of decisions) {
			if (credential === undefined || checked.has(credential)) {
				continue
			}
			const record =
				registry === null ? null : yield* registry.getProviderCredential(credential, workspaceId)
			if (!isDecisionCredentialProvider(record?.provider)) {
				return yield* reject(400, `${id}: choose an available decision model credential.`, {
					code: ERROR_CODES.decisionModelUnavailable,
				})
			}
			checked.add(credential)
		}
	})

const storedGraph = (graph: AutomationGraph) => {
	if (isDefaultGraph(graph)) {
		return Effect.succeed<{ readonly graph?: string }>({})
	}
	const text = encodeGraph(graph)
	return text === undefined
		? reject(400, "The automation's nodes are too long to store.", {
				code: ERROR_CODES.automationGraphUnusable,
			})
		: Effect.succeed({ graph: text })
}

const workflowResourceValidation = (
	canUse: Effect.Success<typeof makeWorkflowResourceAccess>,
	automations: Effect.Success<typeof Automation>,
) =>
	Effect.fnUntraced(function* (graph: AutomationGraph, workspace: WorkspaceId) {
		for (const [id, node] of Object.entries(graph.nodes)) {
			const candidate = node.type === "each" ? node.do : node
			const source = node.type === "agent" ? node.criteria?.source : undefined
			const action = source === undefined ? candidate : criteriaArtifactRead(source)
			const branches =
				node.type === "parallel"
					? Object.entries(node.branches).flatMap(([name, branch]) =>
							"start" in branch ? [] : [[`${id}.${name}`, branch.automation_id] as const],
						)
					: node.type === "each" && action.type === "run"
						? [[id, action.automation_id] as const]
						: []
			for (const [step, childId] of branches) {
				const child = yield* automations.get(childId)
				if (
					child.workspace_id !== workspace ||
					child.status === "" ||
					child.status === "archived"
				) {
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
				!(yield* canUse(workspace, action))
			) {
				return yield* reject(400, `${id}: choose an available resource in this workspace.`, {
					code: ERROR_CODES.automationGraphUnusable,
				})
			}
		}
	})

const testAutomationTools = Effect.fnUntraced(function* (
	graph: AutomationGraph,
	random: SecureRandom.SecureRandom["Service"],
	workspaceId: WorkspaceId,
	checkWorkflowCredentials: ReturnType<typeof workflowCredentialValidation>,
	checkWorkflowResources: ReturnType<typeof workflowResourceValidation>,
) {
	yield* validateGraph(graph)
	yield* storedGraph(graph)
	yield* checkWorkflowCredentials(graph, workspaceId)
	yield* checkWorkflowResources(graph, workspaceId)
	const tools = automationMcpTools(graph)
	if (tools.length === 0) {
		return { checked: 0, problems: [] }
	}
	const catalog = yield* AutomationToolCatalog
	return catalog === null
		? yield* reject(503, "The workflow tool catalog is currently unavailable.")
		: yield* checkAutomationMcpTools(tools, catalog, random)
})

const rejectUnusableGraph = () =>
	reject(400, AutomationGraphUnusable.annotations.description ?? "Invalid nodes.", {
		code: ERROR_CODES.automationGraphUnusable,
	})

const testAutomation = Effect.fnUntraced(function* (
	{ start, nodes, connections, text, trigger, step }: TestAutomationBody,
	workspaceId: WorkspaceId,
	checkWorkflowCredentials: ReturnType<typeof workflowCredentialValidation>,
	checkWorkflowResources: ReturnType<typeof workflowResourceValidation>,
	digest: Digest.Digest["Service"],
	canUseWorkflowResource: Effect.Success<typeof makeWorkflowResourceAccess>,
	preview?: { readonly id: string; readonly values: Schema.JsonObject },
) {
	const graph = { start, nodes, ...(connections === undefined ? {} : { connections }) }
	yield* validateGraph(graph, text)
	yield* storedGraph(graph)
	yield* checkWorkflowCredentials(graph, workspaceId)
	yield* checkWorkflowResources(graph, workspaceId)
	const inputs: Array<AutomationRunStep> = []
	if (step === undefined) {
		yield* requireJudgment(graph, workspaceId)
	} else {
		if (!Object.hasOwn(nodes, step.node)) {
			return yield* reject(400, "Choose an existing workflow step to preview.")
		}
		const selectedNode = nodes[step.node]
		if (
			step.item !== undefined &&
			(selectedNode?.type !== "each" ||
				(selectedNode.do.type !== "http" && selectedNode.do.type !== "tool"))
		) {
			return yield* reject(
				400,
				"Choose an item only for a For each step with an HTTP or tool action.",
			)
		}
		const samples = step.samples ?? {}
		if (
			new TextEncoder().encode(JSON.stringify(samples)).length > MAX_AUTOMATION_DELIVERY_BODY_LENGTH
		) {
			return yield* reject(400, "The sample step outputs are too large.")
		}
		for (const [node, { answer, ...sample }] of Object.entries(samples)) {
			const source = Object.hasOwn(nodes, node) ? nodes[node] : undefined
			if (source === undefined || node === step.node) {
				return yield* reject(400, `Choose another workflow step for sample ${node}.`)
			}
			inputs.push({ node, type: source.type, exit: answer ?? null, ...sample })
		}
	}
	if (
		new TextEncoder().encode(JSON.stringify(trigger.body)).length >
		MAX_AUTOMATION_DELIVERY_BODY_LENGTH
	) {
		return yield* reject(400, "The sample trigger body is too large.")
	}
	const source = trigger.source ?? null
	const context = {
		type: trigger.type ?? automationTriggerType(source, "manual"),
		source,
		event: trigger.event ?? null,
		scheduled_at:
			trigger.scheduled_at === undefined ? null : DateTime.formatIso(trigger.scheduled_at),
		body: trigger.body,
	} as const
	const judgment = yield* Judgment
	const code = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
	const outcome = yield* walkGraph(
		graph,
		() => context,
		(node, decide, state) =>
			judgment.ask({
				node,
				model: decide.model ?? DEFAULT_DECIDE_MODEL,
				state,
				question: decide.question,
				...(decide.provider_credential_id === undefined
					? {}
					: { provider_credential_id: decide.provider_credential_id }),
			}),
		undefined,
		false,
		code === undefined || preview === undefined
			? undefined
			: (id, request) =>
					code.run({
						call_id: `${preview.id}/${id}`,
						workspace_id: workspaceId,
						request: { ...request, state: preview.values },
					}),
		step === undefined
			? undefined
			: {
					node: step.node,
					...(step.item === undefined ? {} : { item: step.item }),
					inputs,
					checkHttp: (request) =>
						checkAutomationHttpRequest(request).pipe(
							Effect.map(({ url, headers }) => ({
								method: request.method,
								url,
								header_names: [...headers.keys()],
								body: request.body ?? null,
							})),
						),
					checkTool: checkAutomationOpenApiArguments,
					checkResource: (request) =>
						Effect.gen(function* () {
							if (!(yield* canUseWorkflowResource(workspaceId, request))) {
								return yield* Effect.fail(workflowResourceUnavailable)
							}
							switch (request.type) {
								case "artifact":
									return yield* checkWorkflowArtifact(digest, request)
								case "memory":
									return yield* checkWorkflowMemory(request)
								default:
									return yield* checkWorkflowFileWrite(request)
							}
						}),
				},
	)
	if (outcome.kind === "failed") {
		return {
			verdict: "failed" as const,
			steps: outcome.steps,
			...(outcome.action === undefined ? {} : { action: outcome.action }),
			text: null,
			error: {
				type: outcome.error_type,
				message: outcome.message,
			},
		}
	}
	const lastStep = outcome.steps.at(-1)
	const lastNode = lastStep === undefined ? undefined : graph.nodes[lastStep.node]
	if (step !== undefined && outcome.kind === "waiting" && lastNode?.type === "model") {
		const prompt = renderTemplate(lastNode.prompt, context, inputs)
		const problem = workflowModelPromptProblem(prompt)
		if (problem === undefined) {
			return {
				verdict: outcome.kind,
				steps: outcome.steps,
				text: null,
				model_prompt: prompt,
				error: null,
			}
		}
		const error = { type: problem.error_type, message: problem.message }
		const previewStep: AutomationRunStep = { node: step.node, type: "model", exit: "error", error }
		return { verdict: "failed" as const, steps: [previewStep], text: null, error }
	}
	const promptText = (lastNode?.type === "agent" ? lastNode.prompt : undefined) ?? text
	if (outcome.kind !== "agent" || promptText === undefined) {
		return {
			verdict: outcome.kind,
			steps: outcome.steps,
			...(outcome.action === undefined ? {} : { action: outcome.action }),
			text: null,
			error: null,
			...(outcome.http_request === undefined ? {} : { http_request: outcome.http_request }),
			...(outcome.kind === "completed" && outcome.result !== undefined
				? { result: outcome.result }
				: {}),
		}
	}
	const prompt = renderStartingMessage(
		promptText,
		() => context,
		step === undefined ? outcome.steps : inputs,
	)
	return prompt.ok
		? { verdict: outcome.kind, steps: outcome.steps, text: prompt.text, error: null }
		: {
				verdict: "failed" as const,
				steps: outcome.steps,
				text: null,
				error: {
					type: prompt.error_type,
					message: prompt.message,
				},
			}
})

const sameSessionInputs = (left: AutomationSessionInputs, right: AutomationSessionInputs) =>
	JSON.stringify(left) === JSON.stringify(right)

function* runNumbers(
	runs: number,
	after: number | undefined,
	order: "asc" | "desc",
): IterableIterator<number> {
	if (order === "asc") {
		for (let run = after === undefined ? 1 : Math.floor(after) + 1; run <= runs; run += 1) {
			yield run
		}
		return
	}
	for (let run = after === undefined ? runs : Math.ceil(after) - 1; run >= 1; run -= 1) {
		yield run
	}
}

const rejectUnusableSchedule = () =>
	reject(400, AutomationScheduleUnusable.annotations.description ?? "Invalid schedule.", {
		code: ERROR_CODES.automationScheduleUnusable,
	})

const UPDATE_RETRIES = 3
const RUN_HISTORY_BATCH_SIZE = 50
const RUN_HISTORY_MAX_BATCHES = 4

type ActiveRunStatus = "queued" | "running" | "waiting"

const runEvent = {
	started: { _tag: "automation.run_started" },
	failed: { _tag: "automation.run_failed" },
	skipped: { _tag: "automation.run_skipped" },
	succeeded: { _tag: "automation.run_completed" },
	cancelled: { _tag: "automation.run_cancelled" },
} as const

const present = (snapshot: AutomationSnapshot) =>
	Effect.map(Clock.currentTimeMillis, (now) => automationResource(snapshot, now))

const presentWithIncoming = Effect.fnUntraced(function* (snapshot: AutomationSnapshot) {
	const inbound = yield* Inbound
	const incoming: Array<IncomingTriggers[number]> = []
	if (inbound !== null) {
		let cursor: string | undefined
		for (;;) {
			const page = yield* inbound.list(cursor, snapshot.workspace_id)
			for (const { automation_id, id, type, event } of page.data) {
				if (automation_id === snapshot.id) {
					incoming.push({ id, type, ...(event === undefined ? {} : { event }) })
				}
			}
			if (page.next_page === null) {
				break
			}
			cursor = page.next_page
		}
	}
	return automationResource(snapshot, yield* Clock.currentTimeMillis, incoming)
})

const draftDocumentOf = (definition: AutomationDraftDefinition): AutomationDraftDocument => {
	const { agent_id, agent_version, environment_id, graph, text, schedule } = definition
	const polling = decodeAutomationPolling(definition.polling)
	return {
		name: definition.name,
		description: definition.description,
		...(agent_id === "" ? {} : { agent: { type: "agent", id: agent_id, version: agent_version } }),
		...(environment_id === "" ? {} : { environment_id }),
		...(text === null
			? {}
			: { initial_events: [{ type: "user.message", content: [{ type: "text", text }] }] }),
		schedule: publicSchedule(schedule),
		...(graph === "" ? {} : graphOfSnapshot(graph)),
		...sessionInputsOfSnapshot(definition.session_inputs || undefined),
		platform_triggers: decodePlatformAutomationConfig(definition.platform_triggers),
		...(polling === undefined ? {} : { polling }),
	}
}

const draftDefinitionOfVersion = (
	version: AutomationVersionSnapshot,
): AutomationDraftDefinition => ({
	name: version.name,
	description: version.description,
	agent_id: version.agent_id ?? "",
	agent_version: version.agent_version ?? 0,
	environment_id: version.environment_id ?? "",
	text: version.text,
	schedule: version.schedule,
	session_inputs: version.session_inputs ?? "",
	graph: version.graph ?? "",
	platform_triggers: version.platform_triggers ?? "",
	polling: version.polling ?? "",
})

const emptyDraft = (automation_id: AutomationId, revision: number): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: { status: "empty" },
})
const savedDraft = (
	automation_id: AutomationId,
	revision: number,
	base_revision: number,
	definition: AutomationDraftDefinition,
	source_revision?: number,
): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: {
		status: "saved",
		base_revision,
		...(source_revision === undefined ? {} : { source_revision }),
		definition: draftDocumentOf(definition),
	},
})

const rejectDraftWrite = (
	id: AutomationId,
	error: { readonly _tag: string },
): Effect.Effect<never, HandlerError> => {
	switch (error._tag) {
		case "AutomationNotFound":
			return reject(404, `Automation ${id} not found.`)
		case "AutomationDraftRevisionConflict":
			return reject(409, "The draft changed. Reload it before trying again.")
		case "AutomationRevisionConflict":
		case "AutomationDraftBaseConflict":
			return reject(409, "The published workflow changed. Start a draft from its current revision.")
		case "AutomationDraftAlreadySaved":
			return rejectUnavailableReference(409, AutomationDraftAlreadySaved.annotations.description)
		case "AutomationDraftSourceNotEarlier":
			return rejectUnavailableReference(
				409,
				AutomationDraftSourceNotEarlier.annotations.description,
			)
		case "AutomationGraphUnusable":
			return rejectUnusableGraph()
		case "AutomationScheduleUnusable":
			return rejectUnusableSchedule()
		case "AutomationDraftDefaultUnavailable":
			return rejectUnavailableReference(
				409,
				"A default Agent or Environment is no longer available.",
			)
		default:
			return reject(409, "This Automation draft is unavailable.")
	}
}

export const AutomationsLive = HttpApiBuilder.group(CheckfuApi, "automations", (handlers) =>
	Effect.gen(function* () {
		const admission = yield* AdmitAutomationDecision
		const drafts = yield* AutomationDraft
		const draftSaves = yield* SaveAutomationDraftDecision
		const draftRestores = yield* RestoreAutomationDraftDecision
		const draftDiscards = yield* DiscardAutomationDraftDecision
		const draftPublishes = yield* PublishAutomationDraftDecision
		const draftPublishesWithAgent = yield* PublishAutomationDraftWithAgentDecision
		const draftPublishesWithEnvironment = yield* PublishAutomationDraftWithEnvironmentDecision
		const draftPublishesWithDefaults = yield* PublishAutomationDraftWithDefaultsDecision
		const updates = yield* UpdateAutomationDecision
		const updatesWithAgent = yield* UpdateAutomationWithAgentDecision
		const updatesWithEnvironment = yield* UpdateAutomationWithEnvironmentDecision
		const updatesWithoutDefaults = yield* UpdateAutomationWithoutDefaultsDecision
		const agents = yield* Agent
		const environments = yield* Environment
		const automations = yield* Automation
		const workflowStates = yield* WorkflowState
		const outputs = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowOutputs))
		const guardedArchive = yield* ArchiveAutomationIfCurrentDecision
		const automationViews = yield* AutomationView
		const automationVersions = yield* AutomationVersionView
		const automationRuns = yield* AutomationRunView
		const controls = yield* AutomationRunControl
		const samplePins = yield* AutomationSamplePin
		const sampleUpdates = yield* UpdateAutomationSamplePinDecision
		const deliveries = yield* AutomationRunDelivery
		const recoveries = yield* RecoverFailedAutomationRunDecision
		const preparations = yield* PrepareFailedBranchRecoveryDecision
		const branchRecoveries = yield* RecoverFailedAutomationBranchDecision
		const pendingRun = (
			id: AutomationId,
			state: { readonly runs: number; readonly reported: number },
			run: number,
		) =>
			state.reported < state.runs && run > 0 && run <= state.runs
				? Effect.map(controls.get(automationRunId(id, run)), (control) =>
						runIsPending(state, control, run),
					)
				: Effect.succeed(false)
		const readProgress = yield* makeAutomationRunProgressReader
		const readBranches = yield* makeAutomationRunBranchReader
		const readFailedInlinePath = yield* makeReadFailedInlineWorkflowPath
		const feedback = yield* AutomationDecisionFeedback
		const sessions = yield* SessionView
		const list = yield* makeLister
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const sessionInputs = yield* makeSessionInputs
		const canUseWorkflowResource = yield* makeWorkflowResourceAccess
		const checkWorkflowResources = workflowResourceValidation(canUseWorkflowResource, automations)
		const checkWorkflowCredentials = workflowCredentialValidation(
			yield* makeWorkspaceCredentialCheck,
		)

		const referenceRefusals = {
			AgentNotFound: () => rejectUnavailableReference(404, AgentNotFound.annotations.description),
			AgentVersionNotFound: () =>
				rejectUnavailableReference(404, AgentVersionNotFound.annotations.description),
			EnvironmentNotFound: () =>
				rejectUnavailableReference(404, EnvironmentNotFound.annotations.description),
			AgentArchivedError: () =>
				rejectUnavailableReference(409, AgentArchivedError.annotations.description),
			EnvironmentArchivedError: () =>
				rejectUnavailableReference(409, EnvironmentArchivedError.annotations.description),
		}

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
						.pipe(Effect.asVoid, Effect.catchTags(referenceRefusals))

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
				yield* sessionInputs
					.resolve(
						id,
						selected.agent_id,
						selected.agent_version,
						environment,
						overrideAutomationSessionInputs(inputs, node),
						purpose,
						workspaceId,
					)
					.pipe(Effect.catchTags(referenceRefusals))
			}
		})

		const committed = (id: AutomationId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const state = yield* automations.get(id)
				if (state.status === "" || state.workspace_id !== workspaceId) {
					return yield* reject(404, `Automation ${id} not found.`)
				}
				return state
			})

		const getVersionSnapshot = Effect.fnUntraced(function* (id: AutomationId, revision: number) {
			const state = yield* committed(id)
			if (revision > state.revision) {
				return yield* reject(404, `Automation ${id} version ${revision} not found.`)
			}
			const key = automationVersionKey(id, revision)
			const current = Option.getOrNull(yield* automationVersions.get(key))
			const version =
				current ??
				(yield* automationVersions.waitFor(
					key,
					{ revision },
					{
						timeout: yield* AutomationReadWaitTimeout,
					},
				))
			if (version === null) {
				return yield* reject(503, `Automation ${id} version ${revision} projection is not ready.`)
			}
			return version
		})

		const firstTurn = Effect.fnUntraced(function* (id: SessionId) {
			const {
				entries: [latest],
			} = yield* sessions.list(Session.ref(id), {
				order: "desc",
				take: 1,
				where: {
					OR: [
						{ _tag: "session.status_running", turn: 1 },
						{ _tag: "session.status_idle", turn: 1 },
						{ _tag: "session.status_terminated", running_turn: 1 },
					],
				},
			})
			if (latest === undefined) {
				return undefined
			}
			const { event, envelope } = latest
			const source = { event_seq: envelope.seq, updated_at: envelope.at }
			switch (event._tag) {
				case "session.status_running":
					return {
						...source,
						status: "running",
						stop_reason: null,
					} satisfies AutomationRunFirstTurn
				case "session.status_terminated":
					return {
						...source,
						status: "terminated",
						stop_reason: null,
					} satisfies AutomationRunFirstTurn
				case "session.status_idle": {
					const stop_reason =
						event.interrupted_by_user === true ? "interrupted" : event.stop_reason.type
					const status =
						stop_reason === "end_turn"
							? "completed"
							: stop_reason === "interrupted" || stop_reason === "requires_action"
								? stop_reason
								: "failed"
					return { ...source, status, stop_reason } satisfies AutomationRunFirstTurn
				}
				default:
					return undefined
			}
		})

		const findRun = (id: AutomationId, run: number) =>
			Effect.gen(function* () {
				const page = yield* automationRuns.list(Automation.ref(id), { where: { run }, take: 1 })
				const entry = page.entries[0]
				if (entry === undefined || entry.event.run !== run) {
					return yield* reject(404, `Run ${run} of automation ${id} not found.`)
				}
				return yield* recordedResource(id, entry)
			})

		const waitForRun = Effect.fnUntraced(function* (
			id: AutomationId,
			run: number,
			outOfOrder: boolean,
		) {
			const timeout = yield* AutomationReadWaitTimeout
			if (outOfOrder) {
				const missing = new WaitTimeout({ view: AutomationRunView.viewName, key: id })
				const entry = yield* automationRuns
					.events(Automation.ref(id), { where: { run } })
					.pipe(
						Stream.runHead,
						Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(missing) }),
					)
				return Option.isSome(entry) ? yield* recordedResource(id, entry.value) : yield* missing
			}
			yield* automationRuns.waitFor(Automation.ref(id), { recorded: { gte: run } }, { timeout })
			return yield* findRun(id, run)
		})

		const recordedResource = Effect.fnUntraced(function* (
			id: AutomationId,
			entry: Parameters<typeof automationRunResource>[1],
			knownFiring?: RunFiring,
		) {
			const resourceAtReport = automationRunResource(id, entry)
			// A Workflow always records its trace, even when it is empty. Legacy runs have
			// no trace and retain the timestamp of their original Session opening receipt.
			const position = { id, run: entry.event.run }
			let firing = knownFiring
			if (firing === undefined) {
				if (entry.event.steps !== undefined) {
					const { fired, created_at, snapshot } = yield* readFiring(position)
					firing = summarizeFiring(id, fired, created_at, snapshot)
				} else {
					const entry = yield* findFiringEntry(position)
					if (entry !== undefined) {
						firing = summarizeFiring(id, entry.event, entry.envelope.at, entry.state)
					}
				}
			}
			const run = {
				...resourceAtReport,
				...firing,
				created_at:
					entry.event.steps === undefined
						? resourceAtReport.created_at
						: (firing?.created_at ?? resourceAtReport.created_at),
			}
			const first_turn =
				entry.event._tag === "automation.run_started"
					? yield* firstTurn(entry.event.session_id)
					: undefined
			const resource = first_turn === undefined ? run : { ...run, first_turn }
			if (entry.event.steps !== "[]") {
				return resource
			}
			const progress = yield* controls.get(run.id)
			const steps = yield* readProgress(run.id, progress.step_count ?? 0)
			return { ...resource, steps: withTerminalAgent(steps, entry.event) }
		})

		const findRunById = Effect.fnUntraced(function* (
			raw: string,
			readOwner: (id: AutomationId, run: number) => ReturnType<typeof committed> = committed,
		) {
			const position = automationRunPosition(raw)
			if (position === undefined) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			const { id, run } = position
			const state = yield* readOwner(id, run)
			if (run > state.runs) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			const outOfOrder = state.reported_out_of_order || state.runs - state.reported > 1
			if (!(yield* pendingRun(id, state, run))) {
				return yield* waitForRun(id, run, outOfOrder).pipe(
					Effect.catchTag("WaitTimeout", () =>
						reject(503, `Automation run ${raw} is still starting.`),
					),
				)
			}
			const pending = yield* activeRunResource(position)
			if (pending !== null) {
				return pending
			}
			return yield* waitForRun(id, run, outOfOrder).pipe(
				Effect.catchTag("WaitTimeout", () =>
					Effect.gen(function* () {
						const active = yield* activeRunResource(position, "all")
						return active ?? (yield* reject(503, `Automation run ${raw} is still starting.`))
					}),
				),
			)
		})

		const readActive = (
			id: AutomationId,
			runs: ReadonlyArray<number>,
			include: ActiveRunStatus | "all",
		) =>
			Effect.forEach(runs, (run) => activeRunResource({ id, run }, include), {
				concurrency: 8,
			}).pipe(Effect.map((active) => active.filter((run) => run !== null)))

		const activeRunPage = Effect.fnUntraced(function* (
			id: AutomationId,
			state: AutomationState,
			after: number | undefined,
			order: "asc" | "desc",
			limit: number,
			status: ActiveRunStatus,
		) {
			const budget = RUN_HISTORY_BATCH_SIZE * RUN_HISTORY_MAX_BATCHES
			const candidates = Array.from(
				Iterable.take(
					state.reported < state.runs ? runNumbers(state.runs, after, order) : [],
					budget + 1,
				),
			)
			const more = candidates.length > budget
			if (more) {
				candidates.pop()
			}
			const results: Array<AutomationRun> = []
			for (let offset = 0; offset < candidates.length; offset += RUN_HISTORY_BATCH_SIZE) {
				const batch = candidates.slice(offset, offset + RUN_HISTORY_BATCH_SIZE)
				for (const run of yield* readActive(id, batch, status)) {
					if (results.length === limit) {
						return listPage(results, String(results.at(-1)?.run))
					}
					results.push(run)
				}
			}
			// A selective filter can exhaust the scan budget before filling a page.
			return listPage(results, more ? String(candidates.at(-1)) : null)
		})

		const runHistoryPage = Effect.fnUntraced(function* (
			id: AutomationId,
			state: AutomationState,
			after: number | undefined,
			order: "asc" | "desc",
			limit: number,
			status: AutomationRun["status"] | undefined,
			outcome?: AutomationRunOutcome,
		) {
			if (status === "waiting" || status === "running" || status === "queued") {
				return outcome === undefined || status === outcome
					? yield* activeRunPage(id, state, after, order, limit, status)
					: listPage([], null)
			}
			const ref = Automation.ref(id)
			const compare = order === "asc" ? "gt" : "lt"
			const results: Array<AutomationRun> = []
			let cursor = after
			for (let batch = 0; batch < RUN_HISTORY_MAX_BATCHES; batch += 1) {
				const page = yield* automationViews.list(ref, {
					where: {
						_tag: "automation.fired",
						...(cursor === undefined ? {} : { run: { [compare]: cursor } }),
					},
					order,
					take: RUN_HISTORY_BATCH_SIZE,
				})
				const issued = page.entries.flatMap(({ event }) =>
					event._tag === "automation.fired" ? [event.run] : [],
				)
				if (issued.length === 0) {
					return listPage(results, null)
				}
				// Read live state before reports so a run settling between reads stays visible.
				const active =
					status === undefined
						? yield* readActive(
								id,
								state.reported < state.runs ? issued.filter((run) => run <= state.runs) : [],
								"all",
							)
						: []
				const reports = yield* automationRuns.list(ref, {
					where: { ...(status === undefined ? {} : runEvent[status]), run: { in: issued } },
					take: issued.length,
				})
				const recorded = yield* recordedPage(id, reports.entries)
				const byRun = new Map([...active, ...recorded].map((run) => [run.run, run]))
				for (const run of issued) {
					const record = byRun.get(run)
					if (
						record === undefined ||
						(outcome !== undefined && automationRunOutcome(record) !== outcome)
					) {
						continue
					}
					if (results.length === limit) {
						return listPage(results, String(results.at(-1)?.run))
					}
					results.push(record)
				}
				if (page.cursor === null) {
					return listPage(results, null)
				}
				cursor = issued.at(-1)
			}
			return listPage(results, cursor === undefined ? null : String(cursor))
		})

		const recordedPage = Effect.fnUntraced(function* (
			id: AutomationId,
			entries: ReadonlyArray<Parameters<typeof automationRunResource>[1]>,
		) {
			const runs = entries.map(({ event }) => event.run)
			const firings = new Map<number, RunFiring>()
			const batchSize = 8
			for (let offset = 0; offset < runs.length; offset += batchSize) {
				const batch = runs.slice(offset, offset + batchSize)
				const page = yield* automationViews.list(Automation.ref(id), {
					where: { _tag: "automation.fired", run: { in: batch } },
					take: batch.length,
				})
				for (const { event, envelope, state } of page.entries) {
					if (event._tag === "automation.fired" && state !== null) {
						firings.set(event.run, summarizeFiring(id, event, envelope.at, state))
					}
				}
			}
			return yield* Effect.forEach(
				entries,
				(entry) => recordedResource(id, entry, firings.get(entry.event.run)),
				{ concurrency: 8 },
			)
		})

		const findFiringEntry = ({ id, run }: AutomationRunPosition) =>
			automationViews
				.list(Automation.ref(id), {
					where: { _tag: "automation.fired", run },
					take: 1,
				})
				.pipe(
					Effect.map(({ entries: [entry] }) =>
						entry?.event._tag === "automation.fired" && entry.event.run === run
							? { event: entry.event, envelope: entry.envelope, state: entry.state }
							: undefined,
					),
				)
		const readFiring = Effect.fnUntraced(function* ({ id, run }: AutomationRunPosition) {
			const raw = automationRunId(id, run)
			const ref = Automation.ref(id)
			yield* automationViews
				.waitFor(
					ref,
					{ runs: { gte: run } },
					{
						timeout: yield* AutomationReadWaitTimeout,
					},
				)
				.pipe(
					Effect.catchTag("WaitTimeout", () => reject(503, `Run ${raw} is still being recorded.`)),
				)
			const entry = yield* findFiringEntry({ id, run })
			if (entry === undefined || entry.state === null) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			return { id, fired: entry.event, snapshot: entry.state, created_at: entry.envelope.at }
		})

		const findFiringPosition = Effect.fnUntraced(function* (raw: string) {
			const position = automationRunPosition(raw)
			if (position === undefined || position.run > (yield* committed(position.id)).runs) {
				return yield* reject(404, `Automation run ${raw} not found.`)
			}
			return position
		})

		const getFiring = (raw: string) => Effect.flatMap(findFiringPosition(raw), readFiring)

		type RunControl = Effect.Success<ReturnType<typeof controls.get>>
		const inlineRuns = Effect.fnUntraced(function* (root: RunControl) {
			const running = (control: RunControl) =>
				control.stop === undefined && control.cancellation_requested !== true
			const children = (control: RunControl) =>
				running(control) ? inlineWorkflowChildren(control.delegation) : []
			const pending = new Set(children(root))
			const branches: Array<{ readonly id: string; readonly control: RunControl }> = []
			for (const id of pending) {
				const control = yield* controls.get(id)
				if (running(control)) {
					branches.push({ id, control })
					for (const branch of children(control)) {
						pending.add(branch)
					}
				}
			}
			return branches
		})

		const waitingControl = Effect.fnUntraced(function* (raw: string, branch: string | undefined) {
			yield* getFiring(raw)
			const root = yield* controls.get(raw)
			if (branch === undefined) {
				return { id: raw, control: root }
			}
			const active = (yield* inlineRuns(root)).find(({ id }) => id === branch)
			if (active === undefined) {
				return yield* reject(409, "This run no longer owns an active wait for the branch.")
			}
			return active
		})

		const activeRunResource = Effect.fnUntraced(function* (
			position: AutomationRunPosition,
			include: ActiveRunStatus | "all" | "executing" = "executing",
		) {
			const raw = automationRunId(position.id, position.run)
			const control = yield* controls.get(raw)
			if (control.report === "settled") {
				return null
			}
			const executing =
				control.stop === undefined &&
				control.cancellation_requested !== true &&
				control.resolution !== "cancelled"
			const wait = executing && control.resolution === null ? control.wait : null
			const branches = executing ? yield* inlineRuns(control) : []
			const branch_waits = branches.flatMap(({ id, control: branch }) =>
				branch.wait === null || branch.resolution !== null
					? []
					: [
							{
								branch_id: id,
								node: branch.wait.node,
								kind: branch.wait.kind,
								message: branch.wait.message,
								...(branch.wait.visit === undefined ? {} : { visit: branch.wait.visit }),
								expires_at: DateTime.makeUnsafe(
									automationWaitDeadline(branch.wait.deadline, branch.execution_deadline),
								),
							},
						],
			)
			// The run stays in progress until its result is recorded, even after execution closes.
			const runStatus: ActiveRunStatus =
				wait !== null || branch_waits.length > 0
					? "waiting"
					: control.execution_deadline === undefined
						? "queued"
						: "running"
			const included =
				include === "all" ||
				include === runStatus ||
				(include === "executing" && executing && runStatus !== "queued")
			if (!included) {
				return null
			}
			const { id, fired, snapshot, created_at } = yield* readFiring(position)
			if (
				wait === null &&
				snapshot.graph === undefined &&
				fired.replay === undefined &&
				fired.recovery === undefined &&
				fired.parent === undefined
			) {
				return null
			}
			const steps = yield* readProgress(raw, control.step_count ?? 0).pipe(
				Effect.catchTag("WaitTimeout", () => reject(503, `Run ${raw} is still being recorded.`)),
			)
			return {
				id: raw,
				automation_id: id,
				...summarizeFiring(id, fired, created_at, snapshot),
				type: "automation_run" as const,
				run: fired.run,
				status: runStatus,
				...runLineage(id, fired.replay?.from, fired.parent),
				trigger: runTriggerOf(fired),
				agent: agentResource(snapshot.agent_id, snapshot.agent_version),
				steps:
					wait === null
						? steps
						: [
								...steps,
								{
									node: wait.node,
									...(wait.visit === undefined ? {} : { visit: wait.visit }),
									type:
										graphOfSnapshot(snapshot.graph).nodes[wait.node]?.type ??
										(wait.kind === "approval" ? ("approve" as const) : ("wait" as const)),
									exit: null,
								},
							],
				session_id: null,
				error: null,
				...(branch_waits.length === 0 ? {} : { branch_waits }),
				...(wait === null
					? {}
					: {
							wait: {
								node: wait.node,
								...(wait.visit === undefined ? {} : { visit: wait.visit }),
								kind: wait.kind,
								message: wait.message,
								expires_at: DateTime.makeUnsafe(
									automationWaitDeadline(wait.deadline, control.execution_deadline),
								),
							},
						}),
			}
		})

		const signalToken = Effect.fnUntraced(function* (raw: string, branch: string | undefined) {
			const { control } = yield* waitingControl(raw, branch)
			const { wait, resolution, cancellation_requested, execution_deadline } = control
			const now = yield* Clock.currentTimeMillis
			if (
				wait?.kind !== "signal" ||
				wait.token === undefined ||
				resolution !== null ||
				cancellation_requested === true ||
				now >= automationWaitDeadline(wait.deadline, execution_deadline)
			) {
				return yield* reject(409, "This run has no active signal token.")
			}
			return {
				node: wait.node,
				token: wait.token,
				...(wait.visit === undefined ? {} : { visit: wait.visit }),
			}
		})

		const cancelRun = Effect.fnUntraced(function* (
			raw: string,
			node: string | undefined,
			visit: number | undefined,
			branch: string | undefined,
		) {
			if (node !== undefined) {
				return yield* resolveWait(raw, node, "cancelled", visit, undefined, branch)
			}
			if (visit !== undefined || branch !== undefined) {
				return yield* reject(400, "A branch or step visit requires a node.")
			}
			const { id, fired, snapshot } = yield* getFiring(raw)
			if (
				!(yield* pendingRun(id, yield* committed(id), fired.run)) ||
				(snapshot.graph === undefined && fired.replay === undefined && fired.parent === undefined)
			) {
				return yield* reject(409, "This workflow is no longer running.")
			}
			const { events } = yield* controls.send(new RequestAutomationRunCancellation({ run_id: raw }))
			if (events.length === 0 && (yield* controls.get(raw)).cancellation_requested !== true) {
				return yield* reject(409, "This workflow is no longer running.")
			}
			return { run_id: raw, resolution: "cancelled" as const }
		})

		const resolveWait = Effect.fnUntraced(function* <
			Resolution extends "approved" | "declined" | "cancelled" | "received",
		>(
			raw: string,
			node: string,
			resolution: Resolution,
			visit?: number,
			token?: string,
			branch?: string,
		) {
			const { id, control: current } = yield* waitingControl(raw, branch)
			const expected = resolution === "received" ? "signal" : "approval"
			if (
				current.wait?.node !== node ||
				(current.wait.visit ?? 1) !== (visit ?? 1) ||
				(resolution !== "cancelled" && current.wait.kind !== expected)
			) {
				return yield* reject(409, "This run is no longer waiting at the named step.")
			}
			const {
				events: [event],
			} = yield* controls.send(
				new ResolveAutomationRunWait({
					run_id: id,
					node,
					...(visit === undefined ? {} : { visit }),
					resolution,
					at: yield* Clock.currentTimeMillis,
					...(token === undefined ? {} : { token }),
				}),
			)
			const outcome =
				event?._tag === "automation_run.wait_resolved"
					? event.resolution
					: yield* controls
							.get(id)
							.pipe(
								Effect.map((state) =>
									state.wait?.node === node && (state.wait.visit ?? 1) === (visit ?? 1)
										? state.resolution
										: null,
								),
							)
			if (outcome !== resolution || (resolution === "received" && event === undefined)) {
				return yield* reject(409, "The wait already ended with another outcome.")
			}
			return { run_id: raw, resolution }
		})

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

		const recoveryPointOf = Effect.fnUntraced(function* (
			run: AutomationRun,
			fired: AutomationFired,
			snapshot: AutomationSnapshot,
		) {
			if (
				run.status !== "failed" ||
				fired.recovery !== undefined ||
				fired.delivery_erased === true
			) {
				return undefined
			}
			const graph = Option.getOrUndefined(decodeGraph(snapshot.graph))
			if (graph === undefined) {
				return undefined
			}
			const step = workflowRecoveryPoint(graph, run.steps)
			if (step !== undefined) {
				return step
			}
			const path = yield* readFailedInlinePath(
				{ workspace_id: snapshot.workspace_id, automation_id: snapshot.id, run_id: run.id },
				graph,
				run.steps,
			)
			const fork = path?.path[0]
			if (fork === undefined || path === undefined) {
				return undefined
			}
			const { branch_id, node, position } = path.leaf
			return {
				node: fork.node,
				position: fork.position,
				branch: { first_index: fork.index, branch_id, node, position },
			}
		})

		const withRecoveryCandidate = Effect.fnUntraced(function* (run: AutomationRun) {
			if (run.status !== "failed" || run.recovered_from !== undefined) {
				return run
			}
			const id = AutomationId.make(run.automation_id)
			const original = yield* findFiringEntry({ id, run: run.run })
			if (original === undefined || original.state === null) {
				return run
			}
			const point = yield* recoveryPointOf(run, original.event, original.state)
			if (point === undefined) {
				return run
			}
			const source = yield* controls.get(run.id)
			const delivery = yield* deliveries.get(run.id)
			const automation = yield* automations.get(id)
			if (
				delivery.recovery_run !== null ||
				delivery.sealed ||
				source.report !== "settled" ||
				source.stop !== "finished" ||
				source.step_count !== point.position ||
				automation.status === "archived"
			) {
				return run
			}
			const { node, position } = point
			const branch = "branch" in point ? point.branch : undefined
			return {
				...run,
				recoverable_step: {
					node,
					position,
					...(branch === undefined
						? {}
						: {
								branch: {
									branch_id: branch.branch_id,
									node: branch.node,
									position: branch.position,
								},
							}),
				},
			}
		})

		const readRecordedBranches = (run: AutomationRun, branch_id?: string) =>
			readBranches(run.id, run.steps, branch_id).pipe(
				Effect.catchTag("WaitTimeout", () =>
					reject(503, "The branch steps are still being recorded."),
				),
			)

		const branchSteps = Effect.fnUntraced(function* (run: AutomationRun, branch_id: string) {
			const [found] = yield* readRecordedBranches(run, branch_id)
			return found?.steps ?? (yield* reject(404, "This run has no branch with that ID."))
		})

		const withStoredOutputAvailability = Effect.fnUntraced(function* (run: AutomationRun) {
			if (
				outputs === undefined ||
				run.status === "queued" ||
				run.status === "running" ||
				run.status === "waiting"
			) {
				return run
			}
			if (run.steps.some(({ stored_output }) => stored_output?.preview !== undefined)) {
				return { ...run, stored_outputs_available: true as const }
			}
			if (!run.steps.some(({ branch_runs }) => branch_runs !== undefined)) {
				return run
			}
			const firing = yield* findFiringEntry({
				id: AutomationId.make(run.automation_id),
				run: run.run,
			})
			if (firing?.event.stored_outputs !== true) {
				return run
			}
			const branches = yield* readBranches(run.id, run.steps).pipe(Effect.orElseSucceed(() => []))
			return branches.some(({ steps }) =>
				steps.some(({ stored_output }) => stored_output !== undefined),
			)
				? { ...run, stored_outputs_available: firing.event.delivery_erased !== true }
				: run
		})

		const retrieveRunTrace = Effect.fnUntraced(function* (
			raw: string,
			branch_id: string | undefined,
		) {
			const run = yield* findRunById(raw).pipe(
				Effect.flatMap(withRecoveryCandidate),
				Effect.flatMap(withOutputPreviews),
			)
			if (branch_id === undefined) {
				return yield* withStoredOutputAvailability(run)
			}
			const steps = yield* branchSteps(run, branch_id)
			const detail = yield* withOutputPreviews({ ...run, steps })
			return { ...run, branch_steps: { branch_id, steps: detail.steps } }
		})

		const getStepOutput = Effect.fnUntraced(function* (
			raw: string,
			position: number,
			branch: string | undefined,
		) {
			const run = yield* findRunById(raw)
			const steps = branch === undefined ? run.steps : yield* branchSteps(run, branch)
			const step = steps[position - 1]
			if (step?.output !== undefined) {
				return { output: step.output }
			}
			const reference = step?.stored_output
			if (reference === undefined || outputs === undefined) {
				return yield* reject(404, "This step has no available output.")
			}
			const workspace_id = yield* CurrentWorkspace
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
			const { fired } = yield* getFiring(raw)
			return (
				retainedDelivery(fired) ??
				(yield* reject(404, `No incoming delivery was recorded for run ${raw}.`))
			)
		})

		const retrieveSample = Effect.fnUntraced(function* (id: AutomationId) {
			yield* committed(id)
			const pin = yield* samplePins.get(id)
			const firing =
				pin.status === "pinned" ? yield* findFiringEntry({ id, run: pin.run }) : undefined
			const delivery = firing === undefined ? undefined : retainedDelivery(firing.event)
			return {
				automation_id: id,
				revision: pin.revision,
				sample:
					pin.status !== "pinned" || delivery === undefined
						? null
						: { run_id: automationRunId(id, pin.run), run: pin.run, delivery },
			}
		})

		const updateSample = Effect.fnUntraced(function* (
			id: AutomationId,
			revision: number,
			runId: string | null,
		) {
			const workspace_id = yield* CurrentWorkspace
			const current = yield* currentOf(id)
			let run: number | null = null
			if (runId !== null) {
				const position = automationRunPosition(runId)
				if (position?.id !== id || position.run > current.runs) {
					return yield* reject(404, "The sample run was not found in this Automation.")
				}
				const { fired } = yield* readFiring(position)
				if (retainedDelivery(fired) === undefined) {
					return yield* reject(409, "The sample run has no retained delivery.")
				}
				run = position.run
			}
			yield* sampleUpdates
				.send(
					new UpdateAutomationSamplePin({
						automation_id: id,
						workspace_id,
						expected_revision: revision,
						expected_delivery_erasure_revision: current.delivery_erasure_revision ?? 0,
						run,
					}),
				)
				.pipe(
					Effect.catchTags({
						AutomationSamplePinRevisionConflict: () =>
							reject(409, "The sample changed. Reload the workflow sample."),
						AutomationReplayDeliveryChanged: () =>
							reject(409, "Stored deliveries changed before the sample was pinned."),
						AutomationSampleDeliveryUnavailable: () =>
							reject(409, "This sample delivery is unavailable."),
					}),
				)
			return yield* retrieveSample(id)
		})

		const eraseDelivery = Effect.fnUntraced(function* (raw: string) {
			const { id, fired, snapshot } = yield* getFiring(raw)
			const run = yield* findRunById(raw)
			const { status, steps } = run
			if (
				fired.delivery === undefined &&
				fired.incoming_event === undefined &&
				fired.delivery_erased !== true &&
				!steps.some((step) => step.stored_output !== undefined)
			) {
				const branches = fired.stored_outputs === true ? yield* readRecordedBranches(run) : []
				if (!branches.some(({ steps }) => steps.some((step) => step.stored_output !== undefined))) {
					return yield* reject(
						404,
						`No incoming delivery or stored output was recorded for run ${raw}.`,
					)
				}
			}
			if (status === "queued" || status === "running" || status === "waiting") {
				return yield* reject(
					409,
					"Wait for the automation run to finish before deleting its delivery.",
				)
			}
			const delivery = yield* deliveries.get(raw)
			if (delivery.recovery_run !== null) {
				const recovery = yield* controls.get(automationRunId(id, delivery.recovery_run))
				if (recovery.report !== "settled") {
					return yield* recoveryInProgress()
				}
			}
			yield* deliveries
				.send(
					new SealAutomationRunDelivery({
						run_id: raw,
						expected_recovery: delivery.recovery_run,
					}),
				)
				.pipe(Effect.catchTag("AutomationRunRecoveryChanged", recoveryInProgress))
			if (fired.stored_outputs === true && outputs !== undefined) {
				yield* outputs
					.eraseRun({ workspace_id: snapshot.workspace_id, automation_id: id, run_id: raw })
					.pipe(
						Effect.catchTag("WorkflowOutputRefused", () =>
							reject(503, "The stored workflow outputs could not be erased. Retry the request."),
						),
					)
			}
			const receipt = yield* automations.rewrite(
				id,
				new EraseAutomationDelivery({ run: fired.run }),
				{
					// A rebuilt view cannot acknowledge a rewrite issued to its previous version.
					rewriteId: `automation-delivery/${fired.run}/view-${AutomationView.definition.version ?? 0}`,
				},
			)
			yield* automations.rewritten(receipt)
			return { deleted: true as const }
		})

		const decisionObservation = Effect.fnUntraced(function* (raw: string, node: string) {
			const { id, fired, snapshot } = yield* getFiring(raw)
			const graph = graphOfSnapshot(snapshot.graph)
			const decision = graph.nodes[node]
			const run = yield* findRunById(raw)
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
				id,
				run: fired.run,
				fired,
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
			if (observed.fired.delivery_erased === true) {
				return yield* reject(409, "The run’s delivery was deleted and can no longer be labelled.")
			}
			const exits = questionExits(observed.decision.question).filter((exit) => exit !== "unsure")
			if (!exits.includes(expected_exit)) {
				return yield* reject(400, `Choose a labelled answer from ${exits.join(", ")}.`)
			}
			yield* feedback.send(
				new LabelAutomationDecision({
					key: automationDecisionKey(observed.id, node),
					run: observed.run,
					expected_exit,
				}),
			)
			return { run_id, node, expected_exit }
		})

		type AutomationContent = Pick<
			AutomationSnapshot,
			| "name"
			| "description"
			| "text"
			| "session_inputs"
			| "pause_reason"
			| "last_run_at"
			| "metadata"
			| "graph"
			| "platform_triggers"
			| "polling"
			| "last_poll"
			| "started_count"
			| "skipped_count"
			| "workflow_usage"
			| "revision"
		>

		const fromCommitted = (id: AutomationId, known?: AutomationContent, pausedFor?: string) =>
			Effect.gen(function* () {
				const state = yield* committed(id)
				if (state.created_at === 0 || state.status === "") {
					return yield* notReadable(id)
				}
				const content =
					known?.revision === state.revision
						? known
						: Option.getOrNull(yield* automationViews.get(Automation.ref(id)))
				if (content === null || content.revision !== state.revision) {
					return yield* notReadable(id)
				}
				const pauseReason =
					state.status !== "paused" ? null : (content.pause_reason ?? pausedFor ?? null)
				if (state.status === "paused" && pauseReason === null) {
					return yield* notReadable(id)
				}
				const now = yield* Clock.currentTimeMillis
				const onceAt = state.schedule_once_at
				const schedule =
					onceAt > 0
						? { type: "once" as const, at: onceAt }
						: state.schedule_expression === ""
							? null
							: {
									type: "cron" as const,
									expression: state.schedule_expression,
									timezone: state.schedule_timezone,
								}
				const upcoming =
					schedule?.type === "cron"
						? upcomingOccurrences(schedule.expression, schedule.timezone, now, UPCOMING_FIRINGS)
						: onceAt > now
							? [onceAt]
							: []
				return yield* present({
					...content,
					id,
					type: "automation",
					workspace_id: WorkspaceId.make(state.workspace_id),
					...(state.creator_session_id === undefined
						? {}
						: { creator_session_id: state.creator_session_id }),
					agent_id: state.agent_id,
					agent_version: state.agent_version,
					environment_id: state.environment_id,
					schedule,
					status: state.status,
					pause_reason: pauseReason,
					runs: state.runs,
					activation: state.activation,
					revision: state.revision,
					upcoming,
					created_at: recordedAt(state.created_at),
					updated_at: recordedAt(state.updated_at),
					archived_at: state.archived_at === null ? null : recordedAt(state.archived_at),
				})
			})

		const after = (
			id: AutomationId,
			receipt: { readonly stream: string; readonly version: number } | undefined,
			known?: AutomationContent,
			pausedFor?: string,
		) =>
			Effect.gen(function* () {
				if (receipt === undefined) {
					return yield* fromCommitted(id, known, pausedFor)
				}
				const result = yield* automationViews
					.get(Automation.ref(id), { atLeast: receipt })
					.pipe(orCommitted(Effect.as(Effect.void, Option.none())))
				const head = Option.getOrNull(result)
				return head === null ? yield* fromCommitted(id, known, pausedFor) : yield* present(head)
			})

		const projected = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				const snapshot = yield* automationViews.waitFor(
					Automation.ref(id),
					revision === undefined ? { id } : { revision: { gte: revision } },
					{ timeout: yield* AutomationReadWaitTimeout },
				)
				if (snapshot === null) {
					return yield* reject(503, `Automation ${id} projection is not ready.`)
				}
				return snapshot
			})

		const snapshotOf = (id: AutomationId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const found = Option.getOrNull(yield* automationViews.get(Automation.ref(id)))
				const snapshot = found === null ? yield* projected(id) : found
				if (snapshot.workspace_id !== workspaceId) {
					return yield* reject(404, `Automation ${id} not found.`)
				}
				return snapshot
			})

		const currentOf = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const found = Option.getOrNull(yield* automationViews.get(Automation.ref(id)))
				if (found !== null) {
					if (found.workspace_id !== workspaceId) {
						return yield* reject(404, `Automation ${id} not found.`)
					}
					if (revision === undefined || revision === found.revision) {
						return found
					}
				}
				const head = yield* committed(id)
				if (revision === undefined) {
					return yield* projected(id)
				}
				if (head.status === "archived") {
					return yield* new AutomationArchivedError({ automation_id: id })
				}
				const conflict = (current_revision: number) =>
					new AutomationRevisionConflict({
						automation_id: id,
						expected_revision: revision,
						current_revision,
					})
				if (head.revision !== revision) {
					return yield* conflict(head.revision)
				}
				const snapshot = yield* projected(id, revision)
				if (snapshot.revision !== revision) {
					return yield* conflict(snapshot.revision)
				}
				return snapshot
			})

		const calibration = Effect.fnUntraced(function* (id: AutomationId, node: string) {
			const current = yield* currentOf(id)
			const decision = graphOfSnapshot(current.graph).nodes[node]
			if (decision?.type !== "decide") {
				return yield* reject(404, "The automation has no typed decision at the named node.")
			}
			const { labels } = yield* feedback.get(automationDecisionKey(id, node))
			const exits = new Set(questionExits(decision.question))
			const judge = yield* Judgment
			const identity = (item: typeof decision) => {
				const { sure_at: _threshold, ...question } = item.question
				return canonicalJson({
					question,
					model: item.model ?? DEFAULT_DECIDE_MODEL,
					credential: item.provider_credential_id ?? null,
				})
			}
			const currentIdentity = identity(decision)
			const observations = yield* Effect.forEach(
				labels,
				Effect.fnUntraced(function* ({ run, expected_exit }) {
					if (!exits.has(expected_exit)) {
						return null
					}
					const sample = yield* decisionObservation(automationRunId(id, run), node)
					if (sample.fired.delivery_erased === true) {
						return null
					}
					const recorded =
						currentIdentity === identity(sample.decision)
							? runProbabilities(decision.question, sample.probabilities)
							: null
					if (recorded !== null) {
						return { expected_exit, probabilities: recorded }
					}
					const result = yield* judge
						.ask({
							automation_id: id,
							run,
							node,
							model: decision.model ?? DEFAULT_DECIDE_MODEL,
							state: renderTemplate(
								sample.decision.input,
								triggerContext(sample.fired),
								sample.steps,
							),
							question: decision.question,
							...(decision.provider_credential_id === undefined
								? {}
								: { provider_credential_id: decision.provider_credential_id }),
						})
						.pipe(
							Effect.catch(() =>
								reject(503, "The decision provider could not replay a labelled example."),
							),
						)
					return { expected_exit, probabilities: result.probabilities }
				}),
				{ concurrency: 4 },
			)
			const examples = observations.filter((item) => item !== null)
			return {
				...calibrateDecision(decision.question, examples),
				ignored: labels.length - examples.length,
			}
		})

		const clearDecisionLabels = Effect.fnUntraced(function* (id: AutomationId, node: string) {
			yield* committed(id)
			const receipt = yield* feedback.rewrite(
				automationDecisionKey(id, node),
				new EraseAutomationDecisionLabels(),
			)
			yield* feedback.rewritten(receipt)
			return { cleared: true as const }
		})

		const archive = (id: AutomationId, revision?: number) =>
			Effect.gen(function* () {
				yield* committed(id)
				const commit =
					revision === undefined
						? yield* automations.send(new ArchiveAutomation({ automation_id: id }))
						: commitForStream(
								(yield* guardedArchive.send(
									new ArchiveAutomationIfCurrent({
										automation_id: id,
										expected_revision: revision,
									}),
								)).commits,
								`Automation/${id}`,
							)
				return yield* after(id, commit)
			}).pipe(handled)
		const pause = (id: AutomationId) =>
			Effect.gen(function* () {
				yield* committed(id)
				const receipt = yield* automations.send(new PauseAutomation({ automation_id: id }))
				return yield* after(id, receipt, undefined, PAUSED_MANUALLY)
			})
		const unpause = (id: AutomationId) =>
			Effect.gen(function* () {
				yield* committed(id)
				const commit = yield* automations.send(new ResumeAutomation({ automation_id: id }))
				return yield* after(id, commit)
			})

		const validateDraftReferences = Effect.fnUntraced(function* (
			id: AutomationId,
			definition: AutomationDraftDefinition,
			workspaceId: WorkspaceId,
		) {
			const graph = graphOfSnapshot(definition.graph)
			const { agent_id, agent_version, environment_id } = definition
			if (agent_id !== "") {
				const agent = yield* agents.get(AgentId.make(agent_id))
				if (agent.workspace_id !== workspaceId || agent.status === "") {
					return yield* rejectUnavailableReference(404, AgentNotFound.annotations.description)
				}
				if (agent_version > agent.version) {
					return yield* rejectUnavailableReference(
						404,
						AgentVersionNotFound.annotations.description,
					)
				}
			}
			if (environment_id !== "") {
				const environment = yield* environments.get(EnvironmentId.make(environment_id))
				if (
					environment.workspace_id !== workspaceId ||
					environment.status === "" ||
					environment.status === "deleted"
				) {
					return yield* rejectUnavailableReference(404, EnvironmentNotFound.annotations.description)
				}
			}
			yield* checkWorkflowResources(graph, workspaceId)
			yield* checkWorkflowCredentials(
				graph,
				workspaceId,
				decodeAutomationPolling(definition.polling)?.credential,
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

		const retrieveDraft = Effect.fnUntraced(function* (id: AutomationId) {
			yield* committed(id)
			const state = yield* drafts.get(id)
			if (state.status === "sealed") {
				return yield* rejectDraftWrite(id, { _tag: "AutomationDraftUnavailable" })
			}
			return state.status === "empty"
				? emptyDraft(id, state.revision)
				: savedDraft(
						id,
						state.revision,
						state.base_revision,
						state.definition,
						state.source_revision,
					)
		})

		const saveDraft = Effect.fnUntraced(function* (
			id: AutomationId,
			payload: SaveAutomationDraftBody,
		) {
			const workspace_id = yield* CurrentWorkspace
			yield* committed(id)
			const existing = yield* drafts.get(id)
			const document = payload.definition
			const selected = document.agent === undefined ? null : yield* agentOf(document.agent)
			const agent_version =
				selected === null
					? 0
					: (selected.agent_version ?? (yield* agents.get(selected.agent_id)).version)
			const environment_id =
				document.environment_id === undefined ? "" : yield* environmentOf(document.environment_id)
			const graph = yield* graphOf(document, DEFAULT_GRAPH)
			const inputs = yield* sessionInputsOf(document, NO_SESSION_INPUTS)
			const definition = yield* Schema.decodeUnknownEffect(AutomationDraftDefinition)({
				name: document.name,
				description: document.description ?? null,
				agent_id: selected?.agent_id ?? "",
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
			}).pipe(Effect.catchTag("SchemaError", (error) => reject(400, error.message)))
			const validated = yield* validateDraftReferences(id, definition, workspace_id)
			yield* requireJudgment(validated, workspace_id)
			yield* draftSaves
				.send(
					new SaveAutomationDraft({
						automation_id: id,
						workspace_id,
						expected_revision: payload.revision,
						base_revision: payload.base_revision,
						definition,
					}),
				)
				.pipe(Effect.catch((error) => rejectDraftWrite(id, error)))
			return savedDraft(
				id,
				payload.revision + 1,
				payload.base_revision,
				definition,
				existing.status === "saved" ? existing.source_revision : undefined,
			)
		})

		const restoreDraft = Effect.fnUntraced(function* (
			id: AutomationId,
			payload: RestoreAutomationDraftBody,
		) {
			const workspace_id = yield* CurrentWorkspace
			const version = yield* getVersionSnapshot(id, payload.source_revision)
			const definition = draftDefinitionOfVersion(version)
			const graph = yield* validateDraftReferences(id, definition, workspace_id)
			yield* requireJudgment(graph, workspace_id)
			yield* draftRestores
				.send(
					new RestoreAutomationDraft({
						automation_id: id,
						workspace_id,
						expected_revision: payload.revision,
						base_revision: payload.base_revision,
						source_revision: version.revision,
						definition,
					}),
				)
				.pipe(Effect.catch((error) => rejectDraftWrite(id, error)))
			return savedDraft(
				id,
				payload.revision + 1,
				payload.base_revision,
				definition,
				version.revision,
			)
		})

		const discardDraft = Effect.fnUntraced(function* (id: AutomationId, revision: number) {
			const workspace_id = yield* CurrentWorkspace
			const result = yield* draftDiscards
				.send(
					new DiscardAutomationDraft({
						automation_id: id,
						workspace_id,
						expected_revision: revision,
					}),
				)
				.pipe(Effect.catch((error) => rejectDraftWrite(id, error)))
			return emptyDraft(id, revision + result.events.length)
		})

		const publishDraft = Effect.fnUntraced(function* (id: AutomationId, revision: number) {
			const workspace_id = yield* CurrentWorkspace
			yield* committed(id)
			const draft = yield* drafts.get(id)
			if (draft.revision !== revision) {
				return yield* rejectDraftWrite(id, { _tag: "AutomationDraftRevisionConflict" })
			}
			if (draft.status !== "saved") {
				return yield* rejectDraftWrite(id, { _tag: "AutomationDraftUnavailable" })
			}
			const { definition } = draft
			const graph = yield* validateDraftReferences(id, definition, workspace_id)
			yield* validateGraph(graph, definition.text, {
				agent_id: definition.agent_id || null,
				environment_id: definition.environment_id || null,
			})
			yield* validateCatalogPoll(decodeAutomationPolling(definition.polling))
			yield* requireJudgment(graph, workspace_id)
			const { agent_id, environment_id } = definition
			const command = { automation_id: id, workspace_id, expected_revision: revision }
			const publish =
				agent_id === ""
					? environment_id === ""
						? draftPublishes.send(new PublishAutomationDraft(command))
						: draftPublishesWithEnvironment.send(
								new PublishAutomationDraftWithEnvironment({
									...command,
									environment_id: BoundedEnvironmentId.make(environment_id),
								}),
							)
					: environment_id === ""
						? draftPublishesWithAgent.send(
								new PublishAutomationDraftWithAgent({
									...command,
									agent_id: BoundedAgentId.make(agent_id),
								}),
							)
						: draftPublishesWithDefaults.send(
								new PublishAutomationDraftWithDefaults({
									...command,
									agent_id: BoundedAgentId.make(agent_id),
									environment_id: BoundedEnvironmentId.make(environment_id),
								}),
							)
			const result = yield* publish.pipe(Effect.catch((error) => rejectDraftWrite(id, error)))
			return { automation_id: id, ...result.reply }
		})

		const create = Effect.fnUntraced(function* (
			payload: CreateAutomationBody,
			idempotencyKey: string | undefined,
		) {
			const workspaceId = yield* CurrentWorkspace
			const agent = payload.agent === undefined ? null : yield* agentOf(payload.agent)
			const agent_id = agent?.agent_id ?? null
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
			const stored = {
				...(yield* storedSessionInputs(inputs)),
				...(yield* storedGraph(graph)),
				...(platform_triggers === undefined ? {} : { platform_triggers }),
				...(polling === undefined ? {} : { polling }),
			}
			const command = {
				// Keep the create receipt compatible when a deployment changes capacity assignment.
				capacity_id: AUTOMATION_CAPACITY,
				name: payload.name,
				description: payload.description ?? null,
				agent_id,
				agent_version,
				environment_id,
				text,
				schedule: scheduleFromPublic(payload.schedule ?? null),
				...stored,
				...(payload.metadata === undefined
					? {}
					: { metadata: encodeResourceMetadata(payload.metadata) }),
			}
			const identity = yield* createIdentity(digest, random, {
				resource: "automation",

				key: idempotencyKey,
				scope: workspaceCreationScope(workspaceId),
				body: command,
			})
			const id = AutomationId.make(identity.id)
			const wasCreated =
				identity.options === undefined
					? Effect.succeed(false)
					: Effect.map(
							automations.get(id),
							(state) => state.status !== "" && state.workspace_id === workspaceId,
						)
			if (!(yield* wasCreated)) {
				yield* validateCatalogPoll(payload.polling).pipe(
					Effect.catch((error) =>
						Effect.flatMap(wasCreated, (created) => (created ? Effect.void : Effect.fail(error))),
					),
				)
				yield* checkWorkflowResources(graph, workspaceId)
				yield* checkWorkflowCredentials(graph, workspaceId, payload.polling?.credential).pipe(
					Effect.catch((error) =>
						Effect.flatMap(wasCreated, (created) => (created ? Effect.void : Effect.fail(error))),
					),
				)
				yield* requireJudgment(graph, workspaceId).pipe(
					Effect.catch((error) =>
						Effect.flatMap(wasCreated, (created) => (created ? Effect.void : Effect.fail(error))),
					),
				)
				yield* checkWorkflowAgents(
					graph,
					id,
					command,
					inputs,
					workspaceId,
					"automation-create",
				).pipe(
					Effect.catch((error) =>
						Effect.flatMap(wasCreated, (created) => (created ? Effect.void : Effect.fail(error))),
					),
				)
			}
			const { capacityId } = yield* AutomationCapacityScope
			const receipt = yield* admission
				.send(
					new AdmitAutomation({
						automation_id: id,
						workspace_id: workspaceId,
						...command,
						capacity_id:
							capacityId ??
							(workspaceId === DEFAULT_WORKSPACE_ID ? AUTOMATION_CAPACITY : workspaceId),
					}),
					identity.options,
				)
				.pipe(
					Effect.catchTags({
						AutomationAlreadyExists: () =>
							isUsableAutomationSchedule(command.schedule, command.graph)
								? reusedKey
								: rejectUnusableSchedule(),
						AutomationScheduleUnusable: rejectUnusableSchedule,
						AutomationGraphUnusable: rejectUnusableGraph,
						AgentNotFound: () =>
							rejectUnavailableReference(404, AgentNotFound.annotations.description),
						AgentVersionNotFound: () =>
							rejectUnavailableReference(404, AgentVersionNotFound.annotations.description),
						EnvironmentNotFound: () =>
							rejectUnavailableReference(404, EnvironmentNotFound.annotations.description),
						AgentArchivedError: () =>
							rejectUnavailableReference(409, AgentArchivedError.annotations.description),
						EnvironmentArchivedError: () =>
							rejectUnavailableReference(409, EnvironmentArchivedError.annotations.description),
						AutomationLimitReached: () =>
							reject(429, AutomationLimitReached.annotations.description ?? "Request rejected.", {
								code: ERROR_CODES.automationCapacityReached,
							}),
					}),
				)
			return yield* after(id, commitForStream(receipt.commits, `Automation/${id}`), {
				name: command.name,
				description: command.description,
				text: command.text,
				...stored,
				pause_reason: null,
				last_run_at: null,
				started_count: 0,
				skipped_count: 0,
				revision: 1,
				metadata: command.metadata ?? EMPTY_RESOURCE_METADATA,
			})
		})

		const update = Effect.fnUntraced(function* (id: AutomationId, payload: UpdateAutomationBody) {
			const workspaceId = yield* CurrentWorkspace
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
			const ref = Automation.ref(id)
			const timeout = yield* AutomationReadWaitTimeout
			const send = Effect.gen(function* () {
				const current = yield* currentOf(id, payload.revision)
				const requestedSchedule = payload.schedule
				const currentCron = current.schedule?.type === "cron" ? current.schedule : undefined
				const schedule =
					requestedSchedule === undefined
						? current.schedule
						: requestedSchedule === null
							? null
							: requestedSchedule.type === "once"
								? scheduleFromPublic(requestedSchedule)
								: {
										type: "cron" as const,
										expression: requestedSchedule.expression ?? currentCron?.expression ?? "",
										timezone: requestedSchedule.timezone ?? currentCron?.timezone ?? "",
									}
				const currentInputs = sessionInputsOfSnapshot(current.session_inputs)
				const inputs = yield* sessionInputsOf(payload, currentInputs)
				const currentGraph = graphOfSnapshot(current.graph)
				const graph = yield* graphOf(payload, currentGraph)
				const graphChanged = canonicalJson(graph) !== canonicalJson(currentGraph)
				const platform_triggers =
					payload.platform_triggers === undefined
						? current.platform_triggers
						: encodePlatformAutomationConfig(payload.platform_triggers)
				const polling =
					payload.polling === undefined
						? current.polling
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
				const next = {
					name: payload.name ?? current.name,
					description:
						payload.description === undefined ? current.description : payload.description,
					agent_id:
						agent === undefined
							? current.agent_id === null
								? null
								: BoundedAgentId.make(current.agent_id)
							: (agent?.agent_id ?? null),
					agent_version:
						agent === undefined ? current.agent_version : (agent?.agent_version ?? null),
					environment_id:
						environment_id === undefined
							? current.environment_id === null
								? null
								: BoundedEnvironmentId.make(current.environment_id)
							: environment_id,
					text: text === undefined ? current.text : text,
					schedule,
				}
				yield* validateGraph(graph, next.text, next)
				const graphFields = yield* storedGraph(graph)
				if (!isUsableAutomationSchedule(schedule, graphFields.graph)) {
					return yield* rejectUnusableSchedule()
				}
				const metadata =
					payload.metadata === undefined
						? current.metadata
						: yield* applyMetadataPatch(current.metadata, payload.metadata)
				if (
					graphChanged ||
					givesSessionInputs(payload) ||
					agent !== undefined ||
					environment_id !== undefined
				) {
					yield* checkWorkflowAgents(graph, id, next, inputs, workspaceId)
				}
				const content_changed = [
					metadata !== current.metadata,
					next.name !== current.name,
					next.description !== current.description,
					next.text !== current.text,
					!sameSessionInputs(inputs, currentInputs),
					graphChanged,
					platform_triggers !== current.platform_triggers,
					polling !== current.polling,
				].includes(true)
				const stored = {
					...(yield* storedSessionInputs(inputs)),
					...graphFields,
					...(platform_triggers === undefined ? {} : { platform_triggers }),
					...(polling === undefined ? {} : { polling }),
				}
				let agentVersion = next.agent_version ?? 0
				if (next.agent_id !== null && next.agent_version === null) {
					const head = yield* agents.get(next.agent_id)
					if (head.workspace_id !== workspaceId || head.version === 0) {
						return yield* rejectUnavailableReference(404, AgentNotFound.annotations.description)
					}
					agentVersion = head.version
				}

				const changes = {
					automation_id: id,
					expected_revision: current.revision,
					name: next.name,
					description: next.description,
					text: next.text ?? "",
					schedule: next.schedule,
					...stored,
					...(metadata === current.metadata ? {} : { metadata }),
					content_changed,
				}
				const { agent_id, environment_id: nextEnvironment } = next
				const setAgent =
					agent_id !== null &&
					(agent_id !== current.agent_id || agentVersion !== current.agent_version)
				const setEnvironment =
					nextEnvironment !== null && nextEnvironment !== current.environment_id
				const clear_agent = agent_id === null
				const clear_environment = nextEnvironment === null
				const receipt = yield* !setAgent
					? !setEnvironment
						? updatesWithoutDefaults.send(
								new UpdateAutomationWithoutDefaults({
									...changes,
									clear_agent,
									clear_environment,
								}),
							)
						: updatesWithEnvironment.send(
								new UpdateAutomationWithEnvironment({
									...changes,
									environment_id: nextEnvironment,
									agent_id: agent_id ?? "",
									agent_version: clear_agent ? 0 : agentVersion,
								}),
							)
					: !setEnvironment
						? updatesWithAgent.send(
								new UpdateAutomationWithAgent({
									...changes,
									agent_id,
									agent_version: agentVersion,
									clear_environment,
								}),
							)
						: updates.send(
								new UpdateAutomation({
									...changes,
									agent_id,
									agent_version: agentVersion,
									environment_id: nextEnvironment,
								}),
							)
				const revision = receipt.reply.revision
				return {
					commit: commitForStream(receipt.commits, `Automation/${id}`),
					revision,
					content: {
						name: next.name,
						description: next.description,
						text: next.text,
						...stored,
						pause_reason: current.pause_reason,
						last_run_at: current.last_run_at,
						started_count: current.started_count,
						skipped_count: current.skipped_count,
						...(current.workflow_usage === undefined
							? {}
							: { workflow_usage: current.workflow_usage }),
						...(polling === current.polling && current.last_poll !== undefined
							? { last_poll: current.last_poll }
							: {}),
						revision,
						metadata,
					},
				}
			})
			const committed = yield* Effect.retry(send, {
				schedule: Schedule.recurs(UPDATE_RETRIES),
				while: (error) =>
					payload.revision === undefined && Predicate.isTagged(error, "AutomationRevisionConflict")
						? automationViews
								.waitFor(ref, { revision: { gte: error.current_revision } }, { timeout })
								.pipe(Effect.as(true))
						: false,
			}).pipe(
				Effect.catchTags({
					AutomationScheduleUnusable: rejectUnusableSchedule,
					AutomationGraphUnusable: rejectUnusableGraph,
					AutomationDefaultReferencesUnavailable: ({
						agent_id,
						agent_version,
						environment_id,
						agent_found,
						agent_active,
						agent_version_found,
						environment_found,
					}) => {
						if (!agent_found) {
							return Effect.fail(new AgentNotFound({ agent_id }))
						}
						if (!agent_active) {
							return Effect.fail(new AgentArchivedError({ agent_id }))
						}
						if (!agent_version_found) {
							return Effect.fail(new AgentVersionNotFound({ agent_id, version: agent_version }))
						}
						return Effect.fail(
							environment_found
								? new EnvironmentArchivedError({ environment_id })
								: new EnvironmentNotFound({ environment_id }),
						)
					},
				}),
			)
			const result = yield* after(id, committed.commit, committed.content)
			return result.revision < committed.revision
				? yield* fromCommitted(id, committed.content)
				: result
		})

		const queue = Effect.fnUntraced(function* (
			command: RunAutomation | ReplayAutomationRun,
			commandId: string | undefined,
		) {
			const id = command.automation_id
			const receipt = yield* automations
				.send(command, commandId === undefined ? undefined : { commandId })
				.pipe(
					Effect.catchTags({
						AutomationReplayDeliveryChanged: () =>
							reject(409, "The stored deliveries changed before this rerun was queued. Try again."),
						AutomationReplayStartInvalid: () =>
							reject(400, "Choose an existing node where the rerun should start.", {
								code: ERROR_CODES.automationGraphUnusable,
							}),
						AutomationFiringLimitReached: ({ limit, retry_at }) =>
							rateLimited(
								limit === "in_flight"
									? "This automation has too many unfinished runs."
									: "This automation reached its firing limit for the last minute.",
								retry_at,
							),
					}),
				)
			const queued = receipt.events.find((event) => event._tag === "automation.fired")
			if (queued === undefined) {
				return yield* reject(500, "The automation run receipt is missing its session ID.")
			}
			if (
				command.delivery?.source === "manual" &&
				queued.delivery?.body !== command.delivery.body
			) {
				return yield* reusedKey
			}
			return queuedRun(id, queued)
		})

		const run = Effect.fnUntraced(function* (id: AutomationId, key: string | undefined) {
			yield* committed(id)
			const commandId =
				key === undefined
					? undefined
					: yield* idempotentCommandId(digest, "run-automation", [id, key])
			return yield* queue(new RunAutomation({ automation_id: id }), commandId)
		})

		const runWithInput = Effect.fnUntraced(function* (
			id: AutomationId,
			key: string | undefined,
			input: Schema.Json,
		) {
			yield* committed(id)
			const body = canonicalJson(input)
			if (new TextEncoder().encode(body).byteLength > MAX_AUTOMATION_DELIVERY_BODY_LENGTH) {
				return yield* reject(400, "The automation input exceeds 64 KiB.")
			}
			const commandId =
				key === undefined
					? undefined
					: yield* idempotentCommandId(digest, "run-automation-with-input", [id, key])
			return yield* queue(
				new RunAutomation({ automation_id: id, delivery: { source: "manual", body } }),
				commandId,
			)
		})

		const readQueuedRerun = Effect.fnUntraced(function* (
			id: AutomationId,
			original: number,
			commandId: string,
		) {
			const ref = Automation.ref(id)
			const { runs } = yield* committed(id)
			yield* automationViews
				.waitFor(ref, { runs: { gte: runs } }, { timeout: yield* AutomationReadWaitTimeout })
				.pipe(
					Effect.catchTag("WaitTimeout", () =>
						reject(503, "The rerun receipt is still being recorded."),
					),
				)
			const readPage = (after: number | null) =>
				automationViews.list(ref, {
					where: { _tag: "automation.fired", replay: { from: original }, run: { lte: runs } },
					order: "desc",
					take: 32,
					...(after === null ? {} : { after }),
				})
			let after: number | null = null
			do {
				const page: Effect.Success<ReturnType<typeof readPage>> = yield* readPage(after)
				for (const { envelope, event } of page.entries) {
					if (envelope.commandId === commandId && event._tag === "automation.fired") {
						return queuedRun(id, event)
					}
				}
				after = page.cursor
			} while (after !== null)
			return yield* reusedKey
		})

		const rerun = Effect.fnUntraced(function* (
			original: string,
			requested: string | undefined,
			key: string | undefined,
		) {
			const position = yield* findFiringPosition(original)
			const { id } = position
			// Capture the view revision first. Admission compares it to the committed rewrite.
			const current = yield* currentOf(id)
			const { fired } = yield* readFiring(position)
			if (fired.delivery_erased === true) {
				return yield* reject(409, "The run’s delivery was deleted and can no longer be replayed.")
			}
			const graph = graphOfSnapshot(current.graph)
			const start =
				requested ??
				defaultAutomationReplayNode(graph.nodes) ??
				(Object.values(graph.nodes).some(({ type }) => type === "agent") ? undefined : graph.start)
			const commandId =
				key === undefined
					? undefined
					: yield* idempotentCommandId(digest, "rerun-automation", [
							original,
							requested ?? null,
							key,
						])
			return yield* queue(
				new ReplayAutomationRun({
					automation_id: id,
					expected_revision: current.revision,
					expected_delivery_erasure_revision: current.delivery_erasure_revision ?? 0,
					replay:
						start === undefined || !Object.hasOwn(graph.nodes, start)
							? null
							: { from: fired.run, start },
					...(fired.delivery === undefined ? {} : { delivery: fired.delivery }),
					...(fired.incoming_event === undefined ? {} : { incoming_event: fired.incoming_event }),
				}),
				commandId,
			).pipe(
				// The same HTTP request can derive a different command after a Workflow edit.
				Effect.catchTag("CommandIdReused", ({ commandId }) =>
					readQueuedRerun(id, fired.run, commandId),
				),
			)
		})

		const recoverFailedRun = Effect.fnUntraced(function* (source: string, key: string | undefined) {
			const position = yield* findFiringPosition(source)
			const { id } = position
			const workspace_id = yield* CurrentWorkspace
			const current = yield* currentOf(id)
			const { fired, snapshot } = yield* readFiring(position)
			if (fired.delivery_erased === true) {
				return yield* reject(409, "The original run’s delivery was deleted.")
			}
			const run = yield* findRunById(source)
			const point = yield* recoveryPointOf(run, fired, snapshot)
			if (point === undefined) {
				return yield* reject(409, "This run has no recoverable failed step.")
			}
			const { node, position: stepPosition } = point
			const branch = "branch" in point ? point.branch : undefined
			const rootRecovery = {
				node,
				position: stepPosition,
				from: fired.run,
				revision: snapshot.revision,
			}
			const commandId =
				key === undefined
					? undefined
					: yield* idempotentCommandId(digest, "recover-automation-run", [source, key])
			const expected_delivery_erasure_revision = current.delivery_erasure_revision ?? 0
			const options = commandId === undefined ? undefined : { commandId }
			const owner = { automation_id: id, workspace_id, expected_delivery_erasure_revision }
			const queueRecovery =
				branch === undefined
					? recoveries.send(
							new RecoverFailedAutomationRun({ ...owner, recovery: rootRecovery }),
							options,
						)
					: preparations
							.send(
								new PrepareFailedBranchRecovery({
									...owner,
									run_id: source,
									branch_id: workflowForkBranchId(
										workflowForkId(source, stepPosition),
										branch.first_index,
									),
									recovery: {
										...rootRecovery,
										fork_branch_index: branch.first_index,
										branch: encodeAutomationBranchRecovery({
											branch_id: branch.branch_id,
											node: branch.node,
											position: branch.position,
										}),
									},
								}),
							)
							.pipe(
								Effect.andThen(
									branchRecoveries.send(
										new RecoverFailedAutomationBranch({ ...owner, run_id: source }),
										options,
									),
								),
							)
			const receipt = yield* queueRecovery.pipe(
				Effect.catchTags({
					AutomationRecoveryUnavailable: () =>
						reject(409, "The original run is unavailable for recovery."),
					AutomationRecoveryAlreadyQueued: () =>
						reject(409, "A recovery was already queued for this run."),
					AutomationReplayDeliveryChanged: () =>
						reject(409, "Stored deliveries changed before recovery was queued."),
					AutomationFiringLimitReached: ({ limit, retry_at }) =>
						rateLimited(
							limit === "in_flight"
								? "This automation has too many unfinished runs."
								: "This automation reached its firing limit for the last minute.",
							retry_at,
						),
				}),
			)
			const recovery = receipt.events.find((event) => event._tag === "automation.fired")
			return recovery === undefined
				? yield* reject(500, "The recovery receipt is missing its run ID.")
				: queuedRun(id, recovery)
		})

		return handlers
			.handle("testAutomation", ({ payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if (payload.automation_id === undefined) {
						return yield* testAutomation(
							payload,
							workspaceId,
							checkWorkflowCredentials,
							checkWorkflowResources,
							digest,
							canUseWorkflowResource,
						)
					}
					const id = AutomationId.make(payload.automation_id)
					yield* committed(id)
					const state = yield* workflowStates.get(id)
					return yield* testAutomation(
						payload,
						workspaceId,
						checkWorkflowCredentials,
						checkWorkflowResources,
						digest,
						canUseWorkflowResource,
						{
							id: `preview/${yield* random.uuidV4()}`,
							values: automationStateValues(state.values),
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
				committed(params.automation_id).pipe(
					Effect.andThen(workflowStates.get(params.automation_id)),
					Effect.map(({ revision, values }) => ({
						revision,
						values: automationStateValues(values),
					})),
					handled,
				),
			)
			.handle("resetState", ({ params }) =>
				committed(params.automation_id).pipe(
					Effect.andThen(
						workflowStates.send(new ResetAutomationState({ automation_id: params.automation_id })),
					),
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
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					list("automation", { ...byResourceName(query), workspace_id: workspaceId }, (id) =>
						Effect.flatMap(snapshotOf(AutomationId.make(id)), present),
					),
				).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.flatMap(currentOf(params.automation_id), presentWithIncoming).pipe(handled),
			)
			.handle("getVersion", ({ params }) =>
				getVersionSnapshot(params.automation_id, params.revision).pipe(
					Effect.map(automationVersionResource),
					handled,
				),
			)
			.handle("pause", ({ params }) => pause(params.automation_id).pipe(handled))
			.handle("unpause", ({ params }) => unpause(params.automation_id).pipe(handled))
			.handle("archive", ({ params, query }) => archive(params.automation_id, query.revision))
			.handle("run", ({ params, headers }) =>
				run(params.automation_id, headers["idempotency-key"]).pipe(handled),
			)
			.handle("runWithInput", ({ params, headers, payload }) =>
				runWithInput(params.automation_id, headers["idempotency-key"], payload.input).pipe(handled),
			)
			.handle("listRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const id = params.automation_id
					const state = yield* committed(id)
					const after = query.page === undefined ? undefined : Number(query.page)
					const order = query.order ?? "desc"
					const limit = query.limit ?? 50
					const outcome = query.outcome
					const status =
						query.status ??
						(outcome === "queued" || outcome === "skipped" || outcome === "cancelled"
							? outcome
							: undefined)
					if (
						(outcome !== undefined && outcome !== status) ||
						state.reported_out_of_order ||
						state.runs > state.reported ||
						status === "queued" ||
						status === "running"
					) {
						return yield* runHistoryPage(id, state, after, order, limit, status, outcome)
					}
					if (status === "waiting") {
						return listPage([], null)
					}
					const page = yield* automationRuns.list(Automation.ref(id), {
						...(after === undefined ? {} : { after }),
						...(status === undefined ? {} : { where: runEvent[status] }),
						take: limit,
						order,
					})
					return listPage(yield* recordedPage(id, page.entries), page.cursor)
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
			.handle("getRunDelivery", ({ params }) => getDelivery(params.automation_run_id).pipe(handled))
			.handle("deleteRunDelivery", ({ params }) =>
				eraseDelivery(params.automation_run_id).pipe(handled),
			)
			.handle("rerun", ({ params, query, headers }) =>
				rerun(params.automation_run_id, query.start, headers["idempotency-key"]).pipe(handled),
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
				resolveWait(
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
				resolveWait(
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
					if (query.page !== undefined) {
						const position = parseListingCursor(query.page)
						const run = automationRunPosition(position.id)
						if (
							run === undefined ||
							(query.automation_id !== undefined && query.automation_id !== run.id) ||
							!containsListingTime(position.created_at, range)
						) {
							return yield* reject(
								400,
								"The page cursor is outside the requested automation run history.",
							)
						}
					}
					const { automation_id, status, wait_kind, ...rest } = query
					const runStatus = status ?? (wait_kind === undefined ? undefined : "waiting")
					const limit = query.limit ?? 20
					const owners = yield* Cache.make({ capacity: limit, lookup: automations.get })
					const readOwner = (id: AutomationId, run: number) =>
						Cache.get(owners, id).pipe(
							Effect.filterOrElse(
								(state) =>
									state.status !== "" && state.workspace_id === workspaceId && state.runs >= run,
								() => committed(id),
							),
						)
					const { page } = yield* list.scan(
						"deployment_run",
						{
							...rest,
							workspace_id: workspaceId,
							...(runStatus === "waiting"
								? { run_statuses: ["queued", "running", "waiting"] }
								: runStatus === undefined
									? {}
									: { run_status: runStatus }),
							...(automation_id === undefined ? {} : { deployment_id: automation_id }),
							...range,
							order: "desc",
							limit,
						},
						(id) => findRunById(id, readOwner),
						(resource) =>
							(runStatus === undefined || resource.status === runStatus) &&
							(wait_kind === undefined ||
								resource.wait?.kind === wait_kind ||
								resource.branch_waits?.some(({ kind }) => kind === wait_kind) === true) &&
							(query.has_error === undefined || (resource.error !== null) === query.has_error),
					)
					return page
				}).pipe(handled),
			)
	}),
)
