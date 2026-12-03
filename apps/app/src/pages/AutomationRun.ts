import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import type { AutomationRunStatus } from "@checkfu/sdk/AutomationRuns"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema, Stream } from "effect"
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
import { signInSearch } from "../return-to.ts"
import { captureTurnOf } from "../session-capture.ts"

const AutomationRunFiles = Component.lazy("AutomationRunFiles", () =>
	import("./AutomationRunFiles.ts").then((module) => module.AutomationRunFiles),
)

const styles = stylex.create({
	stack: { display: "grid", gap: space.lg },
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	files: { border: `1px solid ${color.border}`, borderRadius: radius.lg, padding: space.xl },
	summary: { cursor: "pointer", fontSize: font.sm, fontWeight: 500 },
	fileBody: { paddingTop: space.lg },
})
const RunPath = Component.lazy("AutomationRunPath", () =>
	import("./AutomationRunPath.ts").then(({ AutomationRunPath }) => AutomationRunPath),
)
const runStatus = {
	queued: ["Queued", "gray"],
	running: ["Running", "blue"],
	started: ["Session opened", "green"],
	failed: ["Failed", "red"],
	skipped: ["Skipped", "gray"],
	succeeded: ["Succeeded", "green"],
	cancelled: ["Cancelled", "gray"],
	waiting: ["Waiting", "yellow"],
} as const satisfies Record<AutomationRunStatus, readonly [string, string]>
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	RefreshStatus: {},
	ToggleFiles: { open: Schema.Boolean },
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
const SessionActivity = Schema.Struct({ status: SessionStatus, captureTurn: Schema.Int })
const statusBadge = {
	starting: ["Starting", "blue"],
	running: ["Running", "blue"],
	waiting: ["Waiting for input", "yellow"],
	idle: ["Idle", "green"],
	terminated: ["Terminated", "red"],
	archived: ["Archived", "gray"],
} as const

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
				switch (event?.type) {
					case "session.status_running":
						return { status: "running", captureTurn: 0 }
					case "session.status_idle":
						return {
							status: event.stop_reason.type === "requires_action" ? "waiting" : "idle",
							captureTurn: captureTurnOf(event) ?? 0,
						}
					case "session.status_terminated":
						return { status: "terminated", captureTurn: 0 }
					case "session.archived":
						return { status: "archived", captureTurn: 0 }
					default:
						return { status: "starting", captureTurn: 0 }
				}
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
	model: Schema.Boolean,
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
		init: () => false,
		subscriptions: ({ queries }) => {
			const sessionId = valueOf(queries.run)?.session_id ?? undefined
			const status = valueOf(queries.sessionStatus)?.status
			return [
				sessionId !== undefined &&
					(status === "starting" || status === "running" || status === "waiting") &&
					errorOf(queries.sessionStatus) === undefined &&
					Subscription.make("run-session-status", sessionId, () =>
						Stream.tick("5 seconds").pipe(
							Stream.drop(1),
							Stream.filter(() => document.visibilityState === "visible"),
							Stream.as(Message.RefreshStatus()),
						),
					),
			]
		},
		update: {
			ToggleFiles: (_, { open }) => open,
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
		view: (h, filesOpen) => {
			const { id, runs } = h.props
			const filter = readRunHistoryFilter(runs)
			const args = target(h.props)
			const automation = valueOf(h.queries.automation)
			const run = valueOf(h.queries.run)
			const agent = valueOf(h.queries.agent)
			const activity = valueOf(h.queries.sessionStatus)
			const status = activity?.status
			const statusError = errorOf(h.queries.sessionStatus)
			const problem = errorOf(h.queries.run)
			const go = (href: string) => Message.Link({ href })
			const link = (href: string, text: string) =>
				routeLink(h, href, go(href)).attrs(sx(ui.underlined)).children(text)
			const session =
				run !== undefined && run.session_id !== null
					? automationRunSessionPath(run.session_id, id, run.run, filter)
					: undefined
			const schedule = automation?.schedule
			const zone = schedule?.type === "cron" ? schedule.timezone : "UTC"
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
										run.status === "failed" && run.error?.type === "agent_unavailable"
											? "Failed to start"
											: runStatus[run.status][0],
										runStatus[run.status][1],
									),
								],
							}),
					...(run === undefined
						? {}
						: {
								actions: [
									...(run.status === "queued" ||
									run.status === "running" ||
									run.status === "waiting"
										? [
												Button(h, { size: "sm", variant: "outline" })
													.disabled(h.queries.run.waiting)
													.on("click", Message.Retry())
													.children("Refresh run"),
											]
										: []),
									...(session === undefined
										? []
										: [actionLink(h, session, go(session), "default").children("Open session")]),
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
										run.trigger.type === "schedule"
											? ["Scheduled for ", time(run.trigger.scheduled_at)]
											: [
													{ manual: "On request", platform: "Platform event", poll: "Polling" }[
														run.trigger.type
													],
												],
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
											])),
									...(run.wait === undefined
										? []
										: Description(h, "Waiting step", [
												`${run.wait.node} (${run.wait.kind})`,
												...(run.wait.message === null ? [] : [h.p.children(run.wait.message)]),
												h.p.children("Expires ", time(run.wait.expires_at)),
											])),
									...(run.result === undefined ? [] : Description(h, "Result", [run.result])),
									...Description(h, "Agent", [
										link(
											hrefWith(`/agents/${encodeURIComponent(run.agent.id)}`, {
												version: run.agent.version,
											}),
											`${agent?.name ?? run.agent.id} v${run.agent.version}`,
										),
									]),
								]),
								run.steps === undefined || run.steps.length === 0
									? null
									: h.section.attr("aria-label", "Workflow path").children(
											RunPath(h, {
												props: { automation: id, run: run.id, steps: run.steps },
												fallback: () => h.p.attr("role", "status").children("Loading run path…"),
											}),
										),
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
