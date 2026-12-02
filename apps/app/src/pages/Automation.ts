import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Select } from "@checkfu/ui/controls"
import { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { checkfu, errorMessage, isAcceptedReceipt, isSignedOut, newIdempotencyKey } from "../api.ts"
import { firingLabel, messageOf } from "../automation-labels.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { Automation as AutomationData } from "../effect-ui/AutomationData.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import {
	GetAutomation,
	ListAutomationRuns,
	ReloadAutomation,
	ReloadAutomationRuns,
} from "../effect-ui/AutomationReads.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"
import { GetWorkspaceEnvironment } from "../effect-ui/WorkspaceData.ts"
import { automationInputs } from "./AutomationInputs.ts"
import { AutomationTriggerSettings } from "./AutomationTriggerSettings.ts"
import { AutomationWorkflowPanel } from "./AutomationWorkflowPanel.ts"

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
const RunPath = Component.lazy("AutomationRunPath", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPath }) => AutomationRunPath),
)
const Action = Schema.Literals(["run", "pause", "resume", "archive", "repin"])
const Change = Schema.Struct({
	action: Action,
	id: Schema.String,
	revision: Schema.Finite,
	agentId: Schema.String,
	agentVersion: Schema.NullOr(Schema.Finite),
	key: Schema.NullOr(Schema.String),
})
const Receipt = Schema.Struct({ change: Change, signedOut: Schema.Boolean })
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
	previousWait: Schema.NullOr(WaitPosition),
})
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshRuns: {},
	RunsUpdated: {},
	MoreRuns: {},
	OpenPath: { id: Schema.String },
	FilterRuns: { status: Schema.NullOr(AutomationRunStatus) },
	Edit: {},
	Closed: {},
	Saved: {},
	Change: { action: Action, version: Schema.NullOr(Schema.Finite) },
	Rerun: { runId: Schema.String, start: Schema.String },
	ResolveWait: WaitDecision.fields,
	WaitAccepted: { follow: RunFollow },
	RunQueued: { run: Schema.Finite },
	Changed: {},
	Accepted: { receipt: Receipt },
	Failed: { message: Schema.String, signedOut: Schema.Boolean },
	Check: {},
	Checked: { visible: Schema.Boolean, signedOut: Schema.Boolean },
	Export: {},
	Exported: { error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const runFilter = (id: string, status: AutomationRunStatus | null) =>
	status === null ? { id } : { id, status }
const runIsInProgress = (status: AutomationRunStatus) => status === "queued" || status === "running"
const runFollowCompleted = (
	follow: typeof RunFollow.Type,
	runs: ReadonlyArray<AutomationRunRow> | undefined,
	filter: AutomationRunStatus | null,
) => {
	if (runs === undefined) {
		return false
	}
	const run = runs.find((candidate) => candidate.run === follow.run)
	const wait = follow.previousWait
	if (run === undefined) {
		return wait !== null && filter !== null
	}
	return (
		!runIsInProgress(run.status) &&
		(wait === null ||
			run.wait === undefined ||
			run.wait.node !== wait.node ||
			(run.wait.visit ?? 1) !== (wait.visit ?? 1))
	)
}
const automationHref = (id: string) => `/automations/${encodeURIComponent(id)}`
const skipReason = (step: AutomationRunStep | undefined) =>
	step === undefined
		? "Workflow ended before starting a session."
		: `Skipped at ${step.node} · ${step.exit ?? "ended"}${step.probability === undefined ? "" : ` (${step.probability.toFixed(2)})`}`

class ApplyAction extends Command.Service<ApplyAction>()("dashboard/ApplyAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id, action }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		AutomationRunsChanged,
		...(action === "run" ? [SessionsChanged] : []),
	],
}) {
	static readonly layer = this.toLayer((change) =>
		Effect.promise(async () => {
			const { action, id, revision, agentId, agentVersion, key } = change
			try {
				switch (action) {
					case "run": {
						const result = await checkfu.automations.run(id, key ?? newIdempotencyKey())
						return Message.RunQueued({ run: result.run })
					}
					case "pause":
						await checkfu.automations.pause(id)
						break
					case "resume":
						await checkfu.automations.unpause(id)
						break
					case "archive":
						await checkfu.automations.archive(id, revision)
						break
					case "repin":
						if (agentVersion !== null) {
							await checkfu.automations.update(id, {
								revision,
								agent: { type: "agent", id: agentId, version: agentVersion },
							})
						}
						break
				}
				return Message.Changed()
			} catch (error) {
				return isAcceptedReceipt(error)
					? Message.Accepted({ receipt: { change, signedOut: isSignedOut(error.cause) } })
					: Message.Failed({ message: errorMessage(error), signedOut: isSignedOut(error) })
			}
		}),
	)
}
const Replay = Schema.Struct({
	runId: Schema.String,
	key: Schema.String,
	start: Schema.String,
})

class Rerun extends Command.Service<Rerun>()("dashboard/RerunAutomation", {
	args: { id: Schema.String, replay: Replay },
	success: Message,
	invalidates: ({ id }) => [GetAutomation.entry({ id }), SessionsChanged, AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ replay }) =>
		Effect.promise(async () => {
			try {
				const result = await checkfu.automations.rerun(replay.runId, replay.key, replay.start)
				return Message.RunQueued({ run: result.run })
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
				if (resolution === "cancelled") {
					await checkfu.automations.cancelRun(runId, node ?? undefined, visit)
				} else if (node !== null) {
					await checkfu.automations.resolveApproval(runId, node, resolution, visit)
				} else {
					throw new Error("Choose a waiting step before answering an approval.")
				}
				return Message.WaitAccepted({
					follow: { run, previousWait: { node, ...(visit === undefined ? {} : { visit }) } },
				})
			} catch (error) {
				return Message.Failed({ message: errorMessage(error), signedOut: isSignedOut(error) })
			}
		}),
	)
}

class CheckAction extends Command.Service<CheckAction>()("dashboard/CheckAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id }) => [CatalogChanged, GetAutomation.entry({ id }), AutomationRunsChanged],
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
	props: Schema.Struct({ id: Schema.String }),
	model: Schema.Struct({
		edit: Schema.NullOr(AutomationData),
		pending: Schema.Boolean,
		exporting: Schema.Boolean,
		receipt: Schema.NullOr(Receipt),
		error: Schema.NullOr(Schema.String),
		runKey: Schema.NullOr(Schema.String),
		runFollow: Schema.NullOr(RunFollow),
		runStatus: Schema.NullOr(AutomationRunStatus),
		openedPaths: Schema.Array(Schema.String),
		replay: Schema.NullOr(Replay),
	}),
	message: Message,
	restore: false,
	queries: {
		automation: { query: GetAutomation, args: ({ props }) => props },
		runs: {
			query: ListAutomationRuns,
			args: ({ props, model }) =>
				model.edit === null ? runFilter(props.id, model.runStatus) : undefined,
			dropPrevious: true,
			onChange: () => Message.RunsUpdated(),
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
		init: () => ({
			edit: null,
			pending: false,
			exporting: false,
			receipt: null,
			error: null,
			runKey: null,
			runFollow: null,
			runStatus: null,
			openedPaths: [],
			replay: null,
		}),

		subscriptions: ({ props, model: { runFollow, runStatus, edit }, queries }) => [
			runFollow !== null &&
				(runFollow.previousWait !== null || runStatus === null) &&
				edit === null &&
				errorOf(queries.runs)?.signedOut !== true &&
				!runFollowCompleted(runFollow, valueOf(queries.runs)?.items, runStatus) &&
				Subscription.make(
					"automation-run-visibility",
					[
						props.id,
						runFollow.run,
						runFollow.previousWait !== null,
						runFollow.previousWait?.node ?? null,
						runFollow.previousWait?.visit ?? null,
					],
					() =>
						Stream.fromIterable([500, 1000, 2000, 4000, 8000]).pipe(
							Stream.mapEffect((delay) =>
								Effect.sleep(delay).pipe(Effect.as(Message.RefreshRuns())),
							),
						),
				),
		],
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadAutomation.make($.props)),
			RefreshRuns: ($) =>
				$.run(ReloadAutomationRuns.make(runFilter($.props.id, $.model.runStatus))),
			RunsUpdated: ($) =>
				$.model.runFollow !== null &&
				runFollowCompleted($.model.runFollow, valueOf($.queries.runs)?.items, $.model.runStatus)
					? $.evolve({ runFollow: null })
					: $.model,
			MoreRuns: ($) => $.loadMore("runs"),
			OpenPath: ($, { id }) =>
				$.model.openedPaths.includes(id)
					? $.model
					: $.evolve({ openedPaths: [...$.model.openedPaths, id] }),
			FilterRuns: ($, { status }) => $.evolve({ runStatus: status }),
			Edit: ($) => {
				const edit = valueOf($.queries.automation)
				return $.model.pending ||
					$.model.receipt !== null ||
					edit?.type !== "automation" ||
					edit.status === "archived"
					? $.model
					: $.evolve({ edit, error: null })
			},
			Closed: ($) => $.evolve({ edit: null }).run(ReloadAutomation.make($.props)),
			Saved: ($) => $.evolve({ edit: null }),
			Change: ($, { action, version }) => {
				const automation = valueOf($.queries.automation)
				if (
					$.model.pending ||
					$.model.receipt !== null ||
					$.model.edit !== null ||
					automation?.type !== "automation" ||
					automation.status === "archived"
				) {
					return $.model
				}
				const key = action === "run" ? ($.model.runKey ?? newIdempotencyKey()) : null
				return $.evolve({ pending: true, error: null, runKey: key ?? $.model.runKey }).run(
					ApplyAction.make({
						action,
						id: automation.id,
						revision: automation.revision,
						agentId: automation.agent.id,
						agentVersion: version,
						key,
					}),
				)
			},
			Rerun: ($, { runId, start }) => {
				const automation = valueOf($.queries.automation)
				if (
					$.model.pending ||
					$.model.receipt !== null ||
					automation === undefined ||
					automation.status === "archived"
				) {
					return $.model
				}
				const replay =
					$.model.replay?.runId === runId
						? $.model.replay
						: { runId, start, key: newIdempotencyKey() }
				return $.evolve({ pending: true, error: null, replay }).run(
					Rerun.make({ id: automation.id, replay }),
				)
			},
			ResolveWait: ($, { run, runId, node, resolution, visit }) =>
				$.model.pending || $.model.receipt !== null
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
			RunQueued: ($, { run }) =>
				$.evolve({
					pending: false,
					receipt: null,
					runFollow: { run, previousWait: null },
					runStatus: null,
					runKey: null,
					replay: null,
				}),
			Changed: ($) => $.evolve({ pending: false, receipt: null }),
			Accepted: ($, { receipt }) => $.evolve({ pending: false, receipt }),
			Failed: ($, { message, signedOut }) =>
				signedOut
					? $.evolve({ pending: false }).run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(automationHref($.props.id))),
								replace: true,
							}),
						)
					: $.evolve({ pending: false, error: message }),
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
				$.model.exporting
					? $.model
					: $.evolve({ exporting: true, error: null }).run(Export.make($.props)),
			Exported: ($, { error }) => $.evolve({ exporting: false, error }),
		},
		view: (h, model) => {
			const automation = valueOf(h.queries.automation)
			const problem = errorOf(h.queries.automation)
			const link = (path: string, text: string) =>
				routeLink(h, path, Message.Link({ href: path }))
					.attrs(sx(ui.link))
					.children(text)
			const breadcrumb = [link("/automations", "Automations")]
			if (automation === undefined) {
				return h.div.children(
					PageHeader(h, { title: "Automation", breadcrumb }),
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
			const renderRuns = (zone: string) =>
				h.section.attrs({ "aria-label": "Runs", ...sx(styles.panel) }).children(
					h.div.attrs(sx(styles.row)).children(
						h.h2.attrs(sx(styles.panelTitle, ui.fill)).children("Run history"),
						Select(h)
							.attr("aria-label", "Filter runs by status")
							.value(model.runStatus ?? "")
							.on("change", ({ value }) =>
								Message.FilterRuns({
									status: Schema.is(AutomationRunStatus)(value) ? value : null,
								}),
							)
							.children(
								h.option.attr("value", "").children("All statuses"),
								...AutomationRunStatus.literals.map((status) =>
									h.option.key(status).attr("value", status).children(capitalize(status)),
								),
							),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(h.queries.runs.waiting)
							.on("click", Message.RefreshRuns())
							.children(runError === undefined ? "Refresh runs" : "Retry runs"),
					),
					automation.started_count === undefined || automation.skipped_count === undefined
						? null
						: h.p
								.attrs(sx(ui.muted))
								.children(
									`${automation.run_count} firings · ${automation.started_count} started · ${automation.skipped_count} skipped`,
								),
					runError === undefined ? null : Callout(h, "error", [runError.message]),
					runs === undefined || (runError !== undefined && runs.items.length === 0)
						? runError === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: DataTable(h, {
								rows: runs.items,
								rowKey: ({ run }) => String(run),
								empty: model.runStatus === null ? "No runs yet." : "No runs match this status.",
								columns: [
									{ key: "run", heading: "Run", cell: ({ run }) => `#${run}` },
									{
										key: "trigger",
										heading: "Trigger",
										cell: ({ trigger }) =>
											trigger.type === "manual"
												? "On request"
												: trigger.type === "platform"
													? "Platform event"
													: trigger.type === "poll"
														? "Polling"
														: `Scheduled for ${firingLabel(trigger.scheduled_at, zone)}`,
									},
									{
										key: "status",
										heading: "Status",
										cell: ({ status }) =>
											Chip(
												h,
												capitalize(status),
												status === "failed"
													? "red"
													: status === "skipped" || status === "cancelled"
														? "gray"
														: status === "waiting"
															? "yellow"
															: "green",
											),
									},
									{
										key: "session",
										heading: "Session",
										cell: ({ id, session_id, error, status, steps, result }) => {
											const bypass = status === "skipped" ? replayAgent : undefined
											return h.div.attrs(sx(styles.row)).children(
												session_id === null
													? h.span
															.attrs(sx(ui.muted))
															.children(
																result ??
																	error?.message ??
																	(status === "skipped" ? skipReason(steps?.at(-1)) : "—"),
															)
													: link(
															`/sessions/${encodeURIComponent(session_id)}`,
															shortId(session_id),
														),
												archived || runIsInProgress(status) || status === "waiting"
													? null
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(busy)
															.on(
																"click",
																Message.Rerun({
																	runId: id,
																	start: bypass ?? automation.workflow.start,
																}),
															)
															.children(bypass === undefined ? "Rerun" : "Run anyway"),
											)
										},
									},
									{
										key: "waiting",
										heading: "Waiting step",
										cell: ({ id, run, wait, status }) => {
											if (wait === undefined) {
												return !runIsInProgress(status)
													? "—"
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(busy)
															.on(
																"click",
																Message.ResolveWait({
																	run,
																	runId: id,
																	node: null,
																	resolution: "cancelled",
																}),
															)
															.children("Cancel run")
											}
											const decide = (
												resolution: typeof WaitDecision.Type.resolution,
												label: string,
											) =>
												Button(h, { size: "sm", variant: "outline" })
													.disabled(busy)
													.on(
														"click",
														Message.ResolveWait({
															run,
															runId: id,
															node: wait.node,
															resolution,
															...(wait.visit === undefined ? {} : { visit: wait.visit }),
														}),
													)
													.children(label)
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
										},
									},
									{
										key: "path",
										heading: "Path",
										cell: ({ id, steps }) =>
											steps === undefined || steps.length === 0
												? "—"
												: h.details.children(
														h.summary.on("click", Message.OpenPath({ id })).children("Show path"),
														model.openedPaths.includes(id)
															? RunPath(h, {
																	props: { automation: automation.id, run: id, steps },
																	fallback: () =>
																		h.p.attr("role", "status").children("Loading run path…"),
																})
															: null,
													),
									},
									{
										key: "when",
										heading: "When",
										style: ui.muted,
										cell: ({ created_at }) => timeAgo(created_at),
									},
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
			const archived = automation.status === "archived"
			const busy = model.pending || model.receipt !== null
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
				action: typeof Action.Type,
				label: string,
				variant: "default" | "outline" | "destructive",
				version: number | null = null,
			) =>
				Button(h, { size: "sm", variant })
					.disabled(busy)
					.on("click", Message.Change({ action, version }))
					.children(label)
			const guidance =
				automation.status === "paused" ? pauseGuidance(automation.pause_reason) : undefined
			const schedule = automation.schedule
			const zone = schedule?.type === "cron" ? schedule.timezone : "UTC"
			const eventTriggers = [
				...((automation.triggers?.incoming.length ?? 0) > 0 ? ["Incoming endpoint"] : []),
				...((automation.platform_triggers?.length ?? 0) > 0 ? ["Platform event"] : []),
				...(automation.polling ? ["Polling"] : []),
			]
			const queued = model.runFollow?.previousWait === null ? model.runFollow.run : null
			const endpoint = hrefWith("/integrations", { automation: automation.id })
			const stillQueued =
				queued !== null &&
				model.runStatus === null &&
				!runs?.items.some(({ run }) => run === queued)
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
								model.receipt.signedOut
									? h.a
											.attrs({
												href: "/sign-in",
												rel: "noopener noreferrer",
												target: "_blank",
												...sx(ui.underlined),
											})
											.children("Sign in (new tab)")
									: null,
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
					...(archived || model.edit !== null
						? {}
						: {
								actions: [
									Button(h, { size: "sm", variant: "outline" })
										.disabled(busy)
										.on("click", Message.Edit())
										.children("Edit"),
									action("run", "Run now", "default"),
								],
							}),
				}),
				h.div.attrs(sx(styles.main)).children(
					model.error === null ? null : Callout(h, "error", [model.error]),
					stillQueued
						? Callout(h, "info", [
								`Run #${queued} is queued and will appear in run history once it starts.`,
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
													schedule === null
														? [eventTriggers.length === 0 ? "On demand" : eventTriggers.join(" · ")]
														: [
																h.div
																	.attrs(sx(styles.stack))
																	.children(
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
													newer === undefined
														? null
														: action("repin", `Use v${newer}`, "outline", newer),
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
																.disabled(model.exporting)
																.on("click", Message.Export())
																.children(model.exporting ? "Exporting…" : "Export as code"),
															automation.status === "paused"
																? action("resume", "Resume", "outline")
																: action("pause", "Pause", "outline"),
															action("archive", "Archive", "destructive"),
														),
										),
								),
								AutomationTriggerSettings(h, {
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
									},
								}),
								AutomationWorkflowPanel(h, {
									props: {
										id: automation.id,
										revision: automation.revision,
										archived,
										prompt: messageOf(automation),
										workflow: automation.workflow,
										runs: runs?.items.map(({ id, run }) => ({ id, run })) ?? [],
									},
								}),
								h.section
									.attrs(sx(styles.stack))
									.children(
										h.h2.attrs(sx(styles.panelTitle)).children("Message"),
										h.pre.attrs(sx(styles.pre)).children(messageOf(automation)),
									),
								automationInputs(h, automation, link),
							],
				),
			)
		},
	})
	.pipe(
		Component.provide([
			GetAutomation.layer,
			ListAutomationRuns.layer,
			ReloadAutomation.layer,
			GetAgent.layer,
			GetWorkspaceEnvironment.layer,
			ReloadAutomationRuns.layer,
			ApplyAction.layer,
			Rerun.layer,
			ResolveWait.layer,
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
		case "judgment_credential_rejected":
		case "judgment_unavailable":
			return "Choose a working TypeSafe credential on the decision step or set a valid deployment key, then resume the automation."
		case "schedule_exhausted":
			return "The schedule has no upcoming runs. Update the schedule, then resume the automation."
		case null:
			return "This automation is paused. Check its latest run for details before resuming."
		default:
			return `This automation is paused (${reason}). Check its latest run for details before resuming.`
	}
}
