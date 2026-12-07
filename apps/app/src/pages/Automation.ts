import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Select } from "@checkfu/ui/controls"
import { AutomationRunOutcome, automationRunOutcome } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Queue, Schema, Stream } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import { errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { firingLabel } from "../automation-firing-label.ts"
import { messageOf } from "../automation-labels.ts"
import { readSchedulePreset } from "../automation-schedule-preset.ts"
import {
	matchesRunHistory,
	readRunHistoryFilter,
	RunHistoryFilter,
	runHistoryFilterLabel,
} from "../automation-run-filter.ts"
import { runResult, runSourceLabel } from "../automation-run-label.ts"
import {
	automationPath,
	automationRunHistoryAnchor,
	automationRunPath,
	automationRunSessionPath,
} from "../automation-run-path.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { Automation as AutomationData } from "../effect-ui/AutomationData.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import {
	GetAutomation,
	GetAutomationRun,
	ListAutomationRuns,
	ReloadAutomation,
	ReloadAutomationRuns,
	ReloadRequestedRun,
	automationRunHistoryEntries,
} from "../effect-ui/AutomationReads.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { FocusFragmentTarget } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { requireArchiveVersion } from "../resource-archive-version.ts"
import { signInSearch } from "../return-to.ts"
import { GetWorkspaceEnvironment } from "../effect-ui/WorkspaceData.ts"

const styles = stylex.create({
	main: { display: "flex", flexDirection: "column", gap: space.xxl, marginTop: space.xl },
	overview: {
		display: "grid",
		gap: space.xl,
		alignItems: "start",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			"@media (min-width: 96rem)": "minmax(0, 1fr) 15rem",
		},
	},
	panel: {
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	panelTitle: { fontWeight: 600, letterSpacing: "-0.015em" },
	runFilter: { width: "auto", maxWidth: "100%" },
	emptyRuns: {
		padding: space.lg,
		borderRadius: radius.md,
		backgroundColor: color.muted,
	},
	runCards: {
		display: "grid",
		listStyle: "none",
		margin: 0,
		padding: 0,
	},
	runCard: {
		display: "grid",
		gap: space.sm,
		paddingBlock: space.lg,
		borderTop: `1px solid ${color.border}`,
		overflowWrap: "anywhere",
	},
	runCardHeader: { justifyContent: "space-between" },
	runTime: { whiteSpace: "nowrap" },
	runDetails: { whiteSpace: "normal", overflowWrap: "anywhere" },
	runResultPreview: {
		maxWidth: "min(100%, 32ch)",
		whiteSpace: "nowrap",
		overflow: "hidden",
		textOverflow: "ellipsis",
	},
	actions: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.md,
		borderTop: `1px solid ${color.border}`,
		paddingTop: space.lg,
	},
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	pre: {
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
	},
})
const Editor = Component.lazy("AutomationForm", () =>
	import("./AutomationForm.ts").then(({ AutomationForm }) => AutomationForm),
)
const AutomationInputs = Component.lazy("AutomationInputs", () =>
	import("./AutomationInputs.ts").then(({ AutomationInputs }) => AutomationInputs),
)
const RunPath = Component.lazy("AutomationRunPath", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPath }) => AutomationRunPath),
)
const pathId = (run: number) => `automation-run-path-${run}`
const RequestedAutomationRun = Component.lazy("RequestedAutomationRun", () =>
	import("./AutomationRunFeedback.ts").then(({ RequestedAutomationRun }) => RequestedAutomationRun),
)
const RunRecovery = Component.lazy("AutomationRunRecovery", () =>
	import("./AutomationRunFeedback.ts").then(({ AutomationRunRecovery }) => AutomationRunRecovery),
)
const RunInput = Component.lazy("AutomationRunInput", () =>
	import("./AutomationRunInput.ts").then(({ AutomationRunInput }) => AutomationRunInput),
)
const loadLifecycleNotices = () => import("./AutomationLifecycleNotices.ts")
const PauseGuidance = Component.lazy("AutomationPauseGuidance", () =>
	loadLifecycleNotices().then(({ AutomationPauseGuidance }) => AutomationPauseGuidance),
)
const ArchiveConfirmation = Component.lazy("AutomationArchiveConfirmation", () =>
	loadLifecycleNotices().then(({ AutomationArchiveConfirmation }) => AutomationArchiveConfirmation),
)
const ExportReady = Component.lazy("AutomationExportReady", () =>
	loadLifecycleNotices().then(({ AutomationExportReady }) => AutomationExportReady),
)
const TriggerSettings = Component.lazy("AutomationTriggerSettings", () =>
	import("./AutomationTriggerSettings.ts").then(
		({ AutomationTriggerSettings }) => AutomationTriggerSettings,
	),
)
const WorkflowPanel = Component.lazy("AutomationWorkflowPanel", () =>
	import("./AutomationWorkflowPanel.ts").then(
		({ AutomationWorkflowPanel }) => AutomationWorkflowPanel,
	),
)
const ChangeAction = Schema.Literals(["pause", "resume", "repin"])
const Action = Schema.Union([ChangeAction, Schema.Literal("archive")])
const ArchiveReview = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	revision: Schema.Finite,
})
const ArchiveTrigger = Html.ref("Automation.archiveTrigger", "button")
const RunTrigger = Html.ref("Automation.runTrigger", "button")
const RunInputTrigger = Html.ref("Automation.runInputTrigger", "button")
const archiveConfirmationId = "automation-archive-confirmation"
const Change = Schema.Struct({
	action: Action,
	id: Schema.String,
	revision: Schema.Finite,
	agentId: Schema.String,
	agentVersion: Schema.NullOr(Schema.Finite),
})
export type AutomationChange = typeof Change.Type
const WaitPosition = Schema.Struct({
	node: Schema.NullOr(Schema.String),
	visit: Schema.optionalKey(Schema.Int),
})
const WaitDecision = Schema.Struct({
	...WaitPosition.fields,
	run: Schema.Finite,
	runId: Schema.String,
	resolution: Schema.Literals(["approved", "declined", "cancelled"]),
})
const RunFollow = Schema.Struct({
	run: Schema.Finite,
	previousWait: WaitPosition,
	resolution: WaitDecision.fields.resolution,
})
const RunAttempt = Schema.Struct({
	id: Schema.String,
	key: Schema.String,
	scope: Schema.NullOr(Schema.String),
	input: Schema.optionalKey(Schema.Json),
	replay: Schema.optionalKey(Schema.Struct({ runId: Schema.String, start: Schema.String })),
})
export type AutomationRunAttempt = typeof RunAttempt.Type
const RunReceipt = Schema.Struct({ run: Schema.Finite, scope: Schema.optionalKey(Schema.String) })
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshRuns: {},
	RunHistoryLayout: { narrow: Schema.Boolean },
	PollRequestedRun: {},
	MoreRuns: {},
	TogglePath: { id: Schema.String, open: Schema.Boolean },
	ToggleInputs: { open: Schema.Boolean },
	EditTriggers: {},
	EditWorkflow: {},
	WorkflowEditing: { active: Schema.Boolean },
	WorkflowSaved: {},
	FilterRuns: { filter: RunHistoryFilter },
	Edit: {},
	Closed: {},
	Saved: {},
	Change: { action: ChangeAction, version: Schema.NullOr(Schema.Finite) },
	ReviewArchive: {},
	CancelArchive: {},
	ConfirmArchive: {},
	Rerun: { runId: Schema.String, start: Schema.String },
	ResolveWait: WaitDecision.fields,
	WaitAccepted: { follow: RunFollow },
	Changed: {},
	RunInputRequested: {},
	RunInputCancelled: {},
	Run: { input: Schema.optionalKey(Schema.Json) },
	RunQueued: { receipt: RunReceipt },
	RunFailed: {
		message: Schema.String,
		signedOut: Schema.Boolean,
		scope: Schema.NullOr(Schema.String),
		scopeChanged: Schema.Boolean,
	},
	RunAuthenticated: {},
	DiscardRun: {},
	Failed: { message: Schema.String, signedOut: Schema.Boolean },
	Export: {},
	Exported: { error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type
const runHistoryBreakpoint = screen.sm.replace(/^@media /u, "")
const runHistoryViewport = () =>
	typeof window === "undefined" || typeof window.matchMedia !== "function"
		? undefined
		: window.matchMedia(runHistoryBreakpoint)
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const runIsInProgress = (status: AutomationRunStatus) => status === "queued" || status === "running"
const waitStillPending = (follow: typeof RunFollow.Type, run: AutomationRunRow | undefined) =>
	run === undefined ||
	runIsInProgress(run.status) ||
	(run.status === "waiting" &&
		(follow.resolution === "cancelled" ||
			(run.wait !== undefined &&
				run.wait.node === follow.previousWait.node &&
				(run.wait.visit ?? 1) === (follow.previousWait.visit ?? 1))))

const skipReason = (step: AutomationRunStep | undefined) =>
	step === undefined
		? "Workflow ended before starting a session."
		: `Skipped at ${step.node} · ${step.exit ?? "ended"}${step.probability === undefined ? "" : ` (${step.probability.toFixed(2)})`}`

const AutomationRoute = Schema.Struct({
	id: Schema.String,
	runs: Schema.optionalKey(Schema.String),
	page: Schema.optionalKey(Schema.String),
})
const historyQuery = ({ id, runs, page }: typeof AutomationRoute.Type) => ({
	id,
	filter: readRunHistoryFilter(runs),
	...(page === undefined ? {} : { page }),
})
const signInHref = ({ id, runs, page }: typeof AutomationRoute.Type) =>
	hrefWith("/sign-in", signInSearch(automationPath(id, readRunHistoryFilter(runs), page)))

class RunAutomation extends Command.Service<RunAutomation>()("dashboard/RunAutomation", {
	args: RunAttempt,
	success: Message,
	invalidates: ({ id }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		...automationRunHistoryEntries(id),
		SessionsChanged,
	],
}) {
	static readonly layer = this.toLayer((attempt) =>
		Effect.promise((signal) =>
			import("../automation-actions.ts").then(
				async ({ runAutomation, automationScopeChanged }) => {
					const outcome = await runAutomation(attempt, signal)
					return outcome._tag === "Saved"
						? Message.RunQueued({ receipt: { run: outcome.value.run, scope: outcome.scope } })
						: Message.RunFailed({
								message: errorMessage(outcome.error),
								signedOut: isSignedOut(outcome.error),
								scope: outcome.scope,
								scopeChanged: automationScopeChanged(outcome.error),
							})
				},
				() =>
					Message.RunFailed({
						message: "Could not load the run actions. Reload the page and try again.",
						signedOut: false,
						scope: attempt.scope,
						scopeChanged: false,
					}),
			),
		),
	)
}

class ApplyAction extends Command.Service<ApplyAction>()("dashboard/ApplyAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id }) => [CatalogChanged, GetAutomation.entry({ id }), AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer((change) =>
		Effect.promise(async () => {
			try {
				const { applyAutomationChange } = await import("../automation-actions.ts")
				await applyAutomationChange(change)
				return Message.Changed()
			} catch (error) {
				return Message.Failed({ message: errorMessage(error), signedOut: isSignedOut(error) })
			}
		}),
	)
}
class ResolveWait extends Command.Service<ResolveWait>()("dashboard/ResolveAutomationWait", {
	args: { id: Schema.String, decision: WaitDecision },
	success: Message,
	invalidates: ({ id }) => [GetAutomation.entry({ id }), SessionsChanged, AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ decision }) =>
		Effect.promise(async () => {
			const { run, runId, node, resolution, visit } = decision
			try {
				const { workflowApi } = await import("../workflow-api.ts")
				if (resolution === "cancelled") {
					await workflowApi.cancelRun(runId, node ?? undefined, visit)
				} else if (node !== null) {
					await workflowApi.resolveApproval(runId, node, resolution, visit)
				} else {
					throw new Error("Choose a waiting step before answering an approval.")
				}
				return Message.WaitAccepted({
					follow: {
						run,
						resolution,
						previousWait: { node, ...(visit === undefined ? {} : { visit }) },
					},
				})
			} catch (error) {
				return Message.Failed({ message: errorMessage(error), signedOut: isSignedOut(error) })
			}
		}),
	)
}

class Export extends Command.Service<Export>()("dashboard/ExportAutomation", {
	args: { id: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async () => {
			try {
				const { exportSavedAutomation } = await import("../automation-export.ts")
				await exportSavedAutomation(id)
				return Message.Exported({ error: null })
			} catch (error) {
				return Message.Exported({ error: errorMessage(error) })
			}
		}),
	)
}

export const Automation = Html.component({
	name: "Automation",
	props: AutomationRoute,
	model: Schema.Struct({
		edit: Schema.NullOr(AutomationData),
		archiveReview: Schema.NullOr(ArchiveReview),
		archiveError: Schema.NullOr(Schema.String),
		pending: Schema.Boolean,
		exportState: Schema.Literals(["idle", "exporting", "ready"]),
		error: Schema.NullOr(Schema.String),
		runAttempt: Schema.NullOr(RunAttempt),
		runInput: Schema.NullOr(Schema.String),
		runRecovery: Schema.NullOr(Schema.Literals(["signed-out", "changed-scope"])),
		runReceipt: Schema.NullOr(RunReceipt),
		runFollow: Schema.NullOr(RunFollow),
		runPaths: Schema.Record(Schema.String, Schema.Boolean),
		narrowHistory: Schema.Boolean,
		inputsOpen: Schema.Boolean,
		editTriggers: Schema.Boolean,
		editWorkflow: Schema.Boolean,
		editingWorkflow: Schema.Boolean,
	}),
	message: Message,
	restore: false,
	queries: {
		automation: { query: GetAutomation, args: ({ props }) => ({ id: props.id }) },
		runs: {
			query: ListAutomationRuns,
			args: ({ props, model }) => (model.edit === null ? historyQuery(props) : undefined),
			dropPrevious: true,
		},
		requested: {
			query: GetAutomationRun,
			args: ({ props, model }) =>
				model.edit === null && model.runReceipt !== null
					? { id: props.id, ...model.runReceipt }
					: undefined,
			dropPrevious: true,
			restore: false,
		},
		controlled: {
			query: GetAutomationRun,
			args: ({ props, model }) =>
				model.edit === null && model.runFollow !== null
					? { id: props.id, run: model.runFollow.run }
					: undefined,
			dropPrevious: true,
			restore: false,
		},
		pinnedAgent: {
			query: GetAgent,
			args: ({ queries }) => {
				const automation = valueOf(queries.automation)
				return automation === undefined
					? undefined
					: { id: automation.agent.id, version: automation.agent.version }
			},
			dropPrevious: true,
		},
		environment: {
			query: GetWorkspaceEnvironment,
			args: ({ queries }) => {
				const automation = valueOf(queries.automation)
				return automation === undefined ? undefined : { id: automation.environment_id }
			},
			dropPrevious: true,
		},
		agent: {
			query: GetAgent,
			args: ({ model, queries }) => {
				const automation = valueOf(queries.automation)
				return model.edit !== null ||
					automation?.type !== "automation" ||
					automation.status === "archived"
					? undefined
					: { id: automation.agent.id }
			},
			dropPrevious: true,
		},
	},
})
	.make({
		head: ({ queries }) => {
			const automation = valueOf(queries.automation)
			return automation === undefined || errorOf(queries.automation)?.signedOut === true
				? []
				: [Head.title(`${automation.name} · Checkfu`)]
		},
		init: () => ({
			edit: null,
			archiveReview: null,
			archiveError: null,
			pending: false,
			exportState: "idle",
			error: null,
			runAttempt: null,
			runInput: null,
			runRecovery: null,
			runReceipt: null,
			runFollow: null,
			runPaths: {},
			narrowHistory: runHistoryViewport()?.matches === false,
			inputsOpen: false,
			editTriggers: false,
			editWorkflow: false,
			editingWorkflow: false,
		}),

		subscriptions: ({ props, model, queries }) => {
			const layout = Subscription.make("automation-run-history-layout", props.id, () => {
				const viewport = runHistoryViewport()
				if (viewport === undefined) {
					return Stream.empty
				}
				return Stream.callback<Message>((queue) =>
					Effect.acquireRelease(
						Effect.sync(() => {
							const changed = () => {
								Queue.offerUnsafe(queue, Message.RunHistoryLayout({ narrow: !viewport.matches }))
							}
							viewport.addEventListener("change", changed)
							changed()
							return changed
						}),
						(changed) => Effect.sync(() => viewport.removeEventListener("change", changed)),
					),
				)
			})
			if (model.edit !== null || errorOf(queries.runs)?.signedOut === true) {
				return [layout]
			}
			const rows = valueOf(queries.runs)?.items
			const filter = readRunHistoryFilter(props.runs)
			const receipt = model.runReceipt
			const requestProblem = errorOf(queries.requested)
			const requested = valueOf(queries.requested)
			const canWatchRequest =
				receipt !== null &&
				requestProblem?.signedOut !== true &&
				requestProblem?.message !== AUTOMATION_SCOPE_CHANGED
			const firstTurn = requested?.first_turn?.status
			const watchRequest =
				canWatchRequest &&
				(requested === undefined ||
					runIsInProgress(requested.status) ||
					(matchesRunHistory(filter, requested) &&
						rows?.some(
							(row) =>
								row.run === requested.run &&
								automationRunOutcome(row) === automationRunOutcome(requested),
						) !== true))
			const follow = model.runFollow
			const controlled = valueOf(queries.controlled)
			const controlledRow = rows?.find(({ run }) => run === follow?.run)
			const watchControl =
				follow !== null &&
				errorOf(queries.controlled)?.signedOut !== true &&
				(waitStillPending(follow, controlled) ||
					(controlledRow !== undefined && waitStillPending(follow, controlledRow)))
			return [
				layout,
				(watchRequest || watchControl) &&
					Subscription.make(
						"automation-run-visibility",
						[
							props.id,
							receipt?.run ?? null,
							receipt?.scope ?? null,
							follow?.run ?? null,
							follow?.resolution ?? null,
							follow?.previousWait.node ?? null,
							follow?.previousWait.visit ?? null,
						],
						() =>
							Stream.fromIterable([500, 1000, 2000, 4000, 8000]).pipe(
								Stream.mapEffect((delay) =>
									Effect.sleep(delay).pipe(Effect.as(Message.RefreshRuns())),
								),
							),
					),
				canWatchRequest &&
					requested?.status === "started" &&
					(firstTurn === undefined || firstTurn === "running" || firstTurn === "requires_action") &&
					Subscription.make(
						"automation-requested-run-result",
						[props.id, receipt?.run ?? null, receipt?.scope ?? null],
						() =>
							Stream.tick("4 seconds").pipe(Stream.drop(1), Stream.as(Message.PollRequestedRun())),
					),
			]
		},
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadAutomation.make({ id: $.props.id })),
			RunHistoryLayout: ($, { narrow }) => $.evolve({ narrowHistory: narrow }),
			RefreshRuns: ($) => {
				const { runReceipt, runFollow } = $.model
				return $.run(
					ReloadAutomationRuns.make({
						...historyQuery($.props),
						runs: [
							...(runReceipt === null ? [] : [runReceipt]),
							...(runFollow === null ||
							(runReceipt?.scope === undefined && runReceipt?.run === runFollow.run)
								? []
								: [{ run: runFollow.run }]),
						],
					}),
				)
			},
			MoreRuns: ($) => $.loadMore("runs"),
			ToggleInputs: ($, { open }) => $.evolve({ inputsOpen: open }),
			EditTriggers: ($) => $.evolve({ editTriggers: true }),
			EditWorkflow: ($) => $.evolve({ editWorkflow: true, editingWorkflow: true }),
			WorkflowEditing: ($, { active }) => $.evolve({ editingWorkflow: active }),
			WorkflowSaved: ($) =>
				$.evolve({ editingWorkflow: false }).run(ReloadAutomation.make({ id: $.props.id })),
			TogglePath: ($, { id, open }) =>
				$.model.runPaths[id] === open
					? $.model
					: $.evolve({ runPaths: { ...$.model.runPaths, [id]: open } }),
			PollRequestedRun: ($) =>
				$.model.runReceipt === null ||
				$.model.edit !== null ||
				$.queries.requested.waiting ||
				document.visibilityState === "hidden"
					? $.model
					: $.run(ReloadRequestedRun.make({ id: $.props.id, ...$.model.runReceipt })),
			FilterRuns: ($, { filter }) =>
				$.run(
					Router.patchSearch(
						DashboardRoute,
						{ _tag: "Automation", params: { id: $.props.id }, search: {} },
						{ runs: filter === "all" ? undefined : filter, page: undefined },
						{ history: "push" },
					).pipe(Command.asNoop),
				),
			Edit: ($) => {
				const edit = valueOf($.queries.automation)
				return $.model.pending ||
					$.model.editingWorkflow ||
					$.model.runInput !== null ||
					$.model.archiveReview !== null ||
					edit?.type !== "automation" ||
					edit.status === "archived"
					? $.model
					: $.evolve({ edit, error: null, archiveError: null })
			},
			Closed: ($) => $.evolve({ edit: null }).run(ReloadAutomation.make({ id: $.props.id })),
			Saved: ($) => $.evolve({ edit: null }),
			ReviewArchive: ($) => {
				const automation = valueOf($.queries.automation)
				const { archiveReview, pending, edit, runInput } = $.model
				if (
					archiveReview !== null ||
					pending ||
					edit !== null ||
					runInput !== null ||
					automation === undefined ||
					automation.status === "archived"
				) {
					return $.model
				}
				try {
					const revision = requireArchiveVersion(automation.revision)
					return $.evolve({
						archiveReview: { id: automation.id, name: automation.name, revision },
						archiveError: null,
					})
				} catch (error) {
					return $.evolve({ archiveError: errorMessage(error) })
				}
			},
			CancelArchive: ($) =>
				$.model.pending
					? $.model
					: $.evolve({ archiveReview: null }).run(
							HtmlCommand.focus(ArchiveTrigger, () => Component.noop),
						),
			ConfirmArchive: ($) => {
				const automation = valueOf($.queries.automation)
				const { archiveReview, pending } = $.model
				return archiveReview === null ||
					pending ||
					automation?.id !== archiveReview.id ||
					automation.status === "archived"
					? $.model
					: $.evolve({ pending: true }).run(
							ApplyAction.make({
								action: "archive",
								id: archiveReview.id,
								revision: archiveReview.revision,
								agentId: automation.agent.id,
								agentVersion: null,
							}),
						)
			},
			Change: ($, { action, version }) => {
				const automation = valueOf($.queries.automation)
				if (
					$.model.pending ||
					$.model.edit !== null ||
					$.model.runInput !== null ||
					$.model.archiveReview !== null ||
					automation?.type !== "automation" ||
					automation.status === "archived"
				) {
					return $.model
				}
				return $.evolve({ pending: true, error: null }).run(
					ApplyAction.make({
						action,
						id: automation.id,
						revision: automation.revision,
						agentId: automation.agent.id,
						agentVersion: version,
					}),
				)
			},
			Rerun: ($, { runId, start }) => {
				const { archiveReview, edit, pending, runAttempt, runInput, runRecovery } = $.model
				const automation = valueOf($.queries.automation)
				if (
					archiveReview !== null ||
					edit !== null ||
					pending ||
					runRecovery !== null ||
					runAttempt !== null ||
					runInput !== null ||
					automation === undefined ||
					automation.status === "archived"
				) {
					return $.model
				}
				const attempt = {
					id: automation.id,
					key: newIdempotencyKey(),
					scope: null,
					replay: { runId, start },
				}
				return $.evolve({ pending: true, error: null, runAttempt: attempt }).run(
					RunAutomation.make(attempt),
				)
			},
			ResolveWait: ($, { run, runId, node, resolution, visit }) =>
				$.model.pending || $.model.archiveReview !== null
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							ResolveWait.make({
								id: $.props.id,
								decision: {
									run,
									runId,
									node,
									resolution,
									...(visit === undefined ? {} : { visit }),
								},
							}),
						),
			WaitAccepted: ($, { follow }) => $.evolve({ pending: false, runFollow: follow }),
			Changed: ($) => $.evolve({ pending: false, archiveReview: null, archiveError: null }),
			RunInputRequested: ($) => {
				const automation = valueOf($.queries.automation)
				const { archiveReview, edit, pending, runAttempt, runInput, runRecovery } = $.model
				return archiveReview !== null ||
					edit !== null ||
					pending ||
					runAttempt !== null ||
					runInput !== null ||
					runRecovery !== null ||
					automation === undefined ||
					automation.status === "archived"
					? $.model
					: $.evolve({ runInput: "{}", error: null })
			},
			RunInputCancelled: ($) =>
				$.evolve({ runInput: null, error: null }).run(
					HtmlCommand.focus(RunInputTrigger, () => Component.noop),
				),
			Run: ($, { input }) => {
				const { archiveReview, edit, pending, runAttempt, runInput, runRecovery } = $.model
				if (
					archiveReview !== null ||
					pending ||
					edit !== null ||
					runRecovery !== null ||
					(runInput === null ? input !== undefined : input === undefined)
				) {
					return $.model
				}
				const automation = valueOf($.queries.automation)
				if (
					runAttempt === null &&
					(automation?.type !== "automation" || automation.status === "archived")
				) {
					return $.model
				}
				const attempt = runAttempt ?? {
					id: $.props.id,
					key: newIdempotencyKey(),
					scope: null,
					...(input === undefined ? {} : { input }),
				}
				return attempt.id === $.props.id
					? $.evolve({ runAttempt: attempt, runInput: null, pending: true, error: null }).run(
							RunAutomation.make(attempt),
						)
					: $.model
			},
			RunQueued: ($, { receipt: runReceipt }) => {
				const changed = $.evolve({
					pending: false,
					runReceipt,
					runFollow: null,
					runAttempt: null,
					runRecovery: null,
				})
				return $.props.runs !== undefined || $.props.page !== undefined
					? changed.run(Navigate.make({ href: automationPath($.props.id), replace: true }))
					: changed
			},
			DiscardRun: ($) =>
				$.model.pending ? $.model : $.evolve({ runAttempt: null, runRecovery: null, error: null }),
			Failed: ($, { message, signedOut }) => {
				const next = $.evolve({ pending: false, archiveReview: null })
				if (signedOut) {
					return next.run(Navigate.make({ href: signInHref($.props), replace: true }))
				}
				return $.model.archiveReview === null
					? next.evolve({ error: message })
					: next
							.evolve({ archiveError: message })
							.run(HtmlCommand.focus(ArchiveTrigger, () => Component.noop))
			},
			RunFailed: ($, { message, signedOut, scope, scopeChanged }) => {
				const original = $.model.runAttempt
				const runAttempt = original !== null && scope !== null ? { ...original, scope } : null
				const runInput =
					runAttempt === null && original?.input !== undefined
						? JSON.stringify(original.input, null, 2)
						: null
				if (runInput !== null) {
					return $.evolve({
						pending: false,
						runInput,
						runAttempt: null,
						runRecovery: signedOut ? "signed-out" : null,
						error: signedOut ? null : message,
					})
				}
				if (runAttempt === null && signedOut) {
					return $.evolve({ pending: false, runAttempt: null, runRecovery: null }).run(
						Navigate.make({ href: signInHref($.props), replace: true }),
					)
				}
				return $.evolve({
					pending: false,
					runAttempt,
					runRecovery:
						runAttempt === null
							? null
							: scopeChanged
								? "changed-scope"
								: signedOut
									? "signed-out"
									: null,
					error: runAttempt !== null && (signedOut || scopeChanged) ? null : message,
				})
			},
			RunAuthenticated: ($) =>
				$.model.runRecovery !== "signed-out"
					? $.model
					: $.evolve({ runRecovery: null }).run(
							ReloadAutomation.make(historyQuery($.props)),
							...($.model.runInput !== null
								? []
								: [HtmlCommand.focus(RunTrigger, () => Component.noop)]),
						),
			Export: ($) =>
				$.model.exportState === "exporting"
					? $.model
					: $.evolve({ exportState: "exporting", error: null }).run(
							Export.make({ id: $.props.id }),
						),
			Exported: ($, { error }) =>
				$.evolve({ exportState: error === null ? "ready" : "idle", error }),
		},
		view: (h, model) => {
			const automation = valueOf(h.queries.automation)
			const problem = errorOf(h.queries.automation)
			const link = (path: string, text: string) =>
				routeLink(h, path, Message.Link({ href: path }))
					.attrs(sx(ui.link))
					.children(text)
			const breadcrumb = [link("/automations", "Automations")]
			const busy = model.pending
			const { archiveReview, archiveError } = model
			const editingRunInput = model.runInput !== null
			const controlsBlocked =
				busy || archiveReview !== null || model.runRecovery === "signed-out" || editingRunInput
			const submittingRun = h.isRunning(RunAutomation)
			const retryingRun = typeof model.runAttempt?.scope === "string"
			const runControl = () =>
				Button(h, { size: "sm" })
					.ref(RunTrigger)
					.disabled(controlsBlocked || model.runRecovery === "changed-scope")
					.attr("id", "automation-run-trigger")
					.attr("aria-busy", submittingRun ? "true" : undefined)
					.on("click", Message.Run({}))
					.children(
						submittingRun
							? retryingRun
								? "Retrying run…"
								: "Starting run…"
							: retryingRun
								? "Retry run"
								: "Run now",
					)
			const canDiscardRun = model.runAttempt !== null && model.runAttempt.scope !== null
			const runRecovery =
				model.runRecovery === null && !canDiscardRun
					? null
					: RunRecovery(h, {
							props: {
								recovery: model.runRecovery,
								canDiscard: canDiscardRun,
								busy,
							},
							onEmit: {
								Authenticated: () => Message.RunAuthenticated(),
								Discard: () => Message.DiscardRun(),
							},
						})
			if (automation === undefined) {
				return h.div.children(
					PageHeader(h, {
						title: "Automation",
						breadcrumb,
						...(model.runAttempt === null ? {} : { actions: [runControl()] }),
					}),
					runRecovery,
					problem === undefined
						? h.p.attr("role", "status").children("Loading automation…")
						: Callout(h, "error", [
								problem.message,
								" ",
								Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.Retry())
									.children("Retry"),
							]),
				)
			}
			const runs = valueOf(h.queries.runs)
			const runError = errorOf(h.queries.runs)
			const replayAgent = automation.workflow.replayAgent
			const requestProblem = errorOf(h.queries.requested)
			const requested = requestProblem === undefined ? valueOf(h.queries.requested) : undefined
			const filter = readRunHistoryFilter(h.props.runs)
			const page = h.props.page
			const firstRun =
				page === undefined &&
				filter === "all" &&
				runs?.items.length === 0 &&
				runs.more._tag === "End" &&
				automation.run_count === 0 &&
				model.runReceipt === null
			const renderRuns = (zone: string) => {
				type RunRow = NonNullable<typeof runs>["items"][number]
				const triggerLabel = (run: RunRow) =>
					run.trigger.type === "schedule"
						? `Scheduled for ${firingLabel(run.trigger.scheduled_at, zone)}`
						: runSourceLabel(run.trigger.type, run.incoming)
				const resultBadge = (run: RunRow) => {
					const latest =
						requested?.run === run.run &&
						requested.session_id === run.session_id &&
						(requested.first_turn?.event_seq ?? 0) > (run.first_turn?.event_seq ?? 0)
							? requested
							: run
					const [label, tone] = runResult(latest)
					return Chip(h, label, tone)
				}
				const pageForRun = (run: number) =>
					runs?.pages.find(({ rows }) => rows.some((row) => row.run === run))?.cursor ?? undefined
				const runDetails = ({ id, run, session_id, error, status, steps, result }: RunRow) => {
					const bypass = status === "skipped" ? replayAgent : undefined
					const detail =
						result ??
						error?.message ??
						(status === "skipped" ? skipReason(steps?.at(-1)) : undefined)
					return h.div.attrs(sx(styles.row)).children(
						session_id === null
							? detail === undefined
								? null
								: h.span
										.attrs(sx(ui.muted, result === undefined ? null : styles.runResultPreview))
										.children(detail)
							: link(
									automationRunSessionPath(session_id, automation.id, run, filter, pageForRun(run)),
									"Open session",
								),
						archived || runIsInProgress(status) || status === "waiting"
							? null
							: Button(h, { size: "sm", variant: "outline" })
									.disabled(controlsBlocked || model.runAttempt !== null)
									.on(
										"click",
										Message.Rerun({ runId: id, start: bypass ?? automation.workflow.start }),
									)
									.children(bypass === undefined ? "Rerun" : "Run anyway"),
					)
				}
				const waitingControls = ({ id, run, wait, status }: RunRow) => {
					const decide = (resolution: typeof WaitDecision.Type.resolution, label: string) =>
						Button(h, { size: "sm", variant: "outline" })
							.disabled(controlsBlocked)
							.on(
								"click",
								Message.ResolveWait({
									run,
									runId: id,
									node: wait?.node ?? null,
									resolution,
									...(wait?.visit === undefined ? {} : { visit: wait.visit }),
								}),
							)
							.children(label)
					if (wait === undefined) {
						return runIsInProgress(status) ? decide("cancelled", "Cancel run") : null
					}
					return h.div
						.attrs(sx(styles.stack))
						.children(
							h.span.children(
								wait.message ?? `Waiting until ${firingLabel(wait.expires_at, zone)}`,
							),
							h.div
								.attrs(sx(styles.row))
								.children(
									wait.kind === "approval"
										? [decide("approved", "Approve"), decide("declined", "Decline")]
										: null,
									decide("cancelled", "Cancel run"),
								),
						)
				}
				const pathPanel = ({ id, run, steps }: RunRow) =>
					steps === undefined || steps.length === 0
						? null
						: h.section.attrs({ id: pathId(run), "aria-label": `Path for run #${run}` }).children(
								RunPath(h, {
									props: {
										automation: automation.id,
										run: id,
										runHref: automationRunPath(automation.id, run, filter, pageForRun(run)),
										steps,
									},
									onEmit: { Open: ({ href }) => Message.Link({ href }) },
									fallback: () => h.p.attr("role", "status").children("Loading run path…"),
								}),
							)
				const pathDetail = (item: RunRow) => {
					const { id, run, steps } = item
					if (steps === undefined || steps.length === 0) {
						return null
					}
					const open = model.runPaths[id]
					return h.details
						.attrs({ open: open === true ? "" : undefined })
						.on("toggle", ({ open }) => Message.TogglePath({ id, open }))
						.children(
							h.summary
								.attrs({ "aria-controls": open === undefined ? undefined : pathId(run) })
								.children("Show path"),
							model.narrowHistory && open !== undefined ? pathPanel(item) : null,
						)
				}
				const runLink = (run: number, label: string) => {
					const href = automationRunPath(automation.id, run, filter, pageForRun(run))
					const anchor = automationRunHistoryAnchor(run)
					return routeLink(h, href, Message.Link({ href }))
						.attrs({ id: anchor, ...sx(ui.link) })
						.onMount(FocusFragmentTarget({ anchor }))
						.children(label)
				}
				const when = ({ created_at }: RunRow) =>
					h.time
						.attrs({ datetime: created_at, ...sx(styles.runTime) })
						.children(timeAgo(created_at))
				const empty =
					page !== undefined || runs?.more._tag !== "End"
						? "No runs on this page."
						: filter === "all"
							? firstRun && !submittingRun
								? "No runs yet."
								: "Waiting for run history…"
							: "No runs match this status."
				return h.section.attrs({ "aria-label": "Runs", ...sx(styles.panel) }).children(
					h.div.attrs(sx(styles.row)).children(
						h.h2.attrs(sx(styles.panelTitle, ui.fill)).children("Run history"),
						filter === "all" && (runs === undefined || firstRun)
							? null
							: Select(h, { style: styles.runFilter })
									.attr("aria-label", "Run status")
									.value(filter)
									.on("change", ({ value }) =>
										Message.FilterRuns({
											filter: readRunHistoryFilter(value),
										}),
									)
									.children(
										h.option.attr("value", "all").children("All statuses"),
										...AutomationRunOutcome.literals.map((outcome) =>
											h.option
												.key(outcome)
												.attr("value", outcome)
												.children(runHistoryFilterLabel(outcome)),
										),
										filter === "started" || filter === "succeeded"
											? h.option
													.key(filter)
													.attr("value", filter)
													.children(runHistoryFilterLabel(filter))
											: null,
									),
						page === undefined
							? null
							: routeLink(h, automationPath(automation.id, filter), Message.FilterRuns({ filter }))
									.attrs(sx(ui.link))
									.children("Latest runs"),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(h.queries.runs.waiting)
							.on("click", Message.RefreshRuns())
							.children(runError === undefined ? "Refresh runs" : "Retry runs"),
					),
					automation.run_count === 0
						? null
						: h.p
								.attrs(sx(ui.muted))
								.children(
									`${automation.run_count} total ${automation.run_count === 1 ? "run" : "runs"}`,
								),
					runError === undefined ? null : Callout(h, "error", [runError.message]),
					runs === undefined || (runError !== undefined && runs.items.length === 0)
						? runError === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: runs.items.length === 0
							? h.p
									.attrs({ role: "status", ...sx(styles.emptyRuns, styles.panelTitle) })
									.children(empty)
							: model.narrowHistory
								? h.ul.attrs({ role: "list", ...sx(styles.runCards) }).children(
										runs.items.map((item) =>
											h.li
												.key(String(item.run))
												.attrs(sx(styles.runCard))
												.children(
													h.div
														.attrs(sx(styles.row, styles.runCardHeader))
														.children(runLink(item.run, `Run #${item.run}`), resultBadge(item)),
													h.p.attrs(sx(ui.hint)).children(triggerLabel(item), " · ", when(item)),
													h.div.attrs(sx(ui.body)).children(runDetails(item)),
													waitingControls(item),
													pathDetail(item),
												),
										),
									)
								: DataTable(h, {
										rows: runs.items,
										rowKey: ({ run }) => String(run),
										rowDetail: (item) => {
											const open = model.runPaths[item.id]
											const content = open === undefined ? null : pathPanel(item)
											return content === null ? undefined : { content, hidden: !open }
										},
										empty,
										columns: [
											{ key: "run", heading: "Run", cell: ({ run }) => runLink(run, `#${run}`) },
											{ key: "trigger", heading: "Trigger", cell: triggerLabel },
											{ key: "status", heading: "Result", cell: resultBadge },
											{ key: "details", heading: "Details", cell: runDetails },
											{
												key: "waiting",
												heading: "Waiting step",
												style: styles.runDetails,
												cell: (row) => waitingControls(row) ?? "—",
											},
											{
												key: "path",
												heading: "Path",
												style: styles.runDetails,
												cell: (row) => pathDetail(row) ?? "—",
											},
											{ key: "when", heading: "When", style: ui.muted, cell: when },
										],
									}),
					runs?.more._tag === "Failed" ? Callout(h, "error", [runs.more.error.message]) : null,
					runs === undefined || runs.more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "outline" })
								.disabled(runs.more._tag === "Loading")
								.on("click", Message.MoreRuns())
								.children(runs.more._tag === "Failed" ? "Retry older runs" : "Older runs"),
				)
			}
			const archived = automation.status === "archived"
			const agent = valueOf(h.queries.agent)
			const pinned = valueOf(h.queries.pinnedAgent)
			const environment = valueOf(h.queries.environment)
			const newer =
				agent !== undefined &&
				agent.archived_at === null &&
				agent.version > automation.agent.version
					? agent.version
					: undefined
			const action = (
				action: typeof ChangeAction.Type,
				label: string,
				version: number | null = null,
			) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(controlsBlocked)
					.on("click", Message.Change({ action, version }))
					.children(label)
			const schedule = automation.schedule
			const zone = schedule?.type === "cron" ? schedule.timezone : "UTC"
			const preset = schedule?.type === "cron" ? readSchedulePreset(schedule.expression) : undefined
			const eventTriggers = [
				...((automation.triggers?.incoming.length ?? 0) > 0 ? ["Incoming endpoint"] : []),
				...((automation.platform_triggers?.length ?? 0) > 0 ? ["Platform event"] : []),
				...(automation.polling ? ["Polling"] : []),
			]
			const queued = model.runReceipt?.run
			const endpoint = hrefWith("/integrations", { automation: automation.id })
			const showRequestedRun = queued !== undefined && model.edit === null
			// The history list and numbered read can expose the accepted run in either order.
			const runFeedback =
				requested ??
				(requestProblem === undefined ? runs?.items.find(({ run }) => run === queued) : undefined)
			const requestedResult = runFeedback?.status === "started" ? runResult(runFeedback) : null
			const sessionPath =
				runFeedback !== undefined && runFeedback.session_id !== null
					? automationRunSessionPath(runFeedback.session_id, automation.id, runFeedback.run, filter)
					: null
			return h.div.children(
				PageHeader(h, {
					title: automation.name,
					id: automation.id,
					breadcrumb,
					...(automation.description === null ? {} : { description: automation.description }),
					accessory: [
						Chip(
							h,
							capitalize(automation.status),
							archived ? "gray" : automation.status === "active" ? "green" : "yellow",
						),
					],
					...(model.edit !== null || (archived && model.runAttempt === null)
						? {}
						: {
								actions: [
									...(archived
										? []
										: [
												model.editingWorkflow
													? null
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(controlsBlocked)
															.on("click", Message.Edit())
															.children("Edit"),
												Button(h, { size: "sm", variant: "outline" })
													.ref(RunInputTrigger)
													.attrs({
														"aria-expanded": editingRunInput ? "true" : "false",
														"aria-controls": editingRunInput ? "automation-run-input" : undefined,
													})
													.disabled(controlsBlocked || model.runAttempt !== null)
													.on("click", Message.RunInputRequested())
													.children("Run with input"),
											]),
									runControl(),
								],
							}),
				}),
				h.div.attrs(sx(styles.main)).children(
					model.error === null ? null : Callout(h, "error", [model.error]),
					runRecovery,
					model.runInput === null || model.runRecovery !== null
						? null
						: RunInput(h, {
								props: { text: model.runInput },
								onEmit: {
									Submitted: ({ input }) => Message.Run({ input }),
									Cancelled: () => Message.RunInputCancelled(),
								},
								fallback: () => h.p.attr("role", "status").children("Loading run input…"),
							}),
					showRequestedRun
						? RequestedAutomationRun(h, {
								key: String(queued),
								props: {
									run: queued,
									status: runFeedback?.status ?? null,
									error: runFeedback?.error ?? null,
									waitMessage: runFeedback?.wait?.message ?? null,
									result: requestedResult,
									sessionHref: sessionPath,
									runHref:
										runFeedback === undefined
											? null
											: automationRunPath(automation.id, runFeedback.run, filter),
									problem: requestProblem?.unavailable === true ? null : (requestProblem ?? null),
								},
								onEmit: { Link: Message.Link },
							})
						: null,
					model.edit !== null
						? Editor(h, {
								props: { initial: model.edit, seed: null },
								onEmit: { Closed: () => Message.Closed(), Saved: () => Message.Saved() },
								fallback: () => h.p.attr("role", "status").children("Loading automation editor…"),
							})
						: [
								automation.status === "paused" && automation.pause_reason !== "manual"
									? PauseGuidance(h, { props: { reason: automation.pause_reason } })
									: null,
								h.div.attrs(sx(styles.overview)).children(
									renderRuns(zone),
									h.section
										.attrs({ "aria-label": "Automation configuration", ...sx(styles.panel) })
										.children(
											h.h2.attrs(sx(styles.panelTitle)).children("Configuration"),
											DescriptionList(h, [
												...Description(
													h,
													"Trigger",
													schedule === null
														? [eventTriggers.length === 0 ? "On demand" : eventTriggers.join(" · ")]
														: [
																h.div
																	.attrs(sx(styles.stack))
																	.children(
																		preset === undefined
																			? null
																			: h.span.children(`${preset.label} at ${preset.time}`),
																		schedule.type === "cron"
																			? h.code.attrs(sx(ui.code)).children(schedule.expression)
																			: h.time
																					.attr("datetime", schedule.at)
																					.children(firingLabel(schedule.at, zone)),
																		h.span.attrs(sx(ui.hint)).children(zone),
																		eventTriggers.length === 0 ? null : eventTriggers.join(" · "),
																	),
															],
												),
												...Description(h, "Agent", [
													link(
														hrefWith(`/agents/${encodeURIComponent(automation.agent.id)}`, {
															version: automation.agent.version,
														}),
														pinned?.name ?? shortId(automation.agent.id),
													),
													" ",
													h.span
														.attrs(sx(ui.muted))
														.children(`pinned to v${automation.agent.version}`),
													newer === undefined ? null : action("repin", `Use v${newer}`, newer),
												]),
												...Description(h, "Environment", [
													link(
														`/environments/${encodeURIComponent(automation.environment_id)}`,
														environment?.name ?? shortId(automation.environment_id),
													),
												]),
											]),
											automation.upcoming_runs_at.length === 0
												? null
												: h.div
														.attrs({ "aria-label": "Upcoming runs", ...sx(styles.stack) })
														.children(
															h.h3.attrs(sx(ui.label)).children("Next runs"),
															h.ul.children(
																automation.upcoming_runs_at.map((at) =>
																	h.li
																		.key(at)
																		.children(
																			h.time.attr("datetime", at).children(firingLabel(at, zone)),
																		),
																),
															),
														),
											archived
												? null
												: h.div
														.attrs({
															role: "group",
															"aria-label": "Automation actions",
															...sx(styles.actions),
														})
														.children(
															automation.status === "active"
																? actionLink(
																		h,
																		endpoint,
																		Message.Link({ href: endpoint }),
																		"outline",
																	).children("Connect endpoint")
																: null,
															Button(h, { size: "sm", variant: "outline" })
																.disabled(model.exportState === "exporting")
																.on("click", Message.Export())
																.children(
																	model.exportState === "exporting"
																		? "Exporting…"
																		: "Export as code",
																),
															automation.status === "paused"
																? action("resume", "Resume")
																: action("pause", "Pause"),
															Button(h, { size: "sm", variant: "ghost" })
																.ref(ArchiveTrigger)
																.attrs({
																	"aria-expanded": archiveReview !== null ? "true" : "false",
																	"aria-controls":
																		archiveReview === null ? undefined : archiveConfirmationId,
																})
																.disabled(controlsBlocked)
																.on("click", Message.ReviewArchive())
																.children("Archive"),
														),
											archiveError === null ? null : Callout(h, "error", [archiveError]),
											archiveReview === null || archived
												? null
												: ArchiveConfirmation(h, {
														props: {
															id: archiveConfirmationId,
															name: archiveReview.name,
															revision: archiveReview.revision,
															pending: model.pending,
														},
														onEmit: {
															Confirm: () => Message.ConfirmArchive(),
															Cancel: () => Message.CancelArchive(),
														},
														fallback: () =>
															h.p.attr("role", "status").children("Loading archive confirmation…"),
													}),
											archived || model.exportState !== "ready" ? null : ExportReady(h, {}),
										),
								),
								model.editTriggers || eventTriggers.length > 0 || automation.last_poll !== undefined
									? TriggerSettings(h, {
											key: automation.id,
											props: {
												id: automation.id,
												revision: automation.revision,
												triggers: automation.platform_triggers ?? [],
												incoming: automation.triggers?.incoming ?? [],
												integrations_href: endpoint,
												polling: automation.polling ?? null,
												...(automation.last_poll === undefined
													? {}
													: { last_poll: automation.last_poll }),
												archived,
												startEditing: model.editTriggers,
											},
											fallback: () =>
												h.p.attr("role", "status").children("Loading workflow triggers…"),
										})
									: h.section
											.attr("aria-label", "Workflow triggers")
											.children(
												h.h2.attrs(sx(ui.label)).children("Workflow triggers"),
												h.div
													.attrs(sx(styles.row))
													.children(
														h.a.attr("href", endpoint).children("Manage incoming endpoints"),
														archived
															? null
															: Button(h, { variant: "outline" })
																	.disabled(controlsBlocked)
																	.on("click", Message.EditTriggers())
																	.children("Edit triggers"),
													),
											),
								model.editWorkflow || !automation.workflow.agentOnly
									? WorkflowPanel(h, {
											key: automation.id,
											props: {
												id: automation.id,
												revision: automation.revision,
												archived,
												startEditing: model.editWorkflow,
												prompt: messageOf(automation),
												agent: automation.agent,
												workflow: automation.workflow,
												runs: runs?.items.map(({ id, run }) => ({ id, run })) ?? [],
											},
											onEmit: {
												Editing: Message.WorkflowEditing,
												Saved: () => Message.WorkflowSaved(),
											},
											fallback: () => h.p.attr("role", "status").children("Loading workflow…"),
										})
									: h.section.attr("aria-labelledby", "automation-workflow-heading").children(
											h.div.attrs(sx(styles.row)).children(
												h.h2
													.attrs({
														id: "automation-workflow-heading",
														...sx(ui.label, ui.fill),
													})
													.children("Workflow"),
												archived
													? null
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(controlsBlocked)
															.on("click", Message.EditWorkflow())
															.children("Edit workflow"),
											),
											h.p.attrs(sx(ui.muted)).children("Each run starts the configured agent."),
										),
								h.section
									.attrs(sx(styles.stack))
									.children(
										h.h2.attrs(sx(styles.panelTitle)).children("Message"),
										h.pre.attrs(sx(styles.pre)).children(messageOf(automation)),
									),
								h.details
									.attrs({
										"aria-label": "Run context",
										open: model.inputsOpen ? "" : undefined,
										...sx(styles.panel),
									})
									.on("toggle", ({ open }) => Message.ToggleInputs({ open }))
									.children(
										h.summary.attrs(sx(ui.label)).children("Session inputs"),
										model.inputsOpen
											? AutomationInputs(h, {
													key: automation.id,
													props: automation,
													fallback: () =>
														h.p.attr("role", "status").children("Loading session inputs…"),
												})
											: null,
									),
							],
				),
			)
		},
	})
	.pipe(
		Component.provide([
			GetAutomation.layer,
			GetAutomationRun.layer,
			ListAutomationRuns.layer,
			ReloadAutomation.layer,
			GetAgent.layer,
			GetWorkspaceEnvironment.layer,
			ReloadAutomationRuns.layer,
			ReloadRequestedRun.layer,
			RunAutomation.layer,
			ApplyAction.layer,
			ResolveWait.layer,
			Export.layer,
			Router.PatchSearch.layer,
		]),
	)
