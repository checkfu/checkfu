import { Chip, DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { checkfu, errorMessage, isAcceptedReceipt, isSignedOut, newIdempotencyKey } from "../api.ts"
import { firingLabel, messageOf } from "../automation-labels.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { Automation as AutomationData } from "../effect-ui/AutomationData.ts"
import {
	GetAutomation,
	ListAutomationRuns,
	ReloadAutomation,
} from "../effect-ui/AutomationReads.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionsChanged } from "../effect-ui/SessionCache.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { signInSearch } from "../return-to.ts"
import { automationInputs } from "./AutomationInputs.ts"

const styles = stylex.create({
	main: { display: "flex", flexDirection: "column", gap: space.xl },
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
const Message = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Retry: {},
	MoreRuns: {},
	Edit: {},
	Closed: {},
	Change: { action: Action, version: Schema.NullOr(Schema.Finite) },
	Changed: { queuedRun: Schema.NullOr(Schema.Finite), action: Action },
	Accepted: { receipt: Receipt },
	Failed: { message: Schema.String, signedOut: Schema.Boolean },
	Check: {},
	Checked: { visible: Schema.Boolean, signedOut: Schema.Boolean },
	Export: {},
	Exported: { error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
const automationHref = (id: string) => `/automations/${encodeURIComponent(id)}`

class ApplyAction extends Command.Service<ApplyAction>()("dashboard/ApplyAutomationAction", {
	args: Change,
	success: Message,
	invalidates: ({ id, action }) => [
		CatalogChanged,
		GetAutomation.entry({ id }),
		ListAutomationRuns.entry({ id }),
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
						return Message.Changed({
							action,
							queuedRun: result.listed === null ? result.run : null,
						})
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
				return Message.Changed({ action, queuedRun: null })
			} catch (error) {
				return isAcceptedReceipt(error)
					? Message.Accepted({ receipt: { change, signedOut: isSignedOut(error.cause) } })
					: Message.Failed({ message: errorMessage(error), signedOut: isSignedOut(error) })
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
		ListAutomationRuns.entry({ id }),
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
	props: Schema.Struct({ id: Schema.String }),
	model: Schema.Struct({
		edit: Schema.NullOr(AutomationData),
		pending: Schema.Boolean,
		exporting: Schema.Boolean,
		receipt: Schema.NullOr(Receipt),
		error: Schema.NullOr(Schema.String),
		runKey: Schema.NullOr(Schema.String),
		queuedRun: Schema.NullOr(Schema.Finite),
	}),
	message: Message,
	restore: false,
	queries: {
		automation: { query: GetAutomation, args: ({ props }) => props },
		runs: {
			query: ListAutomationRuns,
			args: ({ props, model }) => (model.edit === null ? props : undefined),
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
			queuedRun: null,
		}),
		update: {
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadAutomation.make($.props)),
			MoreRuns: ($) => $.loadMore("runs"),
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
			Changed: ($, { action, queuedRun }) =>
				$.evolve({
					pending: false,
					receipt: null,
					...(action === "run" ? { queuedRun, runKey: null } : {}),
				}),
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
			const renderRuns = (zone: string) =>
				h.section.attrs({ "aria-label": "Runs", ...sx(styles.stack) }).children(
					h.div.attrs(sx(styles.row)).children(
						h.h2.attrs(sx(ui.label, ui.fill)).children("Runs"),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(h.queries.runs.waiting)
							.on("click", Message.Retry())
							.children(runError === undefined ? "Refresh runs" : "Retry runs"),
					),
					runError === undefined ? null : Callout(h, "error", [runError.message]),
					runs === undefined
						? runError === undefined
							? h.p.attr("role", "status").children("Loading runs…")
							: null
						: DataTable(h, {
								rows: runs.items,
								rowKey: ({ run }) => String(run),
								empty: "No runs yet.",
								columns: [
									{ key: "run", heading: "Run", cell: ({ run }) => `#${run}` },
									{
										key: "trigger",
										heading: "Trigger",
										cell: ({ trigger }) =>
											trigger.type === "manual"
												? "On request"
												: `Scheduled for ${firingLabel(trigger.scheduled_at, zone)}`,
									},
									{
										key: "status",
										heading: "Status",
										cell: ({ status }) =>
											Chip(h, capitalize(status), status === "failed" ? "red" : "green"),
									},
									{
										key: "session",
										heading: "Session",
										cell: ({ session_id, error }) =>
											session_id === null
												? h.span.attrs(sx(ui.muted)).children(error?.message ?? "—")
												: link(`/sessions/${encodeURIComponent(session_id)}`, shortId(session_id)),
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
			if (automation.type === "deployment") {
				const status = automation.archived_at === null ? automation.status : "archived"
				const endpoint = hrefWith("/integrations", { automation: automation.id })
				return h.div.attrs(sx(styles.main)).children(
					PageHeader(h, {
						title: automation.name,
						id: automation.id,
						breadcrumb: [link("/integrations", "Integrations")],
						...(automation.description === null ? {} : { description: automation.description }),
						...(status === "active"
							? {
									actions: [
										actionLink(h, endpoint, Message.Link({ href: endpoint }), "outline").children(
											"Connect endpoint",
										),
									],
								}
							: {}),
						accessory: [
							Chip(
								h,
								status,
								status === "archived" ? "gray" : status === "active" ? "green" : "yellow",
							),
						],
					}),
					renderRuns(automation.schedule?.timezone ?? "UTC"),
				)
			}
			const archived = automation.status === "archived"
			const busy = model.pending || model.receipt !== null
			const agent = valueOf(h.queries.agent)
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
			const zone = automation.schedule.timezone
			const queued = model.queuedRun
			const endpoint = hrefWith("/integrations", { automation: automation.id })
			const stillQueued = queued !== null && !runs?.items.some(({ run }) => run === queued)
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
							automation.status,
							archived ? "gray" : automation.status === "active" ? "green" : "yellow",
						),
					],
					...(archived || model.edit !== null
						? {}
						: {
								actions: [
									Button(h, { size: "sm", variant: "outline" })
										.disabled(model.exporting)
										.on("click", Message.Export())
										.children(model.exporting ? "Exporting…" : "Export as code"),
									action("run", "Run now", "default"),
									...(automation.status === "active"
										? [
												actionLink(
													h,
													endpoint,
													Message.Link({ href: endpoint }),
													"outline",
												).children("Connect endpoint"),
											]
										: []),
									automation.status === "paused"
										? action("resume", "Resume", "outline")
										: action("pause", "Pause", "outline"),
									Button(h, { size: "sm", variant: "outline" })
										.disabled(busy)
										.on("click", Message.Edit())
										.children("Edit"),
									action("archive", "Archive", "destructive"),
								],
							}),
				}),
				h.div.attrs(sx(styles.main)).children(
					model.error === null ? null : Callout(h, "error", [model.error]),
					stillQueued
						? Callout(h, "info", [
								`Run #${queued} is queued and will appear under Runs once it starts.`,
							])
						: null,
					model.edit !== null
						? Editor(h, {
								props: { initial: model.edit, seed: null },
								onEmit: { Closed: () => Message.Closed(), Saved: () => Message.Closed() },
								fallback: () => h.p.attr("role", "status").children("Loading automation editor…"),
							})
						: [
								guidance === undefined ? null : Callout(h, "info", [guidance]),
								DescriptionList(h, [
									...Description(h, "Agent", [
										link(
											hrefWith(`/agents/${encodeURIComponent(automation.agent.id)}`, {
												version: automation.agent.version,
											}),
											shortId(automation.agent.id),
										),
										" ",
										h.span.attrs(sx(ui.muted)).children(`pinned to v${automation.agent.version}`),
										" ",
										newer === undefined ? null : action("repin", `Use v${newer}`, "outline", newer),
									]),
									...Description(h, "Environment", [
										link(
											`/environments/${encodeURIComponent(automation.environment_id)}`,
											shortId(automation.environment_id),
										),
									]),
									...Description(h, "Schedule", [
										h.span.attrs(sx(ui.code)).children(automation.schedule.expression),
										" ",
										h.span.attrs(sx(ui.muted)).children(zone),
									]),
									...Description(h, "Next runs", [
										automation.upcoming_runs_at.length === 0
											? "None"
											: h.ul.children(
													automation.upcoming_runs_at.map((at) =>
														h.li.key(at).children(firingLabel(at, zone)),
													),
												),
									]),
									...Description(h, "Runs", [String(automation.run_count)]),
									...Description(h, "Last run", [
										automation.last_run_at === null ? "Never" : timeAgo(automation.last_run_at),
									]),
									...Description(h, "Created", [timeAgo(automation.created_at)]),
								]),
								automationInputs(h, automation, link),
								h.section
									.attrs(sx(styles.stack))
									.children(
										h.h2.attrs(sx(ui.label)).children("Message"),
										h.pre.attrs(sx(styles.pre)).children(messageOf(automation)),
									),
								renderRuns(zone),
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
