import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Mount, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Clock, Effect, Schema, Stream } from "effect"
import { errorMessage } from "../api.ts"
import { workflowApi } from "../workflow-api.ts"
import { firingLabel, localTimezone } from "../automation-firing-label.ts"
import { missingValues, workspaceRunLabels } from "../automation-run-label.ts"
import { automationRunPath } from "../automation-run-path.ts"
import { focusIsFree } from "../effect-ui/FocusOnMount.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import {
	ListWorkspaceWorkflowRuns,
	RefreshWorkspaceWorkflowRuns,
} from "../effect-ui/WorkflowRunReads.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf } from "../effect-ui/query-result.ts"

/** Looks at the clock again each minute: a timer stands still while the computer sleeps. */
const sleepUntil = Effect.fnUntraced(function* (at: number) {
	let left = at - (yield* Clock.currentTimeMillis)
	while (left > 0) {
		yield* Effect.sleep(Math.min(left, 60_000))
		left = at - (yield* Clock.currentTimeMillis)
	}
})

const styles = stylex.create({
	wideCell: {
		gridColumn: { default: "auto", [screen.compact]: "1 / -1" },
		whiteSpace: "normal",
		overflowWrap: "anywhere",
	},
	ownRow: { gridColumn: { default: "auto", [screen.compact]: "1 / -1" } },
	/** Stacked rows have no headings. */
	stackedLabel: { display: { default: "none", [screen.compact]: "inline" } },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
})

const Answer = Schema.Struct({
	runId: Schema.String,
	node: Schema.String,
	resolution: Schema.Literals(["approved", "declined"]),
	visit: Schema.optionalKey(Schema.Int),
	branchId: Schema.optionalKey(Schema.String),
})
const AnswerLink = Schema.Struct({
	scopeId: Schema.String,
	resolution: Answer.fields.resolution,
	href: Schema.String,
	label: Schema.String,
})
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	More: {},
	Answer: { ...Answer.fields, href: AnswerLink.fields.href, label: AnswerLink.fields.label },
	Answered: {},
	Refused: { error: Schema.String },
	Observed: {},
	Expired: { at: Schema.Finite },
})
type Message = typeof Message.Type

class AnswerApproval extends Command.Service<AnswerApproval>()("dashboard/AnswerWorkflowApproval", {
	args: Answer,
	success: Schema.Void,
	error: Schema.String,
	invalidates: () => [AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ runId, node, resolution, visit, branchId }) =>
		workflowApi
			.resolveApproval(runId, node, resolution, visit, branchId)
			.pipe(Effect.mapError(({ cause }) => errorMessage(cause))),
	)
}

const WAITING_SESSIONS = "/sessions?status=waiting"

const visitKey = (runId: string, node: string, visit?: number, branchId?: string) =>
	JSON.stringify([runId, node, visit, branchId])

const FocusAnswer = Mount.make(
	"WorkflowApprovals.FocusAnswer",
	{ args: { scopeId: Schema.String } },
	(link: HTMLAnchorElement, { scopeId }) =>
		Effect.sync(() => {
			const document = link.ownerDocument
			document.defaultView?.requestAnimationFrame(() => {
				const focused = document.activeElement
				if (
					link.isConnected &&
					(focusIsFree(document) || focused?.getAttribute("data-approval-run") === scopeId)
				) {
					link.focus()
				}
			})
			return Component.noop
		}),
)

type ApprovalWait = Pick<
	NonNullable<AutomationRunRow["wait"]>,
	"message" | "absent_references" | "node" | "visit" | "expires_at"
>

const approvalRow = (run: AutomationRunRow, wait: ApprovalWait, branchId?: string) => ({
	run,
	wait,
	branchId,
	key: visitKey(run.id, wait.node, wait.visit, branchId),
	deadline: Date.parse(wait.expires_at),
})
type ApprovalRow = ReturnType<typeof approvalRow>

const approvalsOf = (run: AutomationRunRow) => [
	...(run.wait?.kind === "approval" ? [approvalRow(run, run.wait)] : []),
	...(run.branch_waits ?? []).flatMap((wait) =>
		wait.kind === "approval" ? [approvalRow(run, wait, wait.branch_id)] : [],
	),
]

export const WorkflowApprovals = Html.component({
	name: "WorkflowApprovals",
	model: Schema.Struct({
		pending: Schema.NullOr(AnswerLink),
		answered: Schema.NullOr(AnswerLink),
		confirmed: Schema.Array(Schema.String),
		/** The last deadline that has passed while the page is open. */
		expired: Schema.Finite,
		refused: Schema.NullOr(Schema.Struct({ ...AnswerLink.fields, error: Schema.String })),
	}),
	queries: {
		approvals: {
			query: ListWorkspaceWorkflowRuns,
			args: () => ({ wait_kind: "approval" as const }),
			onChange: () => Message.Observed(),
		},
	},
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ pending: null, answered: null, confirmed: [], expired: 0, refused: null }),
		subscriptions: ({ queries, model }) => {
			const next = Math.min(
				...(listOf(queries.approvals, ({ items }) => items)?.items ?? [])
					.flatMap(approvalsOf)
					.map(({ deadline }) => deadline)
					.filter((deadline) => deadline > model.expired),
			)
			return [
				Number.isFinite(next) &&
					Subscription.make("next-approval-deadline", next, (at) =>
						Stream.fromEffect(sleepUntil(at).pipe(Effect.as(Message.Expired({ at })))),
					),
			]
		},
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.evolve({ refused: null }).run(RefreshWorkspaceWorkflowRuns.make({})),
			More: ($) => $.loadMore("approvals"),
			Answer: ($, { href, label, ...answer }) => {
				const scopeId = visitKey(answer.runId, answer.node, answer.visit, answer.branchId)
				if ($.model.pending !== null || $.model.confirmed.includes(scopeId)) {
					return $.model
				}
				return $.evolve({
					pending: { scopeId, resolution: answer.resolution, href, label },
					answered: null,
					refused: null,
				}).run(
					AnswerApproval.make(answer).pipe(
						Command.afterRefetch("2 seconds"),
						Command.match({
							onSuccess: () => Message.Answered(),
							onFailure: (error) => Message.Refused({ error }),
						}),
					),
				)
			},
			Answered: ($) => {
				const { pending, confirmed } = $.model
				return pending === null
					? $.model
					: $.evolve({
							pending: null,
							answered: pending,
							confirmed: [...confirmed, pending.scopeId],
						})
			},
			Refused: ($, { error }) =>
				$.model.pending === null
					? $.model
					: $.evolve({ pending: null, refused: { ...$.model.pending, error } }),
			Expired: ($, { at }) => $.evolve({ expired: at }),
			Observed: ($) => {
				const { approvals } = $.queries
				if (
					$.model.confirmed.length === 0 ||
					approvals._tag !== "Success" ||
					approvals.waiting ||
					approvals.value.more._tag !== "End"
				) {
					return $.model
				}
				const retained = new Set(approvals.value.items.flatMap(approvalsOf).map(({ key }) => key))
				return $.evolve({ confirmed: $.model.confirmed.filter((key) => retained.has(key)) })
			},
		},
		view: (h, model) => {
			const result = listOf(h.queries.approvals, ({ items }) => items)
			const { answered, refused } = model
			const error = refused?.error ?? errorOf(h.queries.approvals)?.message
			const view = ({ href, label }: typeof AnswerLink.Type) =>
				routeLink(h, href, Message.Navigate({ href }))
					.attrs(sx(ui.underlined))
					.children(`View ${label}`)
			const labelFor = workspaceRunLabels(result?.items ?? [])
			const zone = localTimezone()
			return h.div.children(
				PageHeader(h, {
					title: "Workflow approvals",
					focus: true,
					actions: [
						actionLink(
							h,
							"/automations",
							Message.Navigate({ href: "/automations" }),
							"outline",
						).children("Automations"),
						Button(h, { variant: "outline" }).on("click", Message.Refresh()).children("Refresh"),
					],
				}),
				h.p.children(
					"Approval steps of your workflows. When an Agent asks before using a tool, the request waits in its Session: ",
					routeLink(h, WAITING_SESSIONS, Message.Navigate({ href: WAITING_SESSIONS }))
						.attrs(sx(ui.underlined))
						.children("Sessions waiting on you"),
					".",
				),
				error === undefined
					? null
					: Callout(h, "error", refused === null ? [error] : [`${error} `, view(refused)]),
				h.div
					.attrs({ "aria-label": "Approval recorded", "aria-live": "polite" })
					.children(
						answered === null
							? null
							: Callout(h, "info", [
									answered.resolution === "approved" ? "Approved. " : "Declined. ",
									view(answered).onMount(FocusAnswer({ scopeId: answered.scopeId })),
								]),
					),
				result === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading approvals…")
						: null
					: DataTable<Message, ApprovalRow>(h, {
							stackOnSmall: true,
							label: "Pending workflow approvals",
							rows: result.items.flatMap(approvalsOf),
							rowKey: ({ key }) => key,
							empty:
								result.more._tag === "End" ? "No pending approvals." : "No approvals on this page.",
							columns: [
								{
									key: "run",
									heading: "Workflow",
									style: styles.wideCell,
									cell: ({ run }) => {
										const href = automationRunPath(run.automation_id, run.run)
										return routeLink(h, href, Message.Navigate({ href }))
											.attrs(sx(ui.underlined, ui.medium))
											.children(labelFor(run))
									},
								},
								{
									key: "request",
									heading: "Request",
									style: styles.wideCell,
									cell: ({ wait }) => {
										const missing = missingValues(wait)
										return [
											wait.message ?? wait.node,
											missing === null ? null : h.p.attrs(sx(ui.controlHint)).children(missing),
										]
									},
								},
								{
									key: "created",
									heading: "Requested",
									style: ui.muted,
									cell: ({ run }) => timeAgo(run.created_at),
								},
								{
									key: "deadline",
									heading: "Answer by",
									style: [ui.muted, styles.ownRow],
									cell: ({ wait }) => [
										h.span.attrs(sx(styles.stackedLabel)).children("Answer by "),
										h.time
											.attr("datetime", wait.expires_at)
											.children(firingLabel(wait.expires_at, zone)),
									],
								},
								{
									key: "answer",
									heading: "Answer",
									cell: ({ run: row, wait, branchId, key, deadline }) => {
										if (
											deadline <= model.expired &&
											model.pending?.scopeId !== key &&
											!model.confirmed.includes(key)
										) {
											return "Expired"
										}
										const { id, automation_id, run } = row
										const name = labelFor(row)
										const label =
											branchId === undefined ? name : `${name} · ${wait.message ?? wait.node}`
										return h.div.attrs(sx(styles.actions)).children(
											(["approved", "declined"] as const).map((resolution) => {
												const action = resolution === "approved" ? "Approve" : "Decline"
												return Button(h, {
													size: "sm",
													variant: resolution === "approved" ? "default" : "outline",
												})
													.key(resolution)
													.attr("data-approval-run", key)
													.attr("aria-label", `${action} ${label}`)
													.disabled(model.pending !== null || model.confirmed.includes(key))
													.on(
														"click",
														Message.Answer({
															runId: id,
															href: automationRunPath(automation_id, run),
															label,
															node: wait.node,
															resolution,
															...(wait.visit === undefined ? {} : { visit: wait.visit }),
															...(branchId === undefined ? {} : { branchId }),
														}),
													)
													.children(action)
											}),
										)
									},
								},
							],
						}),
				result?.more._tag === "Failed" ? Callout(h, "error", [result.more.error.message]) : null,
				result === undefined || result.more._tag === "End"
					? null
					: Button(h, { variant: "outline" })
							.disabled(result.more._tag === "Loading")
							.on("click", Message.More())
							.children("Load more"),
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceWorkflowRuns.layer,
			AnswerApproval.layer,
			RefreshWorkspaceWorkflowRuns.layer,
		]),
	)
