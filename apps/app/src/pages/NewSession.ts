import { credentialErrorFor, lengthError } from "../session-errors.ts"
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_QUERY_INTEGER, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { Button, Callout, Field, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import {
	ApiError,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import { GetAgent, RefreshAgent } from "../effect-ui/AgentReads.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import {
	CheckWorkspaceCredentials,
	ReloadWorkspaceCredentials,
	credentialKey,
	credentialsProblem,
	findServers,
	uncheckedCredentials,
} from "../effect-ui/WorkspaceCredentials.ts"
import { workspaceBindings } from "../effect-ui/workspace-bindings.ts"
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
	checkWorkspaceMounts,
	emptyWorkspace,
	memoryStoreMount,
	mountArgs,
} from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { NewSessionSearch } from "../effect-ui/routes.ts"
import { signInSearch } from "../return-to.ts"
import { parseModelSpendLimit, usd } from "../session-usage-format.ts"
import { emptyDraft, resourceBody, resourceIdentity } from "../session-resources.ts"
import { WorkspaceResources } from "./WorkspaceResources.ts"
import { WorkspaceCredentialFields } from "./WorkspaceCredentialFields.ts"
import { workspaceMachine } from "./workspace-machine.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { parseSessionTestAccounts, SessionTestAccounts } from "../agent-test-setup.ts"
import { chosenItem, workspaceChoice } from "./WorkspaceSelections.ts"
import { mountStatus } from "./workspace-mount-status.ts"
import { SetupChoice } from "./session-setup-choice.ts"
import { AttachmentRecovery, AttachmentSignIn, finishAttachmentSignIn } from "./AttachmentSignIn.ts"

const SessionResourceSetup = Component.lazy("SessionResourceSetup", () =>
	import("./SessionResourceSetup.ts").then(({ SessionResourceSetup }) => SessionResourceSetup),
)
const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
const WorkspaceFileUpload = Component.lazy("WorkspaceFileUpload", () =>
	import("./WorkspaceFiles.ts").then(({ WorkspaceFileUpload }) => WorkspaceFileUpload),
)
const WorkspaceSavedFiles = Component.lazy("WorkspaceSavedFiles", () =>
	import("./WorkspaceSavedFiles.ts").then(({ WorkspaceSavedFiles }) => WorkspaceSavedFiles),
)
const SignIn = Component.lazy("SignIn", () => import("./SignIn.ts").then(({ SignIn }) => SignIn))
const SessionOptions = Component.lazy("SessionOptions", () =>
	import("./SessionOptions.ts").then(({ SessionOptions }) => SessionOptions),
)

const styles = stylex.create({
	form: { maxWidth: "55rem", display: "flex", flexDirection: "column", gap: space.xl },
	options: { paddingBlock: space.md, cursor: "pointer" },
	actions: {
		position: "sticky",
		bottom: 0,
		zIndex: 1,
		display: "flex",
		justifyContent: "flex-end",
		backgroundColor: color.background,
		borderTop: `1px solid ${color.border}`,
		paddingBlock: space.lg,
	},
	fields: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.xl },
	choice: { minWidth: 0, display: "grid", gap: space.md },
	choiceAction: { justifySelf: "start" },
	row: { display: "flex", alignItems: "center", gap: space.md },
})

const Pin = Schema.Struct({ id: Schema.String, version: Schema.Finite })
const ReusedWorkspace = Schema.Struct({
	sessionId: Schema.String,
	title: Schema.String,
	agent: Pin,
	environment: Schema.String,
	spendLimit: Schema.String,
	workspace: Workspace,
	repositoryAccess: Schema.Boolean,
	credentialReview: Schema.Boolean,
	switchedRuntime: Schema.Boolean,
})

class ReadSessionWorkspace extends Query.Service<ReadSessionWorkspace>()(
	"dashboard/ReadSessionWorkspace",
	{
		args: { id: Schema.String },
		success: ReusedWorkspace,
		error: CollectionError,
		staleTime: 0,
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				(await import("../session-workspace-copy.ts")).loadSessionWorkspace(id, signal),
			catch: collectionError,
		}),
	)
}

class RetrySessionWorkspace extends Command.Service<RetrySessionWorkspace>()(
	"dashboard/RetrySessionWorkspace",
	{
		args: { id: Schema.String },
		invalidates: (args) => [ReadSessionWorkspace.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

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
const TaskField = Html.ref("SessionStartForm.task", "textarea")
const ListState = Schema.Struct({
	items: Schema.Array(WorkspaceItem),
	loaded: Schema.Boolean,
	more: Schema.Boolean,
	waiting: Schema.Boolean,
	failed: Schema.NullOr(Schema.String),
})
const Choice = Schema.Struct({ id: Schema.String, name: Schema.String, version: Schema.Finite })
const SessionLink = (id: string) => `/sessions/${encodeURIComponent(id)}`
const sessionHref = (search: Search) => hrefWith("/sessions/new", search)
const Receipt = Schema.Struct({ id: Schema.String, signedOut: Schema.Boolean })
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
		version: Schema.Finite,
	}),
	environment_id: Schema.String,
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
const Model = Schema.Struct({
	agent: Schema.NullOr(Schema.String),
	selectedRevision: Schema.NullOr(Schema.Int),
	environment: Schema.NullOr(Schema.String),
	createdAgent: Schema.NullOr(SetupChoice),
	latestCreatedAgent: Schema.NullOr(WorkspaceItem),
	createdAgentGone: Schema.Boolean,
	createdEnvironment: Schema.NullOr(Choice),
	creatingAgent: Schema.Boolean,
	creatingEnvironment: Schema.Boolean,
	inlineSetup: Schema.NullOr(Kind),
	task: Schema.String,
	sourceMessage: Schema.NullOr(UserMessage),
	sourceMessageStatus: Schema.Literals(["idle", "loading", "empty", "failed", "signed-out"]),
	title: Schema.String,
	spendLimit: Schema.String,
	optionsOpen: Schema.Boolean,
	workspace: Workspace,
	filePath: Schema.NullOr(Schema.Struct({ id: Schema.String, value: Schema.String })),
	choosingFile: Schema.Boolean,
	uploadBlocked: Schema.Boolean,
	attachmentRecovery: AttachmentRecovery,
	saving: Schema.Boolean,
	signInRequired: Schema.Boolean,
	attempt: Schema.NullOr(StartAttempt),
	error: Schema.NullOr(Schema.String),
	errorCode: Schema.NullOr(Schema.String),
	receipt: Schema.NullOr(Receipt),
})
type Model = typeof Model.Type
const Props = Schema.Struct({
	search: NewSessionSearch,
	reused: Schema.NullOr(Schema.Struct({ spendLimit: Schema.String, workspace: Workspace })),
	pin: Schema.NullOr(Pin),
	artifact: Schema.NullOr(Pin),
	testAccounts: SessionTestAccounts,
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
	AgentObserved: {},
	AgentListed: { item: WorkspaceItem },
	RetryList: { kind: Kind },
	MoreList: { kind: Kind },
	ChangedTask: { value: Schema.String },
	UseFirstMessage: {},
	SourceMessageLoaded: { message: Schema.NullOr(UserMessage) },
	SourceMessageFailed: { signedOut: Schema.Boolean },
	ChangedTitle: { value: Schema.String },
	ChangedSpendLimit: { value: Schema.String },
	ToggledOptions: { open: Schema.Boolean },
	ReplaceWorkspace: { workspace: Workspace },
	AddedResource: { kind: AddKind },
	ChangedResource: { row: ResourceRow },
	RemovedResource: { key: Schema.String },
	RetryMounts: {},
	RetryAgent: {},
	RetryEnvironment: {},
	OpenMemory: {},
	ToggleFiles: {},
	FileSelected: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	AttachmentSignInRequired: { key: Schema.String },
	AttachmentAuthenticated: {},
	DismissAttachmentSignIn: {},
	RetryCredentials: {},
	RetryVaults: {},
	MoreVaults: {},
	Submit: {},
	Authenticated: {},
	Saved: { id: Schema.String },
	Accepted: { receipt: Receipt },
	MountsChanged: {},
	Failed: {
		message: Schema.String,
		code: Schema.NullOr(Schema.String),
		status: Schema.Finite,
		signedOut: Schema.Boolean,
		clear: Schema.Boolean,
	},
	CheckReceipt: {},
	Checked: { id: Schema.String, visible: Schema.Boolean, signedOut: Schema.Boolean },
	Navigate: { href: Schema.String },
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
				const [message] = await checkfu.sessions.startingEvents(id, signal)
				return Message.SourceMessageLoaded({ message: message ?? null })
			} catch (error) {
				return Message.SourceMessageFailed({ signedOut: isSignedOut(error) })
			}
		}),
	)
}

class StartSession extends Command.Service<StartSession>()("dashboard/StartSession", {
	args: StartAttempt,
	success: Message,
	invalidates: () => [SessionsChanged],
}) {
	static readonly layer = this.toLayer(({ key, body, retry }) =>
		Effect.gen(function* () {
			if (!retry) {
				const currentSkills = new Set(
					(body.resources ?? []).flatMap((resource) =>
						resource.type === "skill" && resource.version === undefined
							? [resource.artifact_id]
							: [],
					),
				)
				const mounts = yield* checkWorkspaceMounts(
					Array.from(currentSkills, (id) => ({ kind: "skill", id })),
				)
				if (mounts.some(({ result }) => result._tag !== "Active")) {
					return Message.MountsChanged()
				}
			}
			return yield* Effect.promise(async () => {
				try {
					const { sessionWrites } = await import("../resource-writes-api.ts")
					const session = await sessionWrites.create(body, key)
					return Message.Saved({ id: session.id })
				} catch (error) {
					if (isAcceptedReceipt(error)) {
						return Message.Accepted({
							receipt: { id: error.id, signedOut: isSignedOut(error.cause) },
						})
					}
					const status = error instanceof ApiError ? error.status : 0
					const code = error instanceof ApiError ? (error.code ?? null) : null
					return Message.Failed({
						message: errorMessage(error),
						status,
						code,
						signedOut: isSignedOut(error),
						clear:
							status === 404 || (status === 400 && code === ERROR_CODES.machineCredentialInvalid),
					})
				}
			})
		}),
	)
}
class CheckSession extends Command.Service<CheckSession>()("dashboard/CheckStartSession", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [SessionsChanged],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				await checkfu.sessions.retrieve(id, signal)
				return Message.Checked({ id, visible: true, signedOut: false })
			} catch (error) {
				return Message.Checked({ id, visible: false, signedOut: isSignedOut(error) })
			}
		}),
	)
}

const existing = (items: ReadonlyArray<WorkspaceItem>) => {
	const first = items[0]
	return first === undefined || first.version === null
		? null
		: { id: first.id, name: first.name, version: first.version }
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
const resourcesOf = (model: Model, search: Search) =>
	search.file === undefined || search.file === ""
		? model.workspace.resources
		: [
				...model.workspace.resources.filter(({ key }) => key !== search.file),
				attachment(search.file, model.filePath?.id === search.file ? model.filePath.value : ""),
			]
const singleChoice = ({ items, more, waiting, failed }: typeof ListState.Type) =>
	!more && !waiting && failed === null && items.length === 1 ? items[0]?.id : undefined
const agentIdOf = (model: Model, props: Props) =>
	model.agent ?? props.pin?.id ?? singleChoice(props.agents) ?? ""
const environmentIdOf = (model: Model, props: Props) =>
	model.environment ?? singleChoice(props.environments) ?? ""
const checkedEnvironment = (model: Model, props: Props) => {
	const id = model.environment
	return id &&
		(id === props.search.environment ||
			id === model.createdEnvironment?.id ||
			!props.environments.items.some((item) => item.id === id))
		? id
		: undefined
}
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
		readonly mounts: Component.QueryResultOf<Component.QueryOne<typeof GetMountChecks>>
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
		queries.agent.waiting || (pinned && (queries.owner.waiting || owner === undefined))
	const resources = resourcesOf(model, props.search)
	const mounts = mountStatus(resources, valueOf(queries.mounts) ?? [], queries.mounts.waiting)
	const credentials = valueOf(queries.credentials) ?? uncheckedCredentials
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
	const intent = JSON.stringify({
		agentId,
		revision: revisionOf(model, props),
		environmentId,
		firstMessage,
		title,
		spendLimit,
		mounts: resources.map(resourceIdentity),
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
	const machine = workspaceMachine(workspace, credentials.items)
	const credentialProblem = credentialsProblem(credentials)
	const availableServers = new Set(findServers(agent).map(({ name }) => name))
	const unboundServers =
		agent === undefined
			? []
			: Object.keys(workspace.explicit).filter((name) => !availableServers.has(name))
	const taskError = lengthError(task, MAX_MESSAGE_TEXT_LENGTH)
	const titleError = lengthError(title, MAX_TITLE_LENGTH)
	const ready =
		agent !== undefined &&
		!noAgent &&
		(!checking || (model.createdAgent?.agent !== undefined && model.createdAgent.id === agentId)) &&
		(workspace.vaultIds.length === 0 || agentVersion === agent.version) &&
		environment !== undefined &&
		mounts.valid &&
		!credentialProblem.failed &&
		!credentialProblem.gone &&
		unboundServers.length === 0 &&
		!checkingCredentials &&
		(!workspace.forMachine || (!machine.invalid && machine.gone.length === 0))
	const resourceInputs =
		resources.length > 0 && (ready || retry !== null)
			? { resources: resources.map(resourceBody) }
			: {}
	const request: typeof SessionRequest.Type | undefined =
		!ready || agent === undefined || agentVersion === null
			? undefined
			: {
					agent: { type: "agent", id: agent.id, version: agentVersion },
					environment_id: environmentId,
					title,
					...(spendLimit === undefined || spendLimit === null
						? {}
						: { model_spend_limit_micro_usd: spendLimit }),
					...(firstMessage === undefined ? {} : { initial_events: [firstMessage] }),
					...resourceInputs,
					...workspaceBindings(
						findServers(agent),
						workspace.vaultIds,
						workspace.explicit,
						credentials.items,
					),
					...(workspace.forMachine && machine.bindings.length > 0
						? { machine_credentials: machine.bindings }
						: {}),
				}
	return {
		agent,
		agentId,
		ownerGone,
		checking,
		resources,
		resourceInputs,
		mounts,
		credentials,
		checkingCredentials,
		environments,
		request,
		agentPreview,
		retry,
		intent,
		taskError,
		titleError,
		spendLimit,
		credentialProblem,
		unboundServers,
		canStart:
			!model.uploadBlocked &&
			model.sourceMessageStatus !== "loading" &&
			taskError === undefined &&
			titleError === undefined &&
			spendLimit !== undefined &&
			(retry !== null || request !== undefined),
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
		mounts: {
			query: GetMountChecks,
			args: ({ model, props }) => {
				const args = mountArgs(resourcesOf(model, props.search))
				return args.refs.length > 0 ? args : undefined
			},
			dropPrevious: true,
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
			creatingEnvironment: false,
			inlineSetup: null,
			task: "",
			sourceMessage: null,
			sourceMessageStatus: "idle",
			title: "",
			spendLimit: props.reused?.spendLimit ?? "",
			optionsOpen: false,
			workspace: props.reused?.workspace ?? {
				...initialWorkspace(
					props.artifact,
					props.search.memory_store,
					props.search.artifact_use === "skill",
				),
				explicit: Object.fromEntries(
					props.testAccounts.map(({ server, ...account }) => [server, account]),
				),
			},
			filePath: null,
			choosingFile: false,
			uploadBlocked: false,
			attachmentRecovery: null,
			saving: false,
			signInRequired: false,
			attempt: null,
			error: null,
			errorCode: null,
			receipt: null,
		}),
		subscriptions: ({ model, props }) => {
			const item = props.agents.items.find(({ id }) => id === model.createdAgent?.id)
			return item === undefined
				? []
				: [
						Subscription.make("listed-created-agent", [item.id, item.version, item.name], () =>
							Stream.make(Message.AgentListed({ item })),
						),
					]
		},
		update: {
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
					model.receipt !== null ||
					version === current ||
					(version !== props.pin.version &&
						(latest?.archived_at !== null || latest.version !== version))
				) {
					return model
				}
				return $.evolve({
					selectedRevision: version === props.pin.version ? null : version,
					workspace: { ...emptyWorkspace, resources: model.workspace.resources },
				})
			},
			OpenedSetup: ($, { kind }) => $.evolve({ inlineSetup: kind }),
			CancelledSetup: ($, { kind }) =>
				$.evolve({
					inlineSetup: null,
					...(kind === "agent" ? { creatingAgent: false } : { creatingEnvironment: false }),
				}).run(HtmlCommand.focus(SetupTrigger.at(kind), () => Component.noop)),
			StartSetup: ($, { kind }) =>
				kind === "agent"
					? $.evolve({ creatingAgent: true })
					: $.evolve({ creatingEnvironment: true }),
			RefusedSetup: ($, { kind }) =>
				kind === "agent"
					? $.evolve({ creatingAgent: false })
					: $.evolve({ creatingEnvironment: false }),
			SetupSelected: ($, { kind, choice }) => {
				const inline = $.model.inlineSetup === kind
				const inlineSetup = inline ? null : $.model.inlineSetup
				const selected =
					kind === "agent"
						? $.evolve({
								creatingAgent: false,
								createdAgent: choice,
								latestCreatedAgent: null,
								createdAgentGone: false,
								agent: choice.id,
								selectedRevision: null,
								workspace: { ...emptyWorkspace, resources: $.model.workspace.resources },
								inlineSetup,
							})
						: $.evolve({
								creatingEnvironment: false,
								createdEnvironment: choice,
								environment: choice.id,
								inlineSetup,
							})
				return inline
					? selected.run(HtmlCommand.focus(SetupTrigger.at(kind), () => Component.noop))
					: selected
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
					model.receipt !== null ||
					model.sourceMessageStatus === "loading"
					? model
					: $.evolve({ sourceMessageStatus: "loading" }).run(ReadSourceMessage.make({ id: source }))
			},
			SourceMessageLoaded: ($, { message }) => {
				if ($.model.sourceMessageStatus !== "loading") {
					return $.model
				}
				return message === null
					? $.evolve({ sourceMessageStatus: "empty" })
					: $.evolve({
							task: messageText(message),
							sourceMessage: message,
							sourceMessageStatus: "idle",
						}).run(HtmlCommand.focus(TaskField, () => Component.noop))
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
				const { file, ...search } = $.props.search
				return key === file
					? $.evolve({ filePath: null }).run(
							Navigate.make({ href: sessionHref(search), replace: true }),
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
				return key === undefined
					? $.model
					: $.run(RefreshAgent.make(key), RefreshAgent.make({ id: key.id }))
			},
			RetryEnvironment: ($) => {
				const id = checkedEnvironment($.model, $.props)
				return id === undefined ? $.model : $.run(reloadEnvironment(id))
			},
			OpenMemory: ($) => $.run(Navigate.make({ href: "/memory-stores/new" })),
			ToggleFiles: ($) => $.evolve({ choosingFile: !$.model.choosingFile }),
			FileSelected: ($, { id }) =>
				$.evolve({
					uploadBlocked: false,
					attachmentRecovery: null,
					choosingFile: false,
					workspace: {
						...$.model.workspace,
						resources: resourcesOf($.model, $.props.search).some(({ key }) => id === key)
							? $.model.workspace.resources
							: [...$.model.workspace.resources, attachment(id)],
					},
				}),
			UploadBlocked: ($, { blocked }) =>
				$.evolve({
					uploadBlocked: blocked,
					attachmentRecovery: blocked ? $.model.attachmentRecovery : null,
				}),
			AttachmentSignInRequired: ($, { key }) =>
				$.evolve({ attachmentRecovery: { key, phase: "sign-in" } }),
			AttachmentAuthenticated: ($) =>
				$.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "ready"),
				}),
			DismissAttachmentSignIn: ($) =>
				$.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "dismissed"),
				}),
			MoreVaults: ($) => $.loadMore("vaults"),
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
				if (model.saving || model.signInRequired || model.receipt !== null) {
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
					environment: attempt.body.environment_id,
					saving: true,
					attempt,
					error: null,
					errorCode: null,
				}).run(StartSession.make(attempt))
			},
			Saved: ($, { id }) =>
				$.evolve({ saving: false, receipt: null }).run(Navigate.make({ href: SessionLink(id) })),
			Accepted: ($, { receipt }) => $.evolve({ receipt, saving: false, attempt: null }),
			Authenticated: ($) => {
				if ($.model.sourceMessageStatus === "signed-out") {
					return $.evolve({ signInRequired: false, sourceMessageStatus: "idle" }).run(
						HtmlCommand.focus(FirstMessageTrigger, () => Component.noop),
					)
				}
				const receipt = $.model.receipt
				if (receipt?.signedOut === true) {
					return $.evolve({
						saving: true,
						receipt: { ...receipt, signedOut: false },
					}).run(CheckSession.make({ id: receipt.id }))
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
				const next = $.evolve({ saving: false, error: message, errorCode: code, attempt })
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
			CheckReceipt: ($) =>
				$.model.receipt === null || $.model.saving
					? $.model
					: $.evolve({ saving: true }).run(CheckSession.make({ id: $.model.receipt.id })),
			Checked: ($, { id, visible, signedOut }) =>
				visible
					? $.evolve({ saving: false, receipt: null }).run(Navigate.make({ href: SessionLink(id) }))
					: $.evolve({ saving: false, receipt: { id, signedOut } }),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (h, model) => {
			const receiptSignIn = model.receipt?.signedOut === true
			if (model.signInRequired || receiptSignIn) {
				return h.div.attrs(sx(styles.form)).children(
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: receiptSignIn ? "session-receipt-sign-in" : "sign-in",
							description: receiptSignIn
								? "Your Session was accepted. Sign in to open it."
								: model.sourceMessageStatus === "signed-out"
									? "Your draft is still here. After signing in, select Use first message again."
									: "Your draft is still here. After signing in, select Start session to continue.",
						},
						onEmit: { Authenticated: () => Message.Authenticated() },
						fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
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
			const revisionChoices =
				originalVersion === undefined || selectedVersion === undefined
					? []
					: Array.from(
							new Set([
								originalVersion,
								selectedVersion,
								...(latestVersion === undefined ? [] : [latestVersion]),
							]),
						)
			const agents =
				preview === undefined
					? agentItems
					: [preview, ...agentItems.filter((item) => item.id !== id)]
			const needsAgent =
				model.creatingAgent ||
				(id === "" && agents.length === 0 && props.agents.loaded && !props.agents.more)
			const needsEnvironment =
				model.creatingEnvironment ||
				(environmentIdOf(model, props) === "" &&
					environments.length === 0 &&
					props.environments.loaded &&
					!props.environments.more)
			const setup =
				model.inlineSetup !== null || (info.retry === null && (needsAgent || needsEnvironment))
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
			const blocked = model.saving || model.receipt !== null
			const sourceMessageIssue =
				model.sourceMessageStatus === "empty"
					? "The source Session has no saved user message."
					: model.sourceMessageStatus === "failed"
						? "Could not load the first message. Try again."
						: null
			const optionsSummary =
				info.titleError ??
				(info.spendLimit === undefined
					? "Enter a valid spend limit"
					: info.spendLimit === null
						? null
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
						{ ...list, error: list.failed ?? undefined },
						{
							select: (id) => Message.ChangedChoice({ kind, id }),
							more: Message.MoreList({ kind }),
							retry: Message.RetryList({ kind }),
						},
						selection[kind],
					),
					kind === "agent" && revisionChoices.length > 1
						? Field(
								h,
								{
									id: "session-agent-revision",
									label: "Agent revision",
									description:
										"Changing revisions keeps the mounts and clears the selected connections.",
								},
								(attrs) => [
									Select(h)
										.attrs(attrs)
										.disabled(blocked)
										.value(String(selectedVersion))
										.on("change", ({ value }) =>
											Message.ChangedRevision({ version: Number(value) }),
										)
										.children(
											revisionChoices.map((version) =>
												h.option
													.attr("value", String(version))
													.children(
														`v${version}`,
														version === originalVersion
															? " (source)"
															: version === latestVersion
																? " (latest)"
																: "",
													),
											),
										),
								],
							)
						: null,
					Button(h, { type: "button", variant: "outline", size: "sm", style: styles.choiceAction })
						.ref(SetupTrigger.at(kind))
						.on("click", Message.OpenedSetup({ kind }))
						.children(`New ${kind}`),
				)
			const setupChoice = (kind: Kind, options: ReadonlyArray<WorkspaceItem>) => {
				const optional = model.inlineSetup === kind
				return SessionResourceSetup(h, {
					key: kind,
					props: { kind, existing: optional ? null : existing(options), optional },
					onEmit: {
						Started: ({ kind }) => Message.StartSetup({ kind }),
						Refused: ({ kind }) => Message.RefusedSetup({ kind }),
						Selected: ({ kind, choice }) => Message.SetupSelected({ kind, choice }),
						Cancelled: ({ kind }) => Message.CancelledSetup({ kind }),
					},
				})
			}
			const formId = "create-session"
			const form = h.form.attr("id", formId)
			const attachmentSignIn = model.attachmentRecovery?.phase === "sign-in"
			const editorAttrs = attachmentSignIn ? { hidden: "", inert: "" } : sx(styles.form)
			const draftRegion = h.div.key("session-draft")
			const editor = draftRegion.attrs(editorAttrs).children(
				model.receipt === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("role", "status")
								.children(`Session accepted for ${model.receipt.id}. It is not visible yet.`),
							h.div.attrs(sx(styles.row)).children(
								Button(h, { variant: "outline", size: "sm" })
									.disabled(model.saving)
									.on("click", Message.CheckReceipt())
									.children(model.saving ? "Checking…" : "Check session"),
								routeLink(
									h,
									SessionLink(model.receipt.id),
									Message.Navigate({ href: SessionLink(model.receipt.id) }),
								)
									.attrs(sx(ui.underlined))
									.children("Open session"),
							),
						]),
				revision === undefined
					? null
					: h.p.attrs(sx(ui.hint)).children(
							"Using ",
							h.a
								.attrs({
									href: hrefWith(`/agents/${encodeURIComponent(revision.id)}`, {
										version: revision.version,
									}),
									target: "_blank",
									rel: "noopener noreferrer",
									"aria-label": `${revision.label} (opens in a new tab)`,
									...sx(ui.underlined),
								})
								.children(revision.label),
						),
				Field(
					h,
					{
						id: "session-task",
						label: "Task",
						description: "Optional. The first message sent when this session starts.",
						...(info.taskError === undefined ? {} : { error: info.taskError }),
					},
					(attrs) => [
						Textarea(h, { invalid: info.taskError !== undefined })
							.ref(TaskField)
							.attrs({
								...attrs,
								rows: "4",
								placeholder: "Describe what you want the agent to do",
							})
							.disabled(blocked)
							.value(model.task)
							.on("input", ({ value }) => Message.ChangedTask({ value })),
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
									sourceMessageIssue === null
										? null
										: h.span.attrs({ role: "status", ...sx(ui.hint) }).children(sourceMessageIssue),
								)
							: null,
					],
				),
				h.details
					.attrs({ id: "session-options", open: model.optionsOpen ? "" : undefined })
					.on("toggle", ({ open }) => Message.ToggledOptions({ open }))
					.children(
						h.summary
							.attrs(sx(styles.options))
							.children(
								"Title and spend limit",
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
									},
									onEmit: {
										ChangedTitle: Message.ChangedTitle,
										ChangedSpendLimit: Message.ChangedSpendLimit,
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
				setup
					? h.div
							.attrs(sx(styles.fields))
							.children(
								needsAgent || model.inlineSetup === "agent" ? setupChoice("agent", agents) : null,
								needsEnvironment || model.inlineSetup === "environment"
									? setupChoice("environment", environments)
									: null,
							)
					: form.on("submit", Message.Submit()).children(
							h.fieldset
								.attrs(sx(styles.fields))
								.disabled(blocked)
								.children(
									h.h2.attrs(sx(ui.medium)).children("Workspace"),
									choice("agent", agents, id, props.agents),
									checkingAgent && agents.some((item) => item.id === id)
										? h.p
												.attrs({ role: "status", ...sx(ui.controlHint) })
												.children("Checking the Agent…")
										: null,
									choice(
										"environment",
										environments,
										environmentIdOf(model, props),
										props.environments,
									),
									WorkspaceResources(h, resources, mounts.checks, mounts.errors, {
										tokens: true,
										add: (kind) => Message.AddedResource({ kind }),
										change: (row) => Message.ChangedResource({ row }),
										remove: (key) => Message.RemovedResource({ key }),
										retry: Message.RetryMounts(),
										openMemory: Message.OpenMemory(),
									}),
									WorkspaceFileUpload(h, {
										props: { mode: "attachment", attachmentRecovery: model.attachmentRecovery },
										onEmit: {
											Uploaded: ({ id }) => Message.FileSelected({ id }),
											Blocked: ({ blocked }) => Message.UploadBlocked({ blocked }),
											SignInRequired: Message.AttachmentSignInRequired,
										},
									}),
									Button(h, { size: "sm", variant: "outline" })
										.attr("aria-expanded", String(model.choosingFile))
										.on("click", Message.ToggleFiles())
										.children(model.choosingFile ? "Close saved Files" : "Choose a saved File"),
									model.choosingFile
										? WorkspaceSavedFiles(h, {
												props: {
													excluded: resources.flatMap((row) =>
														row.type === "file" ? [row.fileId] : [],
													),
												},
												onEmit: { Picked: ({ id }) => Message.FileSelected({ id }) },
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
												vaults?.more._tag === "Failed" ? vaults.more.error.message : undefined,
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
									),
									model.error === null || selectedError !== undefined
										? null
										: Callout(h, "error", [model.error]),
									info.credentialProblem.gone
										? Callout(h, "error", [
												"A vault or credential chosen above is no longer available. Remove or replace it to start the session.",
											])
										: null,
									info.unboundServers.length === 0
										? null
										: Callout(h, "error", [
												"A selected account’s server is missing from this Agent version.",
												Button(h, { size: "sm", variant: "ghost" })
													.on(
														"click",
														Message.ReplaceWorkspace({
															workspace: {
																...model.workspace,
																explicit: Object.fromEntries(
																	Object.entries(model.workspace.explicit).filter(
																		([name]) => !info.unboundServers.includes(name),
																	),
																),
															},
														}),
													)
													.children("Remove unavailable account"),
											]),
									info.credentialProblem.failed
										? Callout(h, "error", [
												"A vault or credential chosen above could not be checked. Retry it, or remove it, to start the session.",
											])
										: null,
									h.div.attrs(sx(styles.actions)).children(
										Button(h, { type: "submit" })
											.ref(StartTrigger)
											.disabled(blocked || !info.canStart)
											.children(model.saving ? "Starting session…" : "Start session"),
									),
								),
						),
			)
			return h.div.children(
				attachmentSignIn
					? AttachmentSignIn(h, {
							authenticated: Message.AttachmentAuthenticated(),
							dismiss: Message.DismissAttachmentSignIn(),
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
			GetMountChecks.layer,
			ReloadMountChecks.layer,
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			CheckWorkspaceCredentials.layer,
			ReloadWorkspaceCredentials.layer,
			GetWorkspaceEnvironment.layer,
			ReadSourceMessage.layer,
			StartSession.layer,
			CheckSession.layer,
		]),
	)

const PageMessage = UiSchema.TaggedEnum({
	Sessions: {},
	RetrySource: { id: Schema.String },
	Open: { href: Schema.String },
	More: { kind: Kind },
	Retry: { kind: Kind },
})
export const NewSession = Html.component({
	name: "NewSession",
	props: NewSessionSearch,
	model: Schema.Null,
	message: PageMessage,
	restore: false,
	queries: {
		source: {
			query: ReadSessionWorkspace,
			args: ({ props }) => (props.from_session ? { id: props.from_session } : undefined),
			dropPrevious: true,
			restore: false,
		},
		agents: { query: ListWorkspaceItems, args: () => ({ kind: "agents" as const }) },
		environments: { query: ListWorkspaceItems, args: () => ({ kind: "environments" as const }) },
	},
})
	.make({
		init: () => null,
		update: {
			RetrySource: ($, { id }) => $.run(RetrySessionWorkspace.make({ id })),
			Sessions: ($) => $.run(Navigate.make({ href: "/sessions" })),
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			More: ($, { kind }) => $.loadMore(kind === "agent" ? "agents" : "environments"),
			Retry: ($, { kind }) => {
				const key = kind === "agent" ? "agents" : "environments"
				return valueOf($.queries[key])?.more._tag === "Failed"
					? $.loadMore(key)
					: $.run(ReloadWorkspaceItems.make({ kind: key }))
			},
		},
		view: (h) => {
			const source = h.props.from_session
			const sourceError = errorOf(h.queries.source)
			const reused = sourceError === undefined ? valueOf(h.queries.source) : undefined
			const recovery =
				sourceError?.signedOut === true
					? { href: hrefWith("/sign-in", signInSearch(sessionHref(h.props))), label: "Sign in" }
					: sourceError?.unavailable === true
						? { href: "/sessions/new", label: "Open a blank draft" }
						: undefined
			const search: Search =
				reused === undefined
					? h.props
					: {
							from_session: reused.sessionId,
							agent: reused.agent.id,
							agent_version: String(reused.agent.version),
							environment: reused.environment,
						}
			const { artifact, artifact_version, artifact_use, ...setup } = search
			const { mcp_accounts, ...withoutTestAccounts } = search
			const { agent, agent_version, ...withoutAgent } = withoutTestAccounts
			const pin = parsePin(agent, agent_version)
			const artifactPin = parsePin(artifact, artifact_version)
			const testAccounts = parseSessionTestAccounts(mcp_accounts)
			const recoverSetup = (message: string, label: string, retained: Search) => {
				const href = sessionHref(retained)
				return Callout(h, "error", [
					message,
					" ",
					routeLink(h, href, PageMessage.Open({ href })).attrs(sx(ui.underlined)).children(label),
				])
			}
			const agents = valueOf(h.queries.agents)
			const environments = valueOf(h.queries.environments)
			const list = (
				query: typeof h.queries.agents,
				value: typeof agents,
			): typeof ListState.Type => ({
				items: (value?.items ?? []).filter(({ archived }) => !archived),
				loaded: value !== undefined,
				more: value !== undefined && value.more._tag !== "End",
				waiting: query.waiting || value?.more._tag === "Loading",
				failed:
					errorOf(query)?.message ??
					(value?.more._tag === "Failed" ? value.more.error.message : null),
			})
			return h.div.children(
				PageHeader(h, {
					title: "New session",
					breadcrumb: [routeLink(h, "/sessions", PageMessage.Sessions()).children("Sessions")],
				}),
				reused === undefined
					? null
					: Callout(h, "info", [
							h.p.children(
								"Workspace from ",
								routeLink(
									h,
									SessionLink(reused.sessionId),
									PageMessage.Open({ href: SessionLink(reused.sessionId) }),
								)
									.attrs(sx(ui.underlined))
									.children(reused.title),
								". Add a task for the new session.",
							),
							reused.repositoryAccess
								? h.p.children("Enter a fresh token for each private repository.")
								: null,
							reused.credentialReview
								? h.p.children("Review connections and choose Vaults for machine access.")
								: null,
							reused.switchedRuntime
								? h.p.children(
										"This draft uses the saved Agent runtime. The source session switched runtimes.",
									)
								: null,
						]),
				source && reused === undefined
					? sourceError === undefined
						? h.p.attr("role", "status").children("Loading the source workspace…")
						: Callout(h, "error", [
								sourceError.message,
								" ",
								recovery !== undefined
									? routeLink(h, recovery.href, PageMessage.Open({ href: recovery.href }))
											.attrs(sx(ui.underlined))
											.children(recovery.label)
									: Button(h, { variant: "outline", size: "sm" })
											.on("click", PageMessage.RetrySource({ id: source }))
											.children("Retry"),
							])
					: pin === false
						? recoverSetup(
								"This link does not specify a valid Agent version.",
								"Open session setup",
								withoutAgent,
							)
						: testAccounts === null || (testAccounts.length > 0 && pin === null)
							? recoverSetup(
									testAccounts === null
										? "This link contains invalid test accounts."
										: "Linked test accounts require a saved Agent version.",
									"Continue without linked accounts",
									withoutTestAccounts,
								)
							: artifactPin === false
								? recoverSetup(
										"Choose an Artifact and a positive version number.",
										"Open session setup",
										setup,
									)
								: SessionForm(h, {
										key: [
											pin?.id,
											pin?.version,
											search.environment,
											search.mcp_accounts,
											reused?.sessionId,
											artifactPin?.id,
											artifactPin?.version,
											artifact_use,
											search.memory_store,
										].join(":"),
										props: {
											search,
											reused:
												reused === undefined
													? null
													: { spendLimit: reused.spendLimit, workspace: reused.workspace },
											pin,
											artifact: artifactPin,
											testAccounts,
											agents: list(h.queries.agents, agents),
											environments: list(h.queries.environments, environments),
										},
										onEmit: {
											More: ({ kind }) => PageMessage.More({ kind }),
											Retry: ({ kind }) => PageMessage.Retry({ kind }),
										},
									}),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			ReadSessionWorkspace.layer,
			RetrySessionWorkspace.layer,
		]),
	)
