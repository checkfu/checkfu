import { CreateAutomationBody } from "@checkfu/sdk/Api"
import { isDecisionCredentialProvider } from "@checkfu/sdk/Schemas"
import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { AutomationForm } from "./AutomationForm.ts"
import { AgentCredentials } from "../effect-ui/AgentData.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { workflowDecisionCredential } from "./WorkflowDecisionCredential.ts"
import { emptyDraft } from "../automation-form-draft.ts"
import { Draft } from "../effect-ui/AutomationDraftData.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { creationRecipeIds, creationRecipes, recipeInputs } from "./AutomationWorkflowRecipes.ts"
import type { RecipeInputKey } from "./AutomationWorkflowRecipes.ts"
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker.ts"
import type { WorkspaceFinderKind } from "./WorkspaceNameFinder.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
const workspaceFields: Partial<Record<RecipeInputKey, typeof WorkspaceFinderKind.Type>> = {
	agent_recipe: "agent",
	agent_sessions_recipe: "agent",
	env_recipe: "environment",
	mst_recipe: "memory",
}
const toolEndpoint = "https://tools.example.com/mcp"

const styles = stylex.create({
	gallery: {
		display: "grid",
		gap: space.md,
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[screen.md]: "repeat(2, minmax(0, 1fr))",
		},
	},
	card: {
		display: "grid",
		gap: space.sm,
		alignContent: "start",
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	setup: { display: "grid", gap: space.md, maxWidth: "38rem", marginBlock: space.xl },
	controls: { display: "flex", flexWrap: "wrap", gap: space.sm },
})
const RecipeId = Schema.Literals(creationRecipeIds)
type RecipeId = typeof RecipeId.Type
const InputValues = Schema.Record(Schema.String, Schema.String)
const Model = Schema.Struct({
	selected: Schema.NullOr(RecipeId),
	values: InputValues,
	credential: Schema.String,
	seed: Schema.NullOr(
		Schema.Struct({ draft: Draft, plan: Schema.JsonObject, events: Schema.Array(Schema.String) }),
	),
	invalid: Schema.Boolean,
})
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Select: { id: RecipeId },
	Input: { key: Schema.String, value: Schema.String },
	Credential: { value: Schema.String },
	VaultCredential: {
		vault_id: Schema.String,
		credential_id: Schema.String,
		endpoint: Schema.optionalKey(Schema.String),
	},
	Prepare: {},
	Back: {},
})
const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
const readDocument = Schema.decodeUnknownOption(CreateAutomationBody)
const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const isInputKey = (key: string): key is RecipeInputKey => Object.hasOwn(recipeInputs, key)
const requiredFields = (id: RecipeId): ReadonlyArray<RecipeInputKey> => {
	const recipe = creationRecipes[id]
	return "fields" in recipe ? recipe.fields : []
}

const needsDecisionCredential = (id: RecipeId) => {
	const document: typeof CreateAutomationBody.Encoded = creationRecipes[id].document
	return Object.values(document.nodes ?? {}).some(
		(node) => node.type === "decide" || (node.type === "agent" && node.criteria !== undefined),
	)
}

const resolveFields = (
	value: Schema.Json,
	replacements: Readonly<Record<string, string>>,
): Schema.Json => {
	if (typeof value === "string") {
		const literal = replacements[value]
		if (literal !== undefined && isInputKey(value)) {
			return literal
		}
		return Object.entries(replacements).reduce(
			(text, [token, replacement]) =>
				text.replaceAll(JSON.stringify(token), () => JSON.stringify(replacement)),
			value,
		)
	}
	if (isJsonArray(value)) {
		return value.map((element) => resolveFields(element, replacements))
	}
	if (value === null || typeof value !== "object") {
		return value
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, resolveFields(entry, replacements)]),
	)
}

const prepareRecipe = (id: RecipeId, values: typeof InputValues.Type, credential: string) => {
	const recipe = creationRecipes[id]
	const value = readDocument(resolveFields(jsonObject(recipe.document), values))
	if (value._tag === "None") {
		return null
	}
	const {
		name,
		agent,
		environment_id,
		initial_events,
		schedule,
		start,
		nodes,
		polling,
		platform_triggers,
	} = value.value
	const configuredNodes =
		credential === "" || nodes === undefined
			? nodes
			: Object.fromEntries(
					Object.entries(nodes).map(([id, node]) => [
						id,
						node.type === "decide"
							? { ...node, provider_credential_id: credential }
							: node.type === "agent" && node.criteria !== undefined
								? { ...node, criteria: { ...node.criteria, provider_credential_id: credential } }
								: node,
					]),
				)

	return {
		draft: {
			...emptyDraft(schedule?.type === "cron" ? schedule.timezone : ""),
			name,
			agentId: typeof agent === "string" ? agent : (agent?.id ?? ""),
			environmentId: environment_id ?? "",
			message: initial_events?.[0]?.content.map(({ text }) => text).join("\n") ?? "",
			expression: schedule?.type === "cron" ? schedule.expression : "",
			workflow: true,
		},
		plan: jsonObject({
			...(start === undefined ? {} : { start }),
			...(configuredNodes === undefined ? {} : { nodes: configuredNodes }),
			...(polling === undefined ? {} : { polling }),
			...(platform_triggers === undefined ? {} : { platform_triggers }),
		}),
		events: (platform_triggers ?? []).map(({ event }) => event),
	}
}

const RecipeGallery = Html.component({
	name: "AutomationRecipeGallery",
	props: Schema.Struct({ environment: Schema.String }),
	model: Model,
	message: Message,
	queries: {
		credentials: {
			query: AgentCredentials,
			args: ({ model }) =>
				model.selected !== null && needsDecisionCredential(model.selected) ? {} : undefined,
		},
	},
	restore: false,
}).make({
	init: () => ({ selected: null, values: {}, credential: "", seed: null, invalid: false }),
	update: {
		Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		Select: ($, { id }) =>
			$.evolve({
				selected: id,
				values: $.props.environment === "" ? {} : { env_recipe: $.props.environment },
				credential: "",
				seed: null,
				invalid: false,
			}),
		Input: ($, { key, value }) =>
			isInputKey(key) && $.model.selected !== null
				? $.evolve({ values: { ...$.model.values, [key]: value }, invalid: false })
				: $.model,
		Credential: ($, { value }) => $.evolve({ credential: value }),
		VaultCredential: ($, { vault_id, credential_id, endpoint }) =>
			$.evolve({
				values: {
					...$.model.values,
					vlt_recipe: vault_id,
					vcrd_recipe: credential_id,
					...(endpoint === undefined ? {} : { [toolEndpoint]: endpoint }),
				},
				invalid: false,
			}),
		Prepare: ($) => {
			const { selected, values, credential } = $.model
			if (selected === null) {
				return $.model
			}
			const inputs = Object.fromEntries(
				requiredFields(selected).map((key) => [key, values[key]?.trim() ?? ""]),
			)
			if (Object.values(inputs).some((value) => value === "")) {
				return $.model
			}
			const seed = prepareRecipe(selected, inputs, credential)
			return $.evolve({ seed, invalid: seed === null })
		},
		Back: ($) => $.evolve({ selected: null, seed: null, invalid: false }),
	},
	view: (h, { selected, values, credential, seed, invalid }) => {
		const link = (href: string, label: string) =>
			routeLink(h, href, Message.Navigate({ href })).attrs(sx(ui.underlined)).children(label)
		const header = PageHeader(h, {
			title: "Workflow recipes",
			breadcrumb: [link("/automations", "Automations"), link("/automations/new", "New automation")],
		})
		if (seed !== null) {
			return h.div.children(
				header,
				h.div.children(
					h.p.attrs(sx(ui.hint)).children("Review the Automation settings before creating it."),
					AutomationForm(h, {
						key: selected ?? seed.draft.name,
						props: { initial: null, seed: null, recipe: seed },
					}),
				),
			)
		}
		if (selected === null) {
			return h.div.children(
				header,
				h.div.attrs(sx(styles.gallery)).children(
					creationRecipeIds.map((id) => {
						const { document, description, modelSpend } = creationRecipes[id]
						return h.article
							.key(id)
							.attrs(sx(styles.card))
							.children(
								h.h2.attrs(sx(ui.label)).children(document.name),
								h.p.attrs(sx(ui.body)).children(description),
								h.p.attrs(sx(ui.hint)).children(modelSpend),
								Button(h, { type: "button", variant: "outline" })
									.on("click", Message.Select({ id }))
									.children(`Choose ${document.name}`),
							)
					}),
				),
			)
		}
		const fields = requiredFields(selected)
		const { document, description, modelSpend } = creationRecipes[selected]
		return h.div.children(
			header,
			h.section.attrs(sx(styles.setup)).children(
				h.h2.attrs(sx(ui.label)).children(document.name),
				h.p.attrs(sx(ui.body)).children(description),
				h.p.attrs(sx(ui.hint)).children(modelSpend),
				fields.map((key, index) => {
					const fieldId = `workflow-recipe-input-${index}`
					const kind = workspaceFields[key]
					const value = values[key] ?? ""
					return Field(h, { id: fieldId, label: recipeInputs[key] }, (attrs) => [
						Input(h)
							.attrs({ ...attrs, required: "" })
							.value(value)
							.on("input", ({ value }) => Message.Input({ key, value })),
						kind === undefined
							? null
							: FindWorkspace(h, {
									key,
									props: { kind, selected: value, fieldId, browse: true },
									onEmit: { Selected: ({ id }) => Message.Input({ key, value: id }) },
									fallback: (result) => loadingPart(h, result, "resource picker"),
								}),
					])
				}),
				fields.includes("vcrd_recipe")
					? WorkflowCredentialPicker(h, {
							key: selected,
							props: {
								field: "workflow-recipe",
								url: values[toolEndpoint] ?? "",
								fillExactUrl: true,
								busy: false,
								...(values.vlt_recipe && values.vcrd_recipe
									? {
											credential: {
												vault_id: values.vlt_recipe,
												credential_id: values.vcrd_recipe,
											},
										}
									: {}),
							},
							onEmit: {
								Changed: ({ credential, endpoint }) =>
									Message.VaultCredential({
										vault_id: credential?.vault_id ?? "",
										credential_id: credential?.credential_id ?? "",
										...(endpoint === undefined ? {} : { endpoint }),
									}),
							},
						})
					: null,
				needsDecisionCredential(selected)
					? workflowDecisionCredential(
							h,
							"workflow-recipe-credential",
							credential === "" ? undefined : credential,
							(valueOf(h.queries.credentials) ?? []).filter(({ provider }) =>
								isDecisionCredentialProvider(provider),
							),
							false,
							(value) => Message.Credential({ value: value ?? "" }),
						)
					: null,
				invalid ? Callout(h, "error", ["Check the resource IDs and use public HTTPS URLs."]) : null,
				h.div.attrs(sx(styles.controls)).children(
					Button(h, { type: "button", variant: "outline" })
						.on("click", Message.Back())
						.children("All recipes"),
					Button(h, { type: "button" })
						.disabled(fields.some((key) => !values[key]?.trim()))
						.on("click", Message.Prepare())
						.children("Use recipe"),
				),
			),
		)
	},
})

export const AutomationRecipeGallery = RecipeGallery.pipe(
	Component.provide([AgentCredentials.layer]),
)
