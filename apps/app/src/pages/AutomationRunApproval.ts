import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { firingLabel } from "../automation-firing-label.ts"
import { approvalDeadline } from "../effect-ui/ApprovalDeadline.ts"
import { focusIsFree } from "../effect-ui/FocusOnMount.ts"
import { AutomationRunsChanged } from "../effect-ui/AutomationCache.ts"
import { missingValues } from "../automation-run-label.ts"
import { RunWait } from "../effect-ui/AutomationReads.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { ReadRole, mayWrite, RetryRole, accessFailure } from "../effect-ui/WorkspaceRole.ts"
import { signInSearch } from "../return-to.ts"

const styles = stylex.create({
	status: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	resultPanel: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
})
const ApprovalWait = Schema.Struct({
	...RunWait.fields,
	branch_id: Schema.optionalKey(Schema.String),
})
type ApprovalWait = typeof ApprovalWait.Type
const ApprovalAnswer = Schema.Struct({
	runId: Schema.String,
	node: Schema.String,
	visit: Schema.optionalKey(Schema.Int),
	branchId: Schema.optionalKey(Schema.String),
	resolution: Schema.Literals(["approved", "declined"]),
})
const ApprovalResponse = Schema.Struct({ error: Schema.NullOr(CollectionError) })
const sameVisit = (answer: typeof ApprovalAnswer.Type, wait: ApprovalWait | undefined) =>
	wait !== undefined &&
	answer.node === wait.node &&
	(answer.visit ?? 1) === (wait.visit ?? 1) &&
	answer.branchId === wait.branch_id

const FocusApprovalReceipt = Mount.make(
	"AutomationRun.FocusApprovalReceipt",
	{},
	(receipt: HTMLParagraphElement) =>
		Effect.sync(() => {
			const document = receipt.ownerDocument
			document.defaultView?.requestAnimationFrame(() => {
				const active = document.activeElement
				const panel = receipt.parentElement
				if (receipt.isConnected && (focusIsFree(document) || panel?.contains(active))) {
					receipt.focus()
				}
			})
			return Component.noop
		}),
)

const Message = UiSchema.TaggedEnum({
	RetryAccess: {},
	Link: { href: Schema.String },
	Expired: { at: Schema.Finite },
	AnswerApproval: ApprovalAnswer.fields,
	ApprovalFinished: { runId: Schema.String, ...ApprovalResponse.fields },
})
const Events = UiSchema.TaggedEnum({ Submitted: { runId: Schema.String } })
class AnswerRunApproval extends Command.Service<AnswerRunApproval>()(
	"dashboard/AnswerRunApproval",
	{
		args: ApprovalAnswer,
		success: Message,
		invalidates: () => [AutomationRunsChanged],
	},
) {
	static readonly layer = this.toLayer(({ runId, node, visit, branchId, resolution }) => {
		return Effect.tryPromise({
			try: () => import("../workflow-api.ts"),
			catch: (cause) => ({ cause }),
		}).pipe(
			Effect.flatMap(({ workflowApi }) =>
				workflowApi.resolveApproval(runId, node, resolution, visit, branchId),
			),
			Effect.match({
				onSuccess: () => Message.ApprovalFinished({ runId, error: null }),
				onFailure: ({ cause: error }) =>
					Message.ApprovalFinished({ runId, error: collectionError(error) }),
			}),
		)
	})
}

export const AutomationRunApproval = Html.component({
	name: "AutomationRunApproval",
	props: Schema.Struct({
		runId: Schema.String,
		waiting: Schema.Array(ApprovalWait),
		zone: Schema.String,
		runHref: Schema.String,
		available: Schema.Boolean,
	}),
	model: Schema.Struct({
		expired: Schema.Finite,
		approval: Schema.NullOr(
			Schema.Struct({
				answer: ApprovalAnswer,
				branch: Schema.NullOr(Schema.String),
				response: Schema.NullOr(ApprovalResponse),
			}),
		),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		role: {
			query: ReadRole,
			args: ({ props }) => (props.waiting.length > 0 ? { visit: 0 } : undefined),
			restore: false,
		},
	},
})
	.make({
		init: () => ({ expired: 0, approval: null }),
		subscriptions: ({ props, model }) => [
			approvalDeadline(
				props.waiting.map((wait) => Date.parse(wait.expires_at)),
				model.expired,
				Message.Expired,
			),
		],
		update: {
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			Link: ($, { href }) => $.run(Navigate.make({ href })),
			Expired: ($, { at }) => $.evolve({ expired: at }),
			AnswerApproval: ($, { runId, node, visit, branchId, resolution }) => {
				const answer = {
					runId,
					node,
					resolution,
					...(visit === undefined ? {} : { visit }),
					...(branchId === undefined ? {} : { branchId }),
				}

				const prior = $.model.approval
				const wait = $.props.waiting.find((candidate) => sameVisit(answer, candidate))
				if (
					!mayWrite($.queries.role) ||
					$.props.runId !== runId ||
					!$.props.available ||
					wait === undefined ||
					Date.parse(wait.expires_at) <= $.model.expired ||
					(prior?.answer.runId === runId &&
						(prior.response === null ||
							(prior.response.error === null && sameVisit(prior.answer, wait))))
				) {
					return $.model
				}
				const branch = branchId === undefined ? null : (wait.message ?? node)
				return $.evolve({ approval: { answer, branch, response: null } })
					.emit(Events.Submitted({ runId }))
					.run(AnswerRunApproval.make(answer))
			},
			ApprovalFinished: ($, { runId, error }) =>
				$.model.approval?.answer.runId === runId
					? $.evolve({ approval: { ...$.model.approval, response: { error } } })
					: $.model,
		},
		view: (h, { approval: answer, expired }) => {
			const { runId, waiting, zone, runHref, available } = h.props
			const time = (at: string) => h.time.attr("datetime", at).children(firingLabel(at, zone))
			const link = (href: string, text: string) =>
				routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined)).children(text)
			const recorded = answer?.response?.error === null
			const submitting = answer !== null && answer.response === null
			const error = answer?.response?.error
			const decide = (wait: ApprovalWait, resolution: typeof ApprovalAnswer.Type.resolution) =>
				Button(h, { size: "sm", variant: resolution === "approved" ? "default" : "outline" })
					.disabled(submitting || !available)
					.on(
						"click",
						Message.AnswerApproval({
							runId,
							node: wait.node,
							...(wait.visit === undefined ? {} : { visit: wait.visit }),
							...(wait.branch_id === undefined ? {} : { branchId: wait.branch_id }),
							resolution,
						}),
					)
					.children(resolution === "approved" ? "Approve" : "Decline")
			return h.section
				.attrs({ "aria-label": "Workflow approval", ...sx(styles.resultPanel) })
				.children(
					h.h2.attrs(sx(ui.medium)).children("Workflow approval"),
					accessFailure(h, h.queries.role, Message.RetryAccess()),
					recorded
						? h.p
								.attrs({ role: "status", tabindex: "-1" })
								.onMount(FocusApprovalReceipt({}))
								.children(
									`Approval ${answer.answer.resolution === "approved" ? "recorded" : "declined"}${
										answer.branch === null ? "." : `: ${answer.branch}`
									}`,
								)
						: null,
					error === null || error === undefined
						? null
						: Callout(h, "error", [
								error.message,
								error.signedOut
									? link(hrefWith("/sign-in", signInSearch(runHref)), "Sign in")
									: null,
							]),
					...waiting
						.filter((wait) => !(recorded && sameVisit(answer.answer, wait)))
						.map((wait) => {
							const missing = missingValues(wait)
							return h.div.children(
								wait.message === null ? null : h.p.children(wait.message),
								missing === null ? null : h.p.children(missing),
								h.p
									.attrs(sx(ui.controlHint))
									.children(
										`Step ${wait.node}${wait.visit === undefined ? "" : ` · Visit ${wait.visit}`} · Expires `,
										time(wait.expires_at),
									),
								Date.parse(wait.expires_at) <= expired &&
									!(submitting && sameVisit(answer.answer, wait))
									? h.p.children("Expired")
									: !mayWrite(h.queries.role)
										? null
										: h.div
												.attrs(sx(styles.status))
												.children(decide(wait, "approved"), decide(wait, "declined")),
							)
						}),
					submitting ? h.p.attr("role", "status").children("Recording decision…") : null,
				)
		},
	})
	.pipe(Component.provide([ReadRole.layer, RetryRole.layer, AnswerRunApproval.layer]))
