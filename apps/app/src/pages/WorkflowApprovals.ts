import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { shortId, timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { workflowApi } from "../workflow-api.ts"
import { automationRunPath } from "../automation-run-path.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import { ListWorkflowApprovals } from "../effect-ui/WorkflowApprovalReads.ts"
import type { AutomationRunRow } from "../effect-ui/AutomationReads.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const styles = stylex.create({
	wideCell: {
		gridColumn: { default: "auto", [screen.compact]: "1 / -1" },
		whiteSpace: "normal",
		overflowWrap: "anywhere",
	},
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
	Answered: { scopeId: Schema.String, error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type

class AnswerApproval extends Command.Service<AnswerApproval>()("dashboard/AnswerWorkflowApproval", {
	args: Answer,
	success: Message,
	invalidates: () => [AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ runId, node, resolution, visit, branchId }) =>
		Effect.promise(async () => {
			const scopeId = branchId ?? runId
			try {
				await workflowApi.resolveApproval(runId, node, resolution, visit, branchId)
				return Message.Answered({ scopeId, error: null })
			} catch (error) {
				return Message.Answered({ scopeId, error: errorMessage(error) })
			}
		}),
	)
}

class RefreshApprovals extends Command.Service<RefreshApprovals>()(
	"dashboard/RefreshWorkflowApprovals",
	{
		args: Schema.Struct({}),
		invalidates: () => [AutomationRunsChanged],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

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
					(focused === document.body || focused?.getAttribute("data-approval-run") === scopeId)
				) {
					link.focus()
				}
			})
			return Component.noop
		}),
)

type ApprovalWait = Pick<NonNullable<AutomationRunRow["wait"]>, "message" | "node" | "visit">

const approvalRow = (run: AutomationRunRow, wait: ApprovalWait, branchId?: string) => ({
	run,
	wait,
	branchId,
	key: branchId ?? run.id,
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
		error: Schema.NullOr(Schema.String),
	}),
	queries: { approvals: { query: ListWorkflowApprovals, args: () => ({}) } },
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ pending: null, answered: null, error: null }),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.run(RefreshApprovals.make({})),
			More: ($) => $.loadMore("approvals"),
			Answer: ($, { href, label, ...answer }) =>
				$.model.pending === null
					? $.evolve({
							pending: {
								scopeId: answer.branchId ?? answer.runId,
								resolution: answer.resolution,
								href,
								label,
							},
							answered: null,
							error: null,
						}).run(AnswerApproval.make(answer))
					: $.model,
			Answered: ($, { scopeId, error }) =>
				$.model.pending?.scopeId === scopeId
					? $.evolve({ pending: null, answered: error === null ? $.model.pending : null, error })
					: $.model,
		},
		view: (h, model) => {
			const result = valueOf(h.queries.approvals)
			const error = model.error ?? errorOf(h.queries.approvals)?.message
			const answered = model.answered
			const owners = new Map<string, string>()
			const sharedNames = new Set<string>()
			for (const { automation_id, automation_name } of result?.items ?? []) {
				if (automation_name !== undefined) {
					const owner = owners.get(automation_name)
					if (owner !== undefined && owner !== automation_id) {
						sharedNames.add(automation_name)
					}
					owners.set(automation_name, automation_id)
				}
			}
			const labelFor = ({ automation_id, automation_name, run }: AutomationRunRow) => {
				const name = automation_name ?? `Automation ${shortId(automation_id)}`
				const id = sharedNames.has(name) ? ` (${shortId(automation_id)})` : ""
				return `${name}${id} · Run #${run}`
			}
			return h.div.children(
				PageHeader(h, {
					title: "Workflow approvals",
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
				error === undefined ? null : Callout(h, "error", [error]),
				h.div.attrs({ "aria-label": "Approval recorded", "aria-live": "polite" }).children(
					answered === null
						? null
						: Callout(h, "info", [
								answered.resolution === "approved" ? "Approved. " : "Declined. ",
								routeLink(h, answered.href, Message.Navigate({ href: answered.href }))
									.onMount(FocusAnswer({ scopeId: answered.scopeId }))
									.children(`View ${answered.label}`),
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
									cell: ({ wait }) => wait.message ?? wait.node,
								},
								{
									key: "created",
									heading: "Requested",
									style: ui.muted,
									cell: ({ run }) => timeAgo(run.created_at),
								},
								{
									key: "answer",
									heading: "Answer",
									cell: ({ run: row, wait, branchId, key }) => {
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
													.disabled(model.pending !== null)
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
		Component.provide([ListWorkflowApprovals.layer, AnswerApproval.layer, RefreshApprovals.layer]),
	)
