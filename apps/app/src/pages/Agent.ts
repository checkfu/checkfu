import { agentWrites } from "../resource-writes-api.ts"
import { configuredToolPermission } from "@checkfu/domain/Mcp/ToolPermission"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { ApiError, checkfu, errorMessage, isAcceptedReceipt, isSignedOut } from "../api.ts"
import { deploymentApiUrl } from "../deployment-api-url.ts"
import { loadAgentSource } from "../agent-source.ts"
import { agentStyles as styles, sourceStyles, toolStyles } from "../agent-styles.ts"
import { Agent, AgentKey, GetAgent, RefreshAgent } from "../effect-ui/AgentData.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import {
	ArchiveFailure,
	archiveFailureOf,
	archiveFailureNotice,
} from "../effect-ui/ArchiveFailure.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { hrefWith, Navigate, readRouteNumber } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { harnessLabels } from "../harness-labels.ts"
import { signInSearch } from "../return-to.ts"
import { DashboardRoute, SessionHistorySearch } from "../effect-ui/routes.ts"
import { sessionListSearch } from "../page-search.ts"
import { agentSessionsPath } from "../session-navigation.ts"
import { ModeControl } from "./AgentSourceControls.ts"
import { AgentVersionHistory } from "./AgentVersionHistory.ts"

const AgentEditor = Component.lazy("AgentEditor", () =>
	import("./AgentForm.ts").then(({ AgentForm }) => AgentForm),
)
const SignIn = Component.lazy("AgentEditSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const ConnectionEditor = Component.lazy("AgentConnectionEditor", () =>
	import("./AgentConnectionEditor.ts").then(({ AgentConnectionEditor }) => AgentConnectionEditor),
)

const AgentExamples = Component.lazy("AgentExamples", () =>
	import("./AgentExamples.ts").then(({ AgentExamples }) => AgentExamples),
)

const AgentSessions = Component.lazy("AgentSessions", () =>
	import("./Sessions.ts").then(({ SessionList }) => SessionList),
)

const ArchiveReceipt = Schema.Struct({ id: Schema.String, signedOut: Schema.Boolean })
const YamlRevision = Schema.Struct({ id: Schema.String, version: Schema.Finite })
type YamlRevision = typeof YamlRevision.Type
const ArchiveReview = Schema.Struct({ ...YamlRevision.fields, name: Schema.String })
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
	CancelEdit: {},
	SavedEdit: {},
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
	AcceptedArchive: { receipt: ArchiveReceipt },
	FailedArchive: { error: ArchiveFailure, stale: Schema.Boolean },
	CheckArchive: {},
	CheckedArchive: { archived: Schema.Boolean, signedOut: Schema.Boolean },
})
const Events = UiSchema.TaggedEnum({
	ChangedEdit: { pending: Schema.Boolean, refresh: Schema.optionalKey(Schema.Boolean) },
})
type Message = typeof Message.Type
type Agent = typeof Agent.Type

class ShowYaml extends Command.Service<ShowYaml>()("dashboard/ShowSavedAgentYaml", {
	args: Agent,
	success: Message,
}) {
	static readonly layer = this.toLayer((agent) =>
		Effect.promise(async () => {
			const { harness, version, ...definition } = agent
			const revision = { id: agent.id, version }
			try {
				if (!isAgentHarness(harness)) {
					return Message.YamlRendered({
						revision,
						result: { error: "This agent’s harness is unavailable." },
					})
				}
				return Message.YamlRendered({
					revision,
					result: {
						text: (await loadAgentSource()).agentDefinitionYaml({ ...definition, harness }),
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
				if (isAcceptedReceipt(error)) {
					return Message.AcceptedArchive({
						receipt: { id: error.id, signedOut: isSignedOut(error.cause) },
					})
				}
				return Message.FailedArchive({
					error: archiveFailureOf(error),
					stale: error instanceof ApiError && error.status === 409,
				})
			}
		}),
	)
}

class CheckArchive extends Command.Service<CheckArchive>()("dashboard/CheckAgentArchive", {
	args: ArchiveReceipt,
	success: Message,
	invalidates: ({ id }) => [GetAgent.entry({ id }), CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async () => {
			try {
				return Message.CheckedArchive({
					archived: (await checkfu.agents.retrieve(id)).archived_at !== null,
					signedOut: false,
				})
			} catch (error) {
				return Message.CheckedArchive({ archived: false, signedOut: isSignedOut(error) })
			}
		}),
	)
}

const AgentProps = Schema.Struct({
	...AgentKey.fields,
	sessions: Schema.optionalKey(SessionHistorySearch),
	connection: Schema.optionalKey(Schema.String),
})
const agentKey = ({ id, version }: typeof AgentProps.Type) =>
	version === undefined ? { id } : { id, version }
const agentPath = ({ id, version, sessions, connection }: typeof AgentProps.Type) =>
	sessions === undefined
		? hrefWith(`/agents/${encodeURIComponent(id)}`, { version, connection })
		: agentSessionsPath(id, version, sessionListSearch(sessions))
const model = Schema.Struct({
	editing: Schema.Boolean,
	editAccess: Schema.NullOr(Schema.Literals(["sign-in", "checking", "retry"])),
	examples: Schema.Boolean,
	history: Schema.Boolean,
	showYaml: Schema.Boolean,
	yaml: Schema.NullOr(Schema.Struct({ ...YamlRevision.fields, text: Schema.String })),
	yamlError: Schema.NullOr(Schema.String),
	loadingYaml: Schema.Boolean,
	exportError: Schema.NullOr(Schema.String),
	exportState: Schema.Literals(["idle", "exporting", "ready"]),
	archiveError: Schema.NullOr(ArchiveFailure),
	archiveReview: Schema.NullOr(ArchiveReview),
	archiving: Schema.Boolean,
	receipt: Schema.NullOr(ArchiveReceipt),
})

const deferred = (result: { readonly _tag: string }, h: Html.H<Message>, label: string) =>
	h.p
		.attr("role", "status")
		.children(
			result._tag === "Failure" ? "Could not load this section. Reload to try again." : label,
		)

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
			editAccess: null,
			examples: false,
			history: false,
			showYaml: false,
			yaml: null,
			yamlError: null,
			loadingYaml: false,
			exportError: null,
			exportState: "idle",
			archiveError: null,
			archiveReview: null,
			archiving: false,
			receipt: null,
		}),
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) =>
				$.evolve({
					editAccess: $.model.editAccess === "retry" ? "checking" : $.model.editAccess,
				}).run(RefreshAgent.make(agentKey($.props))),
			QueryChanged: ($, { status }) => {
				if (status === "signed-out" && $.model.receipt === null) {
					if ($.model.editing) {
						return $.evolve({ editAccess: "sign-in" })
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
					: $.evolve({ editing: true, archiveError: null, archiveReview: null }).emit(
							Events.ChangedEdit({ pending: true }),
						)
			},
			Authenticated: ($) =>
				$.evolve({ editAccess: "checking" })
					.emit(Events.ChangedEdit({ pending: true, refresh: true }))
					.run(RefreshAgent.make(agentKey($.props))),
			CancelEdit: ($) => {
				const cancelled = $.evolve({ editing: false, editAccess: null }).emit(
					Events.ChangedEdit({ pending: false }),
				)
				return $.props.connection === undefined
					? cancelled
					: cancelled.run(Navigate.make({ href: agentPath(agentKey($.props)), replace: true }))
			},
			SavedEdit: ($) => {
				const key = agentKey($.props)
				const saved = $.evolve({ editing: false, editAccess: null })
					.emit(Events.ChangedEdit({ pending: false }))
					.run(RefreshAgent.make(key))
				return $.props.connection === undefined
					? saved
					: saved.run(Navigate.make({ href: agentPath(key), replace: true }))
			},
			ToggleExamples: ($) => $.evolve({ examples: !$.model.examples }),
			ToggleHistory: ($) => $.evolve({ history: !$.model.history }),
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
				return agent === undefined ||
					$.model.exportState === "exporting" ||
					!isAgentHarness(agent.harness)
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
					$.model.receipt !== null ||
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
			Archived: ($) => $.evolve({ archiving: false, archiveReview: null, receipt: null }),
			AcceptedArchive: ($, { receipt }) =>
				$.evolve({ archiving: false, archiveReview: null, receipt }),
			FailedArchive: ($, { error, stale }) => {
				const next = $.evolve({ archiving: false, archiveReview: null, archiveError: error }).run(
					...(error.automationId === null
						? [HtmlCommand.focus(ArchiveTrigger, () => Component.noop)]
						: []),
				)
				return stale ? next.run(RefreshAgent.make(agentKey($.props))) : next
			},
			CheckArchive: ($) =>
				$.model.receipt === null || $.model.archiving
					? $.model
					: $.evolve({ archiving: true }).run(CheckArchive.make($.model.receipt)),
			CheckedArchive: ($, { archived, signedOut }) =>
				$.evolve({
					archiving: false,
					receipt: archived || $.model.receipt === null ? null : { ...$.model.receipt, signedOut },
				}),
		},
		view: (h, state) => {
			const agent = valueOf(h.queries.agent)
			const error = errorOf(h.queries.agent)
			if (agent === undefined) {
				return error === undefined
					? h.p.attr("role", "status").children("Loading agent…")
					: Callout(h, "error", [
							error.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Retry())
								.children("Try again"),
						])
			}
			const readOnly = h.props.version !== undefined
			const active = agent.archived_at === null
			const { receipt, archiving, archiveError, editAccess } = state
			const { sessions } = h.props
			const historySearch = sessions === undefined ? undefined : sessionListSearch(sessions)
			const showingSessions = historySearch !== undefined
			const editing = state.editing && !readOnly && !showingSessions
			const archiveReview =
				active && !readOnly && !showingSessions && !editing ? state.archiveReview : null
			const Editor = h.props.connection === undefined ? AgentEditor : ConnectionEditor
			const start = hrefWith("/sessions/new", { agent: agent.id, agent_version: agent.version })
			const current = agentPath({ id: agent.id })
			const configurationPath = agentPath(agentKey(h.props))
			const allVersions = agentSessionsPath(agent.id, undefined)
			const historyPath = agentSessionsPath(agent.id, h.props.version, historySearch)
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
									.disabled(archiveReview !== null || archiving || receipt !== null)
									.on("click", Message.Edit())
									.children("Edit"),
								Button(h, { size: "sm", variant: "ghost" })
									.ref(ArchiveTrigger)
									.attrs({
										"aria-expanded": String(archiveReview !== null),
										"aria-controls": archiveReview === null ? undefined : archiveConfirmationId,
									})
									.disabled(archiving || receipt !== null || archiveReview !== null)
									.on("click", Message.ReviewArchive())
									.children("Archive"),
							]
						: []
			return h.div.attrs(sx(styles.root)).children(
				receipt === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("role", "status")
								.children(
									`Change accepted for ${receipt.id}. `,
									receipt.signedOut
										? "Sign in again before checking this change."
										: "The change is not visible yet.",
								),
							h.div.attrs(sx(styles.row)).children(
								Button(h, { size: "sm", variant: "outline" })
									.disabled(archiving)
									.on("click", Message.CheckArchive())
									.children(archiving ? "Checking…" : "Check change"),
								receipt.signedOut
									? h.a
											.attrs({
												href: "/sign-in",
												target: "_blank",
												rel: "noopener noreferrer",
												...sx(ui.underlined),
											})
											.children("Sign in (new tab)")
									: null,
							),
						]),
				h.div.attrs(sx(styles.headingGroup)).children(
					PageHeader(h, {
						title: agent.name,
						id: agent.id,
						...(agent.description === null ? {} : { description: agent.description }),
						breadcrumb: [
							routeLink<Message>(h, "/agents", Message.Link({ href: "/agents" })).children(
								"Agents",
							),
						],
						accessory: [
							readOnly
								? h.span.attrs(sx(ui.caption)).children("Read-only revision")
								: active
									? Chip(h, "Active", "green")
									: Chip(h, "Archived", "gray"),
							agent.replies_only === true ? Chip(h, "Replies only", "gray") : null,
						],
						actions,
					}),
					editing
						? null
						: h.nav.attrs({ "aria-label": "Agent sections", ...sx(styles.sectionNav) }).children(
								sectionLink(configurationPath, "Configuration", !showingSessions),
								sectionLink(historyPath, "Sessions", showingSessions),
								showingSessions
									? h.span.attrs(sx(styles.historyScope, ui.hint)).children(
											h.props.version === undefined ? "All versions" : `Version ${h.props.version}`,
											h.props.version === undefined
												? null
												: routeLink<Message>(h, allVersions, Message.Link({ href: allVersions }))
														.attrs(sx(ui.underlined))
														.children("Show all versions"),
										)
									: null,
							),
				),
				archiveError === null || receipt !== null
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
											Saved: () => Message.SavedEdit(),
											Cancelled: () => Message.CancelEdit(),
											ChangedCreate: () => undefined,
										},
										fallback: (result) => deferred(result, h, "Loading editor…"),
									}),
								),
						]
					: historySearch === undefined
						? configuration(h, agent, state, readOnly)
						: AgentSessions(h, {
								props: {
									search: {
										...historySearch,
										agent: agent.id,
										...(h.props.version === undefined ? {} : { agent_version: h.props.version }),
									},
									embedded: true,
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
			CheckArchive.layer,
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
		const { version: rawVersion, view, connection, ...sessions } = search
		const version = readRouteNumber(rawVersion)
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
				...(view === "sessions" ? { sessions } : {}),
				...(connection === undefined ? {} : { connection }),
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
) {
	const { showYaml, yaml, loadingYaml, yamlError, examples, exportState, exportError } = state
	const supported = isAgentHarness(agent.harness)
	const { harness } = agent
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
					),
				h.aside
					.attrs({ "aria-label": "Runtime", ...sx(styles.facts) })
					.children(
						h.h2.attrs(sx(styles.sectionTitle)).children("Runtime"),
						DescriptionList(h, [
							...Description(h, "Harness", [
								isAgentHarness(harness) ? harnessLabels[harness] : harness,
							]),
							...Description(h, "Model", [h.span.attrs(sx(ui.code)).children(agent.model.id)]),
							...Description(h, "Version", [`v${agent.version}`]),
							...Description(h, "Created", [timeAgo(agent.created_at)]),
							...Description(h, "Updated", [timeAgo(agent.updated_at)]),
						]),
					),
			)
	return h.div.attrs(sx(sourceStyles.stack)).children(
		h.div
			.attrs(sx(styles.row))
			.children(
				supported
					? ModeControl(h, "Details", showYaml, false, false, (open) =>
							Message.ToggleYaml({ open }),
						)
					: null,
				agent.version > 1 || readOnly
					? Button(h, { variant: "outline", size: "sm" })
							.attr("aria-expanded", String(state.history))
							.on("click", Message.ToggleHistory())
							.children("Version history")
					: null,
			),
		state.history
			? AgentVersionHistory(h, {
					props: { id: agent.id, version: agent.version, current: !readOnly },
				})
			: null,
		agent.archived_at !== null
			? null
			: h.section.attrs({ "aria-label": "Code and export", ...sx(styles.section) }).children(
					h.div.attrs(sx(styles.row)).children(
						Button(h, { size: "sm", variant: "outline" })
							.attrs({
								"aria-expanded": String(examples),
								"aria-controls": examples ? codeExamplesId : undefined,
							})
							.on("click", Message.ToggleExamples())
							.children("Code examples"),
						readOnly
							? null
							: Button(h, { size: "sm", variant: "outline" })
									.disabled(exportState === "exporting" || !supported)
									.on("click", Message.Export())
									.children(
										exportState === "exporting" ? "Preparing download…" : "Download project",
									),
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
		!supported || !showYaml
			? details()
			: h.section
					.attrs({ "aria-label": "Agent YAML", ...sx(sourceStyles.section) })
					.children(
						yamlError === null ? null : Callout(h, "error", [yamlError]),
						yaml === null || !sameRevision(yaml, agent)
							? loadingYaml
								? h.p
										.attrs({ role: "status", ...sx(sourceStyles.description) })
										.children("Loading YAML…")
								: null
							: [
									h.div
										.attrs(sx(sourceStyles.toolbar))
										.children(
											h.span.attrs(sx(ui.label)).children("Agent definition"),
											CopyButton(h, { props: { value: yaml.text, label: "Copy agent YAML" } }),
										),
									h.pre.attrs(sx(sourceStyles.preview)).children(h.code.children(yaml.text)),
								],
					),
	)
}

function toolSummary(h: Html.H<Message>, agent: Agent) {
	const custom = agent.tools.filter((tool) => tool.type === "custom")
	const apis = agent.tools.filter((tool) => tool.type === "openapi_toolset")
	return h.section.attrs(sx(toolStyles.toolSummary)).children(
		h.h2.attrs(sx(ui.label)).children("Tools"),
		agent.mcp_servers.length === 0 && custom.length === 0 && apis.length === 0
			? h.p.attrs(sx(ui.controlHint)).children("No tools configured.")
			: DescriptionList(h, [
					...agent.mcp_servers.flatMap((server) =>
						Description(h, `MCP server ${server.name}`, [
							h.span.attrs(sx(ui.codeSmall)).children(server.url),
							h.span.attrs(sx(toolStyles.description)).children(policySummary(agent, server.name)),
						]),
					),
					...custom.flatMap((tool) =>
						Description(h, `Custom tool ${tool.name}`, [tool.description]),
					),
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
									api.operations.map(({ name, method, path }) => {
										const permission = configuredToolPermission(api, name)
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
