import { Button, Callout } from "@checkfu/ui/controls"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { agentStyles as styles } from "../agent-styles.ts"

const Events = UiSchema.TaggedEnum({ CheckLatest: {}, Rebase: {} })

export const AgentDraftReview = Html.component({
	name: "AgentDraftReview",
	props: Schema.Struct({
		current: Schema.Struct({ version: Schema.Finite, archived_at: Schema.NullOr(Schema.String) }),
		baseVersion: Schema.Finite,
		invalidSource: Schema.Boolean,
		invalidTools: Schema.Boolean,
		prepared: Schema.NullOr(
			Schema.Struct({
				overlapping: Schema.Array(Schema.String),
				orphaned: Schema.Array(Schema.String),
				conflictingToolNames: Schema.Array(Schema.String),
			}),
		),
		problem: Schema.NullOr(Schema.String),
	}),
	model: Schema.Null,
	message: Events,
	events: Events,
}).make({
	init: () => null,
	update: {
		CheckLatest: ($) => $.emit(Events.CheckLatest()),
		Rebase: ($) => $.emit(Events.Rebase()),
	},
	view: (h) => {
		const { current, baseVersion, invalidSource, invalidTools, prepared, problem } = h.props

		if (current.archived_at !== null) {
			return Callout(h, "info", [
				"This agent was archived while you were editing, so it can no longer be updated. Your draft is still here to copy.",
			])
		}
		if (current.version <= baseVersion) {
			return Callout(h, "info", [
				"Your draft is still here. Check the latest version before saving. ",
				Button(h, { size: "sm", variant: "outline" })
					.on("click", Events.CheckLatest())
					.children("Check latest version"),
			])
		}
		if (prepared === null) {
			return problem === null
				? h.p.attr("role", "status").children("Comparing the saved version with your draft…")
				: Callout(h, "error", [problem])
		}
		const { overlapping, orphaned, conflictingToolNames } = prepared
		const reason = invalidSource
			? " Fix the YAML errors before applying your edits to the newer version."
			: invalidTools
				? " Fix the custom tool settings before applying your edits to the newer version."
				: overlapping.length === 0
					? " Your changes can be applied to the newer version."
					: ` Applying your edits will replace the newer ${overlapping.join(", ")}.`
		return Callout(h, orphaned.length === 0 ? "info" : "error", [
			h.p.children(
				`This agent was saved as v${current.version} while you were editing v${baseVersion}.${reason}`,
			),
			...orphaned.map((name) =>
				h.p
					.key(name)
					.children(
						`You edited MCP server ${name}, which v${current.version} renamed or removed. Applying your edits adds your version of ${name} back to the draft.`,
					),
			),
			conflictingToolNames.length === 0 || invalidTools
				? null
				: h.p.children(
						`Both edits use ${conflictingToolNames.join(", ")}. Applying your edits keeps both definitions. Give each custom tool a unique name before saving.`,
					),
			Button(h, { size: "sm", variant: "outline", style: styles.action })
				.disabled(invalidSource || invalidTools)
				.on("click", Events.Rebase())
				.children(`Apply my edits to v${current.version}`),
		])
	},
})
