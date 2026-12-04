import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import type { IdleStopReason } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Queue, Schema, Stream } from "effect"
import { apiRequest } from "../api.ts"
import { firingLabel } from "../automation-labels.ts"
import {
	automationPath,
	automationRunPath,
	automationRunSessionPath,
	readAutomationRunNumber,
	readRunHistoryFilter,
} from "../automation-run-path.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { GetAutomation, GetAutomationRun } from "../effect-ui/AutomationReads.ts"
import { actionLink, CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { follow } from "../event-stream.ts"
import { signInSearch } from "../return-to.ts"
import { captureTurnOf } from "../session-capture.ts"
import { sessionDetails } from "../session-details-api.ts"
import { sessionPath } from "../session-navigation.ts"

const AutomationRunFiles = Component.lazy("AutomationRunFiles", () =>
	import("./AutomationRunFiles.ts").then((module) => module.AutomationRunFiles),
)

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	issue: { flexBasis: "100%" },
	files: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	fileBody: { paddingTop: space.lg },
})
const SessionKey = { sessionId: Schema.String }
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
	captureTurn: Schema.Int,
	issue: Schema.optionalKey(Schema.Struct({ turn: Schema.Int, reason: Schema.String })),
})
const SessionUpdate = Schema.Struct({ ...SessionKey, activity: SessionActivity })
const Model = Schema.Struct({ filesOpen: Schema.Boolean, live: Schema.NullOr(SessionUpdate) })
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshStatus: {},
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

const activityOf = (
	event: JsonSessionEvent | undefined,
): typeof SessionActivity.Type | undefined => {
	switch (event?.type) {
		case "session.status_running":
			return { seq: event.seq, status: "running", captureTurn: 0 }
		case "session.status_idle": {
			const reason = event.stop_reason.type
			const issue = event.stop_details?.type === "refusal" ? stopIssue.refusal : stopIssue[reason]
			return {
				seq: event.seq,
				status: reason === "requires_action" ? "waiting" : "idle",
				captureTurn: captureTurnOf(event) ?? 0,
				...(issue === null ? {} : { issue: { turn: event.turn, reason: issue } }),
			}
		}
		case "session.status_terminated":
			return { seq: event.seq, status: "terminated", captureTurn: 0 }
		case "session.archived":
			return { seq: event.seq, status: "archived", captureTurn: 0 }
		default:
			return undefined
	}
}

const followRunSession = (sessionId: string, after: number) =>
	Stream.callback<typeof Message.Type>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				let cursor = after
				return follow({
					open: (seq) => new EventSource(sessionDetails.streamUrl(sessionId, seq, false)),
					cursor: () => cursor,
					receive: (event) => {
						if (event.seq <= cursor) {
							return
						}
						cursor = event.seq
						const activity = activityOf(event)
						if (activity !== undefined) {
							Queue.offerUnsafe(queue, Message.SessionUpdated({ update: { sessionId, activity } }))
						}
					},
					mayRetry: (signal) => sessionDetails.probe(sessionId, signal),
					connection: () => undefined,
				})
			}),
			(stop) => Effect.sync(stop),
		),
	)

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
				return activityOf(event) ?? { seq: 0, status: "starting", captureTurn: 0 }
			},
			catch: collectionError,
		}),
	)
}

class RefreshStatus extends Command.Service<RefreshStatus>()("dashboard/RefreshRunSessionStatus", {
	args: SessionKey,
	invalidates: (args) => [ReadRunSessionStatus.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
const target = ({ id, run }: { readonly id: string; readonly run: string }) => {
	const number = readAutomationRunNumber(run)
	return number === undefined ? undefined : { id, run: number }
}

class ReloadRun extends Command.Service<ReloadRun>()("dashboard/ReloadRun", {
	args: { id: Schema.String, run: Schema.Finite },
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
		agent: {
			query: GetAgent,
			args: ({ queries }) => valueOf(queries.run)?.agent,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ filesOpen: false, live: null }),
		subscriptions: ({ queries }) => {
			const sessionId = valueOf(queries.run)?.session_id ?? undefined
			const snapshot = valueOf(queries.sessionStatus)
			return [
				sessionId !== undefined &&
					snapshot !== undefined &&
					snapshot.status !== "archived" &&
					Subscription.make("run-session-status", sessionId, () =>
						followRunSession(sessionId, snapshot.seq),
					),
			]
		},
		update: {
			ToggleFiles: ($, { open }) => $.evolve({ filesOpen: open }),
			SessionUpdated: ($, { update }) =>
				valueOf($.queries.run)?.session_id === update.sessionId
					? $.evolve({ live: update })
					: $.model,
			RefreshStatus: ($) => {
				const sessionId = valueOf($.queries.run)?.session_id ?? undefined
				return sessionId === undefined || $.queries.sessionStatus.waiting
					? $.model
					: $.run(RefreshStatus.make({ sessionId }))
			},
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => {
				const args = target($.props)
				return args === undefined ? $.model : $.run(ReloadRun.make(args))
			},
		},
		view: (h, { filesOpen, live }) => {
			const { id, runs } = h.props
			const filter = readRunHistoryFilter(runs)
			const args = target(h.props)
			const automation = valueOf(h.queries.automation)
			const run = valueOf(h.queries.run)
			const agent = valueOf(h.queries.agent)
			const snapshot = valueOf(h.queries.sessionStatus)
			const activity =
				live !== null &&
				live.sessionId === run?.session_id &&
				live.activity.seq > (snapshot?.seq ?? 0)
					? live.activity
					: snapshot
			const issue = activity?.issue
			const status = activity?.status
			const statusError = errorOf(h.queries.sessionStatus)
			const problem = errorOf(h.queries.run)
			const go = (href: string) => Message.Link({ href })
			const link = (href: string, text: string) =>
				routeLink(h, href, go(href)).attrs(sx(ui.underlined)).children(text)
			const session =
				run?.status === "started" && run.session_id !== null
					? automationRunSessionPath(run.session_id, id, run.run, filter)
					: undefined
			const issueTurn =
				issue !== undefined && run?.status === "started" && run.session_id !== null
					? sessionPath(run.session_id, {
							from: automationRunPath(id, run.run, filter),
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
						link(automationPath(id, filter), automation?.name ?? "Run history"),
					],
					...(run === undefined
						? {}
						: {
								accessory: [
									Chip(
										h,
										run.status === "failed" ? "Failed to start" : "Session opened",
										run.status === "failed" ? "red" : "green",
									),
								],
							}),
					...(session === undefined
						? {}
						: {
								actions: [actionLink(h, session, go(session), "default").children("Open session")],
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
												hrefWith("/sign-in", signInSearch(automationRunPath(id, args.run, filter))),
												"Sign in",
											)
										: problem.unavailable
											? null
											: Button(h, { size: "sm", variant: "outline" })
													.on("click", Message.Retry())
													.children("Try again"),
								])
						: h.section.attrs({ "aria-label": "Run details", ...sx(styles.stack) }).children(
								run.error === null ? null : Callout(h, "error", [run.error.message]),
								DescriptionList(h, [
									...Description(
										h,
										"Trigger",
										run.trigger.type === "manual"
											? ["On request"]
											: ["Scheduled for ", time(run.trigger.scheduled_at)],
									),
									...Description(h, "Recorded", [time(run.created_at)]),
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
												"aria-label": "Saved session files",
												open: filesOpen ? "" : undefined,
												...sx(styles.files),
											})
											.on("toggle", ({ open }) => Message.ToggleFiles({ open }))
											.children(
												h.summary.attrs(sx(styles.summary)).children("Saved files"),
												!filesOpen
													? null
													: h.div.attrs(sx(styles.fileBody)).children(
															AutomationRunFiles(h, {
																key: run.session_id,
																props: {
																	sessionId: run.session_id,
																	turn: activity?.captureTurn ?? 0,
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
			RefreshStatus.layer,
		]),
	)
