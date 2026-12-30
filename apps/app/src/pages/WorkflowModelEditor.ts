import { CATALOG_PROVIDERS, chatCompletionsRoute } from "@checkfu/pi/catalog-providers"
import { isWorkflowOutputSchema } from "@checkfu/domain/Automation"
import {
	AutomationModelNode,
	MAX_AUTOMATION_MODEL_LENGTH,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
} from "@checkfu/sdk/Schemas"
import { Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import type { Html } from "effect/ui/html"
import { Schema } from "effect"
import { credentialLabels } from "../model-provider-credentials.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import { workflowTextSample } from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"

export const ModelDraft = Schema.Struct({
	model: Schema.String,
	credential: Schema.String,
	prompt: Schema.String,
	outputSchema: Schema.String,
})
type ModelDraft = typeof ModelDraft.Type
type ModelNode = typeof AutomationModelNode.Encoded
export const emptyModelDraft: ModelDraft = {
	model: "",
	credential: "",
	prompt: "",
	outputSchema: "",
}
export const modelDraftOf = (node: ModelNode): ModelDraft => ({
	model: node.model,
	credential: node.provider_credential_id,
	prompt: node.prompt,
	outputSchema: node.output_schema === undefined ? "" : JSON.stringify(node.output_schema, null, 2),
})
const readSchema = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const validModel = Schema.is(AutomationModelNode)

const outputSchemaOf = (source: string) => {
	if (source.trim() === "") {
		return null
	}
	const parsed = readSchema(source)
	return parsed._tag === "Some" && isWorkflowOutputSchema(parsed.value) ? parsed.value : undefined
}

export const modelNodeOf = (draft: ModelDraft): ModelNode | undefined => {
	const output_schema = outputSchemaOf(draft.outputSchema)
	if (output_schema === undefined || draft.prompt.trim() === "") {
		return undefined
	}
	const node = {
		type: "model" as const,
		model: draft.model.trim(),
		provider_credential_id: draft.credential,
		prompt: draft.prompt,
		...(output_schema === null ? {} : { output_schema }),
		then: { out: null, error: null },
	}
	return validModel(node) ? node : undefined
}

export const workflowModelFields = <Message>(
	h: Html.H<Message>,
	field: string,
	draft: ModelDraft,
	credentials: ReadonlyArray<CredentialChoice>,
	busy: boolean,
	edit: (draft: ModelDraft) => Message,
	samples: ReadonlyArray<WorkflowSampleField>,
) => {
	const choices = credentials.filter(({ provider, format }) =>
		format === undefined
			? chatCompletionsRoute(CATALOG_PROVIDERS.get(provider)) !== undefined
			: format === "openai-completions",
	)
	const label = credentialLabels(choices)
	const invalidSchema = outputSchemaOf(draft.outputSchema) === undefined
	return [
		Field(h, { id: `${field}-model`, label: "Model ID" }, (attrs) => [
			Input(h)
				.attrs({ ...attrs, maxlength: String(MAX_AUTOMATION_MODEL_LENGTH), spellcheck: "false" })
				.value(draft.model)
				.disabled(busy)
				.on("input", ({ value }) => edit({ ...draft, model: value })),
		]),
		Field(
			h,
			{
				id: `${field}-credential`,
				label: "Model credential",
				description: "Choose a key that supports Chat Completions.",
			},
			(attrs) => [
				Select(h)
					.attrs(attrs)
					.value(draft.credential)
					.disabled(busy)
					.on("change", ({ value }) => edit({ ...draft, credential: value }))
					.children(
						h.option.attr("value", "").children("Select a credential"),
						draft.credential !== "" && !choices.some(({ id }) => id === draft.credential)
							? h.option.attr("value", draft.credential).children("Saved credential unavailable")
							: null,
						choices.map((choice) =>
							h.option.key(choice.id).attr("value", choice.id).children(label(choice)),
						),
					),
			],
		),
		Field(h, { id: `${field}-prompt`, label: "Model prompt" }, (attrs) => [
			Textarea(h)
				.attrs({ ...attrs, maxlength: String(MAX_AUTOMATION_TEMPLATE_LENGTH), rows: "4" })
				.value(draft.prompt)
				.disabled(busy)
				.on("input", ({ value }) => edit({ ...draft, prompt: value })),
		]),
		workflowTextSample(
			h,
			`${field}-prompt-sample`,
			"Add a sample field to the prompt",
			draft.prompt,
			samples,
			busy,
			(prompt) => edit({ ...draft, prompt }),
		),
		Field(
			h,
			{
				id: `${field}-schema`,
				label: "Output schema (optional)",
				description:
					"Leave empty for text. For JSON, describe an object with required fields and additionalProperties set to false.",
				...(invalidSchema ? { error: "Enter a closed JSON schema with required properties." } : {}),
			},
			(attrs) => [
				Textarea(h, { style: ui.code, invalid: invalidSchema })
					.attrs({ ...attrs, rows: "5", spellcheck: "false" })
					.value(draft.outputSchema)
					.disabled(busy)
					.on("input", ({ value }) => edit({ ...draft, outputSchema: value })),
			],
		),
	]
}
