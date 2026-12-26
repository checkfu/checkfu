import { onceTime } from "@checkfu/domain/Automation"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Clock, Effect, Schema, Stream } from "effect"
import { newIdempotencyKey } from "../api.ts"
import { localTimezone } from "../automation-firing-label.ts"
import { draftOf, emptyDraft, scheduleOf } from "../automation-form-draft.ts"
import type { AutomationDraft } from "../automation-form-draft.ts"
import { cronExpressionDescription, platformEventsSentence } from "../automation-labels.ts"
import { GetAgent, RefreshAgent } from "../effect-ui/AgentReads.ts"
import { Automation, Draft, ScheduleSeed } from "../effect-ui/AutomationData.ts"
import { AutomationChanged } from "../effect-ui/AutomationCache.ts"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import {
	blockDraftNavigation,
	hrefWith,
	Navigate,
	RetryDiscardedNavigation,
} from "../effect-ui/Navigation.ts"
import {
	CheckWorkspaceCredentials,
	ReloadWorkspaceCredentials,
	credentialKey,
	credentialsProblem,
	findServers,
	uncheckedCredentials,
} from "../effect-ui/WorkspaceCredentials.ts"
import {
	GetMountChecks,
	GetWorkspaceEnvironment,
	ListWorkspaceItems,
	ReloadMountChecks,
	ReloadWorkspaceItems,
	ResourceRow,
	agentItem,
	mountArgs,
} from "../effect-ui/WorkspaceData.ts"
import type { Workspace } from "../effect-ui/WorkspaceData.ts"
import { incomingSetupHref, newEventAutomationHref } from "../incoming-setup-paths.ts"
import type { Text } from "./automation-form-messages.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"
import { emptyDraft as emptyResource } from "../session-resources.ts"
import {
	Conflict,
	Message,
	Recovery,
	TriggerMode,
	WorkspaceChoiceKind,
} from "./automation-form-messages.ts"
import { workspaceMachine } from "./workspace-machine.ts"
import { workspaceChoice } from "./WorkspaceSelections.ts"
import { mountStatus } from "./workspace-mount-status.ts"
import {
	AttachmentRecovery,
	AttachmentSignIn,
	finishAttachmentSignIn,
} from "./attachment-recovery.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

class PreviewSchedule extends Query.Service<PreviewSchedule>()("dashboard/PreviewSchedule", {
	args: Schema.Struct({ expression: Schema.String, timezone: Schema.String }),
	success: Schema.Array(Schema.Struct({ at: Schema.String, label: Schema.String })),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: async (signal) =>
				(await import("../automation-schedule-preview.ts")).loadSchedulePreview(args, signal),
			catch: collectionError,
		}).pipe(Effect.delay("200 millis")),
	)
}

const DraftDiscardDialog = Component.lazy("DraftDiscardDialog", () =>
	import("../effect-ui/DraftDiscardDialog.ts").then(({ DraftDiscardDialog }) => DraftDiscardDialog),
)
const ContextEditor = Component.lazy("AutomationContextEditor", () =>
	import("./AutomationContextEditor.ts").then(
		({ AutomationContextEditor }) => AutomationContextEditor,
	),
)
const AutomationSchedulePreset = Component.lazy("AutomationSchedulePreset", () =>
	import("./AutomationSchedulePreset.ts").then((module) => module.AutomationSchedulePreset),
)
const ScheduleTimezone = Component.lazy("ScheduleTimezone", () =>
	import("./AutomationSchedulePreset.ts").then((module) => module.ScheduleTimezone),
)
const WorkspaceSetup = Component.lazy("AutomationWorkspaceSetup", () =>
	import("./SessionResourceSetup.ts").then(({ SessionResourceSetup }) => SessionResourceSetup),
)
const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
const AutomationRuntimeNotice = Component.lazy("AutomationRuntimeNotice", () =>
	import("./AutomationRuntimeNotice.ts").then(
		({ AutomationRuntimeNotice }) => AutomationRuntimeNotice,
	),
)
// Load the recovery controls with the submit module before sending a write.
const loadActions = () => import("./automation-form-write.ts")
const AutomationRecovery = Component.lazy("AutomationRecovery", () =>
	loadActions().then(({ AutomationRecovery }) => AutomationRecovery),
)

const styles = stylex.create({
	form: { maxWidth: "55rem" },
	section: {
		display: "grid",
		minWidth: 0,
		gap: space.lg,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
		paddingBlock: space.lg,
	},
	definition: {
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
		padding: space.lg,
		marginBottom: space.lg,
	},
	typePicker: { display: "grid", gap: space.md, paddingBlock: space.lg },
	typeOptions: { display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: space.md },
	typeOption: {
		display: "grid",
		alignContent: "start",
		gap: space.sm,
		padding: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.md,
	},
	typeButton: { justifySelf: "start", whiteSpace: "normal" },
	sectionContent: { display: "grid", gap: space.xl, minWidth: 0 },
	sectionTitle: { fontWeight: 600, letterSpacing: "-0.015em" },
	preview: {
		backgroundColor: color.muted,
		borderRadius: radius.md,
		padding: space.lg,
		display: "grid",
		gap: space.sm,
	},
	previewTimes: {
		display: "grid",
		gridTemplateColumns: { default: "1fr", [screen.sm]: "repeat(2, minmax(0, 1fr))" },
		gap: space.sm,
	},
	buttonBar: {
		display: "flex",
		justifyContent: "flex-end",
		gap: space.md,
		position: "sticky",
		bottom: 0,
		zIndex: 1,
		backgroundColor: color.background,
		borderTop: `1px solid ${color.border}`,
		paddingBlock: space.lg,
	},
	trigger: { display: "flex", gap: space.md, flexWrap: "wrap" },
	fields: { display: "flex", flexDirection: "column", minWidth: 0 },
	smallFields: { display: "flex", flexDirection: "column", gap: space.lg },
	setupAction: { alignSelf: "start", justifySelf: "start" },
	columns: {
		display: "grid",
		alignItems: "start",
		gap: space.xl,
		gridTemplateColumns: { default: "1fr", [screen.sm]: "minmax(0, 1.35fr) minmax(0, 1fr)" },
	},
})

const automationTypes = [
	{
		id: "agent",
		workflow: false,
		label: "Run an Agent",
		hint: "Send a task to one Agent on each run.",
	},
	{
		id: "workflow",
		workflow: true,
		label: "Build a workflow",
		hint: "Connect steps for data, tools, or Agents.",
	},
] as const

const Attempt = Schema.Struct({
	intent: Schema.String,
	key: Schema.String,
	submitted: Draft,
	scope: Schema.NullOr(Schema.String),
	seed: Schema.NullOr(ScheduleSeed),
	eventDriven: Schema.Boolean,
	recipe: Schema.optionalKey(Schema.JsonObject),
})
const Events = UiSchema.TaggedEnum({ Closed: {}, Saved: { id: Schema.String } })

/** Whether a workflow document has an agent step, the only kind that reads the automation's agent, environment and prompt. */
const hasAgentStep = (value: unknown): boolean =>
	Array.isArray(value)
		? value.some(hasAgentStep)
		: typeof value === "object" && value !== null
			? ("type" in value && value.type === "agent") || Object.values(value).some(hasAgentStep)
			: false
const Props = Schema.Struct({
	initial: Schema.NullOr(Automation),
	seed: Schema.NullOr(ScheduleSeed),
	initialTrigger: Schema.optionalKey(TriggerMode),
	environmentId: Schema.optionalKey(Schema.String),
	mountSetup: Schema.optionalKey(Schema.Struct({ mount: ResourceRow, href: Schema.String })),
	workflow: Schema.optionalKey(Schema.Boolean),
	recipe: Schema.optionalKey(
		Schema.Struct({ draft: Draft, plan: Schema.JsonObject, events: Schema.Array(Schema.String) }),
	),
	frequentSchedule: Schema.optionalKey(Schema.Boolean),
	source: Schema.optionalKey(Schema.String),
	pollSource: Schema.optionalKey(Schema.String),
})
const Model = Schema.Struct({
	base: Schema.NullOr(Automation),
	draft: Draft,
	trigger: TriggerMode,
	visible: Schema.Boolean,
	upcoming: Schema.NullOr(Schema.Int),
	setup: Schema.NullOr(WorkspaceChoiceKind),
	contextOpen: Schema.Boolean,
	choosingFile: Schema.Boolean,
	uploadBlocked: Schema.Boolean,
	attachmentRecovery: AttachmentRecovery,
	pending: Schema.Boolean,
	attempt: Schema.NullOr(Attempt),
	recovery: Recovery,
	review: Schema.NullOr(Schema.Array(Conflict)),
	error: Schema.NullOr(Schema.String),
	initialDraft: Schema.NullOr(Schema.String),
	navigation: Schema.NullOr(Router.Attempt),
	discardingDraft: Schema.Boolean,
})
type Model = typeof Model.Type
const candidateTime = ({ trigger, draft }: Model) =>
	trigger === "once" ? onceTime(draft.onceAt?.trim() ?? "") : 0

const observeSchedule = (at: number) =>
	Subscription.make("automation-once", String(at), () => {
		const expiry = Effect.gen(function* () {
			let remaining = at - (yield* Clock.currentTimeMillis)
			// Browser timers accept only signed 32-bit delays.
			while (remaining > 0) {
				yield* Effect.sleep(Math.min(remaining, 2_147_483_647))
				remaining = at - (yield* Clock.currentTimeMillis)
			}
			return Message.ScheduleChecked({ at, upcoming: false })
		})
		return Stream.fromEffect(Clock.currentTimeMillis).pipe(
			Stream.flatMap((now) => {
				const first = Stream.make(Message.ScheduleChecked({ at, upcoming: at > now }))
				return at > now ? Stream.concat(first, Stream.fromEffect(expiry)) : first
			}),
		)
	})
const fingerprint = ({ draft, trigger }: Pick<Model, "draft" | "trigger">) =>
	canonicalJson({ draft, trigger })
const ContextSection = Html.ref("AutomationForm.context", "section")
const SetupTrigger = Html.ref("AutomationForm.setup", "button")
const queryNames = { agent: "agents", environment: "environments", vault: "vaults" } as const
type WorkspaceListing = Component.QueryResultOf<Component.QueryOne<typeof ListWorkspaceItems>>
const singleActiveId = (query: WorkspaceListing) => {
	const page = valueOf(query)
	if (page?.more._tag !== "End") {
		return undefined
	}
	const active = page.items.filter(({ archived }) => !archived)
	return active.length === 1 ? active[0]?.id : undefined
}
const selectedWorkspaceId = (id: string, listing: WorkspaceListing, workflow?: boolean) =>
	id || (workflow === true ? undefined : singleActiveId(listing))
const reloadAgent = (id: string, pin: AutomationDraft["agentPin"]) => [
	RefreshAgent.make({ id }),
	...(pin?.id === id ? [RefreshAgent.make({ id, version: pin.version })] : []),
]
const reloadEnvironment = (environmentId: string) =>
	ReloadWorkspaceItems.make({ kind: "environments", environmentId })
const workspaceOf = (draft: AutomationDraft): Workspace => ({
	resources: draft.context.resources,
	vaultIds: draft.context.vaultIds,
	explicit: Object.fromEntries(
		draft.context.bindings.map(({ mcp_server_name, ...binding }) => [mcp_server_name, binding]),
	),
	forMachine: draft.context.forMachine,
	machine: draft.context.machine,
})
const withWorkspace = (
	draft: AutomationDraft,
	{ resources, vaultIds, explicit, forMachine, machine }: Workspace,
): AutomationDraft => ({
	...draft,
	context: {
		resources,
		vaultIds,
		forMachine,
		machine,
		customTools: draft.context.customTools,
		approvals: draft.context.approvals,
		bindings: Object.entries(explicit).map(([mcp_server_name, binding]) => ({
			mcp_server_name,
			...binding,
		})),
	},
})
const chooseWorkspace = (
	draft: AutomationDraft,
	kind: typeof WorkspaceChoiceKind.Type,
	id: string,
) => ({
	...draft,
	...(kind === "agent" ? { agentId: id, agentPin: undefined } : { environmentId: id }),
})

const changesContext = (base: AutomationDraft | undefined, draft: AutomationDraft) =>
	base === undefined ||
	base.agentId !== draft.agentId ||
	base.agentPin?.version !== draft.agentPin?.version ||
	base.environmentId !== draft.environmentId ||
	canonicalJson(base.context) !== canonicalJson(draft.context)
const emptySchedule = (zone: string) => {
	const { expression, timezone } = emptyDraft(zone)
	return { expression, timezone }
}
class Save extends Command.Service<Save>()("dashboard/SaveAutomationForm", {
	args: {
		base: Schema.NullOr(Automation),
		attempt: Attempt,
		deadline: Schema.optionalKey(Schema.Int),
	},
	success: Message,
	invalidates: () => [CatalogChanged, AutomationChanged],
}) {
	static readonly layer = this.toLayer(({ deadline, ...args }) =>
		Effect.gen(function* () {
			if (deadline !== undefined && (yield* Clock.currentTimeMillis) >= deadline) {
				return Message.ScheduleExpired()
			}
			return yield* Effect.promise((signal) =>
				loadActions().then(
					({ saveAutomation }) => saveAutomation(args, signal),
					() =>
						Message.Failed({
							message: "Could not load the form actions. Reload the page and try again.",
							signedOut: false,
							scope: args.attempt.scope,
							scopeChanged: false,
							missing: false,
						}),
				),
			)
		}),
	)
}

// Let the navigation guard release and the dialog close before replaying history.
const submitForm = ({ fields }: Html.SubmitPayload) =>
	Message.Submit({ confirmReview: fields["confirm-review"] === "yes" })

export const AutomationForm = Html.component({
	name: "AutomationForm",
	props: Props,
	model: Model,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		agents: { query: ListWorkspaceItems, args: () => ({ kind: "agents" as const }) },
		environments: { query: ListWorkspaceItems, args: () => ({ kind: "environments" as const }) },
		environment: {
			query: GetWorkspaceEnvironment,
			args: ({ model: { draft }, queries }) => {
				const id = selectedWorkspaceId(draft.environmentId, queries.environments, draft.workflow)
				return id === undefined ? undefined : { id }
			},
			dropPrevious: true,
		},
		agent: {
			query: GetAgent,
			args: ({ model: { draft, base }, props, queries }) => {
				const id = selectedWorkspaceId(draft.agentId, queries.agents, draft.workflow)
				const pin = draft.agentPin
				return id === undefined || id === ""
					? undefined
					: {
							id,
							...(pin?.id === id && (props.seed !== null || base?.agent?.id === id)
								? { version: pin.version }
								: {}),
						}
			},
			dropPrevious: true,
		},
		owner: {
			query: GetAgent,
			args: ({ model }) => (model.draft.agentId === "" ? undefined : { id: model.draft.agentId }),
			dropPrevious: true,
		},
		schedule: {
			query: PreviewSchedule,
			args: ({ model: { draft, trigger } }) => {
				const expression = draft.expression.trim()
				const timezone = draft.timezone.trim()
				return trigger === "cron" && expression !== "" && timezone !== ""
					? { expression, timezone }
					: undefined
			},
			dropPrevious: true,
		},
		mounts: {
			query: GetMountChecks,
			args: ({ model: { draft } }) => {
				const args = mountArgs(draft.context.resources)
				return args.refs.length === 0 ? undefined : args
			},
			dropPrevious: true,
		},
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model: { draft }, queries }) =>
				findServers(valueOf(queries.agent)).length > 0 ||
				draft.context.forMachine ||
				draft.context.vaultIds.length > 0
					? { kind: "vaults" as const }
					: undefined,
		},
		credentials: {
			query: CheckWorkspaceCredentials,
			args: ({ model: { draft }, queries }) =>
				draft.context.vaultIds.length > 0 || draft.context.bindings.length > 0
					? credentialKey(workspaceOf(draft), valueOf(queries.agent))
					: undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => {
			const defaults =
				props.initial !== null
					? draftOf(props.initial)
					: (props.seed?.draft ??
						props.recipe?.draft ?? {
							...emptyDraft(localTimezone()),
							environmentId: props.environmentId ?? "",
						})
			const draft = props.workflow === true ? { ...defaults, workflow: true } : defaults
			const trigger: typeof TriggerMode.Type =
				props.source !== undefined
					? "manual"
					: props.initial !== null
						? (props.initial.schedule?.type ?? "manual")
						: props.seed?.draft.onceAt
							? "once"
							: props.seed?.draft.expression || props.recipe?.draft.expression
								? "cron"
								: (props.initialTrigger ?? "manual")
			const mounted = props.mountSetup
			const initial = {
				trigger,
				draft:
					mounted === undefined
						? draft
						: { ...draft, context: { ...draft.context, resources: [mounted.mount] } },
			}
			return {
				...initial,
				visible: true,
				upcoming: null,
				base: props.initial,
				setup: null,
				initialDraft: fingerprint(initial),
				navigation: null,
				discardingDraft: false,
				contextOpen: props.initial !== null || mounted !== undefined,
				choosingFile: false,
				uploadBlocked: false,
				attachmentRecovery: null,
				pending: false,
				attempt: null,
				recovery: null,
				review: null,
				error: null,
			}
		},
		subscriptions: ({ model }) => {
			const at = candidateTime(model)
			return [
				HtmlSubscription.onVisibility((visible) => Message.ScheduleVisibility({ visible })),
				model.visible && at > 0 && observeSchedule(at),
				!model.discardingDraft &&
					model.initialDraft !== null &&
					(model.pending || model.uploadBlocked || model.initialDraft !== fingerprint(model)) &&
					blockDraftNavigation("automation-draft", (attempt) =>
						Message.ReviewNavigation({ attempt }),
					),
			]
		},
		update: {
			ScheduleVisibility: ($, { visible }) =>
				$.evolve({ visible, upcoming: visible ? $.model.upcoming : null }),
			ScheduleChecked: ($, { at, upcoming }) =>
				candidateTime($.model) === at ? $.evolve({ upcoming: upcoming ? at : null }) : $.model,
			ScheduleExpired: ($) => $.evolve({ pending: false, attempt: null, upcoming: null }),
			ReviewNavigation: ($, { attempt }) => $.evolve({ navigation: attempt }),
			KeepEditing: ($) => $.evolve({ navigation: null }),
			DiscardDraft: ($) => {
				const { navigation, pending, uploadBlocked } = $.model
				return navigation === null || pending || uploadBlocked
					? $.model
					: $.evolve({ navigation: null, discardingDraft: true }).run(
							RetryDiscardedNavigation.make({ attempt: navigation }).pipe(
								Command.map((outcome) =>
									outcome === "blocked" ? Message.RetryBlocked() : Component.noop,
								),
							),
						)
			},
			RetryBlocked: ($) => $.evolve({ discardingDraft: false }),
			ChangeText: ($, { field, value }) =>
				$.evolve({ draft: { ...$.model.draft, [field]: value } }),
			SetTrigger: ($, { trigger }) => {
				const { draft, pending } = $.model
				if ($.props.source !== undefined || pending) {
					return $.model
				}
				return $.evolve({
					trigger,
					draft:
						trigger === "cron" && draft.expression === "" && draft.timezone === ""
							? { ...draft, ...emptySchedule(localTimezone()) }
							: draft,
				})
			},
			// A new workflow has only an End step, so a schedule waits until it has steps to run.
			SetWorkflow: ($, { workflow }) =>
				$.evolve({
					draft: { ...$.model.draft, workflow },
					...(workflow ? { trigger: "manual" as const } : {}),
				}),
			ChangeChoice: ($, { kind, id }) =>
				$.evolve({ draft: chooseWorkspace($.model.draft, kind, id) }),
			OpenSetup: ($, { kind }) => $.evolve({ setup: kind }),
			CloseSetup: ($, { id }) => {
				const kind = $.model.setup
				return kind === null
					? $.model
					: $.evolve({
							setup: null,
							draft: id === undefined ? $.model.draft : chooseWorkspace($.model.draft, kind, id),
						}).run(HtmlCommand.focus(SetupTrigger.at(kind), () => Component.noop))
			},
			ChangeWorkspace: ($, { workspace }) =>
				$.evolve({ draft: withWorkspace($.model.draft, workspace) }),
			ChangeTools: ($, { value }) =>
				$.evolve({
					draft: { ...$.model.draft, context: { ...$.model.draft.context, customTools: value } },
				}),
			ChangeApprovals: ($, { value }) =>
				$.evolve({
					draft: { ...$.model.draft, context: { ...$.model.draft.context, approvals: value } },
				}),
			AddedResource: ($, { kind }) => {
				const workspace = workspaceOf($.model.draft)
				return $.evolve({
					draft: withWorkspace($.model.draft, {
						...workspace,
						resources: [
							...workspace.resources,
							{ ...emptyResource(kind), key: newIdempotencyKey() },
						],
					}),
				})
			},
			ChangedResource: ($, { row }) => {
				const workspace = workspaceOf($.model.draft)
				return $.evolve({
					draft: withWorkspace($.model.draft, {
						...workspace,
						resources: workspace.resources.map((item) => (item.key === row.key ? row : item)),
					}),
				})
			},
			RemovedResource: ($, { key }) => {
				const workspace = workspaceOf($.model.draft)
				return $.evolve({
					draft: withWorkspace($.model.draft, {
						...workspace,
						resources: workspace.resources.filter((item) => item.key !== key),
					}),
				})
			},
			ToggleContext: ($) =>
				$.evolve({ contextOpen: true }).run(
					HtmlCommand.focus(ContextSection, () => Component.noop),
				),
			ToggleFiles: ($) => $.evolve({ choosingFile: !$.model.choosingFile }),
			FileSelected: ($, { id }) => {
				const workspace = workspaceOf($.model.draft)
				const exists = workspace.resources.some((row) => row.type === "file" && row.fileId === id)
				const resources: ReadonlyArray<ResourceRow> = exists
					? workspace.resources
					: [...workspace.resources, { type: "file", key: id, fileId: id, mountPath: "" }]
				return $.evolve({
					choosingFile: false,
					uploadBlocked: false,
					attachmentRecovery: null,
					draft: withWorkspace($.model.draft, { ...workspace, resources }),
				})
			},
			UploadBlocked: ($, { blocked }) =>
				$.evolve({
					uploadBlocked: blocked,
					attachmentRecovery: blocked ? $.model.attachmentRecovery : null,
				}),
			AttachmentSignInRequired: ($, { key }) =>
				$.evolve({ attachmentRecovery: { key, phase: "sign-in" } }),
			AttachmentAuthenticated: ($) => {
				const { draft } = $.model
				const agent = selectedWorkspaceId(draft.agentId, $.queries.agents, draft.workflow)
				const environment = selectedWorkspaceId(
					draft.environmentId,
					$.queries.environments,
					draft.workflow,
				)
				return $.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "ready"),
				}).run(
					ReloadWorkspaceItems.make({ kind: "agents" }),
					ReloadWorkspaceItems.make({ kind: "environments" }),
					...(agent === undefined ? [] : reloadAgent(agent, draft.agentPin)),
					...(environment === undefined ? [] : [reloadEnvironment(environment)]),
				)
			},
			DismissAttachmentSignIn: ($) =>
				$.evolve({
					attachmentRecovery: finishAttachmentSignIn($.model.attachmentRecovery, "dismissed"),
				}),
			RemoveBinding: ($, { name }) =>
				$.evolve({
					draft: {
						...$.model.draft,
						context: {
							...$.model.draft.context,
							bindings: $.model.draft.context.bindings.filter(
								({ mcp_server_name }) => name !== mcp_server_name,
							),
						},
					},
				}),
			More: ($, { kind }) => $.loadMore(queryNames[kind]),
			Retry: ($, { kind }) => {
				const key = queryNames[kind]
				return valueOf($.queries[key])?.more._tag === "Failed"
					? $.loadMore(key)
					: $.run(ReloadWorkspaceItems.make({ kind: key }))
			},
			RefreshChoices: ($) =>
				$.run(
					ReloadWorkspaceItems.make({ kind: "agents" }),
					ReloadWorkspaceItems.make({ kind: "environments" }),
				),
			RetryAgent: ($) => {
				const id = selectedWorkspaceId(
					$.model.draft.agentId,
					$.queries.agents,
					$.model.draft.workflow,
				)
				return id === undefined ? $.model : $.run(...reloadAgent(id, $.model.draft.agentPin))
			},
			RetryEnvironment: ($) => {
				const id = selectedWorkspaceId(
					$.model.draft.environmentId,
					$.queries.environments,
					$.model.draft.workflow,
				)
				return id === undefined ? $.model : $.run(reloadEnvironment(id))
			},
			RetryMounts: ($) => $.run(ReloadMountChecks.make(mountArgs($.model.draft.context.resources))),
			RetryCredentials: ($) =>
				$.run(
					ReloadWorkspaceCredentials.make(
						credentialKey(workspaceOf($.model.draft), valueOf($.queries.agent)),
					),
				),
			Authenticated: ($) =>
				$.model.recovery === "signed-out" ? $.evolve({ recovery: "ready-to-retry" }) : $.model,
			Submit: ($, { confirmReview }) => {
				const { pending, recovery, attempt: previous, review } = $.model
				if (
					pending ||
					recovery === "signed-out" ||
					recovery === "changed-scope" ||
					(review !== null) !== confirmReview
				) {
					return $.model
				}
				if (recovery === "ready-to-retry" && previous !== null) {
					return $.evolve({ pending: true }).run(
						Save.make({ base: $.model.base, attempt: previous }).pipe(
							Command.afterRefetch("5 seconds"),
						),
					)
				}
				const context = formState($.model, $.queries)
				if (!context.canSubmit) {
					return $.model
				}
				const { draft, intent, agent, machine, needsContext, retry } = context
				const submitted =
					retry?.submitted ??
					(needsContext && agent !== undefined
						? {
								...draft,
								agentPin:
									draft.agentPin?.id === agent.id
										? draft.agentPin
										: { id: agent.id, version: agent.version },
								context: {
									...draft.context,
									machine: Object.fromEntries(
										machine.bindings.map(({ credential_id, env }) => [credential_id, env ?? ""]),
									),
								},
							}
						: draft)
				const attempt = retry ?? {
					intent,
					key: newIdempotencyKey(),
					submitted,
					scope: $.model.base === null ? null : (previous?.scope ?? null),
					seed: $.props.seed,
					eventDriven: $.props.source !== undefined,
					...($.props.recipe === undefined ? {} : { recipe: $.props.recipe.plan }),
				}
				return $.evolve({ pending: true, attempt, error: null }).run(
					Save.make({
						base: $.model.base,
						attempt,
						...(context.deadline === undefined ? {} : { deadline: context.deadline }),
					}).pipe(Command.afterRefetch("5 seconds")),
				)
			},
			DiscardAttempt: ($) =>
				$.model.pending ? $.model : $.evolve({ attempt: null, recovery: null, error: null }),
			Saved: ($, { id }) => {
				const saved = $.evolve({
					pending: false,
					attempt: null,
					recovery: null,
					initialDraft: null,
					navigation: null,
				})
				const { navigation } = $.model
				const editing = $.props.initial !== null
				if (navigation !== null) {
					return saved.run(
						RetryDiscardedNavigation.make({ attempt: navigation }).pipe(
							Command.map((outcome) =>
								editing || outcome === "blocked" ? Message.Saved({ id }) : Component.noop,
							),
						),
					)
				}
				if (editing) {
					return saved.emit(Events.Saved({ id }))
				}
				const { source, pollSource } = $.props
				const href =
					source === undefined
						? hrefWith(`/automations/${encodeURIComponent(id)}`, { poll_source: pollSource })
						: incomingSetupHref(source, id)
				return saved.run(Navigate.make({ href }))
			},
			Review: ($, { latest, draft, conflicts }) =>
				$.evolve({
					base: latest,
					draft,
					trigger: scheduleOf(draft)?.type ?? "manual",
					review: conflicts,
					pending: false,
					attempt: null,
					recovery: null,
				}),
			Failed: ($, { message, signedOut, missing, scope, scopeChanged }) => {
				const previous = $.model.attempt
				const attempt =
					previous !== null && (scope !== null || signedOut) ? { ...previous, scope } : null
				if (attempt !== null && (signedOut || scopeChanged)) {
					return $.evolve({
						pending: false,
						attempt,
						recovery: scopeChanged ? "changed-scope" : "signed-out",
						error: null,
					})
				}
				if (signedOut) {
					const path =
						$.props.source !== undefined
							? newEventAutomationHref($.props.source)
							: ($.props.mountSetup?.href ??
								hrefWith("/automations/new", {
									from_session: $.props.seed?.sessionId,
									environment: $.props.environmentId,
									poll_source: $.props.pollSource,
								}))
					return $.evolve({ pending: false, attempt: null, recovery: null }).run(
						Navigate.make({ href: hrefWith("/sign-in", signInSearch(path)), replace: true }),
					)
				}
				const next = $.evolve({ pending: false, error: message, attempt, recovery: null })
				const environment = previous?.submitted.environmentId
				return !missing
					? next
					: next.run(
							ReloadMountChecks.make(mountArgs($.model.draft.context.resources)),
							ReloadWorkspaceItems.make({ kind: "environments" as const }),
							ReloadWorkspaceItems.make({ kind: "agents" as const }),
							...(environment === undefined ? [] : [reloadEnvironment(environment)]),
						)
			},
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Cancel: ($) => $.emit(Events.Closed()),
		},
		view: (h, model) => {
			const reviewNavigation =
				model.navigation === null || model.discardingDraft
					? null
					: DraftDiscardDialog(h, {
							props: {
								resource: "automation",
								closing: false,
								pending: model.pending || model.uploadBlocked,
							},
							onEmit: {
								KeepEditing: () => Message.KeepEditing(),
								Discard: () => Message.DiscardDraft(),
							},
							fallback: (result) =>
								result._tag === "Failure"
									? Button(h).on("click", Message.KeepEditing()).children("Keep editing")
									: h.p.attr("role", "status").children("Loading draft review…"),
						})
			if (model.setup !== null) {
				return h.div.children(
					reviewNavigation,
					WorkspaceSetup(h, {
						props: { kind: model.setup, optional: true },
						onEmit: (event) =>
							event._tag === "Selected"
								? Message.CloseSetup({ id: event.choice.id })
								: event._tag === "Cancelled"
									? Message.CloseSetup({})
									: undefined,
						fallback: (result) => loadingPart(h, result, "setup"),
					}),
				)
			}
			const eventDriven = h.props.source !== undefined
			const recipeEvents = h.props.recipe?.events ?? []
			const agentDefaults =
				h.props.recipe === undefined || hasAgentStep(h.props.recipe.plan["nodes"])
			const state = formState(model, h.queries)
			const { draft, workspace, mounts, credentials, checkingCredentials, servers, unused, retry } =
				state
			const schedule = scheduleOf(draft)
			const onceAt = candidateTime(model)
			const onceIso = model.upcoming === onceAt ? new Date(onceAt).toISOString() : null
			const firings =
				schedule?.type === "once"
					? onceIso === null
						? []
						: [
								{
									at: onceIso,
									label: `${onceIso.replace("T", " ").replace(/(?:\.000)?Z$/u, " UTC")}, ${new Date(onceAt).toLocaleString()} in your time zone`,
								},
							]
					: (valueOf(h.queries.schedule) ?? [])
			const previewMessage =
				model.trigger === "once"
					? onceAt === 0
						? "Enter a UTC timestamp to preview the run."
						: "This time has passed. There is no upcoming scheduled run."
					: h.queries.schedule.waiting
						? "Checking the schedule…"
						: (errorOf(h.queries.schedule)?.message ??
							"Check the schedule and timezone to preview upcoming runs.")
			const agents = valueOf(h.queries.agents)
			const environments = valueOf(h.queries.environments)
			const vaults = valueOf(h.queries.vaults)
			const agentError = errorOf(h.queries.agent) ?? errorOf(h.queries.owner)
			const environmentError = errorOf(h.queries.environment)
			const checkingAgent = h.queries.agent.waiting || h.queries.owner.waiting
			const sourceRuntime = h.props.seed?.runtime
			const reviewedAgent =
				checkingAgent || state.agentUnavailable || agentError !== undefined
					? undefined
					: state.agent
			const retryPin = retry?.submitted.agentPin
			const runtimeReview =
				sourceRuntime !== undefined &&
				reviewedAgent !== undefined &&
				(retryPin === undefined ||
					(retryPin.id === reviewedAgent.id && retryPin.version === reviewedAgent.version)) &&
				(sourceRuntime.model !== reviewedAgent.model.id || sourceRuntime.customizedAgent === true)
			const blocked = model.pending || model.recovery !== null
			const creating = model.base === null
			const choosesType = creating && h.props.seed === null && h.props.recipe === undefined
			const newWorkflow = choosesType && draft.workflow === true
			const pendingCreation = creating && model.attempt !== null && model.attempt.scope !== null
			const needsSignIn = model.recovery === "signed-out"
			const attachmentSignIn = !needsSignIn && model.attachmentRecovery?.phase === "sign-in"
			const text = (
				field: Exclude<typeof Text.Type, "message">,
				label: string,
				{ required, ...options }: { required?: boolean; description?: string } = {},
			) =>
				Field(h, { id: `automation-${field}`, label, ...options }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, required: required ? "" : undefined })
						.value(draft[field] ?? "")
						.on("input", ({ value }) => Message.ChangeText({ field, value })),
				])
			const picker = (kind: "agent" | "environment", value: string) => {
				const query = kind === "agent" ? h.queries.agents : h.queries.environments
				const pages = kind === "agent" ? agents : environments
				const saved =
					kind === "environment"
						? state.environment
						: state.agent === undefined
							? undefined
							: agentItem(state.agent)
				const choiceGone =
					saved?.archived === true ||
					(kind === "agent" ? state.agentUnavailable : environmentError?.unavailable === true)
				const items = (pages?.items ?? []).filter(
					({ id, archived }) => !archived && !(choiceGone && id === value),
				)
				if (!choiceGone && saved?.id === value) {
					const index = items.findIndex(({ id }) => id === value)
					if (index === -1) {
						items.push(saved)
					} else {
						items[index] = saved
					}
				}
				return [
					...workspaceChoice(
						h,
						FindWorkspace,
						kind,
						items,
						value,
						{
							more: pages !== undefined && pages.more._tag !== "End",
							waiting: query.waiting || pages?.more._tag === "Loading",
							error:
								errorOf(query)?.message ??
								(pages?.more._tag === "Failed" ? pages.more.error.message : undefined),
						},
						{
							select: (id) => Message.ChangeChoice({ kind, id }),
							more: Message.More({ kind }),
							retry: Message.Retry({ kind }),
						},
						kind === "environment"
							? {
									checking: h.queries.environment.waiting,
									error:
										environmentError?.unavailable === false ? environmentError.message : undefined,
									retry: Message.RetryEnvironment(),
								}
							: {
									checking: checkingAgent,
									error: !choiceGone && agentError !== undefined ? agentError.message : undefined,
									retry: Message.RetryAgent(),
									pinnedVersion: draft.agentPin?.id === value ? draft.agentPin.version : undefined,
								},
					),
					Button(h, { type: "button", variant: "outline", size: "sm", style: styles.setupAction })
						.ref(SetupTrigger.at(kind))
						.disabled(model.uploadBlocked)
						.on("click", Message.OpenSetup({ kind }))
						.children(`New ${kind}`),
					draft.workflow === true && value !== ""
						? Button(h, { type: "button", variant: "ghost", size: "sm" })
								.on("click", Message.ChangeChoice({ kind, id: "" }))
								.children(`Clear ${kind}`)
						: null,
				]
			}
			const recovery =
				!pendingCreation && model.recovery === null && model.review === null
					? null
					: AutomationRecovery(h, {
							props: {
								recovery: model.recovery,
								review: model.review,
								creating,
								pendingCreation,
								pending: model.pending,
								canConfirm: state.canSubmit,
							},
							onEmit: (message) => message,
							fallback: (result) => loadingPart(h, result, "update"),
						})
			// Recovery has its own sign-in form. Keep it outside the draft form while signing in.
			const form = h.form
				.key("automation-draft")
				.attrs({
					hidden: needsSignIn || attachmentSignIn ? "" : undefined,
					inert: attachmentSignIn ? "" : undefined,
				})
				.on("submit", submitForm)
			return h.div.attrs(sx(styles.form)).children(
				reviewNavigation,
				needsSignIn ? recovery : null,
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
				form.children(
					needsSignIn ? null : recovery,
					h.fieldset
						.attrs(sx(styles.fields))
						.disabled(blocked)
						.children(
							choosesType
								? h.section.attrs(sx(styles.typePicker)).children(
										h.h2.attrs(sx(styles.sectionTitle)).children("Automation type"),
										h.div
											.attrs({
												role: "group",
												"aria-label": "Automation type",
												...sx(styles.typeOptions),
											})
											.children(
												automationTypes.map(({ id, workflow, label, hint }) => {
													const selected = (draft.workflow === true) === workflow
													const descriptionId = `automation-type-${id}`
													return h.div
														.key(id)
														.attrs(sx(styles.typeOption))
														.children(
															Button(h, {
																size: "sm",
																variant: selected ? "default" : "outline",
																style: styles.typeButton,
															})
																.attrs({
																	"aria-pressed": selected ? "true" : "false",
																	"aria-describedby": descriptionId,
																})
																.on("click", Message.SetWorkflow({ workflow }))
																.children(label),
															h.p.attrs({ id: descriptionId, ...sx(ui.hint) }).children(hint),
														)
												}),
											),
									)
								: null,
							h.section.attrs(sx(styles.section, styles.definition)).children(
								h.h2.attrs(sx(styles.sectionTitle)).children("Definition"),
								h.div.attrs(sx(styles.sectionContent)).children(
									h.div
										.attrs(sx(styles.columns))
										.children(
											text("name", "Name", { required: true }),
											text("description", "Description"),
										),
									agentDefaults
										? Field(
												h,
												{
													id: "automation-message",
													label: draft.workflow === true ? "Default prompt" : "Message",
												},
												(attrs) => [
													Textarea(h)
														.attrs({ ...attrs, required: draft.workflow === true ? undefined : "" })
														.value(draft.message)
														.on("input", ({ value }) =>
															Message.ChangeText({ field: "message", value }),
														),
												],
											)
										: null,
								),
							),
							h.section.attrs(sx(styles.section)).children(
								h.h2.attrs(sx(styles.sectionTitle)).children("Trigger"),
								h.div.attrs(sx(styles.sectionContent)).children(
									eventDriven
										? h.p
												.attrs(sx(ui.hint))
												.children("Runs when the connected endpoint receives an event.")
										: recipeEvents.length > 0
											? h.p.attrs(sx(ui.hint)).children(platformEventsSentence(recipeEvents))
											: newWorkflow
												? h.p
														.attrs(sx(ui.hint))
														.children(
															"Create the workflow and add its steps, then set a schedule for it.",
														)
												: h.div
														.attrs({
															role: "group",
															"aria-label": "Trigger",
															...sx(styles.trigger),
														})
														.children(
															...(
																[
																	["manual", "On demand"],
																	["cron", "On a schedule"],
																	["once", "Once"],
																] as const
															).map(([trigger, label]) =>
																Button(h, {
																	variant: model.trigger === trigger ? "default" : "outline",
																})
																	.key(trigger)
																	.attr(
																		"aria-pressed",
																		model.trigger === trigger ? "true" : "false",
																	)
																	.on("click", Message.SetTrigger({ trigger }))
																	.children(label),
															),
														),
									model.trigger === "cron"
										? [
												h.div.attrs(sx(styles.columns)).children(
													AutomationSchedulePreset(h, {
														props: {
															expression: draft.expression,
															frequent: h.props.frequentSchedule ?? draft.workflow === true,
														},
														onEmit: (message) => message,
													}),
												),
												h.div.attrs(sx(styles.columns)).children(
													text("expression", "Schedule", {
														required: true,
														description: cronExpressionDescription,
													}),
													ScheduleTimezone(h, {
														props: draft.timezone,
														onEmit: (message) => message,
													}),
												),
											]
										: model.trigger === "once"
											? text("onceAt", "Run once at", {
													required: true,
													description: "UTC timestamp such as 2027-01-05T14:00:00Z.",
												})
											: eventDriven || recipeEvents.length > 0 || newWorkflow
												? null
												: h.p
														.attrs(sx(ui.hint))
														.children("Start a run from the dashboard or a connected client."),
									model.trigger !== "manual"
										? h.section
												.attrs({ "aria-label": "Next scheduled times", ...sx(styles.preview) })
												.children(
													h.h3.attrs(sx(ui.label)).children("Next scheduled times"),
													firings.length === 0
														? h.p.attrs(sx(ui.hint)).children(previewMessage)
														: h.ul
																.attrs(sx(styles.previewTimes))
																.children(
																	firings.map(({ at, label }) =>
																		h.li
																			.key(at)
																			.children(h.time.attr("datetime", at).children(label)),
																	),
																),
												)
										: null,
								),
							),
							h.section.attrs(sx(styles.section)).children(
								h.h2.attrs(sx(styles.sectionTitle)).children("Workspace"),
								h.div.attrs(sx(styles.sectionContent)).children(
									agentDefaults
										? h.div
												.attrs(sx(styles.columns))
												.children(
													h.div
														.attrs(sx(styles.smallFields))
														.children(picker("agent", draft.agentId)),
													h.div
														.attrs(sx(styles.smallFields))
														.children(picker("environment", draft.environmentId)),
												)
										: h.p
												.attrs(sx(ui.hint))
												.children(
													"This workflow has no agent step, so it needs no agent or environment.",
												),
									agentDefaults && creating && (draft.agentId === "" || draft.environmentId === "")
										? Button(h, {
												type: "button",
												size: "sm",
												variant: "ghost",
												style: styles.setupAction,
											})
												.disabled(h.queries.agents.waiting || h.queries.environments.waiting)
												.on("click", Message.RefreshChoices())
												.children("Refresh choices")
										: null,
									draft.agentId === "" && retry === null
										? null
										: retry?.submitted.agentPin !== undefined
											? h.p
													.attrs(sx(ui.hint))
													.children(
														`Retry uses agent v${retry.submitted.agentPin.version} from the original request.`,
													)
											: reviewedAgent === undefined
												? null
												: h.p
														.attrs(sx(ui.hint))
														.children(`Runs use agent v${reviewedAgent.version}.`),
									runtimeReview
										? AutomationRuntimeNotice(h, {
												props: {
													source: sourceRuntime,
													scheduled: {
														model: reviewedAgent.model.id,
														version: reviewedAgent.version,
													},
												},
											})
										: null,
									model.contextOpen
										? h.section
												.ref(ContextSection)
												.attrs({
													id: "automation-context",
													"aria-label": "Resources and credentials",
													tabindex: "-1",
													...sx(styles.smallFields),
												})
												.children(
													ContextEditor(h, {
														props: {
															workspace,
															attachmentRecovery: model.attachmentRecovery,
															servers,
															tools: state.agent?.replies_only ? null : state.agent?.tools,
															credentials,
															mountChecks: [...mounts.checks],
															mountErrors: [...mounts.errors],
															unused,
															checkingCredentials,
															customTools: draft.context.customTools,
															approvals: draft.context.approvals,
															choosingFile: model.choosingFile,
															vaultOptions: {
																items: vaults?.items ?? [],
																waiting: h.queries.vaults.waiting,
																more: vaults !== undefined && vaults.more._tag !== "End",
																error: errorOf(h.queries.vaults)?.message,
																moreError:
																	vaults?.more._tag === "Failed"
																		? vaults.more.error.message
																		: undefined,
															},
														},
														onEmit: (message) => message,
														fallback: (result) => loadingPart(h, result, "workspace resources"),
													}),
												)
										: h.div.children(
												Button(h, { variant: "ghost" })
													.attr("aria-expanded", "false")
													.on("click", Message.ToggleContext())
													.children("Resources and credentials"),
												!state.ready && retry === null
													? h.p
															.attrs({ role: "status", ...sx(ui.hint) })
															.children(
																h.queries.mounts.waiting || checkingCredentials
																	? "Checking workspace access…"
																	: "Review resources and credentials to continue.",
															)
													: null,
											),
								),
							),
							model.error === null ? null : Callout(h, "error", [model.error]),
							h.div.attrs({ "data-form-buttons": "", ...sx(styles.buttonBar) }).children(
								h.span
									.attr("role", "status")
									.children(
										model.pending
											? "Saving…"
											: !state.canSubmit && h.queries.environment.waiting
												? "Checking environment…"
												: "",
									),
								model.review !== null
									? null
									: Button(h, { type: "submit" })
											.disabled(!state.canSubmit)
											.children(
												model.base === null
													? eventDriven
														? "Create and continue"
														: "Create automation"
													: "Save",
											),
								model.base === null
									? null
									: Button(h, { variant: "outline" })
											.on("click", Message.Cancel())
											.children("Cancel"),
							),
						),
				),
			)
		},
	})
	.pipe(
		Component.provide([
			GetAgent.layer,
			RefreshAgent.layer,
			GetWorkspaceEnvironment.layer,
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			GetMountChecks.layer,
			ReloadMountChecks.layer,
			PreviewSchedule.layer,
			CheckWorkspaceCredentials.layer,
			ReloadWorkspaceCredentials.layer,
			Save.layer,
			RetryDiscardedNavigation.layer,
		]),
	)

function formState(
	model: Model,
	queries: {
		readonly agents: WorkspaceListing
		readonly environments: WorkspaceListing
		readonly environment: Component.QueryResultOf<
			Component.QueryOne<typeof GetWorkspaceEnvironment>
		>
		readonly agent: Component.QueryResultOf<Component.QueryOne<typeof GetAgent>>
		readonly owner: Component.QueryResultOf<Component.QueryOne<typeof GetAgent>>
		readonly mounts: Component.QueryResultOf<Component.QueryOne<typeof GetMountChecks>>
		readonly credentials: Component.QueryResultOf<
			Component.QueryOne<typeof CheckWorkspaceCredentials>
		>
	},
) {
	const agent = valueOf(queries.agent)
	const environment = valueOf(queries.environment)
	const authored = {
		...model.draft,
		expression: model.trigger === "cron" ? model.draft.expression : "",
		timezone: model.trigger === "cron" ? model.draft.timezone : "",
		onceAt: model.trigger === "once" ? model.draft.onceAt : undefined,
	}
	const intent = canonicalJson(authored)
	const retry = model.attempt?.intent === intent ? model.attempt : null
	const draft = {
		...authored,
		agentId:
			retry?.submitted.agentId ??
			selectedWorkspaceId(model.draft.agentId, queries.agents, model.draft.workflow) ??
			"",
		environmentId:
			retry?.submitted.environmentId ??
			selectedWorkspaceId(model.draft.environmentId, queries.environments, model.draft.workflow) ??
			"",
	}
	const workspace = workspaceOf(draft)
	const mounts = mountStatus(
		workspace.resources,
		valueOf(queries.mounts) ?? [],
		queries.mounts.waiting,
	)
	const credentials = valueOf(queries.credentials) ?? uncheckedCredentials
	const checkingCredentials =
		(workspace.vaultIds.length > 0 || Object.keys(workspace.explicit).length > 0) &&
		(queries.credentials.waiting || valueOf(queries.credentials) === undefined)
	const servers = findServers(agent)
	const unused =
		agent === undefined
			? []
			: Object.keys(workspace.explicit).filter(
					(name) => !servers.some((entry) => entry.name === name),
				)
	const machine = workspaceMachine(workspace, credentials.items)
	const problem = credentialsProblem(credentials)
	const needsContext = changesContext(model.base === null ? undefined : draftOf(model.base), draft)
	const ready =
		mounts.valid &&
		!checkingCredentials &&
		!problem.gone &&
		!problem.failed &&
		unused.length === 0 &&
		(!workspace.forMachine || (!machine.invalid && machine.gone.length === 0))
	const owner = valueOf(queries.owner)
	const agentUnavailable =
		(agent !== undefined && agent.archived_at !== null) ||
		(owner !== undefined && owner.archived_at !== null) ||
		errorOf(queries.agent)?.unavailable === true ||
		errorOf(queries.owner)?.unavailable === true
	const agentActive =
		agent !== undefined && agent.id === draft.agentId && !queries.agent.waiting && !agentUnavailable
	const environmentActive =
		environment?.id === draft.environmentId &&
		!environment.archived &&
		!queries.environment.waiting &&
		errorOf(queries.environment) === undefined
	const deadline =
		model.trigger === "once" &&
		retry === null &&
		(model.base?.schedule?.type !== "once" ||
			canonicalJson(scheduleOf(draft)) !== canonicalJson(model.base.schedule))
			? candidateTime(model)
			: undefined
	const canSubmit =
		!model.pending &&
		model.recovery === null &&
		!model.uploadBlocked &&
		(deadline === undefined || deadline === model.upcoming) &&
		(retry !== null ||
			!needsContext ||
			(ready &&
				(agentActive || (draft.workflow === true && draft.agentId === "")) &&
				(environmentActive || (draft.workflow === true && draft.environmentId === ""))))
	return {
		deadline,
		draft,
		intent,
		workspace,
		mounts,
		credentials,
		checkingCredentials,
		servers,
		unused,
		retry,
		machine,
		needsContext,
		ready,
		agent,
		agentUnavailable,
		environment,
		canSubmit,
	}
}
