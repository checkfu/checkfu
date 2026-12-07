import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { firingLabel } from "../automation-firing-label.ts"
import { readRunHistoryFilter } from "../automation-run-filter.ts"
import { runResult, runSourceLabel } from "../automation-run-label.ts"
import { readAutomationRunNumber } from "../automation-run-number.ts"
import {
	automationPath,
	automationRunHistoryAnchor,
	automationRunPath,
	automationRunStepAnchor,
} from "../automation-run-path.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { GetAutomation, GetAutomationRun } from "../effect-ui/AutomationReads.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import {
	ReadRunSessionStatus,
	ReadRunToolOutcome,
	ReloadRunToolOutcome,
	RunSessionActivity,
	runSessionActivityOf,
	runSessionStopIssue,
} from "../effect-ui/AutomationRunSessionReads.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate, withAnchor } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey } from "../effect-ui/SessionCache.ts"
import { signInSearch } from "../return-to.ts"
import { capturesOutputs } from "../session-capture.ts"
import { sessionPath } from "../session-navigation.ts"

const AutomationRunFiles = Component.lazy("AutomationRunFiles", () =>
	import("./AutomationRunFiles.ts").then((module) => module.AutomationRunFiles),
)
const AutomationRunReply = Component.lazy("AutomationRunReply", () =>
	import("./AutomationRunReply.ts").then(({ AutomationRunReply }) => AutomationRunReply),
)
const AutomationRunTask = Component.lazy("AutomationRunTask", () =>
	import("./AutomationRunTask.ts").then(({ AutomationRunTask }) => AutomationRunTask),
)

const RunDelivery = Component.lazy("AutomationRunDelivery", () =>
	import("./AutomationRunDelivery.ts").then(({ AutomationRunDelivery }) => AutomationRunDelivery),
)

const CopyResult = Component.lazy("CopyRunResult", () =>
	import("@checkfu/ui/clipboard").then(({ CopyButton }) => CopyButton),
)

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	issue: { flexBasis: "100%" },
	resultPanel: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	resultHeader: { justifyContent: "space-between" },
	resultText: { maxBlockSize: "24rem", overflowY: "auto", overflowWrap: "anywhere" },
	disclosure: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	disclosureBody: { paddingTop: space.lg },
})
const RunPath = Component.lazy("AutomationRunPathDetails", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPathDetails }) => AutomationRunPathDetails),
)
const RunKey = { id: Schema.String, run: Schema.Finite }
const SessionUpdate = Schema.Struct({ ...SessionKey, activity: RunSessionActivity })
const Model = Schema.Struct({ taskOpen: Schema.Boolean, live: Schema.NullOr(SessionUpdate) })
const StepLink = { href: Schema.String, anchor: Schema.String }
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	OpenStep: StepLink,
	Retry: {},
	PollRun: {},
	RefreshStatus: {},
	RetryToolOutcome: {},
	ToggleTask: { open: Schema.Boolean },
	SessionUpdated: { update: SessionUpdate },
})
const statusBadge = {
	starting: ["Starting", "blue"],
	running: ["Running", "blue"],
	waiting: ["Waiting for input", "yellow"],
	idle: ["Idle", "green"],
	terminated: ["Terminated", "red"],
	archived: ["Archived", "gray"],
} as const
const firstTurnNeedsUpdate = (run: Pick<AutomationRunRow, "status" | "first_turn">): boolean =>
	run.status === "started" &&
	(run.first_turn === undefined ||
		run.first_turn.status === "running" ||
		run.first_turn.status === "requires_action")

const runNeedsRefresh = (run: AutomationRunRow | undefined) =>
	run?.status === "queued" || run?.status === "running" || run?.status === "waiting"

const recoveryNotes = new Map([
	["agent_unavailable", "Review the selected Agent before running again."],
	["environment_unavailable", "Review the selected Environment before running again."],
	["resource_unavailable", "Review the mounted resources before running again."],
])

const toolOutcomeOf = (run: AutomationRunRow | undefined) => {
	const firstTurn = run?.first_turn
	return typeof run?.session_id === "string" &&
		firstTurn !== undefined &&
		firstTurn.status !== "running"
		? { sessionId: run.session_id, seq: firstTurn.event_seq, turn: 1 }
		: undefined
}

const followRunSession = (sessionId: string, after: number) =>
	Stream.unwrap(
		Effect.promise(() =>
			import("../session-event-stream.ts").then(({ watchSessionEvents }) =>
				watchSessionEvents(sessionId, after, runSessionActivityOf),
			),
		),
	).pipe(Stream.map((activity) => Message.SessionUpdated({ update: { sessionId, activity } })))

const latestActivity = (
	sessionId: string | null | undefined,
	snapshot: typeof RunSessionActivity.Type | undefined,
	live: typeof SessionUpdate.Type | null,
) =>
	live !== null && live.sessionId === sessionId && live.activity.seq > (snapshot?.seq ?? 0)
		? live.activity
		: snapshot

class OpenRunStep extends Command.Service<OpenRunStep>()("dashboard/OpenRunStep", {
	args: StepLink,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Router.Router,
			(router) =>
				({ href, anchor }) =>
					router
						.navigate(href)
						.pipe(Effect.tap(() => Effect.sync(() => document.getElementById(anchor)?.focus()))),
		),
	)
}

class RefreshStatus extends Command.Service<RefreshStatus>()("dashboard/RefreshRunSessionStatus", {
	args: { ...SessionKey, run: Schema.optionalKey(Schema.Struct(RunKey)) },
	invalidates: ({ sessionId, run }) => [
		ReadRunSessionStatus.entry({ sessionId }),
		...(run === undefined ? [] : [GetAutomationRun.entry(run)]),
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
const target = ({ id, run }: { readonly id: string; readonly run: string }) => {
	const number = readAutomationRunNumber(run)
	return number === undefined ? undefined : { id, run: number }
}

class ReloadRun extends Command.Service<ReloadRun>()("dashboard/ReloadRun", {
	args: RunKey,
	invalidates: (args) => [GetAutomationRun.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const AutomationRun = Html.component({
	name: "AutomationRun",
	props: Schema.Struct({
		id: Schema.String,
		run: Schema.String,
		runs: Schema.optionalKey(Schema.String),
		page: Schema.optionalKey(Schema.String),
	}),
	model: Model,
	message: Message,
	restore: false,
	queries: {
		automation: {
			query: GetAutomation,
			args: ({ props }) => ({ id: props.id }),
			dropPrevious: true,
		},
		run: { query: GetAutomationRun, args: ({ props }) => target(props), dropPrevious: true },
		sessionStatus: {
			query: ReadRunSessionStatus,
			args: ({ queries }) => {
				const run = valueOf(queries.run)
				return run?.status === "started" && run.session_id !== null
					? { sessionId: run.session_id }
					: undefined
			},
			dropPrevious: true,
		},
		toolOutcome: {
			query: ReadRunToolOutcome,
			args: ({ queries }) => toolOutcomeOf(valueOf(queries.run)),
			dropPrevious: true,
		},
		agent: {
			query: GetAgent,
			args: ({ queries }) => valueOf(queries.run)?.agent,
			dropPrevious: true,
		},
	},
})
	.make({
		head: ({ queries }) => {
			const automation = valueOf(queries.automation)
			const run = valueOf(queries.run)
			return automation === undefined ||
				run === undefined ||
				errorOf(queries.automation)?.signedOut === true ||
				errorOf(queries.run)?.signedOut === true
				? []
				: [Head.title(`${automation.name} · Run #${run.run} · Checkfu`)]
		},
		init: () => ({ taskOpen: false, live: null }),
		subscriptions: ({ queries }) => {
			const run = valueOf(queries.run)
			const sessionId = run?.session_id ?? undefined
			const snapshot = valueOf(queries.sessionStatus)
			const problem = errorOf(queries.run)
			// The Session can advance between the Run read and attaching the event stream.
			return [
				run !== undefined &&
					runNeedsRefresh(run) &&
					problem?.signedOut !== true &&
					problem?.unavailable !== true &&
					Subscription.make("active-automation-run", run.id, () =>
						Stream.fromIterable([1000, 2000, 4000, 8000]).pipe(
							Stream.concat(Stream.forever(Stream.succeed(15_000))),
							Stream.mapEffect((delay) => Effect.sleep(delay).pipe(Effect.as(Message.PollRun()))),
						),
					),
				sessionId !== undefined &&
					snapshot !== undefined &&
					Subscription.make("run-session-status", sessionId, () =>
						Stream.make(Message.SessionUpdated({ update: { sessionId, activity: snapshot } })).pipe(
							Stream.concat(
								snapshot.status === "archived"
									? Stream.empty
									: followRunSession(sessionId, snapshot.seq),
							),
						),
					),
			]
		},
		update: {
			ToggleTask: ($, { open }) => $.evolve({ taskOpen: open }),
			SessionUpdated: ($, { update }) => {
				const run = valueOf($.queries.run)
				if (run?.session_id !== update.sessionId) {
					return $.model
				}
				return firstTurnNeedsUpdate(run) && update.activity.seq > (run.first_turn?.event_seq ?? 0)
					? $.evolve({ live: update }).run(ReloadRun.make({ id: $.props.id, run: run.run }))
					: $.evolve({ live: update })
			},
			RefreshStatus: ($) => {
				const run = valueOf($.queries.run)
				if (run === undefined || run.session_id === null || $.queries.sessionStatus.waiting) {
					return $.model
				}
				return $.run(
					RefreshStatus.make({
						sessionId: run.session_id,
						...(firstTurnNeedsUpdate(run) ? { run: { id: $.props.id, run: run.run } } : {}),
					}),
				)
			},
			RetryToolOutcome: ($) => {
				const outcome = toolOutcomeOf(valueOf($.queries.run))
				return outcome === undefined || $.queries.toolOutcome.waiting
					? $.model
					: $.run(ReloadRunToolOutcome.make(outcome))
			},
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			OpenStep: ($, { href, anchor }) => $.run(OpenRunStep.make({ href, anchor })),
			Retry: ($) => {
				const args = target($.props)
				return args === undefined ? $.model : $.run(ReloadRun.make(args))
			},
			PollRun: ($) => {
				const run = valueOf($.queries.run)
				return run === undefined ||
					!runNeedsRefresh(run) ||
					$.queries.run.waiting ||
					document.visibilityState === "hidden"
					? $.model
					: $.run(ReloadRun.make({ id: run.automation_id, run: run.run }))
			},
		},
		view: (h, { taskOpen, live }) => {
			const { id, runs, page } = h.props
			const filter = readRunHistoryFilter(runs)
			const args = target(h.props)
			const automation = valueOf(h.queries.automation)
			const run = valueOf(h.queries.run)
			const agent = valueOf(h.queries.agent)
			const activity = latestActivity(run?.session_id, valueOf(h.queries.sessionStatus), live)
			const issue = activity?.issue
			const status = activity?.status
			const statusError = errorOf(h.queries.sessionStatus)
			const problem = errorOf(h.queries.run)
			const toolOutcomeError = errorOf(h.queries.toolOutcome)
			const history = automationPath(id, filter, page)
			const returnToRun =
				run === undefined ? history : withAnchor(history, automationRunHistoryAnchor(run.run))
			const go = (href: string) => Message.Link({ href })
			const link = (href: string, text: string) =>
				routeLink(h, href, go(href)).attrs(sx(ui.underlined)).children(text)
			const review = statusError === undefined ? activity?.review : undefined
			const session =
				run?.status === "started" && run.session_id !== null
					? sessionPath(run.session_id, {
							from: automationRunPath(id, run.run, filter, page),
							review,
						})
					: undefined
			const schedule = automation?.schedule
			const zone = schedule?.type === "cron" ? schedule.timezone : "UTC"
			const result = run === undefined ? undefined : runResult(run)
			const showFailedStep = () => {
				if (run?.status !== "failed" || run.steps?.at(-1)?.error === undefined) {
					return null
				}
				const anchor = automationRunStepAnchor(run.steps.length - 1)
				const href = withAnchor(automationRunPath(id, run.run, filter, page), anchor)
				return routeLink(h, href, Message.OpenStep({ href, anchor }))
					.attrs(sx(ui.underlined))
					.children("Show failed step")
			}
			const failedTurn = run?.first_turn?.status === "failed" ? run.first_turn.stop_reason : null
			const failure = failedTurn === null ? null : runSessionStopIssue[failedTurn]
			const recovery =
				run?.status === "failed" &&
				run.error !== null &&
				automation !== undefined &&
				automation.status !== "archived"
					? recoveryNotes.get(run.error.type)
					: undefined
			const issueTurn =
				issue !== undefined &&
				(failure === null || issue.turn !== 1) &&
				run?.status === "started" &&
				run.session_id !== null
					? sessionPath(run.session_id, {
							from: automationRunPath(id, run.run, filter, page),
							turn: issue.turn,
						})
					: undefined
			const time = (at: string) => h.time.attr("datetime", at).children(firingLabel(at, zone))
			return h.div.attrs(sx(styles.stack)).children(
				PageHeader(h, {
					title: args === undefined ? "Automation run" : `Run #${args.run}`,
					focus: true,
					breadcrumb: [
						link("/automations", "Automations"),
						h.span.attr("aria-hidden", "true").children(" / "),
						link(returnToRun, automation?.name ?? "Run history"),
					],
					...(result === undefined
						? {}
						: {
								accessory: [
									h.span
										.attrs({ role: "status", "aria-label": "Automation result" })
										.children(Chip(h, result[0], result[1])),
								],
							}),
					...(run === undefined
						? {}
						: {
								actions: [
									...(runNeedsRefresh(run)
										? [
												Button(h, { size: "sm", variant: "outline" })
													.disabled(h.queries.run.waiting)
													.on("click", Message.Retry())
													.children("Refresh run"),
											]
										: []),
									...(session === undefined
										? []
										: [
												actionLink(h, session, go(session), "default").children(
													review === undefined ? "Open session" : "Review tool request",
												),
											]),
								],
							}),
				}),
				args === undefined
					? Callout(h, "error", ["The run number must be a positive integer."])
					: run === undefined
						? problem === undefined
							? h.p.attr("role", "status").children("Loading run…")
							: Callout(h, "error", [
									problem.unavailable ? "This run could not be found." : problem.message,
									" ",
									problem.signedOut
										? link(
												hrefWith(
													"/sign-in",
													signInSearch(automationRunPath(id, args.run, filter, page)),
												),
												"Sign in",
											)
										: problem.unavailable
											? null
											: Button(h, { size: "sm", variant: "outline" })
													.on("click", Message.Retry())
													.children("Try again"),
								])
						: h.section.attrs({ "aria-label": "Run details", ...sx(styles.stack) }).children(
								run.error === null
									? null
									: Callout(h, "error", [
											h.p.children(run.error.message),
											showFailedStep(),
											recovery === undefined
												? null
												: h.div
														.attrs(sx(styles.status))
														.children(
															h.span.children(recovery),
															actionLink(h, history, go(history), "outline").children(
																"Review automation",
															),
														),
										]),
								valueOf(h.queries.toolOutcome) === true
									? Callout(h, "info", [
											"A tool outcome is unconfirmed. Check the provider before rerunning.",
										]).attr("role", "status")
									: toolOutcomeError === undefined
										? null
										: Callout(h, "error", [
												"Could not verify tool outcomes. Check the provider before rerunning. ",
												toolOutcomeError.signedOut
													? link(
															hrefWith(
																"/sign-in",
																signInSearch(automationRunPath(id, run.run, filter, page)),
															),
															"Sign in to retry",
														)
													: Button(h, { size: "sm", variant: "outline" })
															.disabled(h.queries.toolOutcome.waiting)
															.on("click", Message.RetryToolOutcome())
															.children("Retry tool check"),
											]),
								run.session_id !== null && run.first_turn?.status === "completed"
									? AutomationRunReply(h, {
											props: {
												reply: { sessionId: run.session_id, endSeq: run.first_turn.event_seq },
												turnHref: sessionPath(run.session_id, {
													from: automationRunPath(id, run.run, filter, page),
													turn: 1,
												}),
											},
											fallback: (result) =>
												h.p
													.attrs({ role: "status", ...sx(ui.hint) })
													.children(
														AsyncResult.isFailure(result)
															? "The reply could not be displayed. Open the Session to read it."
															: "Loading reply…",
													),
										})
									: null,
								run.session_id === null
									? null
									: h.details
											.attrs({
												"aria-label": "Original task",
												open: taskOpen ? "" : undefined,
												...sx(styles.disclosure),
											})
											.on("toggle", ({ open }) => Message.ToggleTask({ open }))
											.children(
												h.summary.attrs(sx(styles.summary)).children("Original task"),
												taskOpen
													? h.div.attrs(sx(styles.disclosureBody)).children(
															AutomationRunTask(h, {
																key: run.session_id,
																props: { sessionId: run.session_id },
																fallback: (result) =>
																	h.p
																		.attr("role", "status")
																		.children(
																			AsyncResult.isFailure(result)
																				? "The original task could not be displayed. Open the Session to read it."
																				: "Loading original task…",
																		),
															}),
														)
													: null,
											),
								run.result === undefined
									? null
									: h.section.attrs({ "aria-label": "Result", ...sx(styles.resultPanel) }).children(
											h.div.attrs(sx(styles.status, styles.resultHeader)).children(
												h.h2.attrs(sx(ui.medium)).children("Result"),
												run.result === ""
													? null
													: CopyResult(h, {
															props: { value: run.result, label: "Copy result" },
														}),
											),
											h.p
												.attrs({
													tabindex: "0",
													...sx(ui.body, ui.preserveLines, styles.resultText),
												})
												.children(run.result === "" ? "Empty result." : run.result),
										),
								DescriptionList(h, [
									...Description(
										h,
										"Trigger",
										run.trigger.type === "schedule"
											? ["Scheduled for ", time(run.trigger.scheduled_at)]
											: [runSourceLabel(run.trigger.type, run.incoming)],
									),
									...Description(h, "Recorded", [time(run.created_at)]),
									...(failure === null || run.session_id === null
										? []
										: Description(h, "First turn", [
												link(
													sessionPath(run.session_id, {
														from: automationRunPath(id, run.run, filter, page),
														turn: 1,
													}),
													failure,
												),
											])),
									...(session === undefined
										? []
										: Description(h, "Session status", [
												h.div
													.attrs({
														role: "group",
														"aria-label": "Session status",
														...sx(styles.status),
													})
													.children(
														h.span
															.attr("role", "status")
															.children(
																statusError !== undefined
																	? "Status unavailable"
																	: status === undefined
																		? "Checking…"
																		: Chip(h, statusBadge[status][0], statusBadge[status][1]),
															),
														Button(h, { size: "sm", variant: "ghost" })
															.disabled(h.queries.sessionStatus.waiting)
															.on("click", Message.RefreshStatus())
															.children("Refresh status"),
													),
												statusError === undefined && issue !== undefined && issueTurn !== undefined
													? h.p
															.attrs({
																role: "status",
																"aria-label": "Latest turn issue",
																...sx(ui.controlHint, styles.issue),
															})
															.children(link(issueTurn, `Turn ${issue.turn}`), ` · ${issue.reason}`)
													: null,
											])),
									...(run.wait === undefined
										? []
										: Description(h, "Waiting step", [
												`${run.wait.node} (${run.wait.kind})`,
												...(run.wait.message === null ? [] : [h.p.children(run.wait.message)]),
												h.p.children("Expires ", time(run.wait.expires_at)),
											])),
									...Description(h, "Agent", [
										link(
											hrefWith(`/agents/${encodeURIComponent(run.agent.id)}`, {
												version: run.agent.version,
											}),
											`${agent?.name ?? run.agent.id} v${run.agent.version}`,
										),
									]),
								]),
								run.trigger.type === "schedule"
									? null
									: RunDelivery(h, {
											key: run.id,
											props: {
												run: run.id,
												finished:
													run.status !== "queued" &&
													run.status !== "running" &&
													run.status !== "waiting",
											},
										}),
								run.steps === undefined || run.steps.length === 0
									? null
									: RunPath(h, {
											props: {
												automation: id,
												run: run.id,
												runHref: automationRunPath(id, run.run, filter, page),
												sessionId: run.session_id,
												steps: run.steps,
											},
											onEmit: { Open: ({ href }) => Message.Link({ href }) },
											fallback: () => h.p.attr("role", "status").children("Loading run path…"),
										}),
								run.status !== "started" || run.session_id === null
									? null
									: AutomationRunFiles(h, {
											key: run.session_id,
											props: {
												sessionId: run.session_id,
												expectCapture: capturesOutputs(run.first_turn?.stop_reason),
											},
											fallback: () => h.p.attr("role", "status").children("Loading saved files…"),
										}),
							),
			)
		},
	})
	.pipe(
		Component.provide([
			GetAutomation.layer,
			GetAutomationRun.layer,
			GetAgent.layer,
			ReloadRun.layer,
			ReadRunSessionStatus.layer,
			ReadRunToolOutcome.layer,
			ReloadRunToolOutcome.layer,
			RefreshStatus.layer,
			OpenRunStep.layer,
		]),
	)
