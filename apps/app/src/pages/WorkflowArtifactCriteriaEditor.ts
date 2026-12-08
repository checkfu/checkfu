import { hasWorkflowTemplateReference } from "@checkfu/domain/Automation/Graph"
import { ArtifactPath, AutomationCriteriaArtifactSource } from "@checkfu/sdk/Schemas"
import { Button, Field, Input, Textarea } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import { Schema } from "effect"

const Fields = Schema.Literals(["artifact_id", "path", "revision_prompt"])
export const ArtifactCriteriaDraft = Schema.Struct({
	artifact_id: Schema.String,
	path: Schema.String,
	revision_prompt: Schema.String,
})
const empty = { artifact_id: "", path: "", revision_prompt: "" }
const labels = {
	artifact_id: "Artifact ID",
	path: "Path in the Artifact",
	revision_prompt: "Artifact revision prompt",
} as const
const isSource = Schema.is(AutomationCriteriaArtifactSource)
const isPath = Schema.is(ArtifactPath)
export type ArtifactCriteriaDraft = typeof ArtifactCriteriaDraft.Type
type ArtifactSource = typeof AutomationCriteriaArtifactSource.Type

export function workflowArtifactCriteriaFields<M>(
	h: Html.H<M>,
	id: string,
	source: ArtifactSource | undefined,
	pending: ArtifactCriteriaDraft | undefined,
	busy: boolean,
	change: (draft: ArtifactCriteriaDraft) => M,
	choose: (source: ArtifactSource | null) => M,
) {
	const draft = pending ?? source ?? empty
	const artifact = { type: "artifact", ...draft } as const
	const validPath = isPath(draft.path) || hasWorkflowTemplateReference(draft.path)
	const valid = isSource(artifact) && validPath && draft.revision_prompt.trim() !== ""
	return h.details.children(
		h.summary.children(
			source === undefined ? "Criteria use the Agent reply" : "Criteria use an Artifact",
		),
		h.div.children(
			Fields.literals.map((field) =>
				Field(
					h,
					{
						id: `workflow-${id}-criteria-${field}`,
						label: labels[field],
						...(field === "path" && draft.path !== "" && !validPath
							? { error: "Use a path relative to the Artifact root." }
							: {}),
					},
					(attrs) => {
						const edit = ({ value }: { readonly value: string }) =>
							change({ ...draft, [field]: value })
						return field === "revision_prompt"
							? [
									Textarea(h)
										.attrs({ ...attrs, rows: "3" })
										.value(draft[field])
										.disabled(busy)
										.on("input", edit),
								]
							: [Input(h).attrs(attrs).value(draft[field]).disabled(busy).on("input", edit)]
					},
				),
			),
			Button(h, { variant: "outline", size: "sm" })
				.disabled(busy || !valid)
				.on("click", choose(artifact))
				.children("Use Artifact for criteria"),
			source === undefined
				? null
				: Button(h, { variant: "outline", size: "sm" })
						.disabled(busy)
						.on("click", choose(null))
						.children("Use Agent reply for criteria"),
		),
	)
}
