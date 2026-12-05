import { automationWrites, requireArchiveVersion } from "../resource-writes-api.ts"
import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Select } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { AUTOMATION_SCOPE_CHANGED } from "../../session-scope.ts"
import {
	ApiError,
	apiRequest,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import { settled } from "../mutation-receipt.ts"
import { firingLabel } from "../automation-firing-label.ts"
import { messageOf } from "../automation-labels.ts"
import { readSchedulePreset } from "../automation-schedule-preset.ts"
import { runResult } from "../automation-run-label.ts"
import {
	automationPath,
	automationRunHistoryAnchor,
	automationRunPath,
	automationRunSessionPath,
	readRunHistoryFilter,
	RunHistoryFilter,
} from "../automation-run-path.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { Automation as AutomationData } from "../effect-ui/AutomationData.ts"
import {
	automationRunHistoryEntries,
	GetAutomation,
	GetAutomationRun,
	ListAutomationRuns,
	ReloadAutomation,
	ReloadAutomationRuns,
	ReloadRequestedRun,
} from "../effect-ui/AutomationReads.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { FocusHistoryRow } from "../effect-ui/FocusOnMount.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"
import { GetWorkspaceEnvironment } from "../effect-ui/WorkspaceData.ts"
import { AutomationInputs } from "./AutomationInputs.ts"

const styles = stylex.create({
	main: { display: "flex", flexDirection: "column", gap: space.xxl, marginTop: space.xl },
	overview: {
		display: "grid",
		gap: space.xl,
		alignItems: "start",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			"@media (min-width: 61rem)": "minmax(0, 1fr) minmax(15rem, 0.65fr)",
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
		display: "grid",
		gap: space.xs,
		padding: space.lg,
		borderRadius: radius.md,
		backgroundColor: color.muted,
	},
	runTable: { display: { default: "none", [screen.sm]: "block" } },
	runCards: {
		display: { default: "grid", [screen.sm]: "none" },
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
const SignIn = Component.lazy("AutomationRunSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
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
const archiveConfirmationId = "automation-archive-confirmation"
const Change = Schema.Struct({
	action: Action,
	id: Schema.String,
	revision: Schema.Finite,
	agentId: Schema.String,
	agentVersion: Schema.NullOr(Schema.Finite),
})
const Receipt = Schema.Struct({ change: Change, signedOut: Schema.Boolean })
const RunAttempt = Schema.Struct({
	id: Schema.String,
	key: Schema.String,
	scope: Schema.NullOr(Schema.String),
})
const RunReceipt = Schema.Struct({ run: Schema.Finite, scope: Schema.String })
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshRuns: {},
	PollRequestedRun: {},
	FilterRuns: { filter: RunHistoryFilter },
	MoreRuns: {},
	Edit: {},
	Closed: {},
	Saved: {},
	Change: { action: ChangeAction, version: Schema.NullOr(Schema.Finite) },
	ReviewArchive: {},
	CancelArchive: {},
	ConfirmArchive: {},
	Changed: {},
	Run: {},
	RunQueued: { receipt: RunReceipt },
	RunFailed: {
		message: Schema.String,
		signedOut: Schema.Boolean,
		scope: Schema.NullOr(Schema.String),
		scopeChanged: Schema.Boolean,
	},
	RunAuthenticated: {},
	DiscardRun: {},
	Accepted: { receipt: Receipt },
	Failed: { message: Schema.String, signedOut: Schema.Boolean },
	Check: {},
	Checked: { visible: Schema.Boolean, signedOut: Schema.Boolean },
	Export: {},
	Exported: { error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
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
	static readonly layer = this.toLayer(({ id, key, scope }) =>
		Effect.promise((signal) =>
			import("../automation-write-scope.ts").then(
				async ({ attemptAutomationWrite, automationScopeChanged }) => {
					const outcome = await attemptAutomationWrite(
						scope,
						signal,
						async (client) => {
							const result = await client("automations.run", {
								path: { automation_id: id },
								idempotencyKey: key,
								signal,
							})
							if (
								result.automation_id !== id ||
								!Number.isSafeInteger(result.run) ||
								result.run < 1
							) {
								throw new Error("The Dashboard could not confirm the run receipt.")
							}
							return result
						},
						{ keepScopeAfterSignOut: true },
					)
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
						scope,
						scopeChanged: false,
					}),
			),
		),
	)
}

class ApplyAction extends Command.Service<ApplyAction>()("dashboard/ApplyAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		...automationRunHistoryEntries(id),
	],
}) {
	static readonly layer = this.toLayer((change) =>
		Effect.promise(async () => {
			const { action, id, revision, agentId, agentVersion } = change
			try {
				switch (action) {
					case "pause":
					case "resume": {
						const pausing = action === "pause"
						const input = { path: { automation_id: id } }
						const result = await (pausing
							? apiRequest("automations.pause", input)
							: apiRequest("automations.unpause", input))
						await settled(
							checkfu.automations.retrieve,
							result,
							(saved) => saved.status !== (pausing ? "active" : "paused"),
						)
						break
					}
					case "archive":
						await automationWrites.archive(id, revision)
						break
					case "repin":
						if (agentVersion !== null) {
							await automationWrites.update(id, {
								revision,
								agent: { type: "agent", id: agentId, version: agentVersion },
							})
						}
						break
				}
				return Message.Changed()
			} catch (error) {
				if (isAcceptedReceipt(error)) {
					return Message.Accepted({ receipt: { change, signedOut: isSignedOut(error.cause) } })
				}
				const message =
					action === "archive" && error instanceof ApiError && error.status === 409
						? "This Automation changed. Review the latest revision before archiving."
						: errorMessage(error)
				return Message.Failed({ message, signedOut: isSignedOut(error) })
			}
		}),
	)
}
class CheckAction extends Command.Service<CheckAction>()("dashboard/CheckAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		...automationRunHistoryEntries(id),
	],
}) {
	static readonly layer = this.toLayer(({ id, action, agentId, agentVersion, revision }) =>
		Effect.promise(async (signal) => {
			try {
				const saved = await checkfu.automations.retrieve(id, signal)
				const visible =
					action === "repin"
						? saved.revision > revision &&
							saved.agent.id === agentId &&
							saved.agent.version === agentVersion
						: action === "archive"
							? saved.status === "archived"
							: action === "pause"
								? saved.status !== "active"
								: saved.status !== "paused"
				return Message.Checked({ visible, signedOut: false })
			} catch (error) {
				return Message.Checked({ visible: false, signedOut: isSignedOut(error) })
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
		receipt: Schema.NullOr(Receipt),
		error: Schema.NullOr(Schema.String),
		runAttempt: Schema.NullOr(RunAttempt),
		runRecovery: Schema.NullOr(Schema.Literals(["signed-out", "changed-scope"])),
		runReceipt: Schema.NullOr(RunReceipt),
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
			receipt: null,
			error: null,
			runAttempt: null,
			runRecovery: null,
			runReceipt: null,
		}),

		subscriptions: ({ props, model, queries }) => {
			const receipt = model.runReceipt
			const problem = errorOf(queries.requested)
			if (
				receipt === null ||
				model.edit !== null ||
				errorOf(queries.runs)?.signedOut === true ||
				problem?.signedOut === true ||
				problem?.message === AUTOMATION_SCOPE_CHANGED
			) {
				return []
			}
			const requested = valueOf(queries.requested)
			const firstTurn = requested?.first_turn?.status
			const key = [props.id, receipt.run, receipt.scope]
			return [
				// The exact receipt can be available before the run appears in the list.
				(requested === undefined ||
					(readRunHistoryFilter(props.runs) === "all" &&
						valueOf(queries.runs)?.items.some(({ run }) => run === receipt.run) !== true)) &&
					Subscription.make("automation-run-visibility", key, () =>
						Stream.fromIterable([500, 1000, 2000, 4000, 8000]).pipe(
							Stream.mapEffect((delay) =>
								Effect.sleep(delay).pipe(Effect.as(Message.RefreshRuns())),
							),
						),
					),
				requested?.status === "started" &&
					(firstTurn === undefined || firstTurn === "running" || firstTurn === "requires_action") &&
					Subscription.make("automation-requested-run-result", key, () =>
						Stream.tick("4 seconds").pipe(Stream.drop(1), Stream.as(Message.PollRequestedRun())),
					),
			]
		},
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadAutomation.make(historyQuery($.props))),
			RefreshRuns: ($) =>
				$.run(
					ReloadAutomationRuns.make({ ...historyQuery($.props), ...($.model.runReceipt ?? {}) }),
				),
			PollRequestedRun: ($) =>
				$.model.runReceipt === null ||
				$.model.edit !== null ||
				$.queries.requested.waiting ||
				document.visibilityState === "hidden"
					? $.model
					: $.run(ReloadRequestedRun.make({ id: $.props.id, ...$.model.runReceipt })),
			FilterRuns: ($, { filter }) =>
				$.run(Navigate.make({ href: automationPath($.props.id, filter) })),
			MoreRuns: ($) => $.loadMore("runs"),
			Edit: ($) => {
				const edit = valueOf($.queries.automation)
				return $.model.pending ||
					$.model.receipt !== null ||
					$.model.archiveReview !== null ||
					edit?.type !== "automation" ||
					edit.status === "archived"
					? $.model
					: $.evolve({ edit, error: null, archiveError: null })
			},
			Closed: ($) => $.evolve({ edit: null }).run(ReloadAutomation.make(historyQuery($.props))),
			Saved: ($) => $.evolve({ edit: null }),
			ReviewArchive: ($) => {
				const automation = valueOf($.queries.automation)
				const { archiveReview, pending, receipt, edit } = $.model
				if (
					archiveReview !== null ||
					pending ||
					receipt !== null ||
					edit !== null ||
					automation?.type !== "automation" ||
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
					$.model.receipt !== null ||
					$.model.edit !== null ||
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
			Changed: ($) =>
				$.evolve({ pending: false, archiveReview: null, archiveError: null, receipt: null }),
			Run: ($) => {
				const { archiveReview, edit, pending, receipt, runAttempt, runRecovery } = $.model
				if (
					archiveReview !== null ||
					pending ||
					edit !== null ||
					receipt !== null ||
					runRecovery !== null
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
				const attempt = runAttempt ?? { id: $.props.id, key: newIdempotencyKey(), scope: null }
				return attempt.id === $.props.id
					? $.evolve({ runAttempt: attempt, pending: true, error: null }).run(
							RunAutomation.make(attempt),
						)
					: $.model
			},
			RunQueued: ($, { receipt: runReceipt }) => {
				const changed = $.evolve({
					pending: false,
					runReceipt,
					runAttempt: null,
					runRecovery: null,
				})
				return $.props.runs !== undefined || $.props.page !== undefined
					? changed.run(Navigate.make({ href: automationPath($.props.id), replace: true }))
					: changed
			},
			Accepted: ($, { receipt }) => $.evolve({ pending: false, archiveReview: null, receipt }),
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
							HtmlCommand.focus(RunTrigger, () => Component.noop),
						),
			Check: ($) =>
				$.model.receipt === null || $.model.pending
					? $.model
					: $.evolve({ pending: true }).run(CheckAction.make($.model.receipt.change)),
			Checked: ($, { visible, signedOut }) =>
				$.evolve({
					pending: false,
					receipt: visible || $.model.receipt === null ? null : { ...$.model.receipt, signedOut },
				}),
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
			const busy = model.pending || model.receipt !== null
			const { archiveReview, archiveError } = model
			const controlsBlocked = busy || archiveReview !== null || model.runRecovery === "signed-out"
			const submittingRun = h.isRunning(RunAutomation)
			const retryingRun = typeof model.runAttempt?.scope === "string"
			const signInLink = () =>
				h.a
					.attrs({
						href: "/sign-in",
						rel: "noopener noreferrer",
						target: "_blank",
						...sx(ui.underlined),
					})
					.children("Sign in (new tab)")
			const runControl = () =>
				Button(h, { size: "sm" })
					.ref(RunTrigger)
					.disabled(controlsBlocked || model.runRecovery === "changed-scope")
					.attr("aria-busy", submittingRun ? "true" : undefined)
					.on("click", Message.Run())
					.children(
						submittingRun
							? retryingRun
								? "Retrying run…"
								: "Starting run…"
							: retryingRun
								? "Retry run"
								: "Run now",
					)
			const runRecovery = () => [
				model.runRecovery === "signed-out"
					? SignIn(h, {
							props: {
								embedded: true,
								idPrefix: "automation-run-sign-in",
								description:
									"Your pending run request is still here. After signing in, select Retry run to recover it.",
							},
							onEmit: { Authenticated: () => Message.RunAuthenticated() },
							fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
						})
					: model.runRecovery === "changed-scope"
						? Callout(h, "error", [AUTOMATION_SCOPE_CHANGED])
						: null,
				model.runAttempt !== null && model.runAttempt.scope !== null
					? Button(h, { size: "sm", variant: "ghost" })
							.disabled(busy)
							.on("click", Message.DiscardRun())
							.children("Discard pending run")
					: null,
			]
			if (automation === undefined) {
				return h.div.children(
					PageHeader(h, {
						title: "Automation",
						breadcrumb,
						...(model.runAttempt === null ? {} : { actions: [runControl()] }),
					}),
					...runRecovery(),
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
				const triggerLabel = ({ trigger }: RunRow) =>
					trigger.type === "manual"
						? "On request"
						: `Scheduled for ${firingLabel(trigger.scheduled_at, zone)}`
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
				const sessionLink = ({ run, session_id, error }: RunRow) =>
					session_id === null
						? h.span.attrs(sx(ui.muted)).children(error?.message ?? "No session")
						: link(
								automationRunSessionPath(session_id, automation.id, run, filter, pageForRun(run)),
								"Open session",
							)
				const runLink = (run: number, label: string, table: boolean) => {
					const href = automationRunPath(automation.id, run, filter, pageForRun(run))
					const anchor = automationRunHistoryAnchor(run)
					return routeLink(h, href, Message.Link({ href }))
						.attrs({ id: table ? anchor : undefined, ...sx(ui.link) })
						.onMount(FocusHistoryRow({ anchor }))
						.children(label)
				}
				const when = ({ created_at }: RunRow) =>
					h.time
						.attrs({ datetime: created_at, ...sx(styles.runTime) })
						.children(timeAgo(created_at))
				const empty =
					runs?.more._tag !== "End"
						? "No runs on this page."
						: filter === "all"
							? firstRun && !submittingRun
								? "No runs yet."
								: "Waiting for run history…"
							: filter === "failed"
								? "No failed starts."
								: "No runs opened a session."
				return h.section.attrs({ "aria-label": "Runs", ...sx(styles.panel) }).children(
					h.div.attrs(sx(styles.row)).children(
						h.h2.attrs(sx(styles.panelTitle, ui.fill)).children("Run history"),
						filter === "all" && (runs === undefined || firstRun)
							? null
							: Select(h, { style: styles.runFilter })
									.attr("aria-label", "Filter by Session start")
									.value(filter)
									.on("change", ({ value }) =>
										Message.FilterRuns({
											filter: Schema.decodeUnknownSync(RunHistoryFilter)(value),
										}),
									)
									.children(
										h.option.attr("value", "all").children("All runs"),
										h.option.attr("value", "started").children("Session opened"),
										h.option.attr("value", "failed").children("Failed to start"),
									),
						page === undefined ? null : link(automationPath(automation.id, filter), "Latest runs"),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(h.queries.runs.waiting)
							.on("click", Message.RefreshRuns())
							.children(runError === undefined ? "Refresh runs" : "Retry runs"),
					),
					runError === undefined ? null : Callout(h, "error", [runError.message]),
					runs === undefined || (runError !== undefined && runs.items.length === 0)
						? runError === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: runs.items.length === 0
							? h.div
									.attrs(sx(styles.emptyRuns))
									.children(
										h.p.attrs({ role: "status", ...sx(styles.panelTitle) }).children(empty),
										firstRun && automation.status !== "archived" && model.runAttempt === null
											? h.p
													.attrs(sx(ui.hint))
													.children("Use Run now to check the task and workspace.")
											: null,
									)
							: [
									h.div.attrs(sx(styles.runTable)).children(
										DataTable(h, {
											rows: runs.items,
											rowKey: ({ run }) => String(run),
											empty,
											columns: [
												{
													key: "run",
													heading: "Run",
													cell: ({ run }) => runLink(run, `#${run}`, true),
												},
												{ key: "trigger", heading: "Trigger", cell: triggerLabel },
												{ key: "status", heading: "Result", cell: resultBadge },
												{ key: "session", heading: "Session", cell: sessionLink },
												{ key: "when", heading: "When", style: ui.muted, cell: when },
											],
										}),
									),
									h.ul.attrs({ role: "list", ...sx(styles.runCards) }).children(
										runs.items.map((item) =>
											h.li
												.key(String(item.run))
												.attrs(sx(styles.runCard))
												.children(
													h.div
														.attrs(sx(styles.row, styles.runCardHeader))
														.children(
															runLink(item.run, `Run #${item.run}`, false),
															resultBadge(item),
														),
													h.p.attrs(sx(ui.hint)).children(triggerLabel(item), " · ", when(item)),
													h.div.attrs(sx(ui.body)).children(sessionLink(item)),
												),
										),
									),
								],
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
			const guidance =
				automation.status === "paused" ? pauseGuidance(automation.pause_reason) : undefined
			const zone = automation.schedule?.timezone ?? "UTC"
			const preset =
				automation.schedule === null
					? undefined
					: readSchedulePreset(automation.schedule.expression)
			const queued = model.runReceipt?.run
			const endpoint = hrefWith("/integrations", { automation: automation.id })
			const showRequestedRun = queued !== undefined && model.edit === null
			const requestedResult = requested === undefined ? undefined : runResult(requested)
			const sessionPath =
				requested?.status === "started" && requested.session_id !== null
					? automationRunSessionPath(requested.session_id, automation.id, requested.run, filter)
					: null
			return h.div.children(
				model.receipt === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("role", "status")
								.children(`Change accepted for ${automation.id}. It is not visible yet.`),
							h.div.attrs(sx(styles.row)).children(
								Button(h, { size: "sm", variant: "outline" })
									.disabled(model.pending)
									.on("click", Message.Check())
									.children(model.pending ? "Checking…" : "Check change"),
								model.receipt.signedOut ? signInLink() : null,
							),
						]),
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
												Button(h, { size: "sm", variant: "outline" })
													.disabled(controlsBlocked)
													.on("click", Message.Edit())
													.children("Edit"),
											]),
									runControl(),
								],
							}),
				}),
				h.div.attrs(sx(styles.main)).children(
					model.error === null ? null : Callout(h, "error", [model.error]),
					...runRecovery(),
					showRequestedRun
						? Callout(h, requested?.status === "failed" ? "error" : "info", [
								h.div
									.attrs({ role: "group", "aria-label": "Latest requested run", ...sx(styles.row) })
									.children(
										h.span
											.attr("role", requested?.status === "failed" ? undefined : "status")
											.attrs(sx(styles.row))
											.children(
												requested === undefined
													? `Run #${queued} is queued.`
													: requested.status === "failed"
														? `Run #${queued} failed to start. ${requested.error?.message ?? ""}`
														: `Run #${queued}`,
												requested?.status === "started" && requestedResult !== undefined
													? Chip(h, requestedResult[0], requestedResult[1])
													: null,
											),
										sessionPath === null
											? null
											: actionLink(
													h,
													sessionPath,
													Message.Link({ href: sessionPath }),
													"outline",
												).children("Open session"),
										requested === undefined
											? null
											: link(automationRunPath(automation.id, requested.run, filter), "View run"),
									),
								requestProblem === undefined || requestProblem.unavailable
									? null
									: h.p.children(
											requestProblem.message,
											requestProblem.signedOut ? [" ", signInLink()] : null,
										),
							])
						: null,
					model.edit !== null
						? Editor(h, {
								props: { initial: model.edit, seed: null },
								onEmit: { Closed: () => Message.Closed(), Saved: () => Message.Saved() },
								fallback: () => h.p.attr("role", "status").children("Loading automation editor…"),
							})
						: [
								guidance === undefined ? null : Callout(h, "info", [guidance]),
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
													automation.schedule === null
														? ["On demand"]
														: [
																h.div
																	.attrs(sx(styles.stack))
																	.children(
																		preset === undefined
																			? null
																			: h.span.children(`${preset.label} at ${preset.time}`),
																		h.code
																			.attrs(sx(ui.code))
																			.children(automation.schedule.expression),
																		h.span.attrs(sx(ui.hint)).children(zone),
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
																	"aria-expanded": String(archiveReview !== null),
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
												: ConfirmAction(h, {
														id: archiveConfirmationId,
														label: model.pending ? "Archiving…" : "Archive automation",
														description: `Archive ${archiveReview.name} (revision ${archiveReview.revision})? This stops new runs. Past runs stay available.`,
														pending: model.pending,
														confirm: Message.ConfirmArchive(),
														cancel: Message.CancelArchive(),
													}),
											archived || model.exportState !== "ready"
												? null
												: h.p
														.attrs({ role: "status", ...sx(ui.hint) })
														.children(
															"Unzip the project and preview changes with ",
															h.code.attrs(sx(ui.code)).children("checkfu apply . --dry-run"),
															".",
														),
										),
								),
								h.section
									.attrs(sx(styles.stack))
									.children(
										h.h2.attrs(sx(styles.panelTitle)).children("Message"),
										h.pre.attrs(sx(styles.pre)).children(messageOf(automation)),
									),
								AutomationInputs(h, { key: automation.id, props: automation }),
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
			CheckAction.layer,
			Export.layer,
		]),
	)

const pauseGuidance = (reason: string | null): string | undefined => {
	switch (reason) {
		case "manual":
			return undefined
		case "agent_unavailable":
			return "The selected agent or version is unavailable. Choose an available agent version, then resume the automation."
		case "environment_unavailable":
			return "The selected environment is unavailable. Choose an available environment, then resume the automation."
		case "resource_unavailable":
			return "An input required to start the session is unavailable. Check the failed run for details, correct the input, then resume the automation."
		case "schedule_exhausted":
			return "The schedule has no upcoming runs. Update the schedule, then resume the automation."
		case null:
			return "This automation is paused. Check its latest run for details before resuming."
		default:
			return `This automation is paused (${reason}). Check its latest run for details before resuming.`
	}
}
