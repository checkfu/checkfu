import {
	accessFailure,
	isViewer,
	mayWrite,
	ReadRole,
	RetryRole,
} from "../effect-ui/WorkspaceRole.ts"
import { GetRunningExperiment } from "../effect-ui/AgentExperimentRead.ts"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { credentialErrorFor } from "../session-errors.ts"
import { lengthError } from "../text-limits.ts"
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_QUERY_INTEGER, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { Button, Field, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { newIdempotencyKey } from "../api.ts"
import { returnTo } from "../return-to.ts"
import { GetAgent, RefreshAgent } from "../effect-ui/AgentReads.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import {
	CheckWorkspaceCredentials,
	ReloadWorkspaceCredentials,
	credentialKey,
	credentialsProblem,
	findServers,
	uncheckedCredentials,
} from "../effect-ui/WorkspaceCredentials.ts"
import {
	LoadWorkspaceRules,
	RetryWorkspaceRules,
	checkWorkspace,
	needsRules,
} from "../effect-ui/WorkspaceRules.ts"
import { checksFailed } from "../effect-ui/checksFailed.ts"
import {
	AddKind,
	GetMountChecks,
	GetWorkspaceEnvironment,
	ListWorkspaceItems,
	ReloadMountChecks,
	ReloadWorkspaceItems,
	ResourceRow,
	SessionResourceInput,
	Workspace,
	WorkspaceItem,
	emptyWorkspace,
	memoryStoreMount,
	mountArgs,
} from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { DashboardRoute, NewSessionSearch } from "../effect-ui/routes.ts"
import {
	emptySessionOverrides,
	SessionOverrideChange,
	SessionOverrideDraft,
	SessionOverrideInput,
	sessionOverrideError,
	sessionOverrideInput,
} from "../session-agent-settings.ts"
import { parseModelSpendLimit, usd } from "../session-usage-format.ts"
import { emptyDraft } from "../new-resource.ts"
import { WorkspaceCredentialFields } from "./WorkspaceCredentialFields.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { parseSessionTestAccounts, SessionTestAccounts } from "../agent-test-setup.ts"
import { chosenItem, workspaceChoice } from "./WorkspaceSelections.ts"
import { SetupChoice, SetupDraft } from "./session-setup-choice.ts"
import type { SessionStartIssue } from "./session-setup-choice.ts"
import {
	AttachmentRecovery,
	AttachmentSignIn,
	finishAttachmentSignIn,
} from "./attachment-recovery.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SessionResourceSetup = Component.lazy("SessionResourceSetup", () =>
	import("./SessionResourceSetup.ts").then(({ SessionResourceSetup }) => SessionResourceSetup),
)
const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
const WorkspaceSavedFiles = Component.lazy("WorkspaceSavedFiles", () =>
	import("./WorkspaceSavedFiles.ts").then(({ WorkspaceSavedFiles }) => WorkspaceSavedFiles),
)
const WorkspaceResources = Component.lazy("SessionWorkspaceResources", () =>
	import("./SessionWorkspaceResources.ts").then(
		({ SessionWorkspaceResources }) => SessionWorkspaceResources,
	),
)
const SignIn = Component.lazy("SignIn", () => import("./SignIn.ts").then(({ SignIn }) => SignIn))
const loadWorkspaceSetup = () => import("./SessionWorkspaceSetup.ts")
const SessionDraftReturn = Component.lazy("SessionDraftReturn", () =>
	loadWorkspaceSetup().then(({ SessionDraftReturn }) => SessionDraftReturn),
)
const SessionSetupHeading = Component.lazy("SessionSetupHeading", () =>
	loadWorkspaceSetup().then(({ SessionSetupHeading }) => SessionSetupHeading),
)
const SessionStartHint = Component.lazy("SessionStartHint", () =>
	loadWorkspaceSetup().then(({ SessionStartHint }) => SessionStartHint),
)
const SessionSourceMessageIssue = Component.lazy("SessionSourceMessageIssue", () =>
	loadWorkspaceSetup().then(({ SessionSourceMessageIssue }) => SessionSourceMessageIssue),
)
const SessionRevisionPicker = Component.lazy("SessionRevisionPicker", () =>
	loadWorkspaceSetup().then(({ SessionRevisionPicker }) => SessionRevisionPicker),
)
const SessionWorkspaceIssues = Component.lazy("SessionWorkspaceIssues", () =>
	loadWorkspaceSetup().then(({ SessionWorkspaceIssues }) => SessionWorkspaceIssues),
)
const SessionPinnedAgent = Component.lazy("SessionPinnedAgent", () =>
	loadWorkspaceSetup().then(({ SessionPinnedAgent }) => SessionPinnedAgent),
)
const SessionDraftFromWorkspace = Component.lazy("SessionDraftFromWorkspace", () =>
	import("./SessionDraftFromWorkspace.ts").then(
		({ SessionDraftFromWorkspace }) => SessionDraftFromWorkspace,
	),
)
const SessionSetupLinkError = Component.lazy("SessionSetupLinkError", () =>
	loadWorkspaceSetup().then(({ SessionSetupLinkError }) => SessionSetupLinkError),
)
const SessionOptions = Component.lazy("SessionOptions", () =>
	import("./SessionOptions.ts").then(({ SessionOptions }) => SessionOptions),
)

const wide = "@media (min-width: 56rem)"
const styles = stylex.create({
	page: { display: "grid", gap: space.lg },
	form: { maxWidth: "55rem", display: "flex", flexDirection: "column", gap: space.xl },
	surface: {
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	task: {
		display: "grid",
		gap: space.md,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
	},
	taskInput: { minHeight: { default: "5.5rem", [wide]: "7rem" } },
	options: { paddingBlock: space.sm, cursor: "pointer" },
	workspaceChoices: {
		display: "grid",
		alignItems: "start",
		gap: space.lg,
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[wide]: "repeat(2, minmax(0, 1fr))",
		},
	},
	context: {
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
		paddingTop: space.md,
	},
	contextFields: { display: "grid", gap: space.lg, minWidth: 0, paddingTop: space.md },
	actions: {
		position: "sticky",
		bottom: 0,
		zIndex: 1,
		display: "flex",
		justifyContent: "flex-end",
		alignItems: "center",
		gap: space.md,
		backgroundColor: color.background,
		borderTop: `1px solid ${color.border}`,
		paddingBlock: space.lg,
	},
	startHint: { marginInlineEnd: "auto", minWidth: 0 },
	fields: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.xl },
	choice: { minWidth: 0, display: "grid", gap: space.md },
	choiceAction: { justifySelf: "start" },
	row: { display: "flex", alignItems: "center", gap: space.md },
})

const Pin = Schema.Struct({ id: Schema.String, version: Schema.Finite })
type Search = typeof NewSessionSearch.Type
const parsePin = (id: string | undefined, rawVersion: string | undefined) => {
	if (id === undefined && rawVersion === undefined) {
		return null
	}
	const version = Number(rawVersion)
	return id === undefined ||
		id.trim() === "" ||
		!Number.isSafeInteger(version) ||
		version < 1 ||
		version > MAX_QUERY_INTEGER
		? false
		: { id, version }
}
const Kind = Schema.Literals(["agent", "environment"])
type Kind = typeof Kind.Type
const SetupTrigger = Html.ref("SessionStartForm.setupTrigger", "button")
const StartTrigger = Html.ref("SessionStartForm.startTrigger", "button")
const FirstMessageTrigger = Html.ref("SessionStartForm.firstMessageTrigger", "button")
const SavedFilesTrigger = Html.ref("SessionStartForm.savedFiles", "button")
const TaskField = Html.ref("SessionStartForm.task", "textarea")
export const ListState = Schema.Struct({
	items: Schema.Array(WorkspaceItem),
	loaded: Schema.Boolean,
	more: Schema.Boolean,
	waiting: Schema.Boolean,
	failed: Schema.NullOr(Schema.String),
})
const Choice = Schema.Struct({ id: Schema.String, name: Schema.String, version: Schema.Finite })
const draftReturn = (from: string | undefined) =>
	from?.startsWith("/files?") || from?.startsWith("/automations/") ? returnTo(from) : undefined
const sessionHref = (search: Search) => hrefWith("/sessions/new", search)
const UserMessage = Schema.Struct({
	type: Schema.Literal("user.message"),
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
})
const messageText = (message: typeof UserMessage.Type) =>
	message.content.map(({ text }) => text).join("\n")
const SessionRequest = Schema.Struct({
	agent: Schema.Struct({
		type: Schema.Literal("agent"),
		id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
		overrides: Schema.optionalKey(SessionOverrideInput),
	}),
	environment_id: Schema.optionalKey(Schema.String),
	title: Schema.NullOr(Schema.String),
	model_spend_limit_micro_usd: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_QUERY_INTEGER),
		),
	),
	initial_events: Schema.optionalKey(Schema.Array(UserMessage)),
	resources: Schema.optionalKey(Schema.Array(SessionResourceInput)),
	vault_ids: Schema.optionalKey(Schema.Array(Schema.String)),
	mcp_server_credentials: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				mcp_server_name: Schema.String,
				credential_id: Schema.String,
			}),
		),
	),
	machine_credentials: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				credential_id: Schema.String,
				env: Schema.optionalKey(Schema.String),
			}),
		),
	),
})
const StartAttempt = Schema.Struct({
	intent: Schema.String,
	body: SessionRequest,
	agentPreview: WorkspaceItem,
	key: Schema.String,
	retry: Schema.Boolean,
	refused: Schema.Boolean,
})
export type SessionStartAttempt = typeof StartAttempt.Type
const Model = Schema.Struct({
	agent: Schema.NullOr(Schema.String),
	selectedRevision: Schema.NullOr(Schema.Int),
	environment: Schema.NullOr(Schema.String),
	createdAgent: Schema.NullOr(SetupChoice),
	latestCreatedAgent: Schema.NullOr(WorkspaceItem),
	createdAgentGone: Schema.Boolean,
	createdEnvironment: Schema.NullOr(Choice),
	creatingAgent: Schema.Boolean,
	inlineSetup: Schema.NullOr(Kind),
	setupDrafts: Schema.Struct({ agent: SetupDraft, environment: SetupDraft }),
	leaving: Schema.Boolean,
	task: Schema.String,
	sourceMessage: Schema.NullOr(UserMessage),
	sourceMessageStatus: Schema.Literals([
		"idle",
		"loading",
		"empty",
		"failed",
		"signed-out",
		"images",
	]),
	title: Schema.String,
	spendLimit: Schema.String,
	optionsOpen: Schema.Boolean,
	contextOpen: Schema.NullOr(Schema.Boolean),
	overrides: SessionOverrideDraft,
	workspace: Workspace,
	filePath: Schema.NullOr(Schema.Struct({ id: Schema.String, value: Schema.String })),
	choosingFile: Schema.Boolean,
	retried: Schema.Boolean,
	uploadBlocked: Schema.Boolean,
	attachmentRecovery: AttachmentRecovery,
	saving: Schema.Boolean,
	signInRequired: Schema.Boolean,
	attempt: Schema.NullOr(StartAttempt),
	error: Schema.NullOr(Schema.String),
	errorCode: Schema.NullOr(Schema.String),
})
type Model = typeof Model.Type
export const DraftAccess = Schema.Literals(["blocked", "draft", "write"])
const Props = Schema.Struct({
	search: NewSessionSearch,
	reused: Schema.NullOr(Schema.Struct({ spendLimit: Schema.String, workspace: Workspace })),
	pin: Schema.NullOr(Pin),
	artifact: Schema.NullOr(Pin),
	testAccounts: SessionTestAccounts,
	access: DraftAccess,
	agents: ListState,
	environments: ListState,
})
type Props = typeof Props.Type
const Message = UiSchema.TaggedEnum({
	ChangedChoice: { kind: Kind, id: Schema.String },
	ChangedRevision: { version: Schema.Int },
	OpenedSetup: { kind: Kind },
	CancelledSetup: { kind: Kind },
	StartSetup: { kind: Kind },
	RefusedSetup: { kind: Kind },
	SetupSelected: { kind: Kind, choice: SetupChoice },
	SetupDraftChanged: { kind: Kind, state: SetupDraft },
	AgentObserved: {},
	AgentListed: { item: WorkspaceItem },
	RetryList: { kind: Kind },
	MoreList: { kind: Kind },
	ChangedTask: { value: Schema.String },
	UseFirstMessage: {},
	SourceMessageLoaded: { message: Schema.NullOr(UserMessage), omittedImages: Schema.Boolean },
	SourceMessageFailed: { signedOut: Schema.Boolean },
	ChangedTitle: { value: Schema.String },
	ChangedSpendLimit: { value: Schema.String },
	ToggledOptions: { open: Schema.Boolean },
	ToggledContext: { open: Schema.Boolean },
	ChangedOverride: SessionOverrideChange,
	ReplaceWorkspace: { workspace: Workspace },
	AddedResource: { kind: AddKind },
	ChangedResource: { row: ResourceRow },
	RemovedResource: { key: Schema.String },
	RetryMounts: {},
	RetryAgent: {},
	RetryEnvironment: {},
	OpenMemory: {},
	ToggleFiles: {},
	FileSelected: { id: Schema.String, fromPicker: Schema.optional(Schema.Boolean) },
	UploadBlocked: { blocked: Schema.Boolean },
	AttachmentSignInRequired: { key: Schema.String },
	AttachmentAuthenticated: {},
	DismissAttachmentSignIn: {},
	RetryCredentials: {},
	RetryVaults: {},
	RetryRules: {},
	MoreVaults: {},
	Submit: {},
	Authenticated: {},
	Saved: { id: Schema.String },
	MountsChanged: {},
	Failed: {
		message: Schema.String,
		code: Schema.NullOr(Schema.String),
		status: Schema.Finite,
		signedOut: Schema.Boolean,
		clear: Schema.Boolean,
	},
})
const ListEvent = UiSchema.TaggedEnum({ More: { kind: Kind }, Retry: { kind: Kind } })

class ReadSourceMessage extends Command.Service<ReadSourceMessage>()(
	"dashboard/ReadSourceMessage",
	{
		args: { id: Schema.String },
		success: Message,
		mode: "switch",
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				return await (await import("../session-workspace-copy.ts")).readSourceMessage(id, signal)
			} catch {
				return Message.SourceMessageFailed({ signedOut: false })
			}
		}),
	)
}

class StartSession extends Command.Service<StartSession>()("dashboard/StartSession", {
	args: StartAttempt,
	success: Message,
	invalidates: () => [SessionsChanged],
}) {
	static readonly layer = this.toLayer((attempt) =>
		Effect.tryPromise({
			try: () => import("./session-start.ts"),
			catch: () =>
				Message.Failed({
					message: "Could not load Session setup. Try again.",
					code: null,
					status: 0,
					signedOut: false,
					clear: false,
				}),
		}).pipe(
			Effect.matchEffect({
				onFailure: Effect.succeed,
				onSuccess: ({ startSession }) => startSession(attempt),
			}),
		),
	)
}

const previewItem = ({ id, name, version }: typeof Choice.Type, model?: string): WorkspaceItem => ({
	id,
	name,
	version,
	archived: false,
	...(model === undefined ? {} : { model }),
})
const withPreview = (list: ReadonlyArray<WorkspaceItem>, created: typeof Choice.Type | null) =>
	created === null || list.some(({ id }) => id === created.id)
		? list
		: [...list, previewItem(created)]
const attachment = (fileId: string, mountPath = ""): ResourceRow => ({
	type: "file",
	key: fileId,
	fileId,
	mountPath,
})
const initialWorkspace = (
	artifact: typeof Pin.Type | null,
	store: string | undefined,
	asSkill: boolean,
): Workspace => {
	const resources: Array<ResourceRow> = []
	if (artifact !== null) {
		const reference = {
			key: `artifact-${artifact.id}`,
			artifactId: artifact.id,
			version: String(artifact.version),
		}
		resources.push(
			asSkill ? { ...reference, type: "skill" } : { ...reference, type: "artifact", mountPath: "" },
		)
	}
	if (store !== undefined && store !== "") {
		resources.push(memoryStoreMount(store))
	}
	return { ...emptyWorkspace, resources }
}
const startingWorkspace = (props: Props): Workspace =>
	props.reused?.workspace ?? {
		...initialWorkspace(
			props.artifact,
			props.search.memory_store,
			props.search.artifact_use === "skill",
		),
		explicit: Object.fromEntries(
			props.testAccounts.map(({ server, ...account }) => [server, account]),
		),
	}
const resourcesOf = (model: Model, search: Search) =>
	search.file === undefined || search.file === ""
		? model.workspace.resources
		: [
				...model.workspace.resources.filter(({ key }) => key !== search.file),
				attachment(search.file, model.filePath?.id === search.file ? model.filePath.value : ""),
			]
const singleChoice = ({ items, more, waiting, failed }: typeof ListState.Type) =>
	!more && !waiting && failed === null && items.length === 1 ? items[0]?.id : undefined
const isEmpty = ({ items, loaded, more, failed }: typeof ListState.Type) =>
	loaded && !more && failed === null && items.length === 0
const startingAgent = (props: Props) =>
	props.pin?.id ?? props.search.agent ?? singleChoice(props.agents)
const agentIdOf = (model: Model, props: Props) => model.agent ?? startingAgent(props) ?? ""
const environmentIdOf = (model: Model, props: Props) =>
	model.environment ?? singleChoice(props.environments) ?? ""
const draftKey = "session-draft"
const draftSaving = (model: Model) =>
	model.saving ||
	model.uploadBlocked ||
	model.setupDrafts.agent === "saving" ||
	model.setupDrafts.environment === "saving"
const sameWorkspace = Schema.toEquivalence(Workspace)
const sameOverrides = Schema.toEquivalence(SessionOverrideDraft)
const draftEdited = (model: Model, props: Props) =>
	draftSaving(model) ||
	model.attempt !== null ||
	model.setupDrafts.agent === "edited" ||
	model.setupDrafts.environment === "edited" ||
	model.task !== "" ||
	model.sourceMessage !== null ||
	model.title !== "" ||
	model.spendLimit !== (props.reused?.spendLimit ?? "") ||
	(model.agent !== null && model.agent !== startingAgent(props)) ||
	model.selectedRevision !== null ||
	(model.environment !== null &&
		model.environment !== (props.search.environment || singleChoice(props.environments))) ||
	(model.filePath?.value ?? "") !== "" ||
	!sameOverrides(model.overrides, emptySessionOverrides) ||
	!sameWorkspace(model.workspace, startingWorkspace(props))
const checkedEnvironment = (model: Model, props: Props) => {
	const id = model.environment
	return id &&
		(id === props.search.environment ||
			id === model.createdEnvironment?.id ||
			!props.environments.items.some((item) => item.id === id))
		? id
		: undefined
}
const reloadAgent = (id: string, version?: number) => [
	RefreshAgent.make({ id }),
	...(version === undefined ? [] : [RefreshAgent.make({ id, version })]),
]
const reloadEnvironment = (environmentId: string) =>
	ReloadWorkspaceItems.make({ kind: "environments", environmentId })
const revisionOf = (model: Model, props: Props) =>
	props.pin !== null && props.pin.id === agentIdOf(model, props)
		? (model.selectedRevision ?? props.pin.version)
		: undefined
const selectedAgentKey = (model: Model, props: Props) => {
	const id = agentIdOf(model, props)
	const version = revisionOf(model, props)
	return id === "" ? undefined : { id, ...(version === undefined ? {} : { version }) }
}
const selectedAgent = (
	model: Model,
	props: Props,
	query: Component.QueryResultOf<Component.QueryOne<typeof GetAgent>>,
) => {
	const id = agentIdOf(model, props)
	const created = model.createdAgent?.id === id ? model.createdAgent : null
	return valueOf(query) ?? (created !== null && !model.createdAgentGone ? created.agent : undefined)
}

const sessionState = (
	model: Model,
	props: Props,
	queries: {
		readonly agent: Component.QueryResultOf<Component.QueryOne<typeof GetAgent>>
		readonly owner: Component.QueryResultOf<Component.QueryOne<typeof GetAgent>>
		readonly experiment: Component.QueryResultOf<Component.QueryOne<typeof GetRunningExperiment>>
		readonly mounts: Component.QueryResultOf<Component.QueryOne<typeof GetMountChecks>>
		readonly rules: Component.QueryResultOf<Component.QueryOne<typeof LoadWorkspaceRules>>
		readonly environment: Component.QueryResultOf<
			Component.QueryOne<typeof GetWorkspaceEnvironment>
		>
		readonly credentials: Component.QueryResultOf<
			Component.QueryOne<typeof CheckWorkspaceCredentials>
		>
	},
) => {
	const agentId = agentIdOf(model, props)
	const environmentId = environmentIdOf(model, props)
	const agent = selectedAgent(model, props, queries.agent)
	const pinned = props.pin?.id === agentId
	const owner = valueOf(queries.owner)
	const ownerGone =
		errorOf(queries.agent)?.unavailable === true ||
		(model.createdAgent?.id === agentId && model.createdAgentGone) ||
		(pinned &&
			(errorOf(queries.owner)?.unavailable === true ||
				(owner !== undefined && owner.archived_at !== null)))
	const checking =
		queries.agent.waiting ||
		queries.experiment.waiting ||
		(pinned && (queries.owner.waiting || owner === undefined))
	const experiment = pinned ? null : (valueOf(queries.experiment) ?? null)
	const resources = resourcesOf(model, props.search)
	const credentials = valueOf(queries.credentials) ?? uncheckedCredentials
	const { rules, failed, waiting, mounts, machine } = checkWorkspace(
		{ ...model.workspace, resources },
		credentials.items,
		queries,
	)
	const environments = environmentOptions(
		props,
		model,
		valueOf(queries.environment),
		errorOf(queries.environment)?.unavailable === true,
	)
	const environment = chosenItem(environments, environmentId)
	const { workspace } = model
	const checkingCredentials =
		(workspace.vaultIds.length > 0 || Object.keys(workspace.explicit).length > 0) &&
		(queries.credentials.waiting || valueOf(queries.credentials) === undefined)
	const task = model.task.trim() === "" ? undefined : model.task
	const sourceMessage = model.sourceMessage
	const firstMessage: typeof UserMessage.Type | undefined =
		sourceMessage !== null && model.task === messageText(sourceMessage)
			? sourceMessage
			: task === undefined
				? undefined
				: { type: "user.message", content: [{ type: "text", text: task }] }
	const title = model.title.trim() || null
	const spendLimit = parseModelSpendLimit(model.spendLimit)
	const overrides = sessionOverrideInput(model.overrides)
	const overrideError = sessionOverrideError(model.overrides)
	const intent = JSON.stringify({
		agentId,
		revision: revisionOf(model, props),
		environmentId,
		firstMessage,
		title,
		spendLimit,
		overrides,
		// Rows without their rules still differ from a start that had none.
		mounts: resources.map((row) => (rules === undefined ? row.key : rules.resourceIdentity(row))),
		vaultIds: workspace.vaultIds,
		explicit: workspace.explicit,
		forMachine: workspace.forMachine,
		machine: workspace.machine,
	})
	const noAgent = ownerGone || (agent !== undefined && agent.archived_at !== null)
	const listed = model.latestCreatedAgent
	const agentPreview =
		agent === undefined || noAgent
			? undefined
			: listed?.id === agentId && listed.version !== null && listed.version > agent.version
				? listed
				: previewItem(agent, agent.model.id)
	const agentVersion = agentPreview?.version ?? null
	const retry =
		model.attempt?.intent === intent &&
		model.attempt.retry &&
		!(model.attempt.refused && (noAgent || environment === undefined))
			? model.attempt
			: null
	// Without an environment_id the API runs the session in the workspace's default environment, and makes it if needed.
	// A repeated start stays without one, though the first may have made it.
	const usesDefault =
		environmentId === "" &&
		(isEmpty(props.environments) || (retry !== null && retry.body.environment_id === undefined))
	const environmentReady = environment !== undefined || (usesDefault && !props.environments.waiting)
	const credentialProblem = credentialsProblem(credentials)
	const availableServers = new Set(findServers(agent).map(({ name }) => name))
	const unboundServers =
		agent === undefined
			? []
			: Object.keys(workspace.explicit).filter((name) => !availableServers.has(name))
	const taskError = lengthError(task, MAX_MESSAGE_TEXT_LENGTH)
	const titleError = lengthError(title, MAX_TITLE_LENGTH)
	const validAgent =
		agent !== undefined &&
		!noAgent &&
		(!checking || (model.createdAgent?.agent !== undefined && model.createdAgent.id === agentId)) &&
		((workspace.vaultIds.length === 0 && overrides === undefined) || agentVersion === agent.version)
	const validCredentials =
		!credentialProblem.failed &&
		!credentialProblem.gone &&
		unboundServers.length === 0 &&
		!checkingCredentials &&
		(!workspace.forMachine || (!machine.invalid && machine.gone.length === 0))
	const ready = validAgent && environmentReady && mounts.valid && validCredentials
	const resourceInputs =
		rules !== undefined && resources.length > 0 && (ready || retry !== null)
			? { resources: resources.map(rules.resourceBody) }
			: {}
	const request: typeof SessionRequest.Type | undefined =
		!ready || agent === undefined || agentVersion === null
			? undefined
			: {
					agent: {
						type: "agent",
						id: agent.id,
						// Without a version, an experiment decides which one the session gets, also one this form could not read.
						...(experiment === null && (pinned || errorOf(queries.experiment) === undefined)
							? { version: agentVersion }
							: {}),
						...(overrides === undefined ? {} : { overrides }),
					},
					...(usesDefault ? {} : { environment_id: environmentId }),
					title,
					...(spendLimit === undefined || spendLimit === null
						? {}
						: { model_spend_limit_micro_usd: spendLimit }),
					...(firstMessage === undefined ? {} : { initial_events: [firstMessage] }),
					...resourceInputs,
					...rules?.workspaceBindings(
						findServers(agent),
						workspace.vaultIds,
						workspace.explicit,
						credentials.items,
					),
					...(workspace.forMachine && machine.bindings.length > 0
						? { machine_credentials: machine.bindings }
						: {}),
				}
	const startIssue = (): SessionStartIssue | null => {
		if (model.uploadBlocked) {
			return "attachment"
		}
		if (model.sourceMessageStatus === "loading") {
			return "checking"
		}
		if (taskError !== undefined) {
			return "task"
		}
		if (titleError !== undefined || overrideError !== null || spendLimit === undefined) {
			return "options"
		}
		if (retry !== null || request !== undefined) {
			return null
		}
		if (!validAgent || agentVersion === null) {
			return props.agents.waiting || queries.agent.waiting || queries.owner.waiting
				? "checking"
				: "agent"
		}
		if (!environmentReady) {
			return props.environments.waiting || queries.environment.waiting ? "checking" : "environment"
		}
		if (!mounts.valid) {
			return waiting ? "checking" : "resources"
		}
		return waiting || queries.credentials.waiting ? "checking" : "credentials"
	}
	const issue = startIssue()
	return {
		agent,
		agentId,
		ownerGone,
		checking,
		experiment,
		resources,
		resourceInputs,
		mounts,
		credentials,
		checkingCredentials,
		environments,
		usesDefault,
		request,
		agentPreview,
		retry,
		intent,
		taskError,
		titleError,
		overrideError,
		customized: overrides !== undefined,
		spendLimit,
		credentialProblem,
		unboundServers,
		issue,
		rulesFailed: failed,
		canStart: issue === null,
	}
}

const environmentOptions = (
	props: Props,
	model: Model,
	confirmed: WorkspaceItem | undefined,
	gone: boolean,
) => {
	const { items } = props.environments
	const id = checkedEnvironment(model, props)
	if (id === undefined) {
		return items
	}
	const created = model.createdEnvironment?.id === id ? model.createdEnvironment : null
	if (gone || confirmed?.archived === true || (confirmed === undefined && created === null)) {
		return items.filter((item) => item.id !== id)
	}
	return confirmed === undefined
		? withPreview(items, created)
		: items.some((item) => item.id === id)
			? items
			: [...items, confirmed]
}

const SessionForm = Html.component({
	name: "SessionStartForm",
	props: Props,
	model: Model,
	message: Message,
	events: ListEvent,
	restore: false,
	queries: {
		agent: {
			query: GetAgent,
			args: ({ model, props }) => selectedAgentKey(model, props),
			dropPrevious: true,
			onChange: () => Message.AgentObserved(),
		},
		owner: {
			query: GetAgent,
			args: ({ model, props }) =>
				props.pin === null || agentIdOf(model, props) !== props.pin.id
					? undefined
					: { id: props.pin.id },
			dropPrevious: true,
		},
		experiment: {
			query: GetRunningExperiment,
			args: ({ model, props }) => {
				const id = agentIdOf(model, props)
				return id === "" ||
					id === props.pin?.id ||
					id === model.createdAgent?.id ||
					props.agents.items.find((item) => item.id === id)?.version === 1
					? undefined
					: { id }
			},
			dropPrevious: true,
		},
		mounts: {
			query: GetMountChecks,
			args: ({ model, props }) => {
				const args = mountArgs(resourcesOf(model, props.search))
				return args.refs.length > 0 ? args : undefined
			},
			dropPrevious: true,
		},
		rules: {
			query: LoadWorkspaceRules,
			args: ({ model, props }) =>
				needsRules({ ...model.workspace, resources: resourcesOf(model, props.search) })
					? {}
					: undefined,
		},
		environment: {
			query: GetWorkspaceEnvironment,
			args: ({ model, props }) => {
				const id = checkedEnvironment(model, props)
				return id === undefined ? undefined : { id }
			},
			dropPrevious: true,
		},
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model: { workspace }, queries }) =>
				findServers(valueOf(queries.agent)).length > 0 ||
				workspace.forMachine ||
				workspace.vaultIds.length > 0
					? { kind: "vaults" as const }
					: undefined,
		},
		credentials: {
			query: CheckWorkspaceCredentials,
			args: ({ model: { workspace }, queries }) =>
				workspace.vaultIds.length > 0 || Object.keys(workspace.explicit).length > 0
					? credentialKey(workspace, valueOf(queries.agent))
					: undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			agent: null,
			selectedRevision: null,
			environment: props.search.environment || null,
			createdAgent: null,
			latestCreatedAgent: null,
			createdAgentGone: false,
			createdEnvironment: null,
			creatingAgent: false,
			inlineSetup: null,
			setupDrafts: { agent: "clean", environment: "clean" },
			leaving: false,
			task: "",
			sourceMessage: null,
			sourceMessageStatus: "idle",
			title: "",
			spendLimit: props.reused?.spendLimit ?? "",
			optionsOpen: false,
			contextOpen: null,
			retried: false,
			overrides: emptySessionOverrides,
			workspace: startingWorkspace(props),
			filePath: null,
			choosingFile: false,
			uploadBlocked: false,
			attachmentRecovery: null,
			saving: false,
			signInRequired: false,
			attempt: null,
			error: null,
			errorCode: null,
		}),
		subscriptions: ({ model, props }) => {
			const item = props.agents.items.find(({ id }) => id === model.createdAgent?.id)
			return [
				!model.leaving &&
					draftEdited(model, props) &&
					holdDraft(draftKey, { resource: "session", saving: draftSaving(model) }),
				item !== undefined &&
					Subscription.make("listed-created-agent", [item.id, item.version, item.name], () =>
						Stream.make(Message.AgentListed({ item })),
					),
			]
		},
		update: {
			SetupDraftChanged: ($, { kind, state }) =>
				$.model.setupDrafts[kind] === state
					? $.model
					: $.evolve({ setupDrafts: { ...$.model.setupDrafts, [kind]: state } }),
			AgentObserved: ($) => {
				if ($.model.createdAgent?.id !== agentIdOf($.model, $.props)) {
					return $.model
				}
				const result = $.queries.agent
				const agent = valueOf(result)
				if (
					errorOf(result)?.unavailable === true ||
					(agent !== undefined && agent.archived_at !== null)
				) {
					return $.evolve({ createdAgentGone: true })
				}
				return result._tag === "Success" && !result.waiting && agent !== undefined
					? $.evolve({
							createdAgentGone: false,
							createdAgent: { id: agent.id, name: agent.name, version: agent.version, agent },
						})
					: $.model
			},
			AgentListed: ($, { item }) =>
				item.id === $.model.createdAgent?.id &&
				(item.version ?? 0) > ($.model.latestCreatedAgent?.version ?? 0)
					? $.evolve({ latestCreatedAgent: item })
					: $.model,
			ChangedChoice: ($, { kind, id }) =>
				kind === "agent"
					? $.evolve({
							agent: id,
							selectedRevision:
								id === agentIdOf($.model, $.props) ? $.model.selectedRevision : null,
							overrides:
								id === agentIdOf($.model, $.props) ? $.model.overrides : emptySessionOverrides,
							workspace: { ...emptyWorkspace, resources: $.model.workspace.resources },
						})
					: $.evolve({ environment: id }),
			ChangedRevision: ($, { version }) => {
				const { model, props, queries } = $
				const current = revisionOf(model, props)
				const latest = valueOf(queries.owner)
				if (
					props.reused === null ||
					props.pin === null ||
					current === undefined ||
					model.saving ||
					version === current ||
					(version !== props.pin.version &&
						(latest?.archived_at !== null || latest.version !== version))
				) {
					return model
				}
				return $.evolve({
					selectedRevision: version === props.pin.version ? null : version,
					overrides: emptySessionOverrides,
					workspace: { ...emptyWorkspace, resources: model.workspace.resources },
				})
			},
			OpenedSetup: ($, { kind }) => $.evolve({ inlineSetup: kind }),
			CancelledSetup: ($, { kind }) =>
				$.evolve({
					inlineSetup: null,
					setupDrafts: { ...$.model.setupDrafts, [kind]: "clean" },
					...(kind === "agent" ? { creatingAgent: false } : {}),
				}).run(HtmlCommand.focus(SetupTrigger.at(kind), () => Component.noop)),
			StartSetup: ($, { kind }) => (kind === "agent" ? $.evolve({ creatingAgent: true }) : $.model),
			RefusedSetup: ($, { kind }) =>
				kind === "agent" ? $.evolve({ creatingAgent: false }) : $.model,
			SetupSelected: ($, { kind, choice }) => {
				const inline = $.model.inlineSetup === kind
				const inlineSetup = inline ? null : $.model.inlineSetup
				const selected =
					kind === "agent"
						? $.evolve({
								creatingAgent: false,
								setupDrafts: { ...$.model.setupDrafts, agent: "clean" },
								createdAgent: choice,
								latestCreatedAgent: null,
								createdAgentGone: false,
								agent: choice.id,
								selectedRevision: null,
								overrides: emptySessionOverrides,
								workspace: { ...emptyWorkspace, resources: $.model.workspace.resources },
								inlineSetup,
							})
						: $.evolve({
								setupDrafts: { ...$.model.setupDrafts, environment: "clean" },
								createdEnvironment: choice,
								environment: choice.id,
								inlineSetup,
							})
				return inline ? selected.run(focusWhenLost(SetupTrigger.at(kind))) : selected
			},
			RetryList: ($, { kind }) => $.emit(ListEvent.Retry({ kind })),
			MoreList: ($, { kind }) => $.emit(ListEvent.More({ kind })),
			ChangedTask: ($, { value }) => $.evolve({ task: value, sourceMessageStatus: "idle" }),
			UseFirstMessage: ($) => {
				const { model, props } = $
				const source = props.search.from_session
				return !source ||
					model.task !== "" ||
					model.saving ||
					model.sourceMessageStatus === "loading"
					? model
					: $.evolve({ sourceMessageStatus: "loading" }).run(ReadSourceMessage.make({ id: source }))
			},
			SourceMessageLoaded: ($, { message, omittedImages }) => {
				if ($.model.sourceMessageStatus !== "loading") {
					return $.model
				}
				return message === null
					? $.evolve({ sourceMessageStatus: omittedImages ? "images" : "empty" })
					: $.evolve({
							task: messageText(message),
							sourceMessage: message,
							sourceMessageStatus: omittedImages ? "images" : "idle",
						}).run(focusWhenLost(TaskField))
			},
			SourceMessageFailed: ($, { signedOut }) =>
				$.model.sourceMessageStatus !== "loading"
					? $.model
					: $.evolve({
							sourceMessageStatus: signedOut ? "signed-out" : "failed",
							signInRequired: signedOut,
						}),
			ChangedTitle: ($, { value }) => $.evolve({ title: value }),
			ChangedSpendLimit: ($, { value }) => $.evolve({ spendLimit: value }),
			ToggledOptions: ($, { open }) => $.evolve({ optionsOpen: open }),
			ToggledContext: ($, { open }) => $.evolve({ contextOpen: open }),
			ChangedOverride: ($, { changes }) =>
				$.evolve({ overrides: { ...$.model.overrides, ...changes } }),
			ReplaceWorkspace: ($, { workspace }) => $.evolve({ workspace }),
			AddedResource: ($, { kind }) =>
				$.evolve({
					workspace: {
						...$.model.workspace,
						resources: [
							...$.model.workspace.resources,
							{ ...emptyDraft(kind), key: newIdempotencyKey() },
						],
					},
				}),
			ChangedResource: ($, { row }) =>
				row.type === "file" && row.fileId === $.props.search.file
					? $.evolve({ filePath: { id: row.fileId, value: row.mountPath } })
					: $.evolve({
							workspace: {
								...$.model.workspace,
								resources: $.model.workspace.resources.map((item) =>
									item.key === row.key ? row : item,
								),
							},
						}),
			RemovedResource: ($, { key }) => {
				const { search } = $.props
				return key === search.file
					? $.evolve({ filePath: null }).run(
							Router.patchSearch(
								DashboardRoute,
								{ _tag: "NewSession", params: {}, search },
								{ file: undefined },
							).pipe(Command.asNoop),
						)
					: $.evolve({
							workspace: {
								...$.model.workspace,
								resources: $.model.workspace.resources.filter((item) => item.key !== key),
							},
						})
			},
			RetryMounts: ($) =>
				$.run(ReloadMountChecks.make(mountArgs(resourcesOf($.model, $.props.search)))),
			RetryAgent: ($) => {
				const key = selectedAgentKey($.model, $.props)
				return key === undefined ? $.model : $.run(...reloadAgent(key.id, key.version))
			},
			RetryEnvironment: ($) => {
				const id = checkedEnvironment($.model, $.props)
				return id === undefined ? $.model : $.run(reloadEnvironment(id))
			},
			OpenMemory: ($) => $.run(Navigate.make({ href: "/memory-stores/new" })),
			ToggleFiles: ($) => $.evolve({ choosingFile: !$.model.choosingFile }),
			FileSelected: ($, { id, fromPicker }) => {
				const selected = $.evolve({
					...(fromPicker ? {} : { uploadBlocked: false, attachmentRecovery: null }),
					choosingFile: false,
					workspace: {
						...$.model.workspace,
						resources: resourcesOf($.model, $.props.search).some(({ key }) => id === key)
							? $.model.workspace.resources
							: [...$.model.workspace.resources, attachment(id)],
					},
				})
				return fromPicker
					? selected.run(HtmlCommand.focus(SavedFilesTrigger, () => Component.noop))
					: selected
			},
			UploadBlocked: ($, { blocked }) =>
				$.evolve({
					uploadBlocked: blocked,
					attachmentRecovery: blocked ? $.model.attachmentRecovery : null,
				}),
			AttachmentSignInRequired: ($, { key }) =>
				$.evolve({ attachmentRecovery: { key, phase: "sign-in" } }),
			AttachmentAuthenticated: ($) => {
				const agent = selectedAgentKey($.model, $.props)
				const environment = checkedEnvironment($.model, $.props)
				return $.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "ready"),
				}).run(
					ReloadWorkspaceItems.make({ kind: "agents" }),
					ReloadWorkspaceItems.make({ kind: "environments" }),
					...(agent === undefined ? [] : reloadAgent(agent.id, agent.version)),
					...(environment === undefined ? [] : [reloadEnvironment(environment)]),
				)
			},
			DismissAttachmentSignIn: ($) =>
				$.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "dismissed"),
				}),
			MoreVaults: ($) => $.loadMore("vaults"),
			RetryRules: ($) => $.evolve({ retried: true }).run(RetryWorkspaceRules.make()),
			RetryVaults: ($) =>
				valueOf($.queries.vaults)?.more._tag === "Failed"
					? $.loadMore("vaults")
					: $.run(ReloadWorkspaceItems.make({ kind: "vaults" as const })),
			RetryCredentials: ($) =>
				$.run(
					ReloadWorkspaceCredentials.make(
						credentialKey($.model.workspace, valueOf($.queries.agent)),
					),
				),
			Submit: ($) => {
				const { model, props, queries } = $
				if (props.access !== "write" || model.saving || model.signInRequired) {
					return model
				}
				const info = sessionState(model, props, queries)
				if (!info.canStart) {
					return model
				}
				const key = model.attempt?.intent === info.intent ? model.attempt.key : newIdempotencyKey()
				const attempt =
					info.retry === null
						? info.request === undefined || info.agentPreview === undefined
							? null
							: {
									key,
									intent: info.intent,
									body: info.request,
									agentPreview: info.agentPreview,
									retry: false,
									refused: false,
								}
						: { ...info.retry, body: { ...info.retry.body, ...info.resourceInputs } }
				if (attempt === null) {
					return model
				}
				return $.evolve({
					agent: attempt.body.agent.id,
					environment: attempt.body.environment_id ?? "",
					saving: true,
					attempt,
					error: null,
					errorCode: null,
				}).run(StartSession.make(attempt))
			},
			Saved: ($, { id }) =>
				$.evolve({ saving: false, leaving: true }).run(
					AfterSave.make({
						key: draftKey,
						href: hrefWith(`/sessions/${encodeURIComponent(id)}`, {
							from: draftReturn($.props.search.from),
						}),
					}),
				),
			Authenticated: ($) => {
				if ($.model.sourceMessageStatus === "signed-out") {
					return $.evolve({ signInRequired: false, sourceMessageStatus: "idle" }).run(
						HtmlCommand.focus(FirstMessageTrigger, () => Component.noop),
					)
				}
				return $.evolve({ signInRequired: false }).run(
					HtmlCommand.focus(StartTrigger, () => Component.noop),
				)
			},
			MountsChanged: ($) =>
				$.evolve({
					saving: false,
					attempt: null,
					error: "Could not confirm the current skill version.",
				}).run(ReloadMountChecks.make(mountArgs(resourcesOf($.model, $.props.search)))),
			Failed: ($, { message, code, status, signedOut, clear }) => {
				if (signedOut) {
					return $.evolve({ saving: false, signInRequired: true })
				}
				const before = $.model.attempt
				const attempt =
					clear || before === null
						? null
						: {
								...before,
								retry: before.retry || status === 0 || status >= 500,
								refused: before.refused || status === 409,
							}
				const next = $.evolve({
					saving: false,
					error: message,
					errorCode: code,
					attempt,
					environment: attempt?.retry === true ? $.model.environment : $.model.environment || null,
				})
				if (status !== 404 && status !== 409) {
					return next
				}
				const id = agentIdOf($.model, $.props)
				const environment = checkedEnvironment($.model, $.props)
				return next.run(
					ReloadWorkspaceItems.make({ kind: "environments" as const }),
					ReloadWorkspaceItems.make({ kind: "agents" as const }),
					ReloadMountChecks.make(mountArgs(resourcesOf($.model, $.props.search))),
					...(id === "" ? [] : [RefreshAgent.make({ id })]),
					...(environment === undefined ? [] : [reloadEnvironment(environment)]),
				)
			},
		},
		view: (h, model) => {
			if (model.signInRequired) {
				return h.div.attrs(sx(styles.form)).children(
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "sign-in",
							description:
								model.sourceMessageStatus === "signed-out"
									? "Your draft is still here. After signing in, select Use first message again."
									: "Your draft is still here. After signing in, select Start session to continue.",
						},
						onEmit: { Authenticated: () => Message.Authenticated() },
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
				)
			}
			const { props, queries } = h
			const info = sessionState(model, props, queries)
			const {
				agent: current,
				agentId: id,
				ownerGone,
				checking,
				resources,
				mounts,
				credentials,
				checkingCredentials,
				environments,
			} = info
			const vaults = valueOf(queries.vaults)
			const servers = findServers(current)
			const agentItems = withPreview(props.agents.items, model.createdAgent).filter(
				(item) =>
					item.id !== id || (!ownerGone && (current === undefined || current.archived_at === null)),
			)
			const preview = info.retry?.agentPreview ?? info.agentPreview
			const pin = selectedAgentKey(model, props)
			const revision =
				pin?.version !== undefined && preview?.id === pin.id && preview.version === pin.version
					? { id: pin.id, version: pin.version, label: `${preview.name} v${pin.version}` }
					: undefined
			const selectedVersion = revisionOf(model, props)
			const originalVersion = props.reused === null ? undefined : props.pin?.version
			const owner = valueOf(queries.owner)
			const latestVersion = owner?.archived_at === null ? owner.version : undefined
			const agents =
				preview === undefined
					? agentItems
					: [preview, ...agentItems.filter((item) => item.id !== id)]
			const needsAgent =
				model.creatingAgent ||
				model.setupDrafts.agent !== "clean" ||
				(id === "" && agents.length === 0 && props.agents.loaded && !props.agents.more)
			const setup = model.inlineSetup ?? (needsAgent && info.retry === null ? "agent" : null)
			const agentError = errorOf(queries.agent) ?? errorOf(queries.owner)
			const checkingAgent = checking && !ownerGone && agentError === undefined
			const agentErrorMessage = ownerGone
				? "This Agent is no longer available."
				: "Could not check this Agent."
			const environmentError = errorOf(queries.environment)
			const selection = {
				agent: {
					checking: checkingAgent,
					error: agentError === undefined ? undefined : agentErrorMessage,
					retry: Message.RetryAgent(),
					pinnedVersion: selectedVersion,
				},
				environment:
					checkedEnvironment(model, props) === undefined
						? undefined
						: {
								checking: queries.environment.waiting,
								error:
									environmentError?.unavailable === false ? environmentError.message : undefined,
								retry: Message.RetryEnvironment(),
							},
			}
			const selectedError = credentialErrorFor(model.error, model.errorCode, servers)
			const workspaceError = selectedError === undefined ? model.error : null
			const blocked = props.access === "blocked" || model.saving
			const issue = blocked || info.rulesFailed ? null : info.issue
			const contextOpen =
				model.contextOpen ??
				(resources.length > 0 ||
					servers.length > 0 ||
					model.workspace.forMachine ||
					model.workspace.vaultIds.length > 0)
			const optionsSummary =
				info.titleError ??
				info.overrideError ??
				(info.spendLimit === undefined
					? "Enter a valid spend limit"
					: info.spendLimit === null
						? info.customized
							? "Custom Agent settings"
							: null
						: `Limit ${usd(info.spendLimit)}`)
			const choice = (
				kind: Kind,
				items: ReadonlyArray<WorkspaceItem>,
				value: string,
				list: typeof ListState.Type,
			) =>
				h.div.attrs(sx(styles.choice)).children(
					workspaceChoice(
						h,
						FindWorkspace,
						kind,
						items,
						value,
						{
							...list,
							error: list.failed ?? undefined,
							...(kind === "environment" && info.usesDefault ? { none: "Workspace default" } : {}),
						},
						{
							select: (id) => Message.ChangedChoice({ kind, id }),
							more: Message.MoreList({ kind }),
							retry: Message.RetryList({ kind }),
						},
						selection[kind],
					),
					kind === "agent" &&
						originalVersion !== undefined &&
						selectedVersion !== undefined &&
						(selectedVersion !== originalVersion ||
							(latestVersion !== undefined && latestVersion !== originalVersion))
						? SessionRevisionPicker(h, {
								props: {
									original: originalVersion,
									selected: selectedVersion,
									latest: latestVersion ?? null,
									disabled: blocked,
								},
								onEmit: { ChangedRevision: Message.ChangedRevision },
							})
						: null,
					kind === "environment" && info.usesDefault
						? h.p.attrs(sx(ui.hint)).children("Runs in the workspace’s default environment.")
						: null,
					kind === "agent" && info.experiment !== null
						? h.p
								.attrs(sx(ui.hint))
								.children(
									`Experiment running: this session gets v${info.experiment.candidate} or v${info.experiment.baseline}.`,
								)
						: null,
					Button(h, { type: "button", variant: "outline", size: "sm", style: styles.choiceAction })
						.ref(SetupTrigger.at(kind))
						.on("click", Message.OpenedSetup({ kind }))
						.children(`New ${kind}`),
				)
			const setupChoice = (kind: Kind) => {
				const optional = model.inlineSetup === kind
				const otherCreated = kind === "agent" ? model.createdEnvironment : model.createdAgent
				return SessionResourceSetup(h, {
					key: kind,
					props: {
						kind,
						optional,
						focusNext: !optional && otherCreated !== null,
					},
					onEmit: {
						Started: ({ kind }) => Message.StartSetup({ kind }),
						Refused: ({ kind }) => Message.RefusedSetup({ kind }),
						Selected: ({ kind, choice }) => Message.SetupSelected({ kind, choice }),
						Cancelled: ({ kind }) => Message.CancelledSetup({ kind }),
						DraftChanged: Message.SetupDraftChanged,
					},
				})
			}
			const formId = "create-session"
			const form = h.form.attr("id", formId)
			const attachmentSignIn = model.attachmentRecovery?.phase === "sign-in"
			const editorAttrs = attachmentSignIn
				? { hidden: "", inert: "" }
				: { ...sx(styles.form), inert: props.access === "blocked" ? "" : undefined }
			const draftRegion = h.div.key("session-draft")
			const editor = draftRegion.attrs({ ...editorAttrs, "data-session-draft": "" }).children(
				revision === undefined ? null : SessionPinnedAgent(h, { props: revision }),
				h.div.attrs(sx(styles.surface, styles.task)).children(
					Field(
						h,
						{
							id: "session-task",
							label: "Task",
							description: "Optional first message.",
							...(info.taskError === undefined ? {} : { error: info.taskError }),
						},
						(attrs) => [
							Textarea(h, { invalid: info.taskError !== undefined, style: styles.taskInput })
								.ref(TaskField)
								.attrs(attrs)
								.disabled(blocked)
								.value(model.task)
								.on("input", ({ value }) => Message.ChangedTask({ value })),
							model.sourceMessageStatus === "images"
								? SessionSourceMessageIssue(h, { props: { issue: "images" } })
								: null,
							props.reused !== null && model.task === ""
								? h.div.attrs(sx(styles.row)).children(
										Button(h, { type: "button", variant: "outline", size: "sm" })
											.ref(FirstMessageTrigger)
											.disabled(blocked || model.sourceMessageStatus === "loading")
											.on("click", Message.UseFirstMessage())
											.children(
												model.sourceMessageStatus === "loading"
													? "Loading first message…"
													: "Use first message",
											),
										model.sourceMessageStatus === "empty" || model.sourceMessageStatus === "failed"
											? SessionSourceMessageIssue(h, {
													props: { issue: model.sourceMessageStatus },
												})
											: null,
									)
								: null,
						],
					),
					h.details
						.attrs({ id: "session-options", open: model.optionsOpen ? "" : undefined })
						.on("toggle", ({ open }) => Message.ToggledOptions({ open }))
						.children(
							h.summary
								.attrs({ id: "session-options-trigger", ...sx(styles.options) })
								.children(
									"Session options",
									model.optionsOpen || optionsSummary === null
										? null
										: h.span.attrs(sx(ui.hint)).children(" · ", optionsSummary),
								),
							model.optionsOpen
								? SessionOptions(h, {
										props: {
											formId,
											title: model.title,
											titleError: info.titleError ?? null,
											spendLimit: model.spendLimit,
											spendLimitInvalid: info.spendLimit === undefined,
											disabled: blocked,
											agent: current === undefined || ownerGone || checkingAgent ? null : current,
											overrides: model.overrides,
											overrideError: info.overrideError,
										},
										onEmit: {
											ChangedTitle: Message.ChangedTitle,
											ChangedSpendLimit: Message.ChangedSpendLimit,
											ChangedOverride: Message.ChangedOverride,
										},
										fallback: (result) =>
											h.p
												.attrs({ role: "status", ...sx(ui.hint) })
												.children(
													result._tag === "Failure"
														? "Could not load Session options."
														: "Loading options…",
												),
									})
								: null,
						),
				),
				setup !== null
					? h.div
							.attrs({ inert: props.access !== "write" ? "" : undefined })
							.children(setupChoice(setup))
					: form.on("submit", Message.Submit()).children(
							h.fieldset
								.attrs(sx(styles.fields, styles.surface))
								.disabled(blocked)
								.children(
									model.createdAgent === null && model.createdEnvironment === null
										? h.h2.attrs(sx(ui.medium)).children("Workspace")
										: SessionSetupHeading(h, {
												fallback: () => h.h2.attrs(sx(ui.medium)).children("Workspace"),
											}),
									h.div
										.attrs(sx(styles.workspaceChoices))
										.children(
											h.div.children(
												choice("agent", agents, id, props.agents),
												checkingAgent && agents.some((item) => item.id === id)
													? h.p
															.attrs({ role: "status", ...sx(ui.controlHint) })
															.children("Checking the Agent…")
													: null,
											),
											choice(
												"environment",
												environments,
												environmentIdOf(model, props),
												props.environments,
											),
										),
									h.details
										.attrs({
											id: "session-context",
											open: contextOpen ? "" : undefined,
											...sx(styles.context),
										})
										.on("toggle", ({ open }) => Message.ToggledContext({ open }))
										.children(
											h.summary
												.attrs(sx(styles.options))
												.children(
													"Resources and credentials",
													contextOpen || resources.length === 0
														? null
														: h.span
																.attrs(sx(ui.hint))
																.children(
																	` · ${resources.length} ${resources.length === 1 ? "resource" : "resources"}`,
																),
												),
											h.div.attrs(sx(styles.contextFields)).children(
												WorkspaceResources(h, {
													props: {
														resources,
														checks: [...mounts.checks],
														errors: [...mounts.errors],
														attachmentRecovery: model.attachmentRecovery,
														canUpload: props.access === "write",
													},
													onEmit: {
														Added: Message.AddedResource,
														Changed: Message.ChangedResource,
														Removed: Message.RemovedResource,
														Retry: () => Message.RetryMounts(),
														OpenMemory: () => Message.OpenMemory(),
														Uploaded: ({ id }) => Message.FileSelected({ id }),
														UploadBlocked: Message.UploadBlocked,
														SignInRequired: Message.AttachmentSignInRequired,
													},
													fallback: (result) =>
														h.p
															.attrs({ role: "status", ...sx(ui.controlHint) })
															.children(
																result._tag === "Failure"
																	? "Could not load resources."
																	: "Loading resources…",
															),
												}),
												Button(h, { size: "sm", variant: "outline" })
													.ref(SavedFilesTrigger)
													.attr("aria-expanded", model.choosingFile ? "true" : "false")
													.on("click", Message.ToggleFiles())
													.children(
														model.choosingFile ? "Close saved Files" : "Choose a saved File",
													),
												model.choosingFile
													? WorkspaceSavedFiles(h, {
															props: {
																excluded: resources.flatMap((row) =>
																	row.type === "file" ? [row.fileId] : [],
																),
															},
															onEmit: {
																Picked: ({ id }) => Message.FileSelected({ id, fromPicker: true }),
															},
														})
													: null,
												WorkspaceCredentialFields(
													h,
													model.workspace,
													servers,
													current?.replies_only ? null : current?.tools,
													{
														items: (vaults?.items ?? []).filter(({ archived }) => !archived),
														waiting: queries.vaults.waiting,
														more: vaults !== undefined && vaults.more._tag !== "End",
														error: errorOf(queries.vaults)?.message,
														moreError:
															vaults?.more._tag === "Failed"
																? vaults.more.error.message
																: undefined,
													},
													credentials,
													checkingCredentials,
													{
														change: (workspace) => Message.ReplaceWorkspace({ workspace }),
														retry: Message.RetryCredentials(),
														retryVaults: Message.RetryVaults(),
														moreVaults: Message.MoreVaults(),
													},
													selectedError,
												).attrs({ id: "session-credentials", tabindex: "-1" }),
											),
										),
									workspaceError !== null ||
										info.credentialProblem.gone ||
										info.credentialProblem.failed ||
										info.unboundServers.length > 0
										? SessionWorkspaceIssues(h, {
												props: {
													error: workspaceError,
													workspace: model.workspace,
													...info.credentialProblem,
													unboundServers: info.unboundServers,
												},
												onEmit: { Changed: Message.ReplaceWorkspace },
											})
										: null,
									info.rulesFailed
										? checksFailed(
												h,
												{ waiting: queries.rules.waiting, retried: model.retried },
												Message.RetryRules(),
											)
										: null,
									h.div.attrs({ "data-form-buttons": "", ...sx(styles.actions) }).children(
										h.p
											.attrs({
												id: "session-start-hint",
												role: "status",
												...sx(ui.controlHint, styles.startHint),
											})
											.children(
												issue === null
													? null
													: SessionStartHint(h, {
															key: issue,
															props: {
																issue,
																selected:
																	issue === "agent"
																		? id !== ""
																		: environmentIdOf(model, props) !== "",
															},
														}),
											),
										Button(h, { type: "submit" })
											.ref(StartTrigger)
											.attr("aria-describedby", issue === null ? undefined : "session-start-hint")
											.disabled(props.access !== "write" || model.saving || !info.canStart)
											.children(model.saving ? "Starting session…" : "Start session"),
									),
								),
						),
			)
			return h.div.children(
				attachmentSignIn
					? AttachmentSignIn(h, {
							props: {},
							onEmit: {
								Authenticated: () => Message.AttachmentAuthenticated(),
								Dismissed: () => Message.DismissAttachmentSignIn(),
							},
							fallback: (result) => loadingPart(h, result, "sign-in"),
						})
					: null,
				editor,
			)
		},
	})
	.pipe(
		Component.provide([
			GetAgent.layer,
			RefreshAgent.layer,
			GetRunningExperiment.layer,
			GetMountChecks.layer,
			LoadWorkspaceRules.layer,
			RetryWorkspaceRules.layer,
			ReloadMountChecks.layer,
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			CheckWorkspaceCredentials.layer,
			ReloadWorkspaceCredentials.layer,
			GetWorkspaceEnvironment.layer,
			ReadSourceMessage.layer,
			StartSession.layer,
			AfterSave.layer,
			Router.PatchSearch.layer,
		]),
	)

export const SessionDraftAction = UiSchema.TaggedEnum({
	Open: { href: Schema.String },
	More: { kind: Kind },
	Retry: { kind: Kind },
})
type DraftAction = typeof SessionDraftAction.Type
type DraftLists = Pick<Props, "agents" | "environments" | "access">

export function renderSessionDraft<Message>(
	h: Html.H<Message>,
	search: Search,
	lists: DraftLists,
	send: (action: DraftAction) => Message,
	reused: Props["reused"] = null,
) {
	const { artifact, artifact_version, artifact_use, ...setup } = search
	const { mcp_accounts, ...withoutTestAccounts } = search
	const { agent, agent_version, ...withoutAgent } = withoutTestAccounts
	const pin =
		agent !== undefined && agent.trim() !== "" && agent_version === undefined
			? null
			: parsePin(agent, agent_version)
	const artifactPin = parsePin(artifact, artifact_version)
	const testAccounts = parseSessionTestAccounts(mcp_accounts)
	const recoverSetup = (
		issue: "agent" | "accounts" | "account-pin" | "artifact",
		retained: Search,
	) =>
		SessionSetupLinkError(h, {
			props: { issue, href: sessionHref(retained) },
			onEmit: { Open: (value) => send(SessionDraftAction.Open(value)) },
		})
	if (pin === false) {
		return recoverSetup("agent", withoutAgent)
	}
	if (testAccounts === null || (testAccounts.length > 0 && pin === null)) {
		return recoverSetup(testAccounts === null ? "accounts" : "account-pin", withoutTestAccounts)
	}
	if (artifactPin === false) {
		return recoverSetup("artifact", setup)
	}
	return SessionForm(h, {
		key: JSON.stringify([
			pin,
			search.environment,
			search.mcp_accounts,
			search.from_session,
			artifactPin,
			artifact_use,
			search.memory_store,
		]),
		props: { search, reused, pin, artifact: artifactPin, testAccounts, ...lists },
		onEmit: {
			More: (value) => send(SessionDraftAction.More(value)),
			Retry: (value) => send(SessionDraftAction.Retry(value)),
		},
	})
}

const PageMessage = UiSchema.TaggedEnum({
	RoleObserved: {},
	RetryAccess: {},
	Open: { href: Schema.String },
	More: { kind: Kind },
	Retry: { kind: Kind },
})
export const NewSession = Html.component({
	name: "NewSession",
	props: NewSessionSearch,
	model: Schema.Struct({ opened: Schema.Boolean }),
	message: PageMessage,
	restore: false,
	queries: {
		role: {
			query: ReadRole,
			args: () => ({ visit: 0 }),
			restore: false,
			onChange: () => PageMessage.RoleObserved(),
		},
		agents: { query: ListWorkspaceItems, args: () => ({ kind: "agents" as const }) },
		environments: { query: ListWorkspaceItems, args: () => ({ kind: "environments" as const }) },
	},
})
	.make({
		init: () => ({ opened: false }),
		update: {
			RoleObserved: ($) =>
				!$.queries.role.waiting && mayWrite($.queries.role) ? $.evolve({ opened: true }) : $.model,
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			More: ($, { kind }) => $.loadMore(kind === "agent" ? "agents" : "environments"),
			Retry: ($, { kind }) => {
				const key = kind === "agent" ? "agents" : "environments"
				return valueOf($.queries[key])?.more._tag === "Failed"
					? $.loadMore(key)
					: $.run(ReloadWorkspaceItems.make({ kind: key }))
			},
		},
		view: (h, model) => {
			const list = (query: typeof h.queries.agents): typeof ListState.Type => {
				const value = valueOf(query)
				return {
					items: (value?.items ?? []).filter(({ archived }) => !archived),
					loaded: value !== undefined,
					more: value !== undefined && value.more._tag !== "End",
					waiting: query.waiting || value?.more._tag === "Loading",
					failed:
						errorOf(query)?.message ??
						(value?.more._tag === "Failed" ? value.more.error.message : null),
				}
			}
			const role = h.queries.role
			const writable = mayWrite(role) && !role.waiting
			const lists: DraftLists = {
				access: writable ? "write" : mayWrite(role) ? "draft" : "blocked",
				agents: list(h.queries.agents),
				environments: list(h.queries.environments),
			}
			const source = h.props.from_session
			const from = draftReturn(h.props.from)
			return h.div.attrs(sx(styles.page)).children(
				PageHeader(h, {
					title: "New session",
					breadcrumb: [
						from === undefined
							? routeLink(h, "/sessions", PageMessage.Open({ href: "/sessions" })).children(
									"Sessions",
								)
							: SessionDraftReturn(h, {
									props: { from },
									onEmit: { Open: ({ href }) => PageMessage.Open({ href }) },
								}),
					],
				}),
				accessFailure(h, role, PageMessage.RetryAccess()) ??
					(writable
						? null
						: h.p
								.attrs({ role: "status", ...sx(ui.body) })
								.children(
									isViewer(role)
										? "You have read-only access. To start a session, ask a workspace administrator for member access."
										: "Checking workspace access…",
								)),
				!writable && !model.opened
					? null
					: source
						? SessionDraftFromWorkspace(h, {
								key: source,
								props: { source, search: h.props, ...lists },
								onEmit: (action) => action,
								fallback: (result) => loadingPart(h, result, "source workspace"),
							})
						: renderSessionDraft(h, h.props, lists, (action) => action),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			ReadRole.layer,
			RetryRole.layer,
		]),
	)
