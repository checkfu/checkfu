import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { Command, Component, Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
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

const Answer = Schema.Struct({
	runId: Schema.String,
	node: Schema.String,
	resolution: Schema.Literals(["approved", "declined"]),
	visit: Schema.optionalKey(Schema.Int),
})
const AnswerLink = Schema.Struct({
	runId: Answer.fields.runId,
	resolution: Answer.fields.resolution,
	href: Schema.String,
	run: Schema.Int,
})
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	More: {},
	Answer: { ...Answer.fields, href: AnswerLink.fields.href, run: AnswerLink.fields.run },
	Answered: { runId: Schema.String, error: Schema.NullOr(Schema.String) },
})
type Message = typeof Message.Type

class AnswerApproval extends Command.Service<AnswerApproval>()("dashboard/AnswerWorkflowApproval", {
	args: Answer,
	success: Message,
	invalidates: () => [AutomationRunsChanged],
}) {
	static readonly layer = this.toLayer(({ runId, node, resolution, visit }) =>
		Effect.promise(async () => {
			try {
				await workflowApi.resolveApproval(runId, node, resolution, visit)
				return Message.Answered({ runId, error: null })
			} catch (error) {
				return Message.Answered({ runId, error: errorMessage(error) })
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
	{ args: { runId: Schema.String } },
	(link: HTMLAnchorElement, { runId }) =>
		Effect.sync(() => {
			const document = link.ownerDocument
			document.defaultView?.requestAnimationFrame(() => {
				const focused = document.activeElement
				if (
					link.isConnected &&
					(focused === document.body || focused?.getAttribute("data-approval-run") === runId)
				) {
					link.focus()
				}
			})
			return Component.noop
		}),
)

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
			Answer: ($, { href, run, ...answer }) =>
				$.model.pending === null
					? $.evolve({
							pending: { runId: answer.runId, resolution: answer.resolution, href, run },
							answered: null,
							error: null,
						}).run(AnswerApproval.make(answer))
					: $.model,
			Answered: ($, { runId, error }) =>
				$.model.pending?.runId === runId
					? $.evolve({ pending: null, answered: error === null ? $.model.pending : null, error })
					: $.model,
		},
		view: (h, model) => {
			const result = valueOf(h.queries.approvals)
			const error = model.error ?? errorOf(h.queries.approvals)?.message
			const answered = model.answered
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
									.onMount(FocusAnswer({ runId: answered.runId }))
									.children(`View run #${answered.run}`),
							]),
				),
				result === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading approvals…")
						: null
					: DataTable<Message, AutomationRunRow>(h, {
							rows: result.items,
							rowKey: ({ id }) => id,
							empty:
								result.more._tag === "End" ? "No pending approvals." : "No approvals on this page.",
							columns: [
								{
									key: "request",
									heading: "Request",
									cell: ({ wait }) => wait?.message ?? wait?.node ?? "Approval",
								},
								{
									key: "run",
									heading: "Run",
									cell: ({ automation_id, run }) => {
										const href = automationRunPath(automation_id, run)
										return routeLink(h, href, Message.Navigate({ href })).children(`Run #${run}`)
									},
								},
								{
									key: "created",
									heading: "Requested",
									cell: ({ created_at }) => timeAgo(created_at),
								},
								{
									key: "answer",
									heading: "Answer",
									cell: ({ id, automation_id, run, wait }) =>
										wait === undefined
											? null
											: (["approved", "declined"] as const).map((resolution) => {
													return Button(h, {
														size: "sm",
														variant: resolution === "approved" ? "default" : "outline",
													})
														.key(resolution)
														.attr("data-approval-run", id)
														.disabled(model.pending !== null)
														.on(
															"click",
															Message.Answer({
																runId: id,
																href: automationRunPath(automation_id, run),
																run,
																node: wait.node,
																resolution,
																...(wait.visit === undefined ? {} : { visit: wait.visit }),
															}),
														)
														.children(resolution === "approved" ? "Approve" : "Decline")
												}),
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
