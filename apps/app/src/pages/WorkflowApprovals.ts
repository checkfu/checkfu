import { DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { workflowApi } from "../workflow-api.ts"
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
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Refresh: {},
	More: {},
	Answer: Answer.fields,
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

export const WorkflowApprovals = Html.component({
	name: "WorkflowApprovals",
	model: Schema.Struct({
		pending: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
	}),
	queries: { approvals: { query: ListWorkflowApprovals, args: () => ({}) } },
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ pending: null, error: null }),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Refresh: ($) => $.run(RefreshApprovals.make({})),
			More: ($) => $.loadMore("approvals"),
			Answer: ($, answer) =>
				$.model.pending === null
					? $.evolve({ pending: answer.runId, error: null }).run(AnswerApproval.make(answer))
					: $.model,
			Answered: ($, { error }) => $.evolve({ pending: null, error }),
		},
		view: (h, model) => {
			const result = valueOf(h.queries.approvals)
			const error = model.error ?? errorOf(h.queries.approvals)?.message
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
										const href = `/automations/${encodeURIComponent(automation_id)}`
										return routeLink(h, href, Message.Navigate({ href })).children(
											`${automation_id} #${run}`,
										)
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
									cell: ({ id, wait }) =>
										wait === undefined
											? null
											: ["approved", "declined"].map((value) => {
													const resolution = value === "approved" ? "approved" : "declined"
													return Button(h, {
														size: "sm",
														variant: resolution === "approved" ? "default" : "outline",
													})
														.key(resolution)
														.disabled(model.pending !== null)
														.on(
															"click",
															Message.Answer({
																runId: id,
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
