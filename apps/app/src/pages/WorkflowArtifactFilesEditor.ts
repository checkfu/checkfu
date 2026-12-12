import { Button, Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import type { Html } from "effect/ui/html"
import { workflowSampleArgument } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"

const ArtifactFileDraft = Schema.Struct({ path: Schema.String, content: Schema.String })
const parseFileDrafts = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(ArtifactFileDraft)),
	{ onExcessProperty: "error" },
)
const maximumFiles = 32

export function workflowArtifactFileFields<M>(
	h: Html.H<M>,
	id: string,
	value: string,
	samples: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	edit: (value: string) => M,
) {
	const decoded = parseFileDrafts(value.trim() === "" ? "[]" : value)
	if (decoded._tag === "None") {
		return null
	}
	const files = decoded.value
	const replace = (items: ReadonlyArray<typeof ArtifactFileDraft.Type>) =>
		edit(JSON.stringify(items, null, 2))
	return h.div.attrs(sx(ui.body)).children(
		files.map((file, index) => {
			const number = index + 1
			const field = (key: "path" | "content", label: string) => {
				const fieldId = `${id}-${number}-${key}`
				const update = (next: string) =>
					replace(files.map((item, at) => (at === index ? { ...item, [key]: next } : item)))
				const control = Field(h, { id: fieldId, label }, (attrs) => [
					key === "path"
						? Input(h)
								.attrs(attrs)
								.value(file.path)
								.disabled(busy)
								.on("input", ({ value }) => update(value))
						: Textarea(h, { style: ui.body })
								.attrs({ ...attrs, rows: "3" })
								.value(file.content)
								.disabled(busy)
								.on("input", ({ value }) => update(value)),
				])
				const picker =
					samples.length === 0
						? null
						: workflowSampleArgument(h, {
								id: `${fieldId}-sample`,
								label: `Map ${label}`,
								current: file[key],
								samples,
								busy,
								edit: (reference) => update(reference ?? ""),
							})
				return [control, picker]
			}
			return h.fieldset
				.key(String(index))
				.attrs(sx(ui.body))
				.children(
					h.legend.children(`Artifact file ${number}`),
					field("path", "File path"),
					field("content", "Text content"),
					Button(h, { size: "sm", variant: "outline" })
						.disabled(busy)
						.attr("aria-label", `Remove Artifact file ${number}`)
						.on("click", () => replace(files.filter((_, at) => at !== index)))
						.children("Remove file"),
				)
		}),
		Button(h, { size: "sm", variant: "outline" })
			.disabled(busy || files.length >= maximumFiles)
			.on("click", () => replace([...files, { path: "", content: "" }]))
			.children("Add Artifact file"),
	)
}
