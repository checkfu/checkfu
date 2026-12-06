import { AutomationGuard, MAX_AUTOMATION_QUESTION_LENGTH } from "@checkfu/sdk/Schemas"
import type { AutomationNode } from "@checkfu/sdk/Schemas"
import { Button, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import { confidenceText, decisionConfidence } from "./AutomationDecisionFields.ts"

type Node = typeof AutomationNode.Encoded
type Guard = typeof AutomationGuard.Encoded
export type GuardedAction = Extract<Node, { type: "code" | "http" | "tool" }>
export const canGuard = (node: Node | undefined): node is GuardedAction =>
	node?.type === "code" || node?.type === "http" || node?.type === "tool"

export const GuardQuestion = Html.ref("WorkflowActionGuard.question", "textarea")
export const GuardConfidence = Html.ref("WorkflowActionGuard.confidence", "input")
export const ActionGuardDraft = Schema.Struct({
	ask: Schema.String,
	confidence: Schema.String,
	credential: Schema.String,
})
type ActionGuardDraft = typeof ActionGuardDraft.Type
const validGuard = Schema.is(Schema.toEncoded(AutomationGuard))
const styles = stylex.create({
	section: {
		display: "grid",
		gap: space.sm,
		padding: space.md,
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
	},
	action: { justifySelf: "start" },
})

export const actionGuardDraftOf = (guard?: Guard): ActionGuardDraft => ({
	ask: guard?.ask ?? "",
	confidence: confidenceText(guard?.sure_at),
	credential: guard?.provider_credential_id ?? "",
})

export function actionGuardOf(draft: ActionGuardDraft): Guard | undefined {
	const confidence = decisionConfidence("choose", draft.confidence)
	if (draft.ask.trim() === "" || confidence === undefined) {
		return undefined
	}
	const guard = {
		ask: draft.ask,
		...(confidence === null ? {} : { sure_at: confidence }),
		...(draft.credential === "" ? {} : { provider_credential_id: draft.credential }),
	}
	return validGuard(guard) ? guard : undefined
}

export const invalidActionGuard = (drafts: Readonly<Record<string, ActionGuardDraft>>) =>
	Object.keys(drafts).find((id) => {
		const draft = drafts[id]
		return draft !== undefined && actionGuardOf(draft) === undefined
	})

export function withActionGuard(node: GuardedAction, guard: Guard | undefined): GuardedAction {
	const {
		guard: _previous,
		then: { refused, ...exits },
		...action
	} = node
	return guard === undefined
		? { ...action, then: exits }
		: { ...action, guard, then: { ...exits, refused: refused ?? null } }
}

export function actionGuardFields<M>(
	h: Html.H<M>,
	id: string,
	draft: ActionGuardDraft | undefined,
	credentials: ReadonlyArray<CredentialChoice>,
	busy: boolean,
	edit: (draft: ActionGuardDraft) => M,
	remove: M,
) {
	if (draft === undefined) {
		return Button(h, { size: "sm", variant: "outline" })
			.disabled(busy)
			.on("click", edit(actionGuardDraftOf()))
			.children("Add decision guard")
	}
	const prefix = `workflow-${id}-guard`
	const badQuestion = draft.ask.trim() === ""
	const badConfidence = decisionConfidence("choose", draft.confidence) === undefined
	return h.section.attrs({ "aria-label": "Decision guard", ...sx(styles.section) }).children(
		h.h4.attrs(sx(ui.label)).children("Decision guard"),
		h.p
			.attrs(sx(ui.hint))
			.children(
				"Check the action before it runs. A review or uncertain decision waits for approval. A refusal follows its own route.",
			),
		Field(
			h,
			{
				id: `${prefix}-question`,
				label: "Decision question",
				...(badQuestion ? { error: "Enter a decision question before saving." } : {}),
			},
			(attrs) => [
				Textarea(h, { invalid: badQuestion })
					.ref(GuardQuestion.at(id))
					.attrs({ ...attrs, rows: "2", maxlength: String(MAX_AUTOMATION_QUESTION_LENGTH) })
					.value(draft.ask)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, ask: value })),
			],
		),
		Field(h, { id: `${prefix}-credential`, label: "Decision credential" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(draft.credential)
				.disabled(busy)
				.on("change", ({ value }) => edit({ ...draft, credential: value }))
				.children(
					h.option.attr("value", "").children("Deployment credential"),
					draft.credential !== "" && !credentials.some(({ id }) => id === draft.credential)
						? h.option.attr("value", draft.credential).children("Saved credential unavailable")
						: null,
					credentials.map(({ id, display_name }) =>
						h.option.key(id).attr("value", id).children(display_name),
					),
				),
		]),
		Field(
			h,
			{
				id: `${prefix}-confidence`,
				label: "Minimum confidence (%)",
				description: "Leave blank to use the default confidence.",
				...(badConfidence ? { error: "Enter a percentage above 0 and up to 100." } : {}),
			},
			(attrs) => [
				Input(h, { invalid: badConfidence })
					.ref(GuardConfidence.at(id))
					.attrs({ ...attrs, inputmode: "decimal" })
					.value(draft.confidence)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, confidence: value })),
			],
		),
		Button(h, { size: "sm", variant: "outline", style: styles.action })
			.disabled(busy)
			.on("click", remove)
			.children("Remove decision guard"),
	)
}
