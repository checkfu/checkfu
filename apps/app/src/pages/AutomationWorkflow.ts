import { automationsSaveDraft } from "@checkfu/sdk/fetch"
import {
	firstWorkflowConnectionProblem,
	isWorkflowListReference,
	MAX_AUTOMATION_DELIVERY_BODY_LENGTH,
	workflowFieldPath,
	workflowInputsBefore,
	workflowOutputBranches,
} from "@checkfu/domain/Automation"
import { automationWritesFor } from "../resource-writes-api.ts"
import {
	AutomationStepPreview,
	AutomationStepSamples,
	MAX_AUTOMATION_NODE_ID_LENGTH,
} from "@checkfu/sdk/AutomationRuns"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { JsonAutomation } from "@checkfu/sdk/client"
import {
	AutomationComparison,
	AutomationHttpMethod,
	AutomationHttpPreview,
	AutomationGraph as AutomationGraphCodec,
	AutomationNode as AutomationNodeCodec,
	AutomationNodeId,
	AutomationRunStep,
	AutomationToolPreview,
	DEFAULT_AUTOMATION_GRAPH,
	isDecisionCredentialProvider,
	MAX_AUTOMATION_CODE_LENGTH,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS,
	MAX_AUTOMATION_CONDITIONS,
	MAX_AUTOMATION_IF_CASES,
	MAX_AUTOMATION_NODES,
	MAX_AUTOMATION_PARALLEL_BRANCHES,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
	MAX_AUTOMATION_WAIT_SECONDS,
	MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS,
} from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { ApiError, errorMessage, isSignedOut } from "../api.ts"
import { messageOf } from "../automation-labels.ts"
import { attemptAutomationWrite, automationScopeChanged } from "../automation-write-scope.ts"
import { workflowApi } from "../workflow-api.ts"
import { WorkflowDraftEditorContext } from "../workflow-draft.ts"
import { GetAutomation } from "../effect-ui/AutomationReads.ts"
import { AgentCredentials } from "../effect-ui/AgentData.ts"
import { draftDiscardDialog } from "../effect-ui/DraftDiscardDialog.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { focusIsFree, FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import {
	describeWorkflow,
	workflowGraph,
	simpleChain,
	successor,
	WorkflowAgentIdentity,
	WorkflowRevision,
} from "../workflow-overview.ts"
import {
	approvalPaths,
	childPaths,
	parallelPaths,
	transformPaths,
	eachPaths,
	automationWorkflowMap,
	focusWorkflowCard,
	mapTargets,
	forwardDestinations,
	revealWorkflowCard,
	httpPaths,
	scriptPaths,
	toolPaths,
	modelPaths,
	waitExitLabel,
	workflowModelUse,
} from "./AutomationWorkflowMap.ts"
import {
	agentPaths,
	canHandOff,
	endAgentPaths,
	workflowAgentChecks,
	WorkflowAgentVersion,
} from "./WorkflowAgentStep.ts"
import type { AgentStep } from "./WorkflowAgentStep.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import { workflowDecisionCredential } from "./WorkflowDecisionCredential.ts"
import { workflowSampleFieldLabel, workflowTextSample } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"
import {
	ConfidenceInput,
	decisionConfidence,
	decisionExitLabel,
	decisionFields,
} from "./AutomationDecisionFields.ts"
import type { DecisionNode } from "./AutomationDecisionFields.ts"
import {
	CriterionDraft,
	CriterionEdit,
	CriterionInput,
	NewCriterionInput,
	OutcomeNameInput,
	criterionKey,
	editDecisionCriteria,
	emptyCriterionDraft,
	hasCriterionDraft,
	outcomeRemovalProblem,
} from "./WorkflowDecisionCriteria.ts"
import {
	WorkflowStepKind,
	workflowStepLabels,
	stepPlacements,
	stepPosition,
	addParallelPath,
	insertStep,
	removeEmptyParallelPath,
	replaceWorkflowExit,
} from "./WorkflowInsertion.ts"
import { AgentLookup, FindAgentVersion, WorkflowStepSetup } from "./WorkflowStepSetup.ts"
import { automationTrace } from "./AutomationWorkflowTrace.ts"
import { workflowRecipeIds, workflowRecipes } from "./AutomationWorkflowRecipes.ts"
import {
	HttpHeadersInput,
	HttpUrlInput,
	allowsHttpBody,
	httpUrlProblem,
	parseHttpHeaders,
	workflowHttpFields,
} from "./WorkflowHttpEditor.ts"
import {
	McpDraft,
	emptyMcpDraft,
	mcpDraftOf,
	mcpNodeOf,
	workflowMcpFields,
} from "./WorkflowMcpEditor.ts"
import {
	ActionGuardDraft,
	GuardConfidence,
	GuardQuestion,
	actionGuardDraftOf,
	actionGuardFields,
	actionGuardOf,
	canGuard,
	invalidActionGuard,
	withActionGuard,
} from "./WorkflowActionGuard.ts"
import type { GuardedAction } from "./WorkflowActionGuard.ts"
import {
	OpenApiDraft,
	emptyOpenApiDraft,
	openApiDraftOf,
	openApiNodeOf,
	workflowOpenApiFields,
} from "./WorkflowOpenApiEditor.ts"
import {
	ChildDraft,
	childDraftOf,
	childNodeOf,
	emptyChildDraft,
	workflowChildFields,
} from "./WorkflowChildEditor.ts"
import {
	ArtifactCriteriaDraft,
	workflowArtifactCriteriaFields,
} from "./WorkflowArtifactCriteriaEditor.ts"
import {
	ParallelDraft,
	emptyParallelDraft,
	parallelDraftOf,
	parallelNodeOf,
	workflowParallelFields,
} from "./WorkflowParallelEditor.ts"
import {
	EachDraft,
	eachDraftOf,
	eachNodeOf,
	emptyEachDraft,
	workflowEachFields,
} from "./WorkflowEachEditor.ts"
import {
	emptyTransformDraft,
	TransformDraft,
	transformDraftOf,
	transformNodeOf,
	workflowTransformFields,
} from "./WorkflowTransformEditor.ts"
import {
	emptyResourceDraft,
	isResourceNode,
	isResourceStepKind,
	ResourceDraft,
	resourceDraftOf,
	resourceExitLabel,
	resourceNodeOf,
	workflowResourceFields,
} from "./WorkflowResourceEditor.ts"
import { ScriptSourceInput, workflowScriptSource } from "./WorkflowScriptSource.ts"
import {
	emptyModelDraft,
	modelDraftOf,
	modelNodeOf,
	ModelDraft,
	workflowModelFields,
} from "./WorkflowModelEditor.ts"
import { WorkflowConnectionsEditor, workflowConnectionUses } from "./WorkflowConnectionsEditor.ts"
import { WorkflowScriptTools } from "./WorkflowScriptTools.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", gap: space.sm, alignItems: "center" },
	node: {
		display: "flex",
		flexDirection: "column",
		gap: space.sm,
		borderInlineStartWidth: 2,
		borderInlineStartStyle: "solid",
		borderInlineStartColor: color.border,
		paddingInlineStart: space.lg,
	},
	branch: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		padding: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.md,
	},
	conditions: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))",
		alignItems: "start",
		gap: space.sm,
	},
	branchSelect: { width: "100%", maxWidth: "24rem" },
	insertSummary: { cursor: "pointer" },
	insertPanel: { display: "grid", gap: space.sm, marginBlockStart: space.sm, maxWidth: "56rem" },
	insertFields: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 15rem), 1fr))",
		alignItems: "start",
		gap: space.sm,
	},

	path: { flex: "1 1 10rem", minWidth: 0 },
	source: { fontFamily: font.mono, minHeight: "8rem" },
	detail: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})

const Sample = Schema.Struct({
	source: Schema.optionalKey(Schema.String),
	event: Schema.optionalKey(Schema.String),
	body: Schema.Json,
})
const SamplePin = Component.lazy("WorkflowSamplePin", () =>
	import("./WorkflowSamplePin.ts").then(({ WorkflowSamplePin }) => WorkflowSamplePin),
)
const Run = Schema.Struct({ id: Schema.String, run: Schema.Finite })
const StepHeading = Html.ref("AutomationWorkflow.stepHeading", "h3")
const RemoveStepButton = Html.ref("AutomationWorkflow.removeStep", "button")
const RemovalHeading = Html.ref("AutomationWorkflow.removalHeading", "h4")
const BranchHeading = Html.ref("AutomationWorkflow.branchHeading", "h4")
const ComparisonInput = Html.ref("AutomationWorkflow.comparisonInput", "input")
const BranchFocus = Schema.Struct({
	branch: Schema.Finite,
	comparison: Schema.optionalKey(Schema.Finite),
})
const StepTimeoutInput = Html.ref("AutomationWorkflow.stepTimeout", "input")
const WaitSignalInput = Html.ref("AutomationWorkflow.waitSignal", "input")
const AgentModeButton = Html.ref("AutomationWorkflow.agentMode", "button")
const AutomationGraph = Schema.toEncoded(AutomationGraphCodec)
const AutomationNode = Schema.toEncoded(AutomationNodeCodec)
const Outcome = Schema.Struct({
	verdict: Schema.Literals(["agent", "ended", "failed", "waiting", "completed", "cancelled"]),
	steps: Schema.Array(AutomationRunStep),
	action: Schema.optionalKey(AutomationToolPreview),
	http_request: Schema.optionalKey(AutomationHttpPreview),
	text: Schema.NullOr(Schema.String),
	model_prompt: Schema.optionalKey(Schema.String),
	result: Schema.optionalKey(Schema.String),
	absent_references: Schema.optionalKey(
		Schema.Array(Schema.Struct({ node: Schema.String, path: Schema.String })),
	),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
})
const WorkflowPreview = Schema.Struct({
	result: Outcome,
	node: Schema.optionalKey(Schema.String),
})
const previewHttpText = ({ method, url, header_names, body }: AutomationHttpPreview) =>
	[
		`${method} ${url}`,
		...(header_names.length === 0 ? [] : [`Headers: ${header_names.join(", ")}`]),
		...(body === null ? [] : ["", body]),
	].join("\n")
const ToolCheck = Schema.Struct({
	checked: Schema.Finite,
	problems: Schema.Array(Schema.Struct({ node: Schema.String, problem: Schema.String })),
})
const Action = Schema.Literals(["save", "test", "testStep", "testTools", "useYaml", "showYaml"])
const SaveRecovery = Schema.NullOr(Schema.Literals(["signed-out", "scope-changed"]))
const SavedRevision = Schema.Struct({
	revision: Schema.Finite,
	yaml: Schema.String,
	prompt: Schema.String,
})
const RemovalTarget = Schema.NullOr(Schema.String)
const RemovalReview = Schema.Struct({
	id: Schema.String,
	draft: Schema.String,
	choices: Schema.Array(RemovalTarget),
	target: RemovalTarget,
	problem: Schema.NullOr(Schema.String),
})
const HttpDraft = Schema.Struct({
	headers: Schema.optionalKey(Schema.String),
	body: Schema.optionalKey(Schema.String),
})
const ConfiguredStepDraft = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("mcp"), value: McpDraft }),
	Schema.Struct({ kind: Schema.Literal("openapi"), value: OpenApiDraft }),
	Schema.Struct({ kind: Schema.Literal("run"), value: ChildDraft }),
	Schema.Struct({ kind: Schema.Literal("parallel"), value: ParallelDraft }),
	Schema.Struct({ kind: Schema.Literal("each"), value: EachDraft }),
	Schema.Struct({ kind: Schema.Literal("transform"), value: TransformDraft }),
	Schema.Struct({ kind: Schema.Literal("model"), value: ModelDraft }),
	Schema.Struct({ kind: Schema.Literal("resource"), value: ResourceDraft }),
])
type ConfiguredStepDraft = typeof ConfiguredStepDraft.Type
function initialStepDraft(
	kind:
		| "mcp"
		| "openapi"
		| "run"
		| "parallel"
		| "each"
		| "transform"
		| "model"
		| typeof ResourceDraft.Type.kind,
): ConfiguredStepDraft {
	if (isResourceStepKind(kind)) {
		return { kind: "resource", value: emptyResourceDraft(kind) }
	}
	switch (kind) {
		case "model":
			return { kind, value: emptyModelDraft }
		case "mcp":
			return { kind, value: emptyMcpDraft }
		case "openapi":
			return { kind, value: emptyOpenApiDraft }
		case "run":
			return { kind, value: emptyChildDraft }
		case "parallel":
			return { kind, value: emptyParallelDraft }
		case "each":
			return { kind, value: emptyEachDraft }
		case "transform":
			return { kind, value: emptyTransformDraft }
	}
}
function configuredNodeOf(draft: ConfiguredStepDraft, parent: string) {
	switch (draft.kind) {
		case "model":
			return modelNodeOf(draft.value)
		case "mcp":
			return mcpNodeOf(draft.value)
		case "openapi":
			return openApiNodeOf(draft.value)
		case "run":
			return childNodeOf(draft.value, parent)
		case "parallel":
			return parallelNodeOf(draft.value, parent)
		case "each":
			return eachNodeOf(draft.value, parent)
		case "transform":
			return transformNodeOf(draft.value)
		case "resource":
			return resourceNodeOf(draft.value)
	}
}
const Message = UiSchema.TaggedEnum({
	Close: {},
	KeepEditing: {},
	Discard: {},
	Recipe: { id: Schema.Literals(workflowRecipeIds) },
	ToggleMap: {},
	SelectNode: { node: Schema.String },
	FocusMapCard: { node: Schema.String },
	Yaml: { text: Schema.String },
	Connection: { name: Schema.String, url: Schema.NullOr(Schema.String) },
	Sample: { text: Schema.String },
	StepSamples: { text: Schema.String },
	StepSampleLoaded: { run: Schema.String, node: Schema.String, output: Schema.Json },
	Prompt: { text: Schema.String },
	ChooseStepKind: { kind: WorkflowStepKind },
	ChooseStepPosition: { position: Schema.String },
	InsertStep: {},
	AddParallelPath: { id: Schema.String },
	RemoveEmptyParallelPath: { id: Schema.String, name: Schema.String },
	Replace: { id: Schema.String, node: AutomationNode, focus: Schema.optionalKey(BranchFocus) },
	StepTimeout: { id: Schema.String, value: Schema.String },
	FocusStepTimeout: { id: Schema.String },
	FocusStepConfiguration: { id: Schema.String },
	ChooseAgent: { step: Schema.String, id: Schema.String },
	AgentFound: { step: Schema.String, attempt: Schema.Int, version: Schema.Finite },
	AgentNotFound: { step: Schema.String, attempt: Schema.Int, error: Schema.String },
	OpenAgentStep: { id: Schema.String },
	FocusActionGuard: { id: Schema.String },
	ScriptSource: { id: Schema.String, value: Schema.String },
	FocusScriptSource: { id: Schema.String },
	HttpHeaders: { id: Schema.String, text: Schema.String },
	HttpMethod: { id: Schema.String, method: AutomationHttpMethod },
	FocusHttp: { id: Schema.String, field: Schema.Literals(["url", "headers"]) },
	ArtifactCriteriaDraftEdited: { id: Schema.String, draft: ArtifactCriteriaDraft },
	ConfiguredStepDraftEdited: { id: Schema.NullOr(Schema.String), draft: ConfiguredStepDraft },
	CancelConfiguredStepDraft: {},
	EditActionGuard: { id: Schema.String, draft: ActionGuardDraft },
	RemoveActionGuard: { id: Schema.String },
	WaitMode: { id: Schema.String, mode: Schema.Literals(["delay", "signal"]) },
	WaitSignal: { id: Schema.String, value: Schema.String },
	FocusWaitSignal: { id: Schema.String },
	AgentWait: { id: Schema.String, wait: Schema.Boolean },
	DecisionConfidence: { id: Schema.String, value: Schema.String },
	FocusDecisionConfidence: { id: Schema.String },
	DraftCriterion: {
		id: Schema.String,
		field: Schema.Literals(["name", "criterion"]),
		value: Schema.String,
	},
	EditCriterion: { id: Schema.String, edit: CriterionEdit },
	ClearCriterion: { id: Schema.String },
	ReviewRemoval: { id: Schema.String },
	RemovalReviewed: { review: RemovalReview },
	ChooseRemovalTarget: { target: Schema.String },
	KeepStep: { id: Schema.String },
	ConfirmRemoval: {},
	Removed: { id: Schema.String, graph: AutomationGraph, target: RemovalTarget },
	Reference: { reference: Schema.String },
	Submit: { action: Action, item: Schema.optionalKey(Schema.Finite) },
	Loaded: { source: Sample, run: Schema.NullOr(Schema.String) },
	Load: { run: Schema.String },
	Tested: { preview: WorkflowPreview },
	ToolsChecked: { result: ToolCheck },
	Decoded: { graph: AutomationGraph },
	YamlOpened: { yaml: Schema.String },
	Saved: { snapshot: Schema.optionalKey(WorkflowRevision) },
	SaveSettled: { snapshot: Schema.optionalKey(WorkflowRevision) },
	ReviewSave: { resource: SavedRevision, scope: Schema.String },
	SaveFailed: {
		error: Schema.NullOr(Schema.String),
		scope: Schema.NullOr(Schema.String),
		recovery: SaveRecovery,
	},
	Failed: { error: Schema.String },
})
type Message = typeof Message.Type
type Graph = typeof AutomationGraph.Type
type Node = typeof AutomationNode.Type
type ApprovalNode = Extract<Node, { type: "approve" }>
type WaitNode = Extract<Node, { type: "wait" }>
type ScriptNode = Extract<Node, { type: "code" }>
type TimedStep = ApprovalNode | AgentStep | WaitNode | ScriptNode
type ConditionNode = Extract<Node, { type: "if" }>
type BranchFocus = typeof BranchFocus.Type
const conditionId = (id: string, branch: number) => `${id}-branch-${branch + 1}`
const comparisonId = (id: string, branch: number, comparison: number) =>
	`${conditionId(id, branch)}-comparison-${comparison + 1}`
const branchExit = (branch: number) => `case_${branch + 1}`

const invalidDecisionConfidence = (graph: Graph, drafts: Readonly<Record<string, string>>) =>
	Object.keys(drafts).find((id) => {
		const node = graph.nodes[id]
		return (
			node?.type === "decide" &&
			decisionConfidence(node.question.type, drafts[id] ?? "") === undefined
		)
	})

function invalidHttpStep(graph: Graph, drafts: Readonly<Record<string, typeof HttpDraft.Type>>) {
	for (const [id, node] of Object.entries(graph.nodes)) {
		if (node.type !== "http") {
			continue
		}
		if (httpUrlProblem(node.url) !== undefined) {
			return { id, field: "url" } as const
		}
		const draft = drafts[id]?.headers
		if (draft !== undefined && parseHttpHeaders(draft).problem !== undefined) {
			return { id, field: "headers" } as const
		}
	}
	return undefined
}

/** A chosen Agent whose version is on its way changes the graph when it arrives. */
const awaitsAgent = (lookups: Readonly<Record<string, typeof AgentLookup.Type>>) =>
	Object.values(lookups).some(({ error }) => error === null)

const isDefaultGraph = (graph: Graph) =>
	canonicalJson(graph) === canonicalJson(DEFAULT_AUTOMATION_GRAPH)

/** The empty field that a refused save names, and its step. The starting message has none. */
const refusedField = (
	error: string | null,
	graph: Graph,
	defaults: {
		readonly agent: unknown
		readonly environment: string | null
		readonly prompt: string
	},
) => {
	if (defaults.prompt === "" && error?.includes("initial_events[0]") === true) {
		return { id: undefined, field: "workflow-prompt" }
	}
	for (const [id, node] of Object.entries(graph.nodes)) {
		if (node.type !== "agent" || error?.includes(`${id}: `) !== true) {
			continue
		}
		if (node.agent === undefined && defaults.agent === null) {
			return { id, field: "workspace-agent" }
		}
		if (node.environment_id === undefined && defaults.environment === null) {
			return { id, field: "workspace-environment" }
		}
		if (node.prompt === undefined && defaults.prompt === "") {
			// The one-step default graph has no step form: its task is the starting message.
			return { id, field: isDefaultGraph(graph) ? "workflow-prompt" : `workflow-${id}-prompt` }
		}
	}
	return undefined
}

/** Runs once the refused step is on the page, unless the person has moved to another control. */
class FocusRefusedField extends Command.Service<FocusRefusedField>()(
	"dashboard/FocusRefusedWorkflowField",
	{ args: { field: Schema.String } },
) {
	static readonly layer = this.toLayer(({ field }) =>
		Effect.callback<void>((resume) => {
			const frame = requestAnimationFrame(() => {
				if (focusIsFree(document)) {
					document.getElementById(field)?.focus()
				}
				resume(Effect.void)
			})
			return Effect.sync(() => cancelAnimationFrame(frame))
		}),
	)
}

const incompleteStepId = (drafts: Readonly<Record<string, ConfiguredStepDraft>>, parent: string) =>
	Object.entries(drafts).find(([, draft]) => configuredNodeOf(draft, parent) === undefined)?.[0]

function stepTimeoutLimit(node: TimedStep) {
	switch (node.type) {
		case "agent":
			return MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS
		case "code":
			return Object.keys(node.tools ?? {}).length === 0
				? MAX_AUTOMATION_CODE_TIMEOUT_SECONDS
				: MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS
		default:
			return MAX_AUTOMATION_WAIT_SECONDS
	}
}
const isSignalName = Schema.is(AutomationNodeId)

const separateTimeoutDestination = (node: WaitNode) =>
	"until" in node && node.then.timed_out !== null && node.then.timed_out !== node.then.out

const stepTimeout = (raw: string, limit: number) => {
	const value = raw.trim()
	if (value === "") {
		return null
	}
	const seconds = Number(value)
	return /^[0-9]+$/u.test(value) && seconds > 0 && seconds <= limit ? seconds : undefined
}

const workflowRevisionOf = (automation: JsonAutomation): typeof WorkflowRevision.Type => ({
	revision: automation.revision,
	prompt: messageOf(automation),
	agent: automation.agent,
	workflow: describeWorkflow(workflowGraph(automation)),
})

const saveFailure = (error: unknown, scope: string | null) => {
	const recovery = isSignedOut(error)
		? "signed-out"
		: automationScopeChanged(error)
			? "scope-changed"
			: null
	return Message.SaveFailed({
		error: recovery === "signed-out" ? null : errorMessage(error),
		scope,
		recovery,
	})
}

class Submit extends Command.Service<Submit>()("dashboard/SubmitAutomationWorkflow", {
	args: {
		action: Action,
		id: Schema.String,
		revision: Schema.Finite,
		graph: AutomationGraph,
		yaml: Schema.NullOr(Schema.String),
		prompt: Schema.String,
		savedPrompt: Schema.String,
		savedGraph: Schema.String,
		saveScope: Schema.NullOr(Schema.String),
		trigger: Sample,
		step: Schema.optionalKey(AutomationStepPreview),
		draft: Schema.optionalKey(WorkflowDraftEditorContext),
	},
	success: Message,
	invalidates: ({ action, id, draft }) =>
		action === "save" && draft === undefined ? [GetAutomation.entry({ id })] : [],
}) {
	static readonly layer = this.toLayer(
		({
			action,
			id,
			revision,
			graph,
			yaml,
			prompt,
			savedPrompt,
			savedGraph,
			saveScope,
			trigger,
			step,
			draft,
		}) =>
			Effect.promise(async (signal) => {
				try {
					if (action === "showYaml") {
						const { automationGraphYaml } = await import("@checkfu/authoring/document")
						return Message.YamlOpened({ yaml: automationGraphYaml(graph) })
					}
					const config =
						yaml === null
							? graph
							: (await import("@checkfu/authoring/document")).parseAutomationGraph(yaml)
					if (action === "useYaml") {
						return Message.Decoded({ graph: config })
					}
					if (action === "test" || action === "testStep") {
						const result = await workflowApi.test(
							{
								...config,
								automation_id: id,
								...(prompt.trim() === "" ? {} : { text: prompt }),
								trigger,
								...(step === undefined ? {} : { step }),
							},
							signal,
						)
						return Message.Tested({
							preview: { result, ...(step === undefined ? {} : { node: step.node }) },
						})
					}
					if (action === "testTools") {
						const result = await workflowApi.testTools(config, signal)
						return Message.ToolsChecked({ result })
					}
					if (draft !== undefined) {
						const {
							initial_events: _previousPrompt,
							run_budget_micro_usd: _previousBudget,
							...base
						} = draft.definition
						const result = await attemptAutomationWrite(draft.scope, signal, (client) =>
							client(automationsSaveDraft, {
								path: { automation_id: id },
								body: {
									revision: draft.revision,
									base_revision: draft.base_revision,
									definition: {
										...base,
										...config,
										connections: config.connections ?? {},
										...(prompt.trim() === ""
											? {}
											: {
													initial_events: [
														{ type: "user.message", content: [{ type: "text", text: prompt }] },
													],
												}),
									},
								},
								signal,
							}),
						)
						return result._tag === "Saved"
							? Message.Saved({})
							: saveFailure(result.error, result.scope)
					}
					const changes = {
						...(canonicalJson(config) === savedGraph
							? {}
							: {
									...config,
									connections: config.connections ?? {},
									run_budget_micro_usd: config.run_budget_micro_usd ?? null,
								}),
						...(prompt === savedPrompt
							? {}
							: {
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: prompt }] },
									] as const,
								}),
					}
					if (Object.keys(changes).length === 0) {
						return Message.Saved({})
					}
					const outcome = await attemptAutomationWrite(
						saveScope,
						signal,
						async (client) => {
							const writes = automationWritesFor(client, signal)
							try {
								const updated = await writes.update(id, { ...changes, revision })
								return { saved: workflowRevisionOf(updated) }
							} catch (error) {
								if (
									!(error instanceof ApiError) ||
									error.status !== 409 ||
									automationScopeChanged(error)
								) {
									throw error
								}
								const latest = await writes.retrieve(id)
								if (
									latest.id !== id ||
									latest.status === "archived" ||
									latest.revision <= revision
								) {
									throw error
								}
								if (
									(changes.start === undefined || latest.start === changes.start) &&
									(changes.nodes === undefined ||
										canonicalJson(latest.nodes) === canonicalJson(changes.nodes)) &&
									(changes.connections === undefined ||
										canonicalJson(latest.connections ?? {}) ===
											canonicalJson(changes.connections)) &&
									(changes.run_budget_micro_usd === undefined ||
										(latest.run_budget_micro_usd ?? null) === changes.run_budget_micro_usd) &&
									(changes.initial_events === undefined || messageOf(latest) === prompt)
								) {
									return { saved: workflowRevisionOf(latest) }
								}
								const { automationGraphYaml } = await import("@checkfu/authoring/document")
								return {
									conflict: {
										revision: latest.revision,
										yaml: automationGraphYaml(workflowGraph(latest)),
										prompt: messageOf(latest),
									},
								}
							}
						},
						{ keepScopeAfterSignOut: true },
					)
					if (outcome._tag === "Saved") {
						const { saved, conflict } = outcome.value
						return conflict === undefined
							? Message.Saved({ snapshot: saved })
							: Message.ReviewSave({ resource: conflict, scope: outcome.scope })
					}
					return saveFailure(outcome.error, outcome.scope)
				} catch (error) {
					return Message.Failed({ error: errorMessage(error) })
				}
			}),
	)
}

class Load extends Command.Service<Load>()("dashboard/LoadAutomationDelivery", {
	args: { run: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.promise(async (signal) => {
			try {
				const delivery = await workflowApi.delivery(run, signal)
				return Message.Loaded({
					run,
					source: {
						body: delivery.body,
						source: delivery.source,
						...(delivery.event === null ? {} : { event: delivery.event }),
					},
				})
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) {
					return Message.Loaded({ source: { body: null }, run: null })
				}
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const removalDraft = (graph: Graph, prompt: string) => canonicalJson([graph, prompt])

class PlanRemoval extends Command.Service<PlanRemoval>()("dashboard/PlanWorkflowRemoval", {
	args: {
		graph: AutomationGraph,
		prompt: Schema.String,
		id: Schema.String,
		target: Schema.optionalKey(RemovalTarget),
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ graph, prompt, id, target }) =>
		Effect.promise(async () => {
			try {
				const { planWorkflowRemoval } = await import("./WorkflowRemoval.ts")
				const plan = planWorkflowRemoval(graph, id, prompt)
				const selected = plan.choices.find((choice) => choice.target === target)
				if (selected !== undefined) {
					return Message.Removed({ id, graph: selected.graph, target: selected.target })
				}
				return Message.RemovalReviewed({
					review: {
						id,
						draft: removalDraft(graph, prompt),
						choices: plan.choices.map((choice) => choice.target),
						target: plan.choices.length === 1 ? (plan.choices[0]?.target ?? null) : "",
						problem: plan.problem,
					},
				})
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const withoutStep = <T>(drafts: Readonly<Record<string, T>>, id: string) => {
	const { [id]: _discarded, ...other } = drafts
	return other
}

const mapsEarlierStepOutputs = (kind: typeof WorkflowStepKind.Type) =>
	kind === "mcp" ||
	kind === "model" ||
	kind === "openapi" ||
	kind === "transform" ||
	kind === "each" ||
	isResourceStepKind(kind)

const inputsBeforeInsertion = (
	graph: Graph,
	selected: string,
	placement: ReturnType<typeof stepPosition>,
): ReadonlyArray<string> => {
	if (placement === undefined || placement.kind === "entry") {
		return []
	}
	if (placement.kind === "agent") {
		return workflowInputsBefore(graph, placement.target)
	}
	const inputs = workflowInputsBefore(graph, selected)
	return placement.kind === "branch" ? inputs : [...inputs, selected]
}

const sampleFieldsAt = (
	root: Schema.Json,
	source: "trigger" | "nodes",
	prefix: ReadonlyArray<string>,
) => {
	const fields: Array<WorkflowSampleField> = []
	const add = (segments: ReadonlyArray<string>, value: Schema.Json, depth: number) => {
		if (fields.length >= 60) {
			return
		}
		const path = workflowFieldPath(source, segments)
		if (path === undefined || path.length + 4 > MAX_AUTOMATION_TEMPLATE_LENGTH) {
			return
		}
		fields.push({ path, value })
		if (depth >= 8 || typeof value !== "object" || value === null) {
			return
		}
		for (const [key, child] of Object.entries<Schema.Json>(value).slice(0, 60 - fields.length)) {
			add([...segments, key], child, depth + 1)
		}
	}
	add(prefix, root, 0)
	return fields
}

const isSampleList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> =>
	Array.isArray(value)

const stepSampleText = Schema.fromJsonString(AutomationStepSamples)
const parseStepSamples = Schema.decodeUnknownOption(stepSampleText)
const parseSample = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const samplePath = (field: string | WorkflowSampleField): string =>
	typeof field === "string" ? field : field.path

const triggerFieldPicker = (
	h: Html.H<Message>,
	id: string,
	label: string,
	fields: ReadonlyArray<string | WorkflowSampleField>,
	busy: boolean,
	pick: (reference: string) => Message,
	selected = "",
) =>
	Field(h, { id, label }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(selected)
			.disabled(busy || fields.length === 0)
			.on("change", ({ value }) => (value === "" ? undefined : pick(`{{${value}}}`)))
			.children(
				h.option.attr("value", "").children("Select a field"),
				fields.map((field) =>
					h.option
						.key(samplePath(field))
						.attr("value", samplePath(field))
						.children(typeof field === "string" ? field : workflowSampleFieldLabel(field)),
				),
			),
	])
const previewLabel: Record<typeof Outcome.Type.verdict, string> = {
	agent: "Would start agent",
	ended: "Would skip",
	failed: "Would fail",
	waiting: "Would wait",
	completed: "Would complete",
	cancelled: "Cancelled",
}

const comparisonLabels = {
	equals: "Equals",
	not_equals: "Does not equal",
	contains: "Contains",
	exists: "Exists",
	gt: "Greater than",
	gte: "Greater than or equal to",
	lt: "Less than",
	lte: "Less than or equal to",
} satisfies Record<AutomationComparison["op"], string>

const comparisonTypes = [
	{ type: "string", label: "Text", initial: "" },
	{ type: "number", label: "Number", initial: 0 },
	{ type: "boolean", label: "True or false", initial: false },
] as const

const requiresNumericOperand = (op: AutomationComparison["op"]) =>
	op === "gt" || op === "gte" || op === "lt" || op === "lte"

const numericOperand = (value: AutomationComparison["to"]) => {
	if (typeof value === "number") {
		return value
	}
	if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
		return Number(value)
	}
	return undefined
}

function comparisonFields(
	h: Html.H<Message>,
	id: string,
	comparison: AutomationComparison,
	busy: boolean,
	update: (comparison: AutomationComparison) => Message,
) {
	const { value: reference, op, to } = comparison
	const numeric = requiresNumericOperand(op)
	const type =
		numeric || typeof to === "number" ? "number" : typeof to === "boolean" ? "boolean" : "string"
	const shownValue = type === "number" ? numericOperand(to) : to
	const setOperand = (to: NonNullable<AutomationComparison["to"]>) => update({ ...comparison, to })
	const operators = AutomationComparison.fields.op.literals
	return [
		Field(h, { id: `workflow-${id}-operator`, label: "Operator" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(op)
				.disabled(busy)
				.on("change", ({ value }) => {
					const next = operators.find((operator) => operator === value)
					if (next === undefined || next === op) {
						return undefined
					}
					if (next === "exists") {
						return update({ value: reference, op: next })
					}
					const operand = requiresNumericOperand(next) ? (numericOperand(to) ?? 0) : (to ?? "")
					return update({ value: reference, op: next, to: operand })
				})
				.children(
					operators.map((operator) =>
						h.option.key(operator).attr("value", operator).children(comparisonLabels[operator]),
					),
				),
		]),
		op === "exists" || numeric
			? null
			: Field(h, { id: `workflow-${id}-type`, label: "Value type" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(type)
						.disabled(busy)
						.on("change", ({ value }) => {
							const next = comparisonTypes.find((item) => item.type === value)
							return next === undefined || next.type === type ? undefined : setOperand(next.initial)
						})
						.children(
							comparisonTypes.map((item) =>
								h.option.key(item.type).attr("value", item.type).children(item.label),
							),
						),
				]),
		op === "exists"
			? null
			: Field(h, { id: `workflow-${id}-to`, label: "Value" }, (attrs) =>
					type === "boolean"
						? [
								Select(h)
									.attrs(attrs)
									.value(String(to))
									.disabled(busy)
									.on("change", ({ value }) => setOperand(value === "true"))
									.children(
										h.option.attr("value", "true").children("True"),
										h.option.attr("value", "false").children("False"),
									),
							]
						: [
								Input(h)
									.attrs(attrs)
									.attr("type", type === "number" ? "number" : "text")
									.attr("step", "any")
									.value(String(shownValue ?? ""))
									.disabled(busy)
									.on("input", ({ value }) => {
										const operand = type === "number" ? numericOperand(value) : value
										return operand === undefined ? undefined : setOperand(operand)
									}),
							],
				),
	]
}

function conditionComparison(
	h: Html.H<Message>,
	id: string,
	comparison: AutomationComparison,
	fields: ReadonlyArray<string | WorkflowSampleField>,
	busy: boolean,
	update: (comparison: AutomationComparison) => Message,
	fieldLabel = "Sample field",
) {
	const setValue = (value: string) => update({ ...comparison, value })
	return [
		Field(
			h,
			{
				id: `workflow-${id}-value`,
				label: "Compare",
				...(fields.length === 0
					? { description: "Load a sample delivery or an earlier step output to choose a field." }
					: {}),
			},
			(attrs) => [
				Input(h)
					.ref(ComparisonInput.at(id))
					.attrs(attrs)
					.value(comparison.value)
					.disabled(busy)
					.on("input", ({ value }) => setValue(value)),
			],
		),
		fields.length === 0
			? null
			: triggerFieldPicker(
					h,
					`workflow-${id}-field`,
					fieldLabel,
					fields,
					busy,
					setValue,
					fields.map(samplePath).find((path) => comparison.value === `{{${path}}}`),
				),
		...comparisonFields(h, id, comparison, busy, update),
	]
}

function workflowDestination(
	h: Html.H<Message>,
	id: string,
	label: string,
	target: string | null,
	targets: ReadonlyArray<string>,
	busy: boolean,
	update: (target: string | null) => Message,
	repeats = false,
	endLabel = "End workflow",
) {
	return Field(h, { id: `workflow-${id}`, label, style: styles.path }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(target ?? "")
			.disabled(busy)
			.on("change", ({ value }) => {
				if (value === "" && !repeats) {
					return update(null)
				}
				return targets.includes(value) ? update(value) : undefined
			})
			.children(
				repeats ? null : h.option.attr("value", "").children(endLabel),
				targets.map((target) => h.option.key(target).attr("value", target).children(target)),
			),
	])
}

function conditionBranches(
	h: Html.H<Message>,
	id: string,
	node: ConditionNode,
	targets: ReadonlyArray<string>,
	fields: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
) {
	const update = (node: ConditionNode, focus?: BranchFocus) =>
		Message.Replace({ id, node, ...(focus === undefined ? {} : { focus }) })
	const button = (
		label: string,
		accessibleName: string,
		message: () => Message,
		disabled = false,
	) =>
		Button(h, { size: "sm", variant: "outline" })
			.attr("aria-label", accessibleName)
			.disabled(busy || disabled)
			.on("click", message)
			.children(label)
	const newComparison = { value: "", op: "exists" } as const
	const nextTargets = targets.filter((target) => target !== id)
	const repeat = node.repeat
	const repeatedBranch = node.cases.findIndex((_, index) => branchExit(index) === repeat?.exit)
	const editBranches = (cases: ConditionNode["cases"], branch: number) => {
		// The serialized exit name uses position, but a repeat belongs to the same branch after a move.
		const repeatedCase = node.cases[repeatedBranch]
		const newRepeatIndex = repeatedCase === undefined ? -1 : cases.indexOf(repeatedCase)
		const movedRepeat =
			repeat !== undefined && newRepeatIndex >= 0
				? { ...repeat, exit: branchExit(newRepeatIndex) }
				: repeat
		return update(
			{ ...node, cases, ...(movedRepeat === undefined ? {} : { repeat: movedRepeat }) },
			{ branch },
		)
	}
	const move = (from: number, to: number) => {
		const cases = [...node.cases]
		const [moved] = cases.splice(from, 1)
		if (moved === undefined || to < 0 || to >= node.cases.length) {
			return update(node)
		}
		cases.splice(to, 0, moved)
		return editBranches(cases, to)
	}
	return h.div.attrs(sx(styles.stack)).children(
		h.p
			.attrs(sx(ui.hint))
			.children("Branches run in order. The first match chooses where the run goes."),
		node.cases.map((entry, branch) => {
			const key = conditionId(id, branch)
			const number = branch + 1
			const repeats = repeat?.exit === branchExit(branch)
			const mode = "all" in entry.when ? "all" : "any"
			const comparisons = "all" in entry.when ? entry.when.all : entry.when.any
			const comparisonToAdd = comparisons.at(-1) ?? newComparison
			const updateCase = (replacement: typeof entry, focus?: BranchFocus) =>
				update(
					{
						...node,
						cases: node.cases.map((item, index) => (index === branch ? replacement : item)),
					},
					focus,
				)
			const setComparisons = (
				values: ReadonlyArray<AutomationComparison>,
				match = mode,
				comparison?: number,
			) =>
				updateCase(
					{ ...entry, when: match === "all" ? { all: values } : { any: values } },
					comparison === undefined ? undefined : { branch, comparison },
				)
			return h.section
				.key(key)
				.attrs({ "aria-label": `Branch ${number}`, ...sx(styles.branch) })
				.children(
					h.div.attrs(sx(styles.row)).children(
						h.h4
							.ref(BranchHeading.at(key))
							.attrs({ tabindex: "-1", ...sx(ui.label, ui.fill) })
							.children(`Branch ${number}`),
						button(
							"Move up",
							`Move branch ${number} up`,
							() => move(branch, branch - 1),
							branch === 0,
						),
						button(
							"Move down",
							`Move branch ${number} down`,
							() => move(branch, branch + 1),
							number === node.cases.length,
						),
						button(
							"Remove branch",
							`Remove branch ${number}`,
							() =>
								editBranches(
									node.cases.filter((_, index) => index !== branch),
									Math.min(branch, node.cases.length - 2),
								),
							repeats || node.cases.length === 1,
						),
					),
					Field(
						h,
						{ id: `workflow-${key}-match`, label: "Match", style: styles.branchSelect },
						(attrs) => [
							Select(h)
								.attrs(attrs)
								.value(mode)
								.disabled(busy)
								.on("change", ({ value }) =>
									value === "all" || value === "any"
										? setComparisons(comparisons, value)
										: undefined,
								)
								.children(
									h.option.attr("value", "all").children("All comparisons"),
									h.option.attr("value", "any").children("Any comparison"),
								),
						],
					),
					comparisons.map((comparison, index) => {
						const key = comparisonId(id, branch, index)
						return h.div
							.key(key)
							.attrs({ role: "group", "aria-label": `Comparison ${index + 1}`, ...sx(styles.node) })
							.children(
								h.div
									.attrs(sx(styles.conditions))
									.children(
										...conditionComparison(h, key, comparison, fields, busy, (replacement) =>
											setComparisons(
												comparisons.map((value, current) =>
													current === index ? replacement : value,
												),
											),
										),
									),
								comparisons.length === 1
									? null
									: h.div.children(
											button(
												"Remove comparison",
												`Remove comparison ${index + 1} from branch ${number}`,
												() =>
													setComparisons(
														comparisons.filter((_, current) => current !== index),
														mode,
														Math.min(index, comparisons.length - 2),
													),
											),
										),
							)
					}),
					h.div.children(
						button(
							"Add comparison",
							`Add comparison to branch ${number}`,
							() => setComparisons([...comparisons, comparisonToAdd], mode, comparisons.length),
							comparisons.length >= MAX_AUTOMATION_CONDITIONS,
						),
					),
					h.div
						.attrs(sx(styles.branchSelect))
						.children(
							workflowDestination(
								h,
								`${key}-target`,
								"Go to",
								entry.then,
								repeats ? targets : nextTargets,
								busy,
								(then) => updateCase({ ...entry, then }),
								repeats,
							),
						),
					repeats
						? h.p
								.attrs(sx(ui.hint))
								.children(
									"This branch repeats. To remove it or change its repeat settings, edit the workflow YAML.",
								)
						: null,
				)
		}),
		h.div.children(
			button(
				"Add branch",
				"Add branch",
				() =>
					editBranches(
						[
							...node.cases,
							{
								when: { all: [newComparison] },
								then: repeat?.exit === "else" ? repeat.exhausted : node.else,
							},
						],
						node.cases.length,
					),
				node.cases.length >= MAX_AUTOMATION_IF_CASES,
			),
		),
		h.div
			.attrs(sx(styles.branchSelect))
			.children(
				workflowDestination(
					h,
					`${id}-otherwise`,
					"Otherwise",
					node.else,
					repeat?.exit === "else" ? targets : nextTargets,
					busy,
					(target) => update({ ...node, else: target }),
					repeat?.exit === "else",
				),
			),
	)
}

function stepTimeoutField(
	h: Html.H<Message>,
	id: string,
	node: TimedStep,
	invalidTimeout: string | undefined,
	busy: boolean,
) {
	const timeoutError =
		invalidTimeout === undefined
			? undefined
			: `Enter a whole number between 1 and ${stepTimeoutLimit(node).toLocaleString()} seconds.`
	const field = (() => {
		switch (node.type) {
			case "agent":
				return {
					key: "agent-timeout",
					label: "Turn timeout (seconds)",
					description: "Defaults to one hour per turn. The run can expire sooner.",
					value: node.timeout,
				}
			case "approve":
				return {
					key: "timeout",
					label: "Timeout (seconds)",
					description: "Defaults to 24 hours. The run can expire sooner.",
					value: node.timeout,
				}
			case "code":
				return {
					key: "timeout",
					label: "Script timeout (seconds)",
					description: "Defaults to 5 seconds.",
					value: node.timeout,
				}
			case "wait":
				return {
					key: "wait-time",
					label: "for" in node ? "Delay (seconds)" : "Signal timeout (seconds)",
					description: "The run can expire sooner.",
					value: "for" in node ? node.for : node.until.timeout,
				}
		}
	})()
	return Field(
		h,
		{
			id: `workflow-${id}-${field.key}`,
			label: field.label,
			description: field.description,
			...(timeoutError === undefined ? {} : { error: timeoutError }),
		},
		(attrs) => [
			Input(h, { invalid: timeoutError !== undefined })
				.ref(StepTimeoutInput.at(id))
				.attrs({ ...attrs, inputmode: "numeric" })
				.value(invalidTimeout ?? (field.value === undefined ? "" : String(field.value)))
				.disabled(busy)
				.on("input", ({ value }) => Message.StepTimeout({ id, value })),
		],
	)
}

function setStepTimeout(node: TimedStep, seconds: number | null): TimedStep | undefined {
	if (node.type === "wait") {
		if (seconds === null) {
			return undefined
		}
		return "for" in node
			? { ...node, for: seconds }
			: { ...node, until: { ...node.until, timeout: seconds } }
	}
	const { timeout: _previous, ...step } = node
	return seconds === null ? step : { ...step, timeout: seconds }
}

function scriptFields(
	h: Html.H<Message>,
	id: string,
	node: ScriptNode,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	invalidSource: string | undefined,
	busy: boolean,
	guardFields: ReturnType<typeof actionGuardFields<Message>>,
	connections: Graph["connections"],
) {
	const error =
		invalidSource === undefined
			? undefined
			: `Enter a script with up to ${MAX_AUTOMATION_CODE_LENGTH.toLocaleString()} characters.`
	return [
		workflowScriptSource(
			h,
			id,
			invalidSource ?? node.script,
			"Read the incoming payload from trigger.body and earlier results from nodes. Return a JSON value.",
			error,
			busy,
			(value) => Message.ScriptSource({ id, value }),
		),
		WorkflowScriptTools(h, {
			key: id,
			props: {
				field: `workflow-${id}-script-tool`,
				busy,
				...(connections === undefined ? {} : { connections }),
				...(node.tools === undefined ? {} : { tools: node.tools }),
				...(node.max_calls === undefined ? {} : { max_calls: node.max_calls }),
			},
			onEmit: {
				Changed: ({ _tag, ...settings }) => {
					const { tools: _tools, max_calls: _limit, ...other } = node
					return Message.Replace({ id, node: { ...other, ...settings } })
				},
			},
		}),
		stepTimeoutField(h, id, node, invalidTimeout, busy),
		guardFields,
		h.div.attrs({ role: "group", "aria-label": "Script outcomes", ...sx(styles.row) }).children(
			scriptPaths.map(([exit, label, endLabel]) => {
				const target = node.then[exit]
				return target === undefined
					? null
					: workflowDestination(
							h,
							`${id}-${exit}`,
							label,
							target,
							targets,
							busy,
							(next) =>
								Message.Replace({ id, node: { ...node, then: { ...node.then, [exit]: next } } }),
							false,
							endLabel,
						)
			}),
		),
	]
}

function waitFields(
	h: Html.H<Message>,
	id: string,
	node: WaitNode,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	invalidSignal: string | undefined,
	busy: boolean,
) {
	const signal = "until" in node ? node : undefined
	const keepTimeout = separateTimeoutDestination(node)
	const update = (node: WaitNode) => Message.Replace({ id, node })
	return [
		h.div.attrs(sx(styles.insertFields)).children(
			Field(
				h,
				{
					id: `workflow-${id}-wait-kind`,
					label: "Resume when",
					...(keepTimeout
						? { description: "Reconnect the timeout route before switching to a delay." }
						: {}),
				},
				(attrs) => [
					Select(h)
						.attrs(attrs)
						.disabled(busy)
						.value(signal === undefined ? "delay" : "signal")
						.on("change", ({ value }) =>
							value === "delay" || value === "signal"
								? Message.WaitMode({ id, mode: value })
								: undefined,
						)
						.children(
							h.option
								.attrs({ value: "delay", ...(keepTimeout ? { disabled: "" } : {}) })
								.children("A delay passes"),
							h.option.attr("value", "signal").children("A signal arrives"),
						),
				],
			),
			stepTimeoutField(h, id, node, invalidTimeout, busy),
			signal === undefined
				? null
				: Field(
						h,
						{
							id: `workflow-${id}-signal`,
							label: "Signal name",
							description: "The name shown while the run waits for your external system.",
							...(invalidSignal === undefined
								? {}
								: {
										error: `Start with a lowercase letter and use up to ${MAX_AUTOMATION_NODE_ID_LENGTH} lowercase letters, numbers, or underscores.`,
									}),
						},
						(attrs) => [
							Input(h, { invalid: invalidSignal !== undefined })
								.ref(WaitSignalInput.at(id))
								.attrs({ ...attrs, spellcheck: "false", autocapitalize: "off" })
								.value(invalidSignal ?? signal.until.signal)
								.disabled(busy)
								.on("input", ({ value }) => Message.WaitSignal({ id, value })),
						],
					),
		),
		h.div.attrs({ role: "group", "aria-label": "Wait outcomes", ...sx(styles.row) }).children(
			workflowDestination(
				h,
				`${id}-out`,
				waitExitLabel(node, "out"),
				node.then.out,
				targets,
				busy,
				(out) =>
					update(
						"for" in node ? { ...node, then: { out } } : { ...node, then: { ...node.then, out } },
					),
			),
			signal === undefined
				? null
				: workflowDestination(
						h,
						`${id}-timed_out`,
						waitExitLabel(node, "timed_out"),
						signal.then.timed_out,
						targets,
						busy,
						(timed_out) => update({ ...signal, then: { ...signal.then, timed_out } }),
					),
		),
	]
}

function approvalFields(
	h: Html.H<Message>,
	id: string,
	node: ApprovalNode,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	busy: boolean,
) {
	const update = (node: ApprovalNode) => Message.Replace({ id, node })
	return [
		Field(h, { id: `workflow-${id}-message`, label: "Approval message" }, (attrs) => [
			Textarea(h)
				.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
				.value(node.message)
				.disabled(busy)
				.on("input", ({ value }) => update({ ...node, message: value })),
		]),
		stepTimeoutField(h, id, node, invalidTimeout, busy),
		h.div
			.attrs({ role: "group", "aria-label": "Approval outcomes", ...sx(styles.row) })
			.children(
				approvalPaths.map(([exit, label]) =>
					workflowDestination(h, `${id}-${exit}`, label, node.then[exit], targets, busy, (target) =>
						update({ ...node, then: { ...node.then, [exit]: target } }),
					),
				),
			),
	]
}

const agentCriteriaFields = (
	h: Html.H<Message>,
	id: string,
	node: AgentStep,
	busy: boolean,
	draft: ArtifactCriteriaDraft | undefined,
	credentials: ReadonlyArray<CredentialChoice>,
) => {
	const criteria = node.criteria
	if (criteria === undefined) {
		return []
	}
	return [
		workflowAgentChecks(h, criteria),
		workflowDecisionCredential(
			h,
			`workflow-${id}-criteria-credential`,
			criteria.provider_credential_id,
			credentials,
			busy,
			(value) => {
				const { provider_credential_id: _previous, ...checks } = criteria
				return Message.Replace({
					id,
					node: {
						...node,
						criteria: value === undefined ? checks : { ...checks, provider_credential_id: value },
					},
				})
			},
		),
		workflowArtifactCriteriaFields(
			h,
			id,
			criteria.source,
			draft,
			busy,
			(next) => Message.ArtifactCriteriaDraftEdited({ id, draft: next }),
			(source) => {
				const { source: _previous, ...checks } = criteria
				return Message.Replace({
					id,
					node: { ...node, criteria: source === null ? checks : { ...checks, source } },
				})
			},
		),
	]
}

function agentFields(
	h: Html.H<Message>,
	id: string,
	node: AgentStep,
	defaultAgent: typeof WorkflowAgentIdentity.Type | null,
	defaultEnvironment: string | null,
	lookup: typeof AgentLookup.Type | null,
	targets: ReadonlyArray<string>,
	invalidTimeout: string | undefined,
	busy: boolean,
	criteriaDraft: ArtifactCriteriaDraft | undefined,
	samples: ReadonlyArray<WorkflowSampleField>,
	credentials: ReadonlyArray<CredentialChoice>,
) {
	const update = (node: AgentStep) => Message.Replace({ id, node })
	const then = node.then
	const mode = (wait: boolean, label: string) =>
		Button(h, { size: "sm", variant: "outline" })
			.ref(AgentModeButton.at(id))
			.disabled(busy)
			.on("click", Message.AgentWait({ id, wait }))
			.children(label)
	const agent = node.agent ?? defaultAgent
	const setup = (kind: "agent" | "environment", selected: string, version?: number) =>
		WorkflowStepSetup(h, {
			key: `${id}:${kind}`,
			props: {
				kind,
				selected,
				busy,
				lookup: kind === "agent" ? lookup : null,
				...(version === undefined ? {} : { version }),
			},
			onEmit: {
				Agent: ({ id: chosen }) => Message.ChooseAgent({ step: id, id: chosen }),
				Environment: ({ id: chosen }) => update({ ...node, environment_id: chosen }),
			},
		})
	const backToDefault = (label: string, saved: AgentStep) =>
		Button(h, { size: "sm", variant: "outline" })
			.disabled(busy)
			.on("click", update(saved))
			.children(label)
	const { agent: ownAgent, ...withoutAgent } = node
	const { environment_id: ownEnvironment, ...withoutEnvironment } = node
	return [
		agent === null
			? null
			: h.div
					.attrs(sx(styles.row))
					.children(
						h.span
							.attrs(sx(ui.label))
							.children(node.agent === undefined ? "Workflow Agent" : "Pinned Agent"),
						WorkflowAgentVersion(h, { key: `${agent.id}:${agent.version}`, props: agent }),
					),
		defaultAgent === null || node.agent !== undefined
			? setup("agent", node.agent?.id ?? "", node.agent?.version)
			: null,
		defaultAgent !== null && ownAgent !== undefined
			? backToDefault("Use the Automation's Agent", withoutAgent)
			: null,
		defaultEnvironment === null || node.environment_id !== undefined
			? setup("environment", node.environment_id ?? "")
			: null,
		defaultEnvironment !== null && ownEnvironment !== undefined
			? backToDefault("Use the Automation's Environment", withoutEnvironment)
			: null,
		defaultEnvironment !== null && ownEnvironment === undefined
			? h.p.attrs(sx(ui.controlHint)).children("Runs in the Automation's Environment.")
			: null,
		Field(
			h,
			{
				id: `workflow-${id}-prompt`,
				label: "Step task",
				description: "Leave blank to use the Workflow starting message.",
			},
			(attrs) => [
				Textarea(h)
					.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
					.value(node.prompt ?? "")
					.disabled(busy)
					.on("input", ({ value }) => {
						const { prompt: _previous, ...saved } = node
						return update(value === "" ? saved : { ...saved, prompt: value })
					}),
			],
		),
		workflowTextSample(
			h,
			`workflow-${id}-prompt-sample`,
			"Add a sample field to the prompt",
			node.prompt ?? "",
			samples,
			busy,
			(prompt) => update({ ...node, prompt }),
		),
		...(then === undefined
			? [
					h.div
						.attrs(sx(styles.row))
						.children(
							h.span
								.attrs(sx(ui.controlHint))
								.children("The Workflow hands off to the Session when it starts."),
							mode(true, "Wait for the turn"),
						),
				]
			: [
					stepTimeoutField(h, id, node, invalidTimeout, busy),
					h.div
						.attrs({ role: "group", "aria-label": "Agent outcomes", ...sx(styles.insertFields) })
						.children(
							agentPaths.map(([exit, label, endLabel]) => {
								const target = then[exit]
								return target === undefined
									? null
									: workflowDestination(
											h,
											`${id}-${exit}`,
											label,
											target,
											targets,
											busy,
											(target) => update({ ...node, then: { ...then, [exit]: target } }),
											false,
											endLabel,
										)
							}),
						),
					canHandOff(node)
						? h.div.attrs(sx(styles.row)).children(mode(false, "Hand off to the Session"))
						: null,
				]),
		...agentCriteriaFields(h, id, node, busy, criteriaDraft, credentials),
		h.details.children(
			h.summary.children("Step JSON"),
			h.pre.attrs(sx(styles.detail)).children(JSON.stringify(node, null, 2)),
		),
	]
}

function stepFields(
	h: Html.H<Message>,
	id: string,
	node: Node,
	fields: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	editDecision: (id: string, node: DecisionNode) => ReturnType<typeof decisionFields<Message>>,
	criteriaDraft: ArtifactCriteriaDraft | undefined,
	credentials: ReadonlyArray<CredentialChoice>,
) {
	const next = successor(node)
	const update = (changed: Node) => Message.Replace({ id, node: changed })
	const exit = (
		label: string,
		target: string | null | undefined,
		replace: (target: string | null) => Message,
	) =>
		Field(h, { id: `workflow-${id}-${label}`, label }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(target === null || target === undefined ? "stop" : "next")
				.disabled(busy || next === undefined)
				.on("change", ({ value }) => replace(value === "next" ? (next ?? null) : null))
				.children(
					h.option.attr("value", "next").children("Continue"),
					h.option.attr("value", "stop").children("Stop"),
				),
		])
	if (node.type === "agent") {
		return agentCriteriaFields(h, id, node, busy, criteriaDraft, credentials)
	}
	if (node.type === "decide") {
		return [
			...editDecision(id, node),
			h.div
				.attrs(sx(styles.row))
				.children(
					["yes", "no", "unsure"].map((name) =>
						exit(name, node.then[name], (target) =>
							update({ ...node, then: { ...node.then, [name]: target } }),
						),
					),
				),
		]
	}
	if (node.type === "if") {
		const item = node.cases[0]
		const comparison = item !== undefined && "all" in item.when ? item.when.all[0] : undefined
		if (item !== undefined && comparison !== undefined) {
			const setComparison = (updated: AutomationComparison) =>
				update({ ...node, cases: [{ ...item, when: { all: [updated] } }] })
			return [
				...conditionComparison(h, id, comparison, fields, busy, setComparison),
				h.div.attrs(sx(styles.row)).children(
					exit("Match", item.then, (target) =>
						update({ ...node, cases: [{ ...item, then: target }] }),
					),
					exit("Otherwise", node.else, (target) => update({ ...node, else: target })),
				),
			]
		}
	}
	return []
}

const Events = UiSchema.TaggedEnum({
	Closed: {},
	Saved: { selected: Schema.String, snapshot: Schema.optionalKey(WorkflowRevision) },
})
const WorkflowEditorModel = Schema.Struct({
	map: Schema.Boolean,
	selected: Schema.String,
	graph: AutomationGraph,
	invalidTimeouts: Schema.Record(Schema.String, Schema.String),
	invalidWaitSignals: Schema.Record(Schema.String, Schema.String),
	invalidScripts: Schema.Record(Schema.String, Schema.String),
	httpDrafts: Schema.Record(Schema.String, HttpDraft),
	configuredDrafts: Schema.Record(Schema.String, ConfiguredStepDraft),
	agentLookups: Schema.Record(Schema.String, AgentLookup),
	agentAttempt: Schema.Int,
	newStep: Schema.NullOr(ConfiguredStepDraft),
	guardDrafts: Schema.Record(Schema.String, ActionGuardDraft),
	decisionConfidenceDrafts: Schema.Record(Schema.String, Schema.String),
	artifactCriteriaDrafts: Schema.Record(Schema.String, ArtifactCriteriaDraft),
	criterionDrafts: Schema.Record(Schema.String, CriterionDraft),
	stepInsertKind: WorkflowStepKind,
	stepInsertPosition: Schema.NullOr(Schema.String),
	prompt: Schema.String,
	source: Schema.NullOr(Schema.String),
	baseSource: Schema.NullOr(Schema.String),
	closing: Schema.Boolean,
	removalReview: Schema.NullOr(RemovalReview),
	sample: Schema.String,
	stepSamples: Schema.String,
	samplesChecked: Schema.Boolean,
	sampleRun: Schema.NullOr(Schema.String),
	sampleMeta: Sample,
	preview: Schema.NullOr(WorkflowPreview),
	toolCheck: Schema.NullOr(ToolCheck),
	busy: Schema.Boolean,
	/** Whether what it is busy with is a save. */
	saving: Schema.Boolean,
	error: Schema.NullOr(
		Schema.Struct({ message: Schema.String, field: Schema.optionalKey(Schema.String) }),
	),
	baseRevision: Schema.Finite,
	baseGraph: Schema.String,
	basePrompt: Schema.String,
	saveScope: Schema.NullOr(Schema.String),
	saveRecovery: SaveRecovery,
	saveReview: Schema.NullOr(SavedRevision),
})

const hasWorkflowChanges = (model: typeof WorkflowEditorModel.Type, automationId: string) =>
	model.source !== model.baseSource ||
	model.prompt !== model.basePrompt ||
	canonicalJson(model.graph) !== model.baseGraph ||
	Object.keys(model.invalidTimeouts).length > 0 ||
	Object.keys(model.invalidWaitSignals).length > 0 ||
	Object.keys(model.invalidScripts).length > 0 ||
	invalidHttpStep(model.graph, model.httpDrafts) !== undefined ||
	incompleteStepId(model.configuredDrafts, automationId) !== undefined ||
	model.newStep !== null ||
	Object.keys(model.agentLookups).length > 0 ||
	invalidActionGuard(model.guardDrafts) !== undefined ||
	Object.values(model.criterionDrafts).some(hasCriterionDraft) ||
	invalidDecisionConfidence(model.graph, model.decisionConfidenceDrafts) !== undefined

const AutomationWorkflow = Html.component({
	name: "AutomationWorkflow",
	props: Schema.Struct({
		id: Schema.String,
		graph: AutomationGraph,
		revision: Schema.Finite,
		prompt: Schema.String,
		agent: Schema.NullOr(WorkflowAgentIdentity),
		environment: Schema.NullOr(Schema.String),
		archived: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		runs: Schema.Array(Run),
		draft: Schema.optionalKey(WorkflowDraftEditorContext),
	}),
	model: WorkflowEditorModel,
	message: Message,
	events: Events,
	queries: {
		credentials: {
			query: AgentCredentials,
			args: ({ model }) =>
				model.stepInsertKind === "model" ||
				Object.values(model.graph.nodes).some(
					(node) =>
						node.type === "decide" ||
						node.type === "model" ||
						(node.type === "agent" && node.criteria !== undefined) ||
						canGuard(node),
				)
					? {}
					: undefined,
		},
	},
	restore: false,
})
	.make({
		init: ($) => {
			const { props } = $
			const editor = $.set({
				// The list of steps has no room for the Agent and environment that a step then has to name.
				map: props.map || props.agent === null || props.environment === null,
				selected: props.selected,
				graph: props.graph,
				invalidTimeouts: {},
				invalidWaitSignals: {},
				invalidScripts: {},
				httpDrafts: {},
				configuredDrafts: {},
				agentLookups: {},
				agentAttempt: 0,
				newStep: null,
				guardDrafts: {},
				decisionConfidenceDrafts: {},
				criterionDrafts: {},
				artifactCriteriaDrafts: {},
				stepInsertKind: "if",
				stepInsertPosition: null,
				prompt: props.prompt,
				source: null,
				baseSource: null,
				closing: false,
				removalReview: null,
				sample: "{}",
				stepSamples: "{}",
				samplesChecked: false,
				sampleRun: null,
				sampleMeta: { body: null },
				preview: null,
				toolCheck: null,
				busy: false,
				saving: false,
				error: null,
				baseRevision: props.revision,
				baseGraph: canonicalJson(props.graph),
				basePrompt: props.prompt,
				saveScope: null,
				saveRecovery: null,
				saveReview: null,
			})
			return props.selected === props.graph.start
				? editor
				: editor.run(revealWorkflowCard(props.selected))
		},
		subscriptions: ({ props, model }) => [
			((model.busy && model.saving) || hasWorkflowChanges(model, props.id)) &&
				holdDraft(props.id, { resource: "workflow", saving: model.busy }, () => Message.Discard()),
		],
		update: {
			Connection: ($, { name, url }) => {
				const { connections, ...graph } = $.model.graph
				const entries = { ...connections }
				if (url === null) {
					delete entries[name]
				} else {
					entries[name] = url
				}
				return $.evolve({
					graph: {
						...graph,
						...(Object.keys(entries).length === 0 ? {} : { connections: entries }),
					},
				})
			},
			Recipe: ($, { id }) => {
				const recipe = workflowRecipes[id]
				const budget = $.model.graph.run_budget_micro_usd
				return $.evolve({
					graph: {
						...recipe.graph,
						...(budget === undefined ? {} : { run_budget_micro_usd: budget }),
					},
					invalidTimeouts: {},
					invalidWaitSignals: {},
					invalidScripts: {},
					httpDrafts: {},
					configuredDrafts: {},
					agentLookups: {},
					newStep: null,
					guardDrafts: {},
					decisionConfidenceDrafts: {},
					criterionDrafts: {},
					artifactCriteriaDrafts: {},
					stepInsertKind: "if",
					stepInsertPosition: null,
					selected: recipe.graph.start,
					prompt: recipe.prompt ?? $.model.prompt,
					sample: JSON.stringify(recipe.sample, null, 2),
					sampleRun: null,
					sampleMeta: { body: recipe.sample },
					preview: null,
					toolCheck: null,
					error: null,
				}).run(HtmlCommand.focus(StepHeading.at(recipe.graph.start), () => Component.noop))
			},
			Close: ($) =>
				hasWorkflowChanges($.model, $.props.id)
					? $.evolve({ closing: true })
					: $.emit(Events.Closed()),
			KeepEditing: ($) => $.evolve({ closing: false }),
			Discard: ($) => ($.model.busy ? $.model : $.emit(Events.Closed())),
			ToggleMap: ($) => $.evolve({ map: !$.model.map }),
			SelectNode: ($, { node }) => $.evolve({ selected: node, removalReview: null }),
			FocusMapCard: ($, { node }) => $.run(...focusWorkflowCard(node)),
			EditActionGuard: ($, { id, draft }) => {
				const { graph, guardDrafts, busy } = $.model
				const node = graph.nodes[id]
				if (busy || !canGuard(node)) {
					return $.model
				}
				const guard = actionGuardOf(draft)
				const change = $.evolve({
					guardDrafts: { ...guardDrafts, [id]: draft },
					graph:
						guard === undefined
							? graph
							: {
									...graph,
									nodes: { ...graph.nodes, [id]: withActionGuard(node, guard) },
								},
					preview: null,
					toolCheck: null,
					error: null,
				})
				return node.guard === undefined && guardDrafts[id] === undefined
					? change.run(HtmlCommand.focus(GuardQuestion.at(id), () => Component.noop))
					: change
			},
			RemoveActionGuard: ($, { id }) => {
				const { graph, guardDrafts, busy } = $.model
				const node = graph.nodes[id]
				return busy || !canGuard(node)
					? $.model
					: $.evolve({
							guardDrafts: withoutStep(guardDrafts, id),
							graph: {
								...graph,
								nodes: { ...graph.nodes, [id]: withActionGuard(node, undefined) },
							},
							preview: null,
							toolCheck: null,
							error: null,
						})
			},
			Yaml: ($, { text }) => $.evolve({ source: text, preview: null, toolCheck: null }),
			Sample: ($, { text }) => $.evolve({ sample: text, sampleRun: null, preview: null }),
			StepSamples: ($, { text }) => $.evolve({ stepSamples: text, preview: null }),
			StepSampleLoaded: ($, { run, node, output }) => {
				const {
					busy,
					graph,
					selected,
					sampleRun,
					stepSamples,
					map,
					stepInsertKind,
					stepInsertPosition,
				} = $.model
				if (busy || sampleRun !== run) {
					return $.model
				}
				const previous = workflowInputsBefore(graph, selected)
				if (!previous.includes(node)) {
					const placement = stepPosition(
						stepPlacements(graph, selected, simpleChain(graph) === null || map, stepInsertKind),
						stepInsertPosition,
					)
					if (
						!mapsEarlierStepOutputs(stepInsertKind) ||
						!inputsBeforeInsertion(graph, selected, placement).includes(node)
					) {
						return $.model
					}
				}
				const samples = parseStepSamples(stepSamples)
				if (samples._tag === "None") {
					return $.evolve({
						error: { message: "Fix the earlier step samples JSON before loading an output." },
					})
				}
				const next = { ...samples.value, [node]: { ...samples.value[node], output } }
				if (
					new TextEncoder().encode(JSON.stringify(next)).byteLength >
					MAX_AUTOMATION_DELIVERY_BODY_LENGTH
				) {
					return $.evolve({
						error: { message: "The earlier step samples exceed the 64 KiB Preview limit." },
					})
				}
				return $.evolve({ stepSamples: JSON.stringify(next, null, 2), preview: null, error: null })
			},
			Prompt: ($, { text }) => $.evolve({ prompt: text, preview: null }),
			ChooseStepKind: ($, { kind }) => $.evolve({ stepInsertKind: kind, newStep: null }),
			ChooseStepPosition: ($, { position }) => $.evolve({ stepInsertPosition: position }),
			InsertStep: ($) => {
				const { busy, graph, map, selected, source, stepInsertKind, stepInsertPosition } = $.model
				if (busy || source !== null) {
					return $.model
				}
				const id = Object.hasOwn(graph.nodes, selected) ? selected : graph.start
				const placement = stepPosition(
					stepPlacements(graph, id, simpleChain(graph) === null || map, stepInsertKind),
					stepInsertPosition,
				)
				const configured =
					$.model.newStep === null ? undefined : configuredNodeOf($.model.newStep, $.props.id)
				const step =
					placement === undefined
						? undefined
						: insertStep(graph, id, stepInsertKind, placement, configured)
				return step === undefined
					? $.model
					: $.evolve({
							...step,
							stepInsertKind: "if",
							stepInsertPosition: null,
							newStep: null,
							preview: null,
							toolCheck: null,
						}).run(
							revealWorkflowCard(step.selected),
							HtmlCommand.focus(StepHeading.at(step.selected), () => Component.noop),
						)
			},
			AddParallelPath: ($, { id }) => {
				const { busy, source, graph, configuredDrafts } = $.model
				const next = busy || source !== null ? undefined : addParallelPath(graph, id)
				return next === undefined
					? $.model
					: $.evolve({
							graph: next,
							configuredDrafts: withoutStep(configuredDrafts, id),
							preview: null,
							toolCheck: null,
							error: null,
						})
			},
			RemoveEmptyParallelPath: ($, { id, name }) => {
				const { busy, source, graph, configuredDrafts } = $.model
				const next = busy || source !== null ? undefined : removeEmptyParallelPath(graph, id, name)
				return next === undefined
					? $.model
					: $.evolve({
							graph: next,
							configuredDrafts: withoutStep(configuredDrafts, id),
							preview: null,
							toolCheck: null,
							error: null,
						})
			},
			ArtifactCriteriaDraftEdited: ($, { id, draft }) =>
				$.model.busy
					? $.model
					: $.evolve({
							artifactCriteriaDrafts: { ...$.model.artifactCriteriaDrafts, [id]: draft },
						}),
			ConfiguredStepDraftEdited: ($, { id, draft }) => {
				const { busy, graph, configuredDrafts } = $.model
				if (busy) {
					return $.model
				}
				if (id === null) {
					return $.evolve({ newStep: draft })
				}
				const previous = graph.nodes[id]
				if (
					previous === undefined ||
					(previous.type === "tool"
						? previous.target.type
						: isResourceNode(previous)
							? "resource"
							: previous.type) !== draft.kind
				) {
					return $.model
				}
				const next = configuredNodeOf(draft, $.props.id)
				const configured =
					next === undefined
						? undefined
						: (next.type === "run" && previous.type === "run") ||
							  (next.type === "model" && previous.type === "model") ||
							  (next.type === "each" && previous.type === "each") ||
							  (next.type === "parallel" && previous.type === "parallel") ||
							  (next.type === "transform" && previous.type === "transform")
							? { ...next, then: previous.then }
							: next.type === "tool" && previous.type === "tool"
								? {
										...next,
										...(previous.guard === undefined ? {} : { guard: previous.guard }),
										then: previous.then,
									}
								: isResourceNode(next) && isResourceNode(previous)
									? Object.entries(previous.then).reduce<Node>(
											(node, [exit, target]) => replaceWorkflowExit(node, exit, target),
											next,
										)
									: undefined
				return $.evolve({
					configuredDrafts: { ...configuredDrafts, [id]: draft },
					...(configured === undefined
						? {}
						: { graph: { ...graph, nodes: { ...graph.nodes, [id]: configured } } }),
					error: null,
					preview: null,
					toolCheck: null,
				})
			},
			CancelConfiguredStepDraft: ($) =>
				$.evolve({ newStep: null, stepInsertKind: "if", stepInsertPosition: null }),
			Replace: ($, { id, node, focus }) => {
				if ($.model.busy) {
					return $.model
				}
				const before = $.model.graph.nodes[id]
				const sameAgent =
					before?.type === "agent" && node.type === "agent" && before.agent === node.agent
				const updated = $.evolve({
					graph: { ...$.model.graph, nodes: { ...$.model.graph.nodes, [id]: node } },
					agentLookups: sameAgent ? $.model.agentLookups : withoutStep($.model.agentLookups, id),
					map: $.model.map || focus !== undefined,
					preview: null,
					toolCheck: null,
				})
				if (focus === undefined) {
					return updated
				}
				return updated.run(
					focus.comparison === undefined
						? HtmlCommand.focus(
								BranchHeading.at(conditionId(id, focus.branch)),
								() => Component.noop,
							)
						: HtmlCommand.focus(
								ComparisonInput.at(comparisonId(id, focus.branch, focus.comparison)),
								() => Component.noop,
							),
				)
			},
			FocusStepTimeout: ($, { id }) =>
				$.evolve({ selected: id }).run(
					HtmlCommand.focus(StepTimeoutInput.at(id), () => Component.noop),
				),
			ChooseAgent: ($, { step, id }) => {
				if ($.model.busy) {
					return $.model
				}
				const node = $.model.graph.nodes[step]
				const lookup = $.model.agentLookups[step]
				// Back to the Agent the step has: it keeps the version it names.
				if (
					lookup !== undefined &&
					lookup.id !== id &&
					node?.type === "agent" &&
					node.agent?.id === id
				) {
					return $.evolve({ agentLookups: withoutStep($.model.agentLookups, step) })
				}
				const attempt = $.model.agentAttempt + 1
				return $.evolve({
					agentLookups: { ...$.model.agentLookups, [step]: { id, attempt, error: null } },
					agentAttempt: attempt,
				}).run(
					FindAgentVersion.make({ id }).pipe(
						Command.map((answer) =>
							answer._tag === "Found"
								? Message.AgentFound({ step, attempt, version: answer.version })
								: Message.AgentNotFound({ step, attempt, error: answer.error }),
						),
					),
				)
			},
			AgentFound: ($, { step, attempt, version }) => {
				const node = $.model.graph.nodes[step]
				const lookup = $.model.agentLookups[step]
				if (lookup?.attempt !== attempt || node?.type !== "agent") {
					return $.model
				}
				const agent = { type: "agent" as const, id: lookup.id, version }
				return $.evolve({
					agentLookups: withoutStep($.model.agentLookups, step),
					graph: {
						...$.model.graph,
						nodes: { ...$.model.graph.nodes, [step]: { ...node, agent } },
					},
					preview: null,
					toolCheck: null,
				})
			},
			AgentNotFound: ($, { step, attempt, error }) => {
				const lookup = $.model.agentLookups[step]
				return lookup?.attempt === attempt
					? $.evolve({ agentLookups: { ...$.model.agentLookups, [step]: { ...lookup, error } } })
					: $.model
			},
			OpenAgentStep: ($, { id }) =>
				$.evolve({ selected: id, map: true, removalReview: null }).run(
					revealWorkflowCard(id),
					FocusRefusedField.make({ field: "workspace-agent" }),
				),
			FocusStepConfiguration: ($, { id }) =>
				$.evolve({ selected: id, removalReview: null }).run(
					revealWorkflowCard(id),
					HtmlCommand.focus(StepHeading.at(id), () => Component.noop),
				),
			FocusActionGuard: ($, { id }) => {
				const draft = $.model.guardDrafts[id]
				if (draft === undefined) {
					return $.model
				}
				const focus =
					draft.ask.trim() === ""
						? HtmlCommand.focus(GuardQuestion.at(id), () => Component.noop)
						: decisionConfidence("choose", draft.confidence) === undefined
							? HtmlCommand.focus(GuardConfidence.at(id), () => Component.noop)
							: HtmlCommand.focus(StepHeading.at(id), () => Component.noop)
				return $.evolve({ selected: id, removalReview: null }).run(revealWorkflowCard(id), focus)
			},
			StepTimeout: ($, { id, value }) => {
				const node = $.model.graph.nodes[id]
				if (
					$.model.busy ||
					(node?.type !== "approve" &&
						node?.type !== "agent" &&
						node?.type !== "wait" &&
						node?.type !== "code")
				) {
					return $.model
				}
				const seconds = stepTimeout(value, stepTimeoutLimit(node))
				const next = seconds === undefined ? undefined : setStepTimeout(node, seconds)
				if (next === undefined) {
					return $.evolve({
						invalidTimeouts: { ...$.model.invalidTimeouts, [id]: value },
						preview: null,
						toolCheck: null,
					})
				}
				const { [id]: _draft, ...invalidTimeouts } = $.model.invalidTimeouts
				return $.evolve({
					invalidTimeouts,
					graph: { ...$.model.graph, nodes: { ...$.model.graph.nodes, [id]: next } },
					preview: null,
					toolCheck: null,
				})
			},
			FocusScriptSource: ($, { id }) =>
				$.evolve({ selected: id }).run(
					revealWorkflowCard(id),
					HtmlCommand.focus(ScriptSourceInput.at(id), () => Component.noop),
				),
			ScriptSource: ($, { id, value }) => {
				const { busy, graph } = $.model
				const node = graph.nodes[id]
				if (busy || node?.type !== "code") {
					return $.model
				}
				if (value.trim() === "" || value.length > MAX_AUTOMATION_CODE_LENGTH) {
					return $.evolve({
						invalidScripts: { ...$.model.invalidScripts, [id]: value },
						preview: null,
						toolCheck: null,
					})
				}
				const { [id]: _draft, ...invalidScripts } = $.model.invalidScripts
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: { ...node, script: value } } },
					invalidScripts,
					preview: null,
					toolCheck: null,
				})
			},
			HttpHeaders: ($, { id, text }) => {
				const { busy, graph, httpDrafts } = $.model
				const node = graph.nodes[id]
				if (busy || node?.type !== "http") {
					return $.model
				}
				const draft = {
					httpDrafts: { ...httpDrafts, [id]: { ...httpDrafts[id], headers: text } },
					preview: null,
					toolCheck: null,
				}
				const { headers } = parseHttpHeaders(text)
				if (headers === undefined) {
					return $.evolve(draft)
				}
				const { headers: _old, ...rest } = node
				const next = Object.keys(headers).length === 0 ? rest : { ...rest, headers }
				return $.evolve({ ...draft, graph: { ...graph, nodes: { ...graph.nodes, [id]: next } } })
			},
			HttpMethod: ($, { id, method }) => {
				const { busy, graph, httpDrafts } = $.model
				const node = graph.nodes[id]
				if (busy || node?.type !== "http" || node.method === method) {
					return $.model
				}
				const { body: parked, ...draft } = httpDrafts[id] ?? {}
				const { body: active, retry, ...request } = node
				const body = active ?? parked
				const sendBody = allowsHttpBody(method)
				const next = {
					...request,
					method,
					...(!sendBody || body === undefined ? {} : { body }),
					...(sendBody || retry === undefined ? {} : { retry }),
				}
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: next } },
					httpDrafts: {
						...httpDrafts,
						[id]: sendBody || body === undefined ? draft : { ...draft, body },
					},
					preview: null,
					toolCheck: null,
				})
			},
			FocusHttp: ($, { id, field }) =>
				$.evolve({ selected: id }).run(
					revealWorkflowCard(id),
					field === "url"
						? HtmlCommand.focus(HttpUrlInput.at(id), () => Component.noop)
						: HtmlCommand.focus(HttpHeadersInput.at(id), () => Component.noop),
				),
			WaitMode: ($, { id, mode }) => {
				const { busy, graph } = $.model
				const node = graph.nodes[id]
				if (busy || node?.type !== "wait") {
					return $.model
				}
				const { out } = node.then
				let next: WaitNode
				if ("for" in node && mode === "signal") {
					next = {
						type: "wait",
						until: { signal: "ready", timeout: node.for },
						then: { out, timed_out: null },
					}
				} else if ("until" in node && mode === "delay" && !separateTimeoutDestination(node)) {
					next = { type: "wait", for: node.until.timeout, then: { out } }
				} else {
					return $.model
				}
				const { [id]: _draft, ...invalidWaitSignals } = $.model.invalidWaitSignals
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: next } },
					invalidWaitSignals,
					preview: null,
					toolCheck: null,
				})
			},
			FocusWaitSignal: ($, { id }) =>
				$.evolve({ selected: id }).run(
					HtmlCommand.focus(WaitSignalInput.at(id), () => Component.noop),
				),
			WaitSignal: ($, { id, value }) => {
				const { busy, graph } = $.model
				const node = graph.nodes[id]
				if (busy || node?.type !== "wait" || !("until" in node)) {
					return $.model
				}
				if (!isSignalName(value)) {
					return $.evolve({
						invalidWaitSignals: { ...$.model.invalidWaitSignals, [id]: value },
						preview: null,
						toolCheck: null,
					})
				}
				const { [id]: _draft, ...invalidWaitSignals } = $.model.invalidWaitSignals
				const next = { ...node, until: { ...node.until, signal: value } }
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: next } },
					invalidWaitSignals,
					preview: null,
					toolCheck: null,
				})
			},
			AgentWait: ($, { id, wait }) => {
				const { graph, busy } = $.model
				const node = graph.nodes[id]
				if (
					busy ||
					node?.type !== "agent" ||
					(wait ? node.then !== undefined : !canHandOff(node))
				) {
					return $.model
				}
				const { then: _previous, ...step } = node
				const { [id]: _draft, ...invalidTimeouts } = $.model.invalidTimeouts
				const next = wait ? { ...step, then: endAgentPaths } : step
				return $.evolve({
					graph: { ...graph, nodes: { ...graph.nodes, [id]: next } },
					invalidTimeouts,
					preview: null,
					toolCheck: null,
				}).run(HtmlCommand.focus(AgentModeButton.at(id), () => Component.noop))
			},
			FocusDecisionConfidence: ($, { id }) =>
				$.evolve({ selected: id }).run(
					HtmlCommand.focus(ConfidenceInput.at(id), () => Component.noop),
				),
			DecisionConfidence: ($, { id, value }) => {
				const node = $.model.graph.nodes[id]
				if ($.model.busy || node?.type !== "decide") {
					return $.model
				}
				const confidence = decisionConfidence(node.question.type, value)
				const draft = {
					decisionConfidenceDrafts: { ...$.model.decisionConfidenceDrafts, [id]: value },
					preview: null,
					toolCheck: null,
				}
				if (confidence === undefined) {
					return $.evolve(draft)
				}
				const { sure_at: _previous, ...question } = node.question
				const next = confidence === null ? question : { ...question, sure_at: confidence }
				return $.evolve({
					...draft,
					graph: {
						...$.model.graph,
						nodes: { ...$.model.graph.nodes, [id]: { ...node, question: next } },
					},
				})
			},
			DraftCriterion: ($, { id, field, value }) => {
				if ($.model.busy) {
					return $.model
				}
				const draft = $.model.criterionDrafts[id] ?? emptyCriterionDraft
				return $.evolve({
					criterionDrafts: { ...$.model.criterionDrafts, [id]: { ...draft, [field]: value } },
				})
			},
			EditCriterion: ($, { id, edit }) => {
				const { graph, busy, criterionDrafts } = $.model
				if (busy) {
					return $.model
				}
				const change = editDecisionCriteria(
					graph,
					id,
					edit,
					criterionDrafts[id] ?? emptyCriterionDraft,
				)
				if (change === undefined) {
					return $.model
				}
				const { [id]: _draft, ...otherDrafts } = criterionDrafts
				return $.evolve({
					criterionDrafts: change.added ? otherDrafts : criterionDrafts,
					graph: { ...graph, nodes: { ...graph.nodes, [id]: change.node } },
					error: null,
					preview: null,
					toolCheck: null,
				}).run(
					change.focus === undefined
						? HtmlCommand.focus(OutcomeNameInput.at(id), () => Component.noop)
						: HtmlCommand.focus(
								CriterionInput.at(criterionKey(id, change.focus)),
								() => Component.noop,
							),
				)
			},
			ClearCriterion: ($, { id }) => {
				const node = $.model.graph.nodes[id]
				if ($.model.busy || node?.type !== "decide") {
					return $.model
				}
				const { [id]: _draft, ...criterionDrafts } = $.model.criterionDrafts
				return $.evolve({ criterionDrafts, error: null }).run(
					node.question.type === "choose"
						? HtmlCommand.focus(OutcomeNameInput.at(id), () => Component.noop)
						: HtmlCommand.focus(NewCriterionInput.at(id), () => Component.noop),
				)
			},
			ReviewRemoval: ($, { id }) => {
				const { busy, graph, prompt, source } = $.model
				if (busy || source !== null || !Object.hasOwn(graph.nodes, id)) {
					return $.model
				}
				return $.evolve({
					selected: id,
					busy: true,
					saving: false,
					error: null,
					removalReview: null,
				}).run(PlanRemoval.make({ graph, prompt, id }))
			},
			RemovalReviewed: ($, { review }) =>
				$.model.selected !== review.id
					? $.evolve({ busy: false })
					: $.evolve({ busy: false, removalReview: review }).run(
							HtmlCommand.focus(RemovalHeading, () => Component.noop),
						),
			ChooseRemovalTarget: ($, { target }) => {
				const review = $.model.removalReview
				return review !== null && (target === "" || review.choices.includes(target))
					? $.evolve({ removalReview: { ...review, target } })
					: $.model
			},
			KeepStep: ($, { id }) =>
				$.evolve({ removalReview: null }).run(
					HtmlCommand.focus(RemoveStepButton.at(id), () => Component.noop),
				),
			ConfirmRemoval: ($) => {
				const { busy, graph, prompt, selected, removalReview } = $.model
				if (
					busy ||
					awaitsAgent($.model.agentLookups) ||
					removalReview === null ||
					removalReview.id !== selected ||
					removalReview.draft !== removalDraft(graph, prompt) ||
					!removalReview.choices.includes(removalReview.target)
				) {
					return $.model
				}
				return $.evolve({ busy: true, saving: false }).run(
					PlanRemoval.make({ graph, prompt, id: selected, target: removalReview.target }),
				)
			},
			Removed: ($, { id, target, graph }) => {
				const selected = target ?? graph.start
				const {
					invalidTimeouts,
					invalidWaitSignals,
					invalidScripts,
					decisionConfidenceDrafts,
					criterionDrafts,
				} = $.model
				return $.evolve({
					graph,
					selected,
					busy: false,
					error: null,
					preview: null,
					toolCheck: null,
					stepInsertPosition: null,
					removalReview: null,
					invalidTimeouts: withoutStep(invalidTimeouts, id),
					invalidWaitSignals: withoutStep(invalidWaitSignals, id),
					invalidScripts: withoutStep(invalidScripts, id),
					httpDrafts: withoutStep($.model.httpDrafts, id),
					configuredDrafts: withoutStep($.model.configuredDrafts, id),
					agentLookups: withoutStep($.model.agentLookups, id),
					guardDrafts: withoutStep($.model.guardDrafts, id),
					decisionConfidenceDrafts: withoutStep(decisionConfidenceDrafts, id),
					criterionDrafts: withoutStep(criterionDrafts, id),
					artifactCriteriaDrafts: withoutStep($.model.artifactCriteriaDrafts, id),
				}).run(
					revealWorkflowCard(selected),
					HtmlCommand.focus(StepHeading.at(selected), () => Component.noop),
				)
			},
			Reference: ($, { reference }) =>
				$.evolve({ prompt: $.model.prompt + reference, preview: null }),
			Load: ($, { run }) =>
				run === ""
					? $.model
					: $.evolve({ busy: true, saving: false, error: null }).run(Load.make({ run })),
			Loaded: ($, { source, run }) =>
				$.evolve({
					busy: false,
					sampleMeta: source,
					sampleRun: run,
					sample: JSON.stringify(source.body, null, 2),
					...($.model.sampleRun === run ? {} : { stepSamples: "{}" }),
					preview: null,
				}),
			Submit: ($, { action, item }) => {
				if (
					$.model.busy ||
					Object.keys($.model.agentLookups).length > 0 ||
					Object.keys($.model.invalidTimeouts).length > 0 ||
					Object.keys($.model.invalidWaitSignals).length > 0 ||
					Object.keys($.model.invalidScripts).length > 0 ||
					($.model.source === null &&
						invalidHttpStep($.model.graph, $.model.httpDrafts) !== undefined) ||
					($.model.source === null &&
						(incompleteStepId($.model.configuredDrafts, $.props.id) !== undefined ||
							$.model.newStep !== null)) ||
					($.model.source === null && invalidActionGuard($.model.guardDrafts) !== undefined) ||
					invalidDecisionConfidence($.model.graph, $.model.decisionConfidenceDrafts) !==
						undefined ||
					(action === "save" && $.model.saveRecovery === "scope-changed")
				) {
					return $.model
				}
				if (
					$.model.source === null &&
					(action === "save" || action === "test" || action === "testStep" || action === "showYaml")
				) {
					const draft = Object.entries($.model.criterionDrafts).find(([, draft]) =>
						hasCriterionDraft(draft),
					)
					if (draft !== undefined) {
						const [id] = draft
						return $.evolve({
							selected: id,
							error: { message: `Add or clear the unfinished criteria on ${id} to continue.` },
						}).run(HtmlCommand.focus(StepHeading.at(id), () => Component.noop))
					}
				}
				if ($.model.source === null && action === "save") {
					const unasked = Object.entries($.model.graph.nodes).find(
						([, node]) => node.type === "approve" && node.message.trim() === "",
					)
					if (unasked !== undefined) {
						const [id] = unasked
						return $.evolve({
							selected: id,
							error: { message: `Write what ${id} asks the approver, then save.` },
						}).run(HtmlCommand.focus(StepHeading.at(id), () => Component.noop))
					}
				}
				const testing = action === "test" || action === "testStep"
				const body = parseSample($.model.sample)
				const previous =
					action === "testStep" && $.model.selected !== $.model.graph.start
						? new Set(workflowInputsBefore($.model.graph, $.model.selected))
						: undefined
				const stepSamples = parseStepSamples($.model.stepSamples)
				if (
					(testing && Option.isNone(body)) ||
					(previous !== undefined && Option.isNone(stepSamples))
				) {
					return $.evolve({ error: null, samplesChecked: true })
				}
				const trigger =
					testing && Option.isSome(body)
						? { ...$.model.sampleMeta, body: body.value }
						: $.model.sampleMeta
				const step =
					action === "testStep"
						? {
								node: $.model.selected,
								...(item === undefined ? {} : { item }),
								...(previous === undefined
									? {}
									: {
											samples: Object.fromEntries(
												Object.entries(Option.getOrElse(stepSamples, () => ({}))).filter(([node]) =>
													previous.has(node),
												),
											),
										}),
							}
						: undefined
				return $.evolve({
					busy: true,
					saving: action === "save",
					error: null,
					...(action === "testTools" ? { toolCheck: null } : {}),
				}).run(
					Submit.make({
						action,
						id: $.props.id,
						revision: $.model.saveReview?.revision ?? $.model.baseRevision,
						graph: $.model.graph,
						yaml: $.model.source,
						prompt: $.model.prompt,
						savedPrompt: $.model.basePrompt,
						savedGraph: $.model.baseGraph,
						saveScope: $.model.saveScope,
						trigger,
						...(step === undefined ? {} : { step }),
						...($.props.draft === undefined ? {} : { draft: $.props.draft }),
					}).pipe(Command.afterRefetch("5 seconds")),
				)
			},
			Tested: ($, { preview }) => $.evolve({ busy: false, preview }),
			ToolsChecked: ($, { result }) => $.evolve({ busy: false, toolCheck: result }),
			Decoded: ($, { graph }) =>
				$.evolve({
					busy: false,
					graph,
					invalidTimeouts: {},
					invalidWaitSignals: {},
					invalidScripts: {},
					httpDrafts: {},
					configuredDrafts: {},
					agentLookups: {},
					newStep: null,
					guardDrafts: {},
					decisionConfidenceDrafts: {},
					criterionDrafts: {},
					artifactCriteriaDrafts: {},
					stepInsertKind: "if",
					stepInsertPosition: null,
					source: null,
					baseSource: null,
					preview: null,
					toolCheck: null,
				}),
			YamlOpened: ($, { yaml }) => $.evolve({ busy: false, source: yaml, baseSource: yaml }),
			Saved: ($, { snapshot }) =>
				$.run(
					AfterSave.make({ key: $.props.id }).pipe(
						Command.map(() => Message.SaveSettled(snapshot === undefined ? {} : { snapshot })),
					),
				),
			SaveSettled: ($, { snapshot }) =>
				$.emit(
					Events.Saved({
						selected: $.model.selected,
						...(snapshot === undefined ? {} : { snapshot }),
					}),
				),
			ReviewSave: ($, { resource, scope }) =>
				$.evolve({ busy: false, saveScope: scope, saveReview: resource, saveRecovery: null }),
			SaveFailed: ($, { error, scope, recovery }) => {
				const { agent, environment } = $.props
				const refused = refusedField(error, $.model.graph, {
					agent,
					environment,
					prompt: $.model.prompt,
				})
				const failed = {
					busy: false,
					error:
						error === null
							? null
							: { message: error, ...(refused === undefined ? {} : { field: refused.field }) },
					saveScope: scope,
					saveRecovery: recovery,
				}
				return refused?.id === undefined
					? $.evolve(failed)
					: $.evolve({ ...failed, selected: refused.id, map: true, removalReview: null }).run(
							revealWorkflowCard(refused.id),
						)
			},
			Failed: ($, { error }) => $.evolve({ busy: false, error: { message: error } }),
		},
		view: (h, model) => {
			const graph = model.graph
			const preview =
				model.preview !== null &&
				(model.preview.node === undefined || model.preview.node === model.selected)
					? model.preview.result
					: null
			const lastPreviewStep = preview?.steps.at(-1)
			const previewStep = lastPreviewStep?.type
			const previewItem =
				lastPreviewStep?.node === model.selected
					? (preview?.http_request?.item ?? preview?.action?.item)
					: undefined
			const previewNode =
				lastPreviewStep === undefined ? undefined : graph.nodes[lastPreviewStep.node]
			const previewAction =
				preview?.verdict === "waiting"
					? previewStep === "http"
						? {
								title: "Would send HTTP request",
								description: "Preview stops before sending the request.",
							}
						: previewStep === "code"
							? {
									title: "Would run script",
									description: "Preview stops before executing the script.",
								}
							: previewStep === "tool"
								? {
										title:
											previewNode?.type === "tool" && previewNode.target.type === "mcp"
												? "Would call MCP tool"
												: "Would call OpenAPI operation",
										description: "Preview stops before calling the tool.",
									}
								: previewStep === "run"
									? {
											title: "Would run another Automation",
											description: "Preview stops before starting the child run.",
										}
									: previewStep === "model"
										? {
												title: "Would call model",
												description: "Preview stops before sending a model request.",
											}
										: previewStep === "each"
											? {
													title: "Would run an action for each item",
													description:
														"Preview checks the list and stops before running any actions.",
												}
											: previewNode !== undefined && isResourceNode(previewNode)
												? {
														title: "Would access a Checkfu resource",
														description: "Preview stops before reading or changing the resource.",
													}
												: undefined
					: undefined
			const hasMcp = Object.values(graph.nodes).some((node) => {
				const step = node.type === "each" ? node.do : node
				return step.type === "tool"
					? step.target.type === "mcp"
					: step.type === "code" &&
							Object.values(step.tools ?? {}).some(({ target }) => target.type === "mcp")
			})
			const order = simpleChain(graph)
			const defaultGraph = isDefaultGraph(graph)
			const lacksDefault = h.props.agent === null || h.props.environment === null
			const showMap = order === null || (model.map && (!defaultGraph || lacksDefault))
			const selected = Object.hasOwn(graph.nodes, model.selected) ? model.selected : graph.start
			const selectedNode = graph.nodes[selected]
			const placements = stepPlacements(graph, selected, showMap, model.stepInsertKind)
			const placement = stepPosition(placements, model.stepInsertPosition)
			const canAddStep = !model.busy && Object.keys(graph.nodes).length < MAX_AUTOMATION_NODES
			const invalidTimeout = Object.keys(model.invalidTimeouts)[0]
			const invalidWaitSignal = Object.keys(model.invalidWaitSignals)[0]
			const invalidScript = Object.keys(model.invalidScripts)[0]
			const missingConnection =
				model.source === null ? firstWorkflowConnectionProblem(graph) : undefined
			const invalidHttp =
				model.source === null ? invalidHttpStep(graph, model.httpDrafts) : undefined
			const incompleteStep =
				model.source === null ? incompleteStepId(model.configuredDrafts, h.props.id) : undefined
			const invalidGuard = model.source === null ? invalidActionGuard(model.guardDrafts) : undefined
			const configuringStep =
				model.stepInsertKind === "mcp" ||
				model.stepInsertKind === "openapi" ||
				model.stepInsertKind === "model" ||
				model.stepInsertKind === "each" ||
				model.stepInsertKind === "transform" ||
				model.stepInsertKind === "run" ||
				model.stepInsertKind === "parallel" ||
				isResourceStepKind(model.stepInsertKind)
					? model.stepInsertKind
					: undefined
			const newStep =
				model.newStep === null ? undefined : configuredNodeOf(model.newStep, h.props.id)
			const invalidConfidence = invalidDecisionConfidence(graph, model.decisionConfidenceDrafts)
			const agentLookup = Object.entries(model.agentLookups)[0]
			const submitDisabled =
				model.busy ||
				agentLookup !== undefined ||
				invalidTimeout !== undefined ||
				invalidWaitSignal !== undefined ||
				invalidScript !== undefined ||
				invalidHttp !== undefined ||
				incompleteStep !== undefined ||
				invalidGuard !== undefined ||
				(model.source === null && model.newStep !== null) ||
				invalidConfidence !== undefined
			const sample = parseSample(model.sample)
			const sampleFields =
				sample._tag === "Some" ? sampleFieldsAt(sample.value, "trigger", ["body"]) : []
			const recorded = parseStepSamples(model.stepSamples)
			const previous = workflowInputsBefore(graph, selected)
			const insertionInputs = mapsEarlierStepOutputs(model.stepInsertKind)
				? inputsBeforeInsertion(graph, selected, placement)
				: []
			const knownInputs = Array.from(new Set([...previous, ...insertionInputs]))
			const recordedFields = (sources: ReadonlyArray<string>) =>
				recorded._tag === "Some"
					? sources
							.flatMap((node) => {
								const output = recorded.value[node]?.output
								return output === undefined ? [] : sampleFieldsAt(output, "nodes", [node, "output"])
							})
							.slice(0, 60)
					: []
			const fields = sampleFields.map(({ path }) => path)
			const providerCredentials = valueOf(h.queries.credentials) ?? []
			const credentials = providerCredentials.filter(({ provider }) =>
				isDecisionCredentialProvider(provider),
			)
			const editGuard = (id: string, node: GuardedAction) =>
				actionGuardFields(
					h,
					id,
					model.guardDrafts[id] ??
						(node.guard === undefined ? undefined : actionGuardDraftOf(node.guard)),
					credentials,
					model.busy,
					(draft) => Message.EditActionGuard({ id, draft }),
					Message.RemoveActionGuard({ id }),
				)
			const editConfiguredStep = (
				fieldId: string,
				id: string | null,
				draft: ConfiguredStepDraft,
			) => {
				const field = `workflow-${fieldId}`
				const availableFields = () => [
					...sampleFields,
					...recordedFields(id === null ? insertionInputs : id === selected ? previous : []),
				]
				const iterationSamples = (items: string) => {
					const fields = availableFields()
					const lists = fields.flatMap(({ path, value }) =>
						isSampleList(value) ? [{ path, value }] : [],
					)
					const reference = items.trim()
					const selected = isWorkflowListReference(reference)
						? reference.slice(2, -2).trim()
						: undefined
					const first = lists.find(({ path }) => path === selected)?.value[0]
					const itemFields = first === undefined ? [] : sampleFieldsAt(first, "trigger", ["item"])
					return { fields, lists: lists.map(({ path }) => path), itemFields }
				}
				switch (draft.kind) {
					case "model":
						return workflowModelFields(
							h,
							field,
							draft.value,
							providerCredentials,
							model.busy,
							(value) => Message.ConfiguredStepDraftEdited({ id, draft: { kind: "model", value } }),
							availableFields(),
						)
					case "mcp":
						return workflowMcpFields(
							h,
							field,
							draft.value,
							model.busy,
							(value) => Message.ConfiguredStepDraftEdited({ id, draft: { kind: "mcp", value } }),
							true,
							availableFields(),
							graph.connections,
						)
					case "openapi":
						return workflowOpenApiFields(
							h,
							field,
							draft.value,
							model.busy,
							(value) =>
								Message.ConfiguredStepDraftEdited({ id, draft: { kind: "openapi", value } }),
							true,
							availableFields(),
							graph.connections,
						)
					case "run":
						return workflowChildFields(h, field, h.props.id, draft.value, model.busy, (value) =>
							Message.ConfiguredStepDraftEdited({ id, draft: { kind: "run", value } }),
						)
					case "parallel":
						return workflowParallelFields(
							h,
							field,
							h.props.id,
							draft.value,
							model.busy,
							(value) =>
								Message.ConfiguredStepDraftEdited({ id, draft: { kind: "parallel", value } }),
							id === null
								? undefined
								: {
										open: (start) => Message.SelectNode({ node: start }),
										...(canAddStep &&
										configuredNodeOf(draft, h.props.id) !== undefined &&
										draft.value.length < MAX_AUTOMATION_PARALLEL_BRANCHES
											? { add: Message.AddParallelPath({ id }) }
											: {}),
										remove: (name) =>
											configuredNodeOf(draft, h.props.id) !== undefined &&
											removeEmptyParallelPath(graph, id, name) !== undefined
												? Message.RemoveEmptyParallelPath({ id, name })
												: undefined,
									},
						)
					case "each": {
						const { lists, fields, itemFields } = iterationSamples(draft.value.items)
						return workflowEachFields(
							h,
							fieldId,
							h.props.id,
							draft.value,
							model.busy,
							(value) => Message.ConfiguredStepDraftEdited({ id, draft: { kind: "each", value } }),
							{ lists, fields: [...itemFields, { path: "trigger.index", value: 0 }, ...fields] },
							graph.connections,
						)
					}
					case "transform": {
						const { value } = draft
						const { lists, itemFields } = iterationSamples(value.items)
						const itemPaths = [
							...(itemFields.length === 0 ? ["trigger.item"] : itemFields.map(({ path }) => path)),
							"trigger.index",
						]
						const edit = (value: typeof TransformDraft.Type) =>
							Message.ConfiguredStepDraftEdited({ id, draft: { kind: "transform", value } })
						return [
							...workflowTransformFields(h, field, value, lists, itemPaths, model.busy, edit),
							value.mode === "map"
								? null
								: h.div.attrs(sx(ui.body)).children(
										Field(h, { id: `${field}-match`, label: "Keep an item when" }, (attrs) => [
											Select(h)
												.attrs(attrs)
												.value(value.match)
												.disabled(model.busy)
												.on("change", ({ value: match }) =>
													edit({ ...value, match: match === "any" ? "any" : "all" }),
												)
												.children(
													h.option.attr("value", "all").children("All comparisons match"),
													h.option.attr("value", "any").children("Any comparison matches"),
												),
										]),
										...value.comparisons.map((comparison, index) =>
											h.div
												.key(String(index))
												.attrs(sx(ui.body))
												.children(
													...conditionComparison(
														h,
														`${fieldId}-filter-${index + 1}`,
														comparison,
														itemPaths,
														model.busy,
														(next) =>
															edit({
																...value,
																comparisons: value.comparisons.map((current, at) =>
																	index === at ? next : current,
																),
															}),
														"Item field",
													),
													button(
														"Remove comparison",
														edit({
															...value,
															comparisons: value.comparisons.filter((_, at) => at !== index),
														}),
														model.busy || value.comparisons.length === 1,
													),
												),
										),
										button(
											"Add comparison",
											edit({
												...value,
												comparisons: [
													...value.comparisons,
													{ value: "{{trigger.item}}", op: "exists" },
												],
											}),
											model.busy || value.comparisons.length >= MAX_AUTOMATION_CONDITIONS,
										),
									),
						]
					}
					case "resource":
						return workflowResourceFields(
							h,
							field,
							draft.value,
							model.busy,
							(value) =>
								Message.ConfiguredStepDraftEdited({ id, draft: { kind: "resource", value } }),
							availableFields(),
						)
				}
			}
			const button = (label: string, message: Message, disabled = model.busy) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(disabled)
					.on("click", message)
					.children(label)
			const review = model.removalReview
			const removal =
				review?.id === selected && review.draft === removalDraft(graph, model.prompt)
					? review
					: null
			const removesFirstStep = removal?.id === graph.start
			const stepHeader = (id: string, node: Node) =>
				h.div.attrs(sx(styles.row)).children(
					h.h3
						.ref(StepHeading.at(id))
						.attrs({ tabindex: "-1", ...sx(ui.label, ui.fill) })
						.children(node.type === "agent" && order !== null ? "Start agent" : id),
					h.span.attrs(sx(ui.hint)).children(workflowModelUse(node)),
					Object.keys(graph.nodes).length < 2 || (node.type === "agent" && order !== null)
						? null
						: button("Remove", Message.ReviewRemoval({ id }))
								.ref(RemoveStepButton.at(id))
								.attrs({
									"aria-label": `Remove ${id}`,
									"aria-expanded": removal?.id === id ? "true" : "false",
								}),
				)
			const removalPanel =
				removal === null
					? null
					: h.section
							.attrs({ "aria-labelledby": "workflow-removal-heading", ...sx(styles.branch) })
							.children(
								h.h4
									.ref(RemovalHeading)
									.attrs({ id: "workflow-removal-heading", tabindex: "-1", ...sx(ui.label) })
									.children(`Remove ${removal.id}?`),
								removal.choices.length > 1
									? Field(
											h,
											{
												id: `workflow-${removal.id}-reconnect`,
												label: removesFirstStep
													? "Start workflow at"
													: "Reconnect incoming paths to",
											},
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value(removal.target ?? "")
													.disabled(model.busy)
													.on("change", ({ value }) =>
														Message.ChooseRemovalTarget({ target: value }),
													)
													.children(
														h.option.attr("value", "").children("Select a step"),
														removal.choices.map((target) =>
															h.option
																.key(target ?? "")
																.attr("value", target ?? "")
																.children(target),
														),
													),
											],
										)
									: removal.choices.length === 1
										? h.p
												.attrs(sx(ui.controlHint))
												.children(
													removal.target === null
														? "Incoming paths will end at their previous steps."
														: removesFirstStep
															? `The workflow will start at ${removal.target}.`
															: `Incoming paths will continue at ${removal.target}.`,
												)
										: Callout(h, "error", [
												removal.problem ?? "Reconnect the workflow before removing this step.",
											]),
								h.div.attrs(sx(styles.row)).children(
									button("Keep step", Message.KeepStep({ id: removal.id })),
									removal.choices.length === 0
										? null
										: Button(h, { size: "sm", variant: "destructive" })
												.disabled(
													model.busy ||
														awaitsAgent(model.agentLookups) ||
														!removal.choices.includes(removal.target),
												)
												.on("click", Message.ConfirmRemoval())
												.children("Remove step"),
								),
							)
			const decisionDestination = (id: string, node: DecisionNode, exit: string) => {
				const repeats = node.repeat?.exit === exit
				return workflowDestination(
					h,
					`${id}-${exit}`,
					decisionExitLabel(node.question.type, exit),
					node.then[exit] ?? null,
					Object.keys(graph.nodes).filter((target) => repeats || target !== id),
					model.busy,
					(target) =>
						Message.Replace({ id, node: { ...node, then: { ...node.then, [exit]: target } } }),
					repeats,
				)
			}
			const samplesFor = (id: string) => [
				...sampleFields,
				...recordedFields(id === selected ? previous : workflowInputsBefore(graph, id)),
			]
			const editDecision = (id: string, node: DecisionNode) =>
				decisionFields(
					h,
					id,
					node,
					credentials,
					samplesFor(id),
					model.busy,
					model.decisionConfidenceDrafts[id],
					(node) => Message.Replace({ id, node }),
					(value) => Message.DecisionConfidence({ id, value }),
					{
						draft: model.criterionDrafts[id] ?? emptyCriterionDraft,
						draftChange: (field, value) => Message.DraftCriterion({ id, field, value }),
						clearDraft: Message.ClearCriterion({ id }),
						edit: (edit) => Message.EditCriterion({ id, edit }),
						outcomeRemoval: (option) => outcomeRemovalProblem(graph, id, node, option),
						outcomeDestination: (option) => decisionDestination(id, node, option),
					},
				)
			const mapFields = (id: string, node: Node) => {
				if (node.type === "agent") {
					return agentFields(
						h,
						id,
						node,
						h.props.agent,
						h.props.environment,
						model.agentLookups[id] ?? null,
						forwardDestinations(graph, id),
						model.invalidTimeouts[id],
						model.busy,
						model.artifactCriteriaDrafts[id],
						[...sampleFields, ...recordedFields(previous)],
						credentials,
					)
				}
				if (node.type === "approve") {
					return approvalFields(
						h,
						id,
						node,
						Object.keys(graph.nodes).filter((target) => target !== id),
						model.invalidTimeouts[id],
						model.busy,
					)
				}
				if (node.type === "wait") {
					return waitFields(
						h,
						id,
						node,
						forwardDestinations(graph, id),
						model.invalidTimeouts[id],
						model.invalidWaitSignals[id],
						model.busy,
					)
				}
				if (node.type === "code") {
					return scriptFields(
						h,
						id,
						node,
						forwardDestinations(graph, id),
						model.invalidTimeouts[id],
						model.invalidScripts[id],
						model.busy,
						editGuard(id, node),
						graph.connections,
					)
				}
				if (node.type === "http") {
					const targets = forwardDestinations(graph, id)
					const update = (node: Extract<Node, { type: "http" }>) => Message.Replace({ id, node })
					const samples = [...sampleFields, ...recordedFields(id === selected ? previous : [])]
					return [
						...workflowHttpFields(
							h,
							id,
							node,
							model.httpDrafts[id]?.headers,
							model.busy,
							update,
							(text) => Message.HttpHeaders({ id, text }),
							(method) => Message.HttpMethod({ id, method }),
							samples,
						),
						editGuard(id, node),
						h.div
							.attrs({ role: "group", "aria-label": "HTTP outcomes", ...sx(styles.row) })
							.children(
								httpPaths.map(([exit, label, endLabel]) => {
									const target = node.then[exit]
									return target === undefined
										? null
										: workflowDestination(
												h,
												`${id}-${exit}`,
												label,
												target,
												targets,
												model.busy,
												(next) => update({ ...node, then: { ...node.then, [exit]: next } }),
												false,
												endLabel,
											)
								}),
							),
					]
				}
				if (isResourceNode(node)) {
					const targets = forwardDestinations(graph, id)
					return [
						...editConfiguredStep(
							id,
							id,
							model.configuredDrafts[id] ?? {
								kind: "resource",
								value: resourceDraftOf(node),
							},
						),
						h.div
							.attrs({ role: "group", "aria-label": "Resource outcomes", ...sx(styles.row) })
							.children(
								Object.entries(node.then).map(([exit, target]) =>
									workflowDestination(
										h,
										`${id}-${exit}`,
										resourceExitLabel(exit),
										target,
										targets,
										model.busy,
										(next) => Message.Replace({ id, node: replaceWorkflowExit(node, exit, next) }),
										false,
										exit === "error" ? "Fail run" : "End workflow",
									),
								),
							),
					]
				}
				if (node.type === "model" || node.type === "transform") {
					const targets = forwardDestinations(graph, id)
					const draft =
						node.type === "model"
							? { kind: "model" as const, value: modelDraftOf(node) }
							: { kind: "transform" as const, value: transformDraftOf(node) }
					return [
						...editConfiguredStep(id, id, model.configuredDrafts[id] ?? draft),
						...(node.type === "model" ? modelPaths : transformPaths).map(
							([exit, label, endLabel]) =>
								workflowDestination(
									h,
									`${id}-${exit}`,
									label,
									node.then[exit],
									targets,
									model.busy,
									(next) => Message.Replace({ id, node: replaceWorkflowExit(node, exit, next) }),
									false,
									endLabel,
								),
						),
					]
				}
				if (node.type === "parallel") {
					const targets = forwardDestinations(graph, id)
					return [
						...editConfiguredStep(
							id,
							id,
							model.configuredDrafts[id] ?? { kind: "parallel", value: parallelDraftOf(node) },
						),
						...parallelPaths.map(([exit, label, endLabel]) =>
							workflowDestination(
								h,
								`${id}-${exit}`,
								label,
								node.then[exit],
								targets,
								model.busy,
								(next) => Message.Replace({ id, node: replaceWorkflowExit(node, exit, next) }),
								false,
								endLabel,
							),
						),
					]
				}
				if (node.type === "tool" || node.type === "run" || node.type === "each") {
					const targets = forwardDestinations(graph, id)
					const draft =
						model.configuredDrafts[id] ??
						(node.type === "run"
							? { kind: "run", value: childDraftOf(node) }
							: node.type === "each"
								? { kind: "each", value: eachDraftOf(node) }
								: node.target.type === "mcp"
									? { kind: "mcp", value: mcpDraftOf({ ...node, target: node.target }) }
									: { kind: "openapi", value: openApiDraftOf({ ...node, target: node.target }) })
					return [
						...editConfiguredStep(id, id, draft),
						node.type === "tool" ? editGuard(id, node) : null,
						h.div
							.attrs({
								role: "group",
								"aria-label":
									node.type === "run"
										? "Child run outcomes"
										: node.type === "each"
											? "For each outcomes"
											: "Tool outcomes",
								...sx(styles.row),
							})
							.children(
								(node.type === "run"
									? childPaths
									: node.type === "each"
										? eachPaths
										: toolPaths
								).map(([exit, label, endLabel]) => {
									const target =
										exit === "refused"
											? node.type === "tool"
												? node.then.refused
												: undefined
											: node.then[exit]
									return target === undefined
										? null
										: workflowDestination(
												h,
												`${id}-${exit}`,
												label,
												target,
												targets,
												model.busy,
												(next) =>
													Message.Replace({
														id,
														node: { ...node, then: { ...node.then, [exit]: next } },
													}),
												false,
												endLabel,
											)
								}),
							),
					]
				}
				if (node.type === "if") {
					return conditionBranches(
						h,
						id,
						node,
						Object.keys(graph.nodes),
						samplesFor(id),
						model.busy,
					)
				}
				if (node.type === "decide") {
					return [
						...editDecision(id, node),
						h.div
							.attrs({ role: "group", "aria-label": "Decision outcomes", ...sx(styles.row) })
							.children(
								Object.keys(node.then)
									.filter(
										(exit) =>
											node.question.type !== "choose" ||
											!Object.hasOwn(node.question.options, exit),
									)
									.map((exit) => decisionDestination(id, node, exit)),
							),
					]
				}
				if (node.type === "end") {
					const field = `workflow-${id}-result`
					const updateResult = (value: string) =>
						Message.Replace({
							id,
							node: value === "" ? { type: "end" } : { type: "end", result: value },
						})
					return Field(h, { id: field, label: "Run result" }, (attrs) => [
						Textarea(h)
							.attrs({ ...attrs, rows: "3", maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH) })
							.value(node.result ?? "")
							.disabled(model.busy)
							.on("input", ({ value }) => updateResult(value)),
						workflowTextSample(
							h,
							`${field}-sample`,
							"Add a sample field to the run result",
							node.result ?? "",
							samplesFor(id),
							model.busy,
							updateResult,
						),
					])
				}
				return order !== null
					? stepFields(
							h,
							id,
							node,
							samplesFor(id),
							model.busy,
							editDecision,
							model.artifactCriteriaDrafts[id],
							credentials,
						)
					: h.pre.attrs(sx(styles.detail)).children(JSON.stringify(node, null, 2))
			}
			const text = (
				id: string,
				label: string,
				value: string,
				onInput: (value: string) => Message,
				rows: string,
				source = false,
				error?: string,
			) =>
				Field(h, { id, label, ...(error === undefined ? {} : { error }) }, (attrs) => [
					Textarea(h, source ? { style: styles.source } : {})
						.attrs({ ...attrs, rows })
						.value(value)
						.disabled(model.busy)
						.on("input", ({ value }) => onInput(value)),
				])
			return h.section
				.attrs({ "aria-labelledby": "automation-workflow-heading", ...sx(styles.stack) })
				.children(
					h.div.attrs(sx(styles.row)).children(
						h.h2
							.attrs({
								id: "automation-workflow-heading",
								tabindex: "-1",
								...sx(ui.label, ui.fill),
							})
							.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
							.children("Workflow"),
						order === null || defaultGraph || model.source !== null
							? null
							: button(showMap ? "Show list" : "Show map", Message.ToggleMap()),
					),
					missingConnection === undefined ? null : Callout(h, "error", [missingConnection]),
					invalidTimeout === undefined || invalidTimeout === selected
						? null
						: Callout(h, "error", [
								"Fix the duration or timeout before saving or testing. ",
								button(`Open ${invalidTimeout}`, Message.FocusStepTimeout({ id: invalidTimeout })),
							]),
					invalidWaitSignal === undefined || invalidWaitSignal === selected
						? null
						: Callout(h, "error", [
								"Fix the signal name before saving or testing. ",
								button(
									`Open ${invalidWaitSignal} signal`,
									Message.FocusWaitSignal({ id: invalidWaitSignal }),
								),
							]),
					invalidScript === undefined || invalidScript === selected
						? null
						: Callout(h, "error", [
								"Fix the script before saving or testing. ",
								button(
									`Open ${invalidScript} script`,
									Message.FocusScriptSource({ id: invalidScript }),
								),
							]),
					invalidHttp === undefined || invalidHttp.id === selected
						? null
						: Callout(h, "error", [
								"Check the request URL and headers before saving or testing. ",
								button(`Open ${invalidHttp.id}`, Message.FocusHttp(invalidHttp)),
							]),
					incompleteStep === undefined || incompleteStep === selected
						? null
						: Callout(h, "error", [
								"Complete the step configuration before saving or testing. ",
								button(
									`Open ${incompleteStep} settings`,
									Message.FocusStepConfiguration({ id: incompleteStep }),
								),
							]),
					agentLookup === undefined ||
						agentLookup[1].error === null ||
						(showMap && agentLookup[0] === selected)
						? null
						: Callout(h, "error", [
								"The chosen Agent could not be read. Try again or choose another before saving or testing. ",
								button(`Open ${agentLookup[0]}`, Message.OpenAgentStep({ id: agentLookup[0] })),
							]),
					invalidGuard === undefined || invalidGuard === selected
						? null
						: Callout(h, "error", [
								"Complete the decision guard before saving or testing. ",
								button(
									`Open ${invalidGuard} guard`,
									Message.FocusActionGuard({ id: invalidGuard }),
								),
							]),
					invalidConfidence === undefined || !showMap || invalidConfidence === selected
						? null
						: Callout(h, "error", [
								"Fix the decision confidence before saving or testing. ",
								button(
									`Open ${invalidConfidence}`,
									Message.FocusDecisionConfidence({ id: invalidConfidence }),
								),
							]),
					model.saveReview === null
						? null
						: Callout(h, "info", [
								h.p.children(
									`Revision ${model.saveReview.revision} was saved while you were editing. Review it before applying your edits.`,
								),
								h.details
									.attr("aria-label", "Saved workflow revision")
									.children(
										h.summary.children("View saved workflow and starting message"),
										h.pre.attrs(sx(styles.detail)).children(model.saveReview.yaml),
										h.h3.attrs(sx(ui.label)).children("Saved starting message"),
										h.pre.attrs(sx(styles.detail)).children(model.saveReview.prompt),
									),
							]),
					defaultGraph && model.source === null
						? h.details.children(
								h.summary.children("Start with a recipe"),
								h.ul.attrs(sx(styles.stack)).children(
									workflowRecipeIds.map((id) => {
										const recipe = workflowRecipes[id]
										return h.li
											.key(id)
											.children(
												button(recipe.title, Message.Recipe({ id })),
												h.p.attrs(sx(ui.hint)).children(recipe.description),
											)
									}),
								),
							)
						: null,
					model.source === null
						? h.details.attrs({ id: "workflow-add-step", ...sx(ui.body) }).children(
								h.summary.attrs(sx(ui.label, styles.insertSummary)).children("Add step"),
								h.div.attrs(sx(styles.insertPanel)).children(
									h.div.attrs(sx(styles.insertFields)).children(
										Field(
											h,
											{
												id: "workflow-step-kind",
												label: "Step type",
												style: styles.path,
											},
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value(model.stepInsertKind)
													.disabled(!canAddStep)
													.on("change", ({ value }) => {
														const kind = WorkflowStepKind.literals.find((kind) => kind === value)
														return kind === undefined ? undefined : Message.ChooseStepKind({ kind })
													})
													.children(
														WorkflowStepKind.literals.map((kind) =>
															h.option
																.key(kind)
																.attr("value", kind)
																.children(workflowStepLabels[kind]),
														),
													),
											],
										),
										Field(
											h,
											{
												id: "workflow-step-position",
												label: "Insert on route",
												style: styles.path,
											},
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value(placement?.value ?? "")
													.disabled(!canAddStep)
													.on("change", ({ value }) =>
														Message.ChooseStepPosition({ position: value }),
													)
													.children(
														h.option.attr("value", "").children("Choose a route"),
														placements.map(({ value, label }) =>
															h.option.key(value).attr("value", value).children(label),
														),
													),
											],
										),
									),
									configuringStep === undefined
										? null
										: h.div
												.attrs(sx(styles.branch))
												.children(
													...editConfiguredStep(
														`${configuringStep}-add`,
														null,
														model.newStep ?? initialStepDraft(configuringStep),
													),
												),
									h.div
										.attrs(sx(styles.row))
										.children(
											model.stepInsertKind === "end" && placements.length === 0
												? h.p
														.attrs(sx(ui.controlHint))
														.children("Select a step with an ending route to add a result.")
												: null,
											button(
												"Insert step",
												Message.InsertStep(),
												!canAddStep ||
													placement === undefined ||
													(configuringStep !== undefined && newStep === undefined),
											),
											configuringStep === undefined
												? null
												: button("Cancel step", Message.CancelConfiguredStepDraft()),
										),
								),
							)
						: null,
					model.source !== null
						? [
								text(
									"workflow-yaml",
									"Workflow YAML",
									model.source,
									(text) => Message.Yaml({ text }),
									"12",
									true,
								),
								button("Use YAML in editor", Message.Submit({ action: "useYaml" })),
							]
						: showMap
							? [
									automationWorkflowMap(
										h,
										Object.entries(graph.nodes).map(([id, node]) => ({
											id,
											type: node.type,
											...mapTargets(node),
										})),
										selected,
										{
											select: (node) => Message.SelectNode({ node }),
											focus: (node) => Message.FocusMapCard({ node }),
										},
										model.preview?.result.steps ?? [],
									),
									selectedNode === undefined
										? null
										: h.section
												.attrs({ "aria-label": "Selected workflow node", ...sx(styles.node) })
												.children(
													stepHeader(selected, selectedNode),
													removalPanel,
													mapFields(selected, selectedNode),
												),
								]
							: h.ol.attrs(sx(styles.stack)).children(
									order.map((id) => {
										const node = graph.nodes[id]
										return node === undefined
											? null
											: h.li
													.key(id)
													.attrs(sx(styles.node))
													.children(
														stepHeader(id, node),
														id === selected ? removalPanel : null,
														...stepFields(
															h,
															id,
															node,
															samplesFor(id),
															model.busy,
															editDecision,
															model.artifactCriteriaDrafts[id],
															credentials,
														),
													)
									}),
								),
					[
						h.div
							.attrs(sx(styles.row))
							.children(
								model.source === null
									? button(
											"Edit workflow YAML",
											Message.Submit({ action: "showYaml" }),
											submitDisabled,
										)
									: null,
							),
						model.source === null
							? WorkflowConnectionsEditor(h, {
									props: {
										connections: graph.connections ?? {},
										uses: workflowConnectionUses(graph.nodes),
										busy: model.busy,
									},
									onEmit: { Changed: ({ name, url }) => Message.Connection({ name, url }) },
								})
							: null,
						text(
							"workflow-prompt",
							"Starting message",
							model.prompt,
							(text) => Message.Prompt({ text }),
							"3",
						),
						triggerFieldPicker(
							h,
							"workflow-reference",
							"Insert a trigger field in the starting message",
							fields,
							model.busy,
							(reference) => Message.Reference({ reference }),
						),
						h.h3.attrs(sx(ui.label)).children("Try it"),
						h.p
							.attrs(sx(ui.muted))
							.children(
								"Preview the path and starting message with sample data. Decision questions use the configured model.",
							),
						h.props.runs.length === 0
							? null
							: Field(
									h,
									{ id: "workflow-past-delivery", label: "Load input from a run" },
									(attrs) => [
										Select(h)
											.attrs(attrs)
											.value("")
											.disabled(model.busy)
											.on("change", ({ value }) => Message.Load({ run: value }))
											.children(
												h.option.attr("value", "").children("Select a run"),
												...h.props.runs.map(({ id, run }) =>
													h.option.key(id).attr("value", id).children(`Run #${run}`),
												),
											),
									],
								),
						text(
							"workflow-sample",
							"Sample trigger body (JSON)",
							model.sample,
							(text) => Message.Sample({ text }),
							"5",
							true,
							model.samplesChecked && Option.isNone(parseSample(model.sample))
								? "Enter valid JSON."
								: undefined,
						),
						SamplePin(h, {
							key: h.props.id,
							props: {
								id: h.props.id,
								run: model.sampleRun,
								previous: knownInputs,
								branches:
									model.sampleRun === null ? [] : workflowOutputBranches(graph, knownInputs),
								busy: model.busy,
								archived: h.props.archived,
							},
							onEmit: { Load: Message.Load, Output: Message.StepSampleLoaded },
						}),
						model.source === null && model.selected !== graph.start
							? text(
									"workflow-step-samples",
									"Samples from earlier steps (JSON)",
									model.stepSamples,
									(text) => Message.StepSamples({ text }),
									"4",
									true,
									model.samplesChecked && Option.isNone(parseStepSamples(model.stepSamples))
										? "Enter a JSON object with a sample for each step."
										: undefined,
								)
							: null,
						model.saveRecovery !== "signed-out" && model.error === null
							? null
							: h.div
									.key("workflow-problem")
									.onMount(
										FocusOnMount({
											enabled: true,
											onlyWhenUnfocused: true,
											fromId: "workflow-save",
											...(model.error?.field === undefined ? {} : { targetId: model.error.field }),
										}),
									)
									.attr("tabindex", "-1")
									.children(
										model.saveRecovery === "signed-out"
											? Callout(h, "error", [
													h.p.children(
														"Your session expired. Sign in again, then retry the workflow save.",
													),
													h.a
														.attrs({
															href: "/sign-in",
															target: "_blank",
															rel: "noopener",
															...sx(ui.link),
														})
														.children("Sign in (new tab)"),
												])
											: null,
										model.error === null ? null : Callout(h, "error", [model.error.message]),
									),
						h.div
							.key("workflow-actions")
							.attrs(sx(styles.row))
							.children(
								model.source === null
									? button(
											"Preview selected step",
											Message.Submit({ action: "testStep" }),
											submitDisabled || missingConnection !== undefined,
										)
									: null,
								button(
									"Test workflow",
									Message.Submit({ action: "test" }),
									submitDisabled || missingConnection !== undefined,
								),
								model.source !== null || hasMcp
									? button(
											"Check MCP tools",
											Message.Submit({ action: "testTools" }),
											submitDisabled || missingConnection !== undefined,
										)
									: null,
								Button(h, { size: "sm" })
									.disabled(
										submitDisabled ||
											missingConnection !== undefined ||
											h.props.archived ||
											model.saveRecovery === "scope-changed",
									)
									.attr("id", "workflow-save")
									.on("click", Message.Submit({ action: "save" }))
									.children(
										model.saveRecovery === "signed-out"
											? "Retry save"
											: model.saveReview !== null
												? `Save my edits to revision ${model.saveReview.revision}`
												: model.saveScope !== null
													? "Retry save"
													: h.props.draft === undefined
														? "Save workflow"
														: "Save draft",
									),
								Button(h, { size: "sm", variant: "outline" })
									.disabled(model.busy)
									.on("click", Message.Close())
									.children("Cancel"),
							),
						!model.closing
							? null
							: draftDiscardDialog(h, {
									resource: "workflow",
									closing: true,
									pending: model.busy,
									keepEditing: Message.KeepEditing(),
									confirm: Message.Discard(),
								}),
						model.busy
							? h.p.attr("role", "status").children("Working…")
							: agentLookup?.[1].error === null
								? h.p.attr("role", "status").children("Checking the chosen Agent…")
								: null,
						model.toolCheck === null
							? null
							: model.toolCheck.problems.length === 0
								? Callout(h, "info", [
										model.toolCheck.checked === 0
											? "This workflow has no MCP tools to check."
											: "All configured MCP tools are available.",
									])
								: Callout(h, "error", [
										h.ul.children(
											model.toolCheck.problems.map(({ node, problem }) =>
												h.li.key(node).children(h.strong.children(node), " — ", problem),
											),
										),
										h.a
											.attrs({ href: "/vaults", target: "_blank", rel: "noopener", ...sx(ui.link) })
											.children("Open Vaults"),
									]),
						preview === null
							? null
							: h.section
									.attrs({ "aria-label": "Preview result", ...sx(styles.stack) })
									.children(
										h.h3.children(previewAction?.title ?? previewLabel[preview.verdict]),
										previewAction === undefined
											? null
											: h.p.attrs(sx(ui.controlHint)).children(previewAction.description),
										preview.action === undefined
											? null
											: h.pre
													.attrs({ "aria-label": "Resolved tool arguments", ...sx(styles.detail) })
													.children(
														preview.action.arguments === null
															? "These arguments exceed the tool input limit."
															: JSON.stringify(preview.action.arguments, null, 2),
													),
										preview.error === null ? null : Callout(h, "error", [preview.error.message]),
										preview.absent_references === undefined
											? null
											: Callout(h, "info", [
													"Not in the sample, so these stay empty:",
													h.ul.children(
														preview.absent_references.map(({ node, path }) =>
															h.li
																.key(`${node} ${path}`)
																.children(
																	h.strong.children(node),
																	" — ",
																	h.code.children(`{{${path}}}`),
																),
														),
													),
												]),
										automationTrace(h, preview.steps),
										preview.result === undefined
											? null
											: h.pre.attrs(sx(styles.detail)).children(preview.result),
										previewItem === undefined
											? null
											: h.div
													.attrs(sx(styles.row))
													.children(
														h.span.children(`Item ${previewItem.number} of ${previewItem.count}`),
														button(
															"Previous item",
															Message.Submit({ action: "testStep", item: previewItem.number - 1 }),
															model.busy || previewItem.number <= 1,
														),
														button(
															"Next item",
															Message.Submit({ action: "testStep", item: previewItem.number + 1 }),
															model.busy || previewItem.number >= previewItem.count,
														),
													),
										preview.http_request === undefined
											? null
											: h.pre
													.attrs({ "aria-label": "Rendered HTTP request", ...sx(styles.detail) })
													.children(previewHttpText(preview.http_request)),
										preview.model_prompt === undefined
											? null
											: h.pre
													.attrs({ "aria-label": "Rendered model prompt", ...sx(styles.detail) })
													.children(preview.model_prompt),
										preview.text === null
											? null
											: h.pre.attrs(sx(styles.detail)).children(preview.text),
									),
					],
				)
		},
	})
	.pipe(
		Component.provide([
			Submit.layer,
			FocusRefusedField.layer,
			FindAgentVersion.layer,
			Load.layer,
			PlanRemoval.layer,
			AgentCredentials.layer,
			AfterSave.layer,
		]),
	)

const decodeGraph = Schema.decodeUnknownOption(AutomationGraph)

export const AutomationWorkflowEditor = Html.component({
	name: "AutomationWorkflowEditor",
	props: Schema.Struct({
		id: Schema.String,
		definition: Schema.JsonObject,
		revision: Schema.Finite,
		prompt: Schema.String,
		agent: Schema.NullOr(WorkflowAgentIdentity),
		environment: Schema.NullOr(Schema.String),
		archived: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		runs: Schema.Array(Run),
		draft: Schema.optionalKey(WorkflowDraftEditorContext),
	}),
	model: Schema.Null,
	message: Events,
	events: Events,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { definition, ...props } = h.props
		const graph = decodeGraph(definition)
		return graph._tag === "Some"
			? AutomationWorkflow(h, {
					props: { ...props, graph: graph.value },
					onEmit: {
						Closed: () => Events.Closed(),
						Saved: ({ _tag, ...receipt }) => Events.Saved(receipt),
					},
				})
			: h.div.children(
					Callout(h, "error", ["The saved workflow is invalid."]),
					Button(h, { variant: "outline" }).on("click", Events.Closed()).children("Close"),
				)
	},
})
