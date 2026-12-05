import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import type { IdleStopReason } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Head, Query, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { apiRequest } from "../api.ts"
import type { EventPage, JsonAutomationRun } from "../api.ts"
import { firingLabel } from "../automation-firing-label.ts"
import { runResult } from "../automation-run-label.ts"
import {
	automationPath,
	automationRunHistoryAnchor,
	automationRunPath,
	readAutomationRunNumber,
	readRunHistoryFilter,
} from "../automation-run-path.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { GetAutomation, GetAutomationRun } from "../effect-ui/AutomationReads.ts"
import { actionLink, CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate, withAnchor } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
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

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	issue: { flexBasis: "100%" },
	disclosure: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	disclosureBody: { paddingTop: space.lg },
})
const SessionKey = { sessionId: Schema.String }
const ToolOutcomeKey = { ...SessionKey, seq: Schema.Int }
const RunKey = { id: Schema.String, run: Schema.Finite }
const SessionStatus = Schema.Literals([
	"starting",
	"running",
	"waiting",
	"idle",
	"terminated",
	"archived",
])
const SessionActivity = Schema.Struct({
	seq: Schema.Int,
	status: SessionStatus,
	review: Schema.optionalKey(Schema.String),
	issue: Schema.optionalKey(Schema.Struct({ turn: Schema.Int, reason: Schema.String })),
})
const SessionUpdate = Schema.Struct({ ...SessionKey, activity: SessionActivity })
const Model = Schema.Struct({
	taskOpen: Schema.Boolean,
	filesOpen: Schema.Boolean,
	live: Schema.NullOr(SessionUpdate),
})
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshStatus: {},
	RetryToolOutcome: {},
	ToggleTask: { open: Schema.Boolean },
	ToggleFiles: { open: Schema.Boolean },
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
const stopIssue = {
	end_turn: null,
	interrupted: "Interrupted",
	retries_exhausted: "Failed after retries",
	budget_reached: "Model budget limit reached",
	budget_unavailable: "Model spend could not be confirmed",
	refusal: "Reply refused",
	requires_action: null,
} satisfies Record<IdleStopReason["type"], string | null>

const recoveryNotes = new Map([
	["agent_unavailable", "Review the selected Agent before running again."],
	["environment_unavailable", "Review the selected Environment before running again."],
	["resource_unavailable", "Review the mounted resources before running again."],
])

const firstTurnNeedsUpdate = (
	status: NonNullable<JsonAutomationRun["first_turn"]>["status"] | undefined,
) => status === undefined || status === "running" || status === "requires_action"

const toolOutcomeOf = (run: Query.Query.Success<typeof GetAutomationRun> | undefined) => {
	const firstTurn = run?.first_turn
	return typeof run?.session_id === "string" &&
		firstTurn !== undefined &&
		firstTurn.status !== "running"
		? { sessionId: run.session_id, seq: firstTurn.event_seq }
		: undefined
}

const activityOf = (
	event: JsonSessionEvent | undefined,
): typeof SessionActivity.Type | undefined => {
	switch (event?.type) {
		case "session.status_running":
			return { seq: event.seq, status: "running" }
		case "session.status_idle": {
			const reason = event.stop_reason.type
			const review =
				event.stop_reason.type === "requires_action" ? event.stop_reason.event_ids[0] : undefined
			const issue = event.stop_details?.type === "refusal" ? stopIssue.refusal : stopIssue[reason]
			return {
				seq: event.seq,
				status: reason === "requires_action" ? "waiting" : "idle",
				...(review === undefined ? {} : { review }),
				...(issue === null ? {} : { issue: { turn: event.turn, reason: issue } }),
			}
		}
		case "session.status_terminated":
			return { seq: event.seq, status: "terminated" }
		case "session.archived":
			return { seq: event.seq, status: "archived" }
		default:
			return undefined
	}
}

const followRunSession = (sessionId: string, after: number) =>
	Stream.unwrap(
		Effect.promise(() =>
			import("../session-event-stream.ts").then(({ watchSessionEvents }) =>
				watchSessionEvents(sessionId, after, activityOf),
			),
		),
	).pipe(Stream.map((activity) => Message.SessionUpdated({ update: { sessionId, activity } })))

const latestActivity = (
	sessionId: string | null | undefined,
	snapshot: typeof SessionActivity.Type | undefined,
	live: typeof SessionUpdate.Type | null,
) =>
	live !== null && live.sessionId === sessionId && live.activity.seq > (snapshot?.seq ?? 0)
		? live.activity
		: snapshot

const hasUnconfirmedOutcome = async (
	sessionId: string,
	before: number,
	signal: AbortSignal,
): Promise<boolean> => {
	let page: string | null = String(before)
	do {
		const result: EventPage = await apiRequest("sessions.events.list", {
			path: { session_id: sessionId },
			query: {
				page,
				order: "desc",
				types: ["agent.mcp_tool_result", "agent.tool_result"],
			},
			signal,
		})
		if (
			result.data.some(
				(event) =>
					(event.type === "agent.mcp_tool_result" || event.type === "agent.tool_result") &&
					event.unconfirmed === true,
			)
		) {
			return true
		}
		page = result.next_page
	} while (page !== null)
	return false
}

class ReadRunToolOutcome extends Query.Service<ReadRunToolOutcome>()(
	"dashboard/ReadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		success: Schema.Boolean,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((args) =>
		Effect.tryPromise({
			try: (signal) => hasUnconfirmedOutcome(args.sessionId, args.seq, signal),
			catch: collectionError,
		}),
	)
}

class ReloadRunToolOutcome extends Command.Service<ReloadRunToolOutcome>()(
	"dashboard/ReloadRunToolOutcome",
	{
		args: ToolOutcomeKey,
		invalidates: (args) => [ReadRunToolOutcome.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class ReadRunSessionStatus extends Query.Service<ReadRunSessionStatus>()(
	"dashboard/ReadRunSessionStatus",
	{
		args: SessionKey,
		success: SessionActivity,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal): Promise<typeof SessionActivity.Type> => {
				const {
					data: [event],
				} = await apiRequest("sessions.events.list", {
					path: { session_id: sessionId },
					query: {
						limit: 1,
						order: "desc",
						types: [
							"session.status_running",
							"session.status_idle",
							"session.status_terminated",
							"session.archived",
						],
					},
					signal,
				})
				return activityOf(event) ?? { seq: 0, status: "starting" }
			},
			catch: collectionError,
		}),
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
		init: () => ({ taskOpen: false, filesOpen: false, live: null }),
		subscriptions: ({ queries }) => {
			const sessionId = valueOf(queries.run)?.session_id ?? undefined
			const snapshot = valueOf(queries.sessionStatus)
			// The Session can advance between the Run read and attaching the event stream.
			return [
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
			ToggleFiles: ($, { open }) => $.evolve({ filesOpen: open }),
			SessionUpdated: ($, { update }) => {
				const run = valueOf($.queries.run)
				if (run?.session_id !== update.sessionId) {
					return $.model
				}
				const model = $.evolve({ live: update })
				return firstTurnNeedsUpdate(run.first_turn?.status) &&
					update.activity.seq > (run.first_turn?.event_seq ?? 0)
					? model.run(ReloadRun.make({ id: $.props.id, run: run.run }))
					: model
			},
			RefreshStatus: ($) => {
				const run = valueOf($.queries.run)
				if (run === undefined || run.session_id === null || $.queries.sessionStatus.waiting) {
					return $.model
				}
				return $.run(
					RefreshStatus.make({
						sessionId: run.session_id,
						...(firstTurnNeedsUpdate(run.first_turn?.status)
							? { run: { id: $.props.id, run: run.run } }
							: {}),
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
			Retry: ($) => {
				const args = target($.props)
				return args === undefined ? $.model : $.run(ReloadRun.make(args))
			},
		},
		view: (h, { taskOpen, filesOpen, live }) => {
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
			const result = run === undefined ? undefined : runResult(run)
			const failedTurn = run?.first_turn?.status === "failed" ? run.first_turn.stop_reason : null
			const failure = failedTurn === null ? null : stopIssue[failedTurn]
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
			const zone = automation?.schedule?.timezone ?? "UTC"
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
					...(session === undefined
						? {}
						: {
								actions: [
									actionLink(h, session, go(session), "default").children(
										review === undefined ? "Open session" : "Review tool request",
									),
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
											props: { sessionId: run.session_id, endSeq: run.first_turn.event_seq },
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
								DescriptionList(h, [
									...Description(
										h,
										"Trigger",
										run.trigger.type === "manual"
											? ["On request"]
											: ["Scheduled for ", time(run.trigger.scheduled_at)],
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
									...Description(h, "Agent", [
										link(
											hrefWith(`/agents/${encodeURIComponent(run.agent.id)}`, {
												version: run.agent.version,
											}),
											`${agent?.name ?? run.agent.id} v${run.agent.version}`,
										),
									]),
								]),
								run.status !== "started" || run.session_id === null
									? null
									: h.details
											.attrs({
												"aria-label": "Saved run files",
												open: filesOpen ? "" : undefined,
												...sx(styles.disclosure),
											})
											.on("toggle", ({ open }) => Message.ToggleFiles({ open }))
											.children(
												h.summary.attrs(sx(styles.summary)).children("Saved files"),
												!filesOpen
													? null
													: h.div.attrs(sx(styles.disclosureBody)).children(
															AutomationRunFiles(h, {
																key: run.session_id,
																props: {
																	sessionId: run.session_id,
																	expectCapture: capturesOutputs(run.first_turn?.stop_reason),
																},
																fallback: () =>
																	h.p.attr("role", "status").children("Loading saved files…"),
															}),
														),
											),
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
		]),
	)
