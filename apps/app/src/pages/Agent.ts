import { agentWrites } from "../resource-writes-api.ts"
import { configuredToolPermission } from "@checkfu/domain/Mcp"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Head, Mount, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage } from "../api.ts"
import { deploymentApiUrl } from "../deployment-api-url.ts"
import { loadAgentSource } from "../agent-source.ts"
import { agentStyles as styles } from "../agent-styles.ts"
import { sourceStyles } from "../agent-definition-styles.ts"
import { toolStyles } from "../agent-tool-styles.ts"
import {
	Agent,
	AgentCredentials,
	WorkspaceModelAlias,
	WorkspaceModels,
	AgentKey,
	GetAgent,
	ModelRetirement,
	RefreshAgent,
} from "../effect-ui/AgentData.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import {
	ArchiveFailure,
	archiveFailureOf,
	archiveFailureNotice,
} from "../effect-ui/ArchiveFailure.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import {
	artifactPath,
	DraftDiscard,
	hrefWith,
	Navigate,
	readRouteNumber,
	RetryDiscardedNavigation,
	withAnchor,
} from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { agentEffortLabels } from "../effort-labels.ts"
import { catalogOrigin } from "../catalog-navigation.ts"
import { credentialLabels } from "../model-provider-credentials.ts"
import { signInSearch } from "../return-to.ts"
import { DashboardRoute, SessionHistorySearch } from "../effect-ui/routes.ts"
import { sessionListSearch } from "../page-search.ts"
import { agentChannelsPath, agentSessionsPath, agentSuggestionsPath } from "../agent-navigation.ts"
import { ModeControl } from "./AgentSourceControls.ts"

const AgentVersionHistory = Component.lazy("AgentVersionHistory", () =>
	import("./AgentVersionHistory.ts").then(({ AgentVersionHistory }) => AgentVersionHistory),
)

const DraftDiscardDialog = Component.lazy("DraftDiscardDialog", () =>
	import("../effect-ui/DraftDiscardDialog.ts").then(({ DraftDiscardDialog }) => DraftDiscardDialog),
)

const AgentEditor = Component.lazy("AgentEditor", () =>
	import("./AgentForm.ts").then(({ AgentForm }) => AgentForm),
)
const SignIn = Component.lazy("AgentEditSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const ConnectionEditor = Component.lazy("AgentConnectionEditor", () =>
	import("./AgentConnectionEditor.ts").then(({ AgentConnectionEditor }) => AgentConnectionEditor),
)

const AgentSavedYaml = Component.lazy("AgentSavedYaml", () =>
	import("./AgentSavedYaml.ts").then(({ AgentSavedYaml }) => AgentSavedYaml),
)

const AgentExamples = Component.lazy("AgentExamples", () =>
	import("./AgentExamples.ts").then(({ AgentExamples }) => AgentExamples),
)

const AgentSessions = Component.lazy("AgentSessions", () =>
	import("./Sessions.ts").then(({ SessionList }) => SessionList),
)

const AgentChannels = Component.lazy("AgentChannels", () =>
	import("./AgentChannels.ts").then(({ AgentChannels }) => AgentChannels),
)
const AgentInstructionSuggestions = Component.lazy("AgentInstructionSuggestions", () =>
	import("./AgentInstructionSuggestions.ts").then(
		({ AgentInstructionSuggestions }) => AgentInstructionSuggestions,
	),
)

const YamlRevision = Schema.Struct({ id: Schema.String, version: Schema.Finite })
type YamlRevision = typeof YamlRevision.Type
const ArchiveReview = Schema.Struct({ ...YamlRevision.fields, name: Schema.String })
const EditTrigger = Html.ref("Agent.editTrigger", "button")
const ArchiveTrigger = Html.ref("Agent.archiveTrigger", "button")
const EditorRegion = Html.ref("Agent.editor", "div")
const archiveConfirmationId = "agent-archive-confirmation"
const codeExamplesId = "agent-code-examples"

const sameRevision = (left: YamlRevision | null | undefined, right: YamlRevision): boolean =>
	left?.id === right.id && left.version === right.version

const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	QueryChanged: { status: Schema.Literals(["waiting", "signed-out", "failed", "ready"]) },
	Edit: {},
	Authenticated: {},
	CancelEdit: { confirmed: Schema.Boolean },
	SavedEdit: { testHref: Schema.optionalKey(Schema.String) },
	ChangedDraft: { dirty: Schema.Boolean, pending: Schema.Boolean, signedOut: Schema.Boolean },
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	ResumeNavigation: { attempt: Router.Attempt },
	ToggleExamples: {},
	ToggleHistory: {},
	ToggleYaml: { open: Schema.Boolean },
	YamlRendered: {
		revision: YamlRevision,
		result: Schema.Union([
			Schema.Struct({ text: Schema.String }),
			Schema.Struct({ error: Schema.String }),
		]),
	},
	Export: {},
	Exported: {},
	FailedExport: { error: Schema.String },
	ReviewArchive: {},
	CancelArchive: {},
	ConfirmArchive: {},
	Archived: {},
	FailedArchive: { error: ArchiveFailure, stale: Schema.Boolean },
})
const Events = UiSchema.TaggedEnum({
	ChangedEdit: { pending: Schema.Boolean, refresh: Schema.optionalKey(Schema.Boolean) },
})
type Message = typeof Message.Type
type Agent = typeof Agent.Type

// The form releases its navigation guard when it unmounts.
const ResumeAgentNavigation = Mount.make(
	"dashboard/RetryDiscardedAgentNavigation",
	{ args: { attempt: Router.Attempt } },
	(_element: HTMLElement, { attempt }) => Effect.succeed(Message.ResumeNavigation({ attempt })),
)

class ShowYaml extends Command.Service<ShowYaml>()("dashboard/ShowSavedAgentYaml", {
	args: Agent,
	success: Message,
}) {
	static readonly layer = this.toLayer((agent) =>
		Effect.promise(async () => {
			const { version, ...definition } = agent
			const revision = { id: agent.id, version }
			try {
				return Message.YamlRendered({
					revision,
					result: {
						text: (await loadAgentSource()).agentDefinitionYaml(definition),
					},
				})
			} catch (error) {
				return Message.YamlRendered({ revision, result: { error: errorMessage(error) } })
			}
		}),
	)
}

class ExportAgent extends Command.Service<ExportAgent>()("dashboard/ExportSavedAgent", {
	args: Agent,
	success: Message,
}) {
	static readonly layer = this.toLayer((agent) =>
		Effect.promise(async () => {
			try {
				const [{ downloadAgentProject }, baseUrl] = await Promise.all([
					import("../agent-export.ts"),
					deploymentApiUrl(),
				])
				await downloadAgentProject(agent, baseUrl)
				return Message.Exported()
			} catch (error) {
				return Message.FailedExport({ error: errorMessage(error) })
			}
		}),
	)
}

class ArchiveAgent extends Command.Service<ArchiveAgent>()("dashboard/ArchiveAgent", {
	args: { id: Schema.String, version: Schema.Finite },
	success: Message,
	invalidates: ({ id }) => [GetAgent.entry({ id }), CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.promise(async () => {
			try {
				await agentWrites.archive(id, version)
				return Message.Archived()
			} catch (error) {
				return Message.FailedArchive({
					error: archiveFailureOf(error),
					stale: error instanceof ApiError && error.status === 409,
				})
			}
		}),
	)
}

const AgentProps = Schema.Struct({
	...AgentKey.fields,
	compare: Schema.optionalKey(Schema.Finite),
	versions: Schema.optionalKey(Schema.Boolean),
	sessions: Schema.optionalKey(SessionHistorySearch),
	connection: Schema.optionalKey(Schema.String),
	channels: Schema.optionalKey(
		Schema.Struct({
			channel: Schema.optionalKey(Schema.String),
			type: Schema.optionalKey(Schema.String),
		}),
	),
	suggestions: Schema.optionalKey(Schema.Boolean),
	from: Schema.optional(Schema.String),
})
const agentKey = ({ id, version }: typeof AgentProps.Type) =>
	version === undefined ? { id } : { id, version }
const agentPath = ({
	id,
	version,
	compare,
	versions,
	sessions,
	connection,
	channels,
	suggestions,
	from,
}: typeof AgentProps.Type) =>
	suggestions === true
		? agentSuggestionsPath(id, from === undefined ? {} : { from })
		: channels !== undefined
			? agentChannelsPath(id, { ...channels, ...(from === undefined ? {} : { from }) })
			: sessions === undefined
				? hrefWith(`/agents/${encodeURIComponent(id)}`, {
						version,
						compare,
						view: versions === true && compare === undefined ? "versions" : undefined,
						connection,
						from,
					})
				: agentSessionsPath(id, version, { ...sessionListSearch(sessions), from })
const model = Schema.Struct({
	editing: Schema.Boolean,
	editDirty: Schema.Boolean,
	editPending: Schema.Boolean,
	/** The form asks for the key itself after a rejected save, so the page does not ask again. */
	editSignedOut: Schema.Boolean,
	discard: DraftDiscard,
	resumeNavigation: Schema.NullOr(Router.Attempt),
	editAccess: Schema.NullOr(Schema.Literals(["sign-in", "checking", "retry"])),
	examples: Schema.Boolean,
	showYaml: Schema.Boolean,
	yaml: Schema.NullOr(Schema.Struct({ ...YamlRevision.fields, text: Schema.String })),
	yamlError: Schema.NullOr(Schema.String),
	loadingYaml: Schema.Boolean,
	exportError: Schema.NullOr(Schema.String),
	exportState: Schema.Literals(["idle", "exporting", "ready"]),
	archiveError: Schema.NullOr(ArchiveFailure),
	archiveReview: Schema.NullOr(ArchiveReview),
	archiving: Schema.Boolean,
})

const deferred = (result: { readonly _tag: string }, h: Html.H<Message>, label: string) =>
	h.p
		.attr("role", "status")
		.children(
			result._tag === "Failure" ? "Could not load this section. Reload to try again." : label,
		)

const PinnedCredential = Html.component({
	name: "PinnedCredential",
	props: Schema.Struct({ id: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: { keys: { query: AgentCredentials, args: () => ({}) } },
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const keys = valueOf(h.queries.keys)
			const key = keys?.find(({ id }) => id === h.props.id)
			return h.span.children(
				keys === undefined
					? shortId(h.props.id)
					: key === undefined
						? "Revoked. Choose another key to run this agent."
						: credentialLabels(keys)(key),
			)
		},
	})
	.pipe(Component.provide(AgentCredentials.layer))

const dayLabel = (day: string) =>
	new Date(day).toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "long" })

/** Says when an agent's model stops being served and which one to use instead; nothing for any other model. */
const RetirementNote = Html.component({
	name: "RetirementNote",
	props: Schema.Struct({ id: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: {
		model: {
			query: ModelRetirement,
			args: ({ props }) => ({ id: props.id }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const found = valueOf(h.queries.model)
			if (found?.retires_on === undefined) {
				return h.span.attr("hidden", "").children()
			}
			const instead = found.replaced_by === undefined ? "" : ` Use ${found.replaced_by} instead.`
			return h.p.attrs(sx(ui.controlHint)).children(
				found.unusable_reason === "model_retired"
					? `Retired on ${dayLabel(found.retires_on)}. ${
							// A gateway names no day of its own, so sessions already on its model go on.
							h.props.id.startsWith("cloudflare-ai-gateway/")
								? "New agents cannot use it."
								: "No session can run on it."
						}${instead}`
					: `Retires on ${dayLabel(found.retires_on)}.${instead}`,
			)
		},
	})
	.pipe(Component.provide(ModelRetirement.layer))

const isWorkspaceModelAlias = Schema.is(WorkspaceModelAlias)

const WorkspaceModelMessage = UiSchema.TaggedEnum({ Change: {} })
const defaultModels = "/vaults#workspace-default-models"

const WorkspaceModel = Html.component({
	name: "WorkspaceModel",
	props: Schema.Struct({ alias: WorkspaceModelAlias }),
	model: Schema.Null,
	message: WorkspaceModelMessage,
	restore: false,
	queries: { models: { query: WorkspaceModels, args: () => ({}) } },
})
	.make({
		init: () => null,
		update: { Change: ($) => $.run(Navigate.make({ href: defaultModels })) },
		view: (h) => {
			const models = valueOf(h.queries.models)
			if (models === undefined) {
				return h.span.children(
					errorOf(h.queries.models) === undefined ? "…" : "Could not read the workspace.",
				)
			}
			const now = models[h.props.alias].id
			return h.div.children(
				now === "" ? "Not set." : h.span.attrs(sx(ui.code)).children(now),
				" ",
				routeLink(h, defaultModels, WorkspaceModelMessage.Change())
					.attrs(sx(ui.underlined))
					.children("Change default models"),
				now === "" ? null : RetirementNote(h, { props: { id: now } }),
			)
		},
	})
	.pipe(Component.provide(WorkspaceModels.layer))

const AgentDetail = Html.component({
	name: "AgentDetail",
	props: AgentProps,
	model,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		agent: {
			query: GetAgent,
			args: ({ props }) => agentKey(props),
			onChange: (result) => {
				const error = errorOf(result)
				const status = result.waiting
					? "waiting"
					: error?.signedOut === true
						? "signed-out"
						: error !== undefined
							? "failed"
							: valueOf(result) !== undefined
								? "ready"
								: "waiting"
				return Message.QueryChanged({ status })
			},
		},
	},
})
	.make({
		head: ({ props, queries }) => {
			const agent = valueOf(queries.agent)
			return agent === undefined || errorOf(queries.agent)?.signedOut === true
				? []
				: [
						Head.title(
							`${agent.name}${props.version === undefined ? "" : ` (v${agent.version})`} · Checkfu`,
						),
					]
		},
		init: ({ props }) => ({
			editing: props.connection !== undefined && props.version === undefined,
			editDirty: false,
			editPending: false,
			editSignedOut: false,
			discard: null,
			resumeNavigation: null,
			editAccess: null,
			examples: false,
			showYaml: false,
			yaml: null,
			yamlError: null,
			loadingYaml: false,
			exportError: null,
			exportState: "idle",
			archiveError: null,
			archiveReview: null,
			archiving: false,
		}),
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) =>
				$.evolve({
					editAccess: $.model.editAccess === "retry" ? "checking" : $.model.editAccess,
				}).run(RefreshAgent.make(agentKey($.props))),
			QueryChanged: ($, { status }) => {
				if (status === "signed-out") {
					if ($.model.editing) {
						return $.model.editSignedOut ? $.model : $.evolve({ editAccess: "sign-in" })
					}
					return $.run(
						Navigate.make({
							href: hrefWith("/sign-in", signInSearch(agentPath($.props))),
							replace: true,
						}),
					)
				}
				if ($.model.editAccess === "checking" && status === "ready") {
					return $.evolve({ editAccess: null }).run(
						HtmlCommand.focus(EditorRegion, () => Component.noop),
					)
				}
				if ($.model.editAccess === "checking" && status === "failed") {
					return $.evolve({ editAccess: "retry" })
				}
				const agent = valueOf($.queries.agent)
				return !$.model.showYaml ||
					$.model.loadingYaml ||
					agent === undefined ||
					sameRevision($.model.yaml, agent)
					? $.model
					: $.evolve({ loadingYaml: true, yamlError: null }).run(ShowYaml.make(agent))
			},
			Edit: ($) => {
				const agent = valueOf($.queries.agent)
				return $.props.version !== undefined || agent === undefined || agent.archived_at !== null
					? $.model
					: $.evolve({ editing: true, archiveError: null, archiveReview: null })
							.emit(Events.ChangedEdit({ pending: true }))
							.run(HtmlCommand.focus(EditorRegion, () => Component.noop))
			},
			Authenticated: ($) =>
				$.evolve({ editAccess: "checking" })
					.emit(Events.ChangedEdit({ pending: true, refresh: true }))
					.run(RefreshAgent.make(agentKey($.props))),
			ChangedDraft: ($, { dirty, pending, signedOut }) => {
				const { editing, editAccess, editSignedOut } = $.model
				if (!editing) {
					return $.model
				}
				const changed = $.evolve({
					editDirty: dirty,
					editPending: pending,
					editSignedOut: signedOut,
					editAccess: signedOut ? null : editAccess,
				})
				return editSignedOut && !signedOut
					? changed
							.emit(Events.ChangedEdit({ pending: true, refresh: true }))
							.run(RefreshAgent.make(agentKey($.props)))
					: changed
			},
			ReviewNavigation: ($, { attempt }) => $.evolve({ discard: attempt }),
			KeepEditing: ($) => $.evolve({ discard: null }),
			CancelEdit: ($, { confirmed }) => {
				const { editDirty, editPending, discard } = $.model
				if (editPending) {
					return $.model
				}
				if (editDirty && !confirmed) {
					return $.evolve({ discard: "close" })
				}
				const cancelled = $.evolve({
					editing: false,
					editAccess: null,
					editDirty: false,
					editSignedOut: false,
					discard: null,
				}).emit(Events.ChangedEdit({ pending: false }))
				if (discard !== null && discard !== "close") {
					return cancelled.evolve({ resumeNavigation: discard })
				}
				return $.props.connection === undefined
					? cancelled.run(HtmlCommand.focus(EditTrigger, () => Component.noop))
					: cancelled.evolve({
							resumeNavigation: {
								_tag: "Navigate",
								href: agentPath({ ...agentKey($.props), from: $.props.from }),
								replace: true,
							},
						})
			},
			ResumeNavigation: ($, { attempt }) =>
				$.evolve({ resumeNavigation: null }).run(
					RetryDiscardedNavigation.make({ attempt }).pipe(Command.asNoop),
				),
			SavedEdit: ($, { testHref }) => {
				const key = agentKey($.props)
				const saved = $.evolve({
					editing: false,
					editAccess: null,
					editDirty: false,
					editSignedOut: false,
					editPending: false,
					discard: null,
				})
					.emit(Events.ChangedEdit({ pending: false }))
					.run(RefreshAgent.make(key))
				if (testHref !== undefined) {
					return saved.run(Navigate.make({ href: testHref }))
				}
				return $.props.connection === undefined
					? saved.run(HtmlCommand.focus(EditTrigger, () => Component.noop))
					: saved.run(
							Navigate.make({ href: agentPath({ ...key, from: $.props.from }), replace: true }),
						)
			},
			ToggleExamples: ($) => $.evolve({ examples: !$.model.examples }),
			ToggleHistory: ($) => {
				const { compare, versions } = $.props
				return $.run(
					Navigate.make({
						href: agentPath({
							...agentKey($.props),
							from: $.props.from,
							versions: versions !== true && compare === undefined,
						}),
						replace: compare === undefined,
					}),
				)
			},
			ToggleYaml: ($, { open }) => {
				const agent = valueOf($.queries.agent)
				return !open ||
					agent === undefined ||
					$.model.loadingYaml ||
					sameRevision($.model.yaml, agent)
					? $.evolve({ showYaml: open })
					: $.evolve({ showYaml: true, loadingYaml: true, yamlError: null }).run(
							ShowYaml.make(agent),
						)
			},
			YamlRendered: ($, { revision, result }) => {
				const agent = valueOf($.queries.agent)
				if (agent !== undefined && !sameRevision(agent, revision) && $.model.showYaml) {
					return sameRevision($.model.yaml, agent)
						? $.evolve({ loadingYaml: false, yamlError: null })
						: $.evolve({ loadingYaml: true, yamlError: null }).run(ShowYaml.make(agent))
				}
				if (agent === undefined || !sameRevision(agent, revision)) {
					return $.evolve({ loadingYaml: false, yamlError: null })
				}
				return "text" in result
					? $.evolve({
							yaml: { ...revision, text: result.text },
							yamlError: null,
							loadingYaml: false,
						})
					: $.evolve({ yamlError: result.error, loadingYaml: false })
			},
			Export: ($) => {
				const agent = valueOf($.queries.agent)
				return agent === undefined || $.model.exportState === "exporting"
					? $.model
					: $.evolve({ exportState: "exporting", exportError: null }).run(ExportAgent.make(agent))
			},
			Exported: ($) => $.evolve({ exportState: "ready" }),
			FailedExport: ($, { error }) => $.evolve({ exportState: "idle", exportError: error }),
			ReviewArchive: ($) => {
				const agent = valueOf($.queries.agent)
				return agent === undefined ||
					$.props.version !== undefined ||
					$.props.sessions !== undefined ||
					agent.archived_at !== null ||
					$.model.archiving ||
					$.model.archiveReview !== null ||
					$.model.editing
					? $.model
					: $.evolve({
							archiveError: null,
							archiveReview: { id: agent.id, name: agent.name, version: agent.version },
						})
			},
			CancelArchive: ($) =>
				$.model.archiving
					? $.model
					: $.evolve({ archiveReview: null }).run(
							HtmlCommand.focus(ArchiveTrigger, () => Component.noop),
						),
			ConfirmArchive: ($) => {
				const { archiveReview, archiving } = $.model
				const agent = valueOf($.queries.agent)
				return archiveReview === null ||
					agent?.id !== archiveReview.id ||
					agent.archived_at !== null ||
					$.props.version !== undefined ||
					$.props.sessions !== undefined ||
					archiving ||
					$.model.editing
					? $.model
					: $.evolve({ archiving: true, archiveError: null }).run(
							ArchiveAgent.make({ id: archiveReview.id, version: archiveReview.version }),
						)
			},
			Archived: ($) => $.evolve({ archiving: false, archiveReview: null }),
			FailedArchive: ($, { error, stale }) => {
				const next = $.evolve({ archiving: false, archiveReview: null, archiveError: error }).run(
					...(error.automationId === null
						? [HtmlCommand.focus(ArchiveTrigger, () => Component.noop)]
						: []),
				)
				return stale ? next.run(RefreshAgent.make(agentKey($.props))) : next
			},
		},
		view: (h, state) => {
			const agent = valueOf(h.queries.agent)
			const error = errorOf(h.queries.agent)
			if (agent === undefined) {
				return error === undefined
					? h.p.attr("role", "status").children("Loading agent…")
					: loadFailure<Message>(h, {
							resource: "Agent",
							error,
							list: { href: "/agents", label: "Agents", open: Message.Link({ href: "/agents" }) },
							retry: Message.Retry(),
						})
			}
			const readOnly = h.props.version !== undefined
			const active = agent.archived_at === null
			const { archiving, archiveError, editAccess } = state
			const { sessions, channels, from } = h.props
			const historySearch = sessions === undefined ? undefined : sessionListSearch(sessions)
			const showingChannels = channels !== undefined && !readOnly
			const showingSuggestions = h.props.suggestions === true && !readOnly
			const showingSessions = historySearch !== undefined || showingChannels || showingSuggestions
			const editing = state.editing && !readOnly && !showingSessions
			const archiveReview =
				active && !readOnly && !showingSessions && !editing ? state.archiveReview : null
			const Editor = h.props.connection === undefined ? AgentEditor : ConnectionEditor
			const start = hrefWith("/sessions/new", { agent: agent.id, agent_version: agent.version })
			const { compare, versions } = h.props
			const showVersionHistory = versions === true || compare !== undefined
			const current = agentPath({ id: agent.id, versions: showVersionHistory, from })
			const configurationPath = agentPath({
				...agentKey(h.props),
				from,
				versions: showVersionHistory,
				...(compare === undefined ? {} : { compare }),
			})
			const historyPath = agentSessionsPath(agent.id, h.props.version, { ...historySearch, from })
			const channelsPath = agentChannelsPath(agent.id, from === undefined ? {} : { from })
			const suggestionsPath = agentSuggestionsPath(agent.id, from === undefined ? {} : { from })
			const catalog = from === undefined ? "/agents" : withAnchor(from, agent.id)
			const sectionLink = (href: string, label: string, selected: boolean) =>
				routeLink<Message>(h, href, Message.Link({ href }))
					.attrs({
						"aria-current": selected ? "page" : undefined,
						...sx(styles.sectionLink, selected && styles.sectionLinkActive),
					})
					.children(label)

			const startSession = actionLink<Message>(
				h,
				start,
				Message.Link({ href: start }),
				"default",
			).children("Start session")
			const actions = showingSessions
				? active
					? [startSession]
					: []
				: readOnly
					? [
							active ? startSession : null,
							actionLink<Message>(h, current, Message.Link({ href: current }), "outline").children(
								"View current agent",
							),
						]
					: active && !editing
						? [
								startSession,
								Button(h, { size: "sm", variant: "outline" })
									.ref(EditTrigger)
									.disabled(archiveReview !== null || archiving)
									.on("click", Message.Edit())
									.children("Edit"),
								Button(h, { size: "sm", variant: "ghost" })
									.ref(ArchiveTrigger)
									.attrs({
										"aria-expanded": archiveReview !== null ? "true" : "false",
										"aria-controls": archiveReview === null ? undefined : archiveConfirmationId,
									})
									.disabled(archiving || archiveReview !== null)
									.on("click", Message.ReviewArchive())
									.children("Archive"),
							]
						: []
			return h.div.attrs(sx(styles.root)).children(
				h.div.attrs(sx(styles.headingGroup)).children(
					PageHeader(h, {
						title: agent.name,
						id: agent.id,
						...(agent.description === null ? {} : { description: agent.description }),
						breadcrumb: [
							routeLink<Message>(h, catalog, Message.Link({ href: catalog })).children("Agents"),
						],
						accessory: [
							readOnly
								? h.span.attrs(sx(ui.caption)).children("Read-only revision")
								: active
									? Chip(h, "Active", "green")
									: Chip(h, "Archived", "gray"),
							active && !readOnly && agent.draft !== null
								? Chip(h, "Unpublished draft", "gray")
								: null,
							agent.replies_only === true ? Chip(h, "Replies only", "gray") : null,
						],
						actions,
					}),
					editing
						? null
						: h.nav
								.attrs({ "aria-label": "Agent sections", ...sx(styles.sectionNav) })
								.children(
									sectionLink(configurationPath, "Configuration", !showingSessions),
									sectionLink(
										historyPath,
										"Sessions",
										showingSessions && !showingChannels && !showingSuggestions,
									),
									readOnly ? null : sectionLink(channelsPath, "Channels", showingChannels),
									readOnly ? null : sectionLink(suggestionsPath, "Suggestions", showingSuggestions),
								),
				),
				state.resumeNavigation === null
					? null
					: h.span
							.attr("hidden", "")
							.onMount(ResumeAgentNavigation({ attempt: state.resumeNavigation })),
				state.discard === null
					? null
					: DraftDiscardDialog(h, {
							props: {
								resource: "agent",
								closing: state.discard === "close",
								pending: state.editPending,
							},
							onEmit: {
								KeepEditing: () => Message.KeepEditing(),
								Discard: () => Message.CancelEdit({ confirmed: true }),
							},
							fallback: (result) => deferred(result, h, "Loading draft review…"),
						}),
				(agent.warnings ?? []).length === 0
					? null
					: Callout(
							h,
							"info",
							(agent.warnings ?? []).map(({ type, message }) => h.p.key(type).children(message)),
						),
				archiveError === null
					? null
					: archiveFailureNotice(h, archiveError, "Agent", (href) => Message.Link({ href })),
				archiveReview === null
					? null
					: ConfirmAction(h, {
							id: archiveConfirmationId,
							label: archiving ? "Archiving…" : "Archive agent",
							description: `Archive ${archiveReview.name} (v${archiveReview.version})? It will be removed from the active Agents list.`,
							pending: archiving,
							confirm: Message.ConfirmArchive(),
							cancel: Message.CancelArchive(),
						}),
				editing
					? [
							editAccess === "sign-in"
								? SignIn(h, {
										props: {
											embedded: true,
											idPrefix: "agent-edit-sign-in",
											description: "Your Agent draft is still here. Sign in to continue.",
										},
										onEmit: () => Message.Authenticated(),
										fallback: (result) => deferred(result, h, "Loading sign-in…"),
									})
								: editAccess === "checking"
									? h.p.attr("role", "status").children("Checking the latest Agent…")
									: editAccess === "retry"
										? Callout(h, "error", [
												"Could not check the latest Agent. Your draft is still here. ",
												Button(h, { size: "sm", variant: "outline" })
													.on("click", Message.Retry())
													.children("Try again"),
											])
										: null,
							h.div
								.ref(EditorRegion)
								.attrs({
									role: "region",
									"aria-label": "Agent editor",
									tabindex: "-1",
									hidden: editAccess === null ? undefined : "",
									inert: editAccess === null ? undefined : "",
								})
								.children(
									Editor(h, {
										props: {
											current: agent,
											...(h.props.connection === undefined
												? {}
												: { connection: h.props.connection }),
										},
										onEmit: {
											Saved: ({ testHref }) =>
												Message.SavedEdit(testHref === undefined ? {} : { testHref }),
											Cancelled: () => Message.CancelEdit({ confirmed: false }),
											ChangedCreate: () => undefined,
											ChangedEdit: Message.ChangedDraft,
											ReviewNavigation: Message.ReviewNavigation,
										},
										fallback: (result) => deferred(result, h, "Loading editor…"),
									}),
								),
						]
					: showingSuggestions
						? AgentInstructionSuggestions(h, {
								key: agent.id,
								props: {
									agent: agent.id,
									version: agent.version,
									system: agent.system ?? "",
								},
								fallback: (result) => deferred(result, h, "Loading suggestions…"),
							})
						: showingChannels
							? AgentChannels(h, {
									key: agent.id,
									props: { agent: agent.id, ...channels, ...(from === undefined ? {} : { from }) },
									fallback: (result) => deferred(result, h, "Loading channels…"),
								})
							: historySearch === undefined
								? configuration(h, agent, state, readOnly, showVersionHistory, compare, from)
								: AgentSessions(h, {
										props: {
											search: {
												...historySearch,
												agent: agent.id,
												...(h.props.version === undefined
													? {}
													: { agent_version: h.props.version }),
											},
											embedded: true,
											from,
										},
										fallback: (result) => deferred(result, h, "Loading sessions…"),
									}),
			)
		},
	})
	.pipe(
		Component.provide([
			GetAgent.layer,
			RefreshAgent.layer,
			ShowYaml.layer,
			ExportAgent.layer,
			ArchiveAgent.layer,
			RetryDiscardedNavigation.layer,
		]),
	)

export const AgentPage = Html.component({
	name: "AgentPage",
	props: DashboardRoute.cases.AgentDetail,
	model: Schema.Null,
	message: Events,
	events: Events,
	restore: false,
}).make({
	init: () => null,
	update: ($, event) => $.emit(event),
	view: (h) => {
		const {
			params: { id },
			search,
		} = h.props
		const {
			version: rawVersion,
			compare: rawCompare,
			view,
			connection,
			channel,
			channel_type,
			from: source,
			...sessions
		} = search
		const from = catalogOrigin(source, "/agents")
		const version = readRouteNumber(rawVersion)
		const compare = readRouteNumber(rawCompare)
		if (
			rawVersion !== undefined &&
			(version === undefined || !Number.isSafeInteger(version) || version < 1)
		) {
			return Callout(h, "error", ["Agent version must be a positive integer."])
		}
		return AgentDetail(h, {
			key: JSON.stringify([id, version, connection]),
			props: {
				id,
				...(version === undefined ? {} : { version }),
				...(compare !== undefined && Number.isSafeInteger(compare) && compare > 0
					? { compare }
					: {}),
				...(view === "versions" ? { versions: true } : {}),
				...(view === "sessions" ? { sessions } : {}),
				...(view === "suggestions" ? { suggestions: true } : {}),
				...(view === "channels"
					? {
							channels: {
								...(channel === undefined ? {} : { channel }),
								...(channel_type === undefined ? {} : { type: channel_type }),
							},
						}
					: {}),
				...(connection === undefined ? {} : { connection }),
				from,
			},
			onEmit: (event) => event,
		})
	},
})

function configuration(
	h: Html.H<Message>,
	agent: Agent,
	state: typeof model.Type,
	readOnly: boolean,
	history: boolean,
	compare: number | undefined,
	from: string | undefined,
) {
	const { showYaml, yaml, loadingYaml, yamlError, examples, exportState, exportError } = state
	const details = () =>
		h.div
			.attrs(sx(styles.definition))
			.children(
				h.div
					.attrs(sx(styles.section))
					.children(
						h.section
							.attrs(sx(styles.section))
							.children(
								h.h2.attrs(sx(styles.sectionTitle)).children("System prompt"),
								agent.system === null
									? h.p.attrs(sx(ui.controlHint)).children("No system prompt has been set.")
									: h.pre.attrs(sx(styles.preformatted)).children(agent.system),
							),
						toolSummary(h, agent),
						agent.skills.length === 0
							? null
							: h.section
									.attrs(sx(styles.section))
									.children(
										h.h2.attrs(sx(ui.label)).children("Skills"),
										h.ul
											.attrs(sx(styles.resourceLinks))
											.children(
												agent.skills.map(({ artifact_id, version }) =>
													savedResourceLink(
														h,
														artifactPath(artifact_id, version),
														artifact_id,
														version,
													),
												),
											),
									),
						agent.subagents === null
							? null
							: h.section
									.attrs(sx(styles.section))
									.children(
										h.h2.attrs(sx(ui.label)).children("Subagents"),
										h.p
											.attrs(sx(ui.controlHint))
											.children(`Up to ${agent.subagents.max_concurrent} at once`),
										agent.subagents.agents?.length
											? h.ul
													.attrs(sx(styles.resourceLinks))
													.children(
														agent.subagents.agents.map(({ agent_id, version }) =>
															savedResourceLink(
																h,
																hrefWith(`/agents/${encodeURIComponent(agent_id)}`, { version }),
																agent_id,
																version,
															),
														),
													)
											: null,
									),
					),
				h.aside
					.attrs({ "aria-label": "Runtime", ...sx(styles.facts) })
					.children(
						h.h2.attrs(sx(styles.sectionTitle)).children("Runtime"),
						DescriptionList(h, [
							...Description(h, "Model", [
								h.span.attrs(sx(ui.code)).children(agent.model.id),
								isWorkspaceModelAlias(agent.model.id)
									? null
									: RetirementNote(h, { props: { id: agent.model.id } }),
							]),
							...(isWorkspaceModelAlias(agent.model.id)
								? Description(h, "New sessions run on", [
										WorkspaceModel(h, { props: { alias: agent.model.id } }),
									])
								: []),
							...(agent.model.provider_credential_id
								? Description(h, "Model credential", [
										PinnedCredential(h, { props: { id: agent.model.provider_credential_id } }),
									])
								: []),
							...(agent.model.effort
								? Description(h, "Reasoning effort", [agentEffortLabels[agent.model.effort]])
								: []),
							...Description(h, "Version", [`v${agent.version}`]),
							...Description(h, "Created", [timeAgo(agent.created_at)]),
							...Description(h, "Updated", [timeAgo(agent.updated_at)]),
						]),
					),
			)
	return h.div.attrs(sx(sourceStyles.stack)).children(
		h.div.attrs(sx(styles.row)).children(
			ModeControl(h, "Details", showYaml, false, false, (open) => Message.ToggleYaml({ open })),
			agent.version > 1 || readOnly || history
				? Button(h, { variant: "outline", size: "sm" })
						.attrs({
							id: "agent-version-history-toggle",
							"aria-expanded": history ? "true" : "false",
						})
						.on("click", Message.ToggleHistory())
						.children("Version history")
				: null,
		),
		history
			? AgentVersionHistory(h, {
					props: {
						id: agent.id,
						archived: agent.archived_at !== null,
						version: agent.version,
						from,
						...(compare === undefined ? {} : { compare }),
					},
					fallback: (state) =>
						h.p
							.attr("role", "status")
							.children(
								state._tag === "Failure"
									? "Could not open version history. Reload to try again."
									: "Loading versions…",
							),
				})
			: null,
		agent.archived_at !== null
			? null
			: h.section.attrs({ "aria-label": "Code and export", ...sx(styles.section) }).children(
					h.div.attrs(sx(styles.row)).children(
						Button(h, { size: "sm", variant: "outline" })
							.attrs({
								"aria-expanded": examples ? "true" : "false",
								"aria-controls": examples ? codeExamplesId : undefined,
							})
							.on("click", Message.ToggleExamples())
							.children("Code examples"),
						readOnly
							? null
							: Button(h, { size: "sm", variant: "outline" })
									.disabled(exportState === "exporting")
									.on("click", Message.Export())
									.children(exportState === "exporting" ? "Exporting…" : "Export as code"),
					),
					exportError === null ? null : Callout(h, "error", [exportError]),
					readOnly || exportState !== "ready"
						? null
						: h.p
								.attrs({ role: "status", ...sx(ui.hint) })
								.children(
									"Unzip the project, then preview changes with ",
									h.code.attrs(sx(ui.code)).children("checkfu apply . --dry-run"),
									".",
								),
					examples
						? h.div.attr("id", codeExamplesId).children(
								AgentExamples(h, {
									props: { id: agent.id, version: agent.version },
									fallback: (result) => deferred(result, h, "Loading examples…"),
								}),
							)
						: null,
				),
		!showYaml
			? details()
			: AgentSavedYaml(h, {
					props: {
						text: sameRevision(yaml, agent) ? (yaml?.text ?? null) : null,
						error: yamlError,
						loading: loadingYaml,
					},
					fallback: (result) => deferred(result, h, "Loading YAML…"),
				}),
	)
}

function savedResourceLink(
	h: Html.H<Message>,
	href: string,
	id: string,
	version: number | undefined,
) {
	return h.li.key(id).children(
		routeLink<Message>(h, href, Message.Link({ href }))
			.attrs(sx(ui.underlined, ui.codeSmall))
			.children(`${id} · ${version === undefined ? "current version" : `v${version}`}`),
	)
}

type BuiltinToolsets = Extract<
	Agent["tools"][number],
	{ type: "agent_toolset" | "browser_toolset" }
>

const policyText = (config: BuiltinToolsets["default_config"]): string =>
	config?.enabled === false
		? "Off"
		: config?.permission_policy?.type === "always_ask"
			? "Ask before each call"
			: config?.permission_policy?.type === "always_allow"
				? "Run without asking"
				: "Run without asking (default)"

const overrideText = ({
	name,
	enabled,
	permission_policy,
}: NonNullable<BuiltinToolsets["configs"]>[number]): string =>
	enabled === false
		? `${name} off`
		: permission_policy?.type === "always_ask"
			? `${name} asks first`
			: permission_policy?.type === "always_allow"
				? `${name} runs without asking`
				: `${name} on`

const toolsetText = (toolset: BuiltinToolsets | undefined): string =>
	toolset === undefined
		? "On, with their defaults"
		: [policyText(toolset.default_config), ...(toolset.configs ?? []).map(overrideText)].join(" · ")

function toolSummary(h: Html.H<Message>, agent: Agent) {
	const custom = agent.tools.filter((tool) => tool.type === "custom")
	const apis = agent.tools.filter((tool) => tool.type === "openapi_toolset")
	const builtins = agent.tools.find((tool) => tool.type === "agent_toolset")
	const browser = agent.tools.find((tool) => tool.type === "browser_toolset")
	return h.section.attrs(sx(toolStyles.toolSummary)).children(
		h.h2.attrs(sx(ui.label)).children("Tools"),
		DescriptionList(h, [
			...Description(h, "Built-in tools", [toolsetText(builtins)]),
			...(browser === undefined ? [] : Description(h, "Browser tools", [toolsetText(browser)])),
			...agent.mcp_servers.flatMap((server) =>
				Description(h, `MCP server ${server.name}`, [
					h.span.attrs(sx(ui.codeSmall)).children(server.url),
					h.span.attrs(sx(toolStyles.description)).children(policySummary(agent, server.name)),
				]),
			),
			...custom.flatMap((tool) => Description(h, `Custom tool ${tool.name}`, [tool.description])),
			...apis.flatMap((api) =>
				Description(h, `OpenAPI toolset ${api.name}`, [
					h.span.attrs(sx(ui.codeSmall)).children(api.base_url),
					h.details.attrs(sx(toolStyles.stack)).children(
						h.summary
							.attrs(sx(toolStyles.operationsToggle))
							.children(
								`${api.operations.length} operation${api.operations.length === 1 ? "" : "s"}`,
							),
						h.ul.attrs(sx(toolStyles.previewList)).children(
							api.operations.map(({ name, method, path, effect }) => {
								const permission = configuredToolPermission(api, name, method, effect)
								return h.li
									.key(name)
									.attrs(sx(toolStyles.operation))
									.children(
										h.span.attrs(sx(ui.label)).children(name),
										h.code.attrs(sx(ui.codeSmall)).children(`${method.toUpperCase()} ${path}`),
										h.span
											.attrs(sx(ui.hint))
											.children(
												permission === null
													? "Disabled"
													: permission === "allow"
														? "Always run"
														: "Ask first",
											),
									)
							}),
						),
					),
				]),
			),
		]),
	)
}

function policySummary(agent: Agent, server: string) {
	const toolset = agent.tools.find(
		(tool) => tool.type === "mcp_toolset" && tool.mcp_server_name === server,
	)
	const type =
		toolset?.type === "mcp_toolset" ? toolset.default_config?.permission_policy?.type : undefined
	const fallback =
		type === "always_allow"
			? "Always run"
			: type === "always_ask"
				? "Always ask first"
				: type === "allow_read_only"
					? "Run reads, ask before changes"
					: "Ask first (default)"
	if (toolset?.type !== "mcp_toolset") {
		return `All tools · ${fallback}`
	}
	const configs = toolset.configs ?? []
	if (toolset.default_config?.enabled === false) {
		const included = configs.filter(({ enabled }) => enabled === true).length
		return `Only selected tools · ${included} included · ${fallback}`
	}
	return configs.length === 0
		? `All tools · ${fallback}`
		: `All tools unless excluded · ${fallback} · ${configs.length} tool rule${configs.length === 1 ? "" : "s"}`
}
