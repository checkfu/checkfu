import { schemaChild } from "@checkfu/authoring/openapi"
import { resolveWorkflowToolUrl } from "@checkfu/domain/Automation/Graph"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import {
	AutomationArgumentType,
	AutomationToolNode,
	matchesAutomationArgumentTypes,
	OpenApiBaseUrl,
	WorkflowToolUrl,
} from "@checkfu/sdk/Schemas"
import { Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { font } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { vaultCredentialPath } from "../effect-ui/Navigation.ts"
import { ConnectionCheck, mcpArgumentProperties } from "./ConnectionCheck.ts"
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker.ts"
import {
	setArgument,
	workflowArgumentFields,
	workflowSampleArgument,
} from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"
import {
	ToolRetryFields,
	workflowRetrySettings,
	workflowToolRetryFields,
} from "./WorkflowRetryFields.ts"

type ToolNode = typeof AutomationToolNode.Encoded
type McpTarget = Extract<ToolNode["target"], { type: "mcp" }>
export type McpNode = Omit<ToolNode, "target"> & { readonly target: McpTarget }

export const McpDraft = Schema.Struct({
	...ToolRetryFields,
	url: Schema.String,
	name: Schema.String,
	arguments: Schema.String,
	argumentFields: AutomationToolNode.fields.argument_fields,
	credential: Schema.NullOr(
		Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String }),
	),
})
export type McpDraft = typeof McpDraft.Type
export const emptyMcpDraft: McpDraft = { url: "", name: "", arguments: "{}", credential: null }
export const mcpDraftOf = (node: McpNode): McpDraft => ({
	...workflowRetrySettings(node),
	url: node.target.url,
	name: node.target.name,
	arguments: JSON.stringify(node.arguments, null, 2),
	...(node.argument_fields === undefined ? {} : { argumentFields: node.argument_fields }),
	credential: { vault_id: node.vault_id, credential_id: node.credential_id },
})

const publicUrl = Schema.is(OpenApiBaseUrl)
const validUrl = Schema.is(WorkflowToolUrl)
const validNode = Schema.is(AutomationToolNode)
const readArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

export function mcpNodeOf(draft: McpDraft): McpNode | undefined {
	const { credential } = draft
	const args = readArguments(draft.arguments)
	if (credential === null || args._tag === "None") {
		return undefined
	}
	const node = {
		type: "tool",
		target: { type: "mcp", url: draft.url.trim(), name: draft.name.trim() },
		...credential,
		arguments: args.value,
		...(draft.argumentFields === undefined ? {} : { argument_fields: draft.argumentFields }),
		...workflowRetrySettings(draft),
		then: { out: null, error: null },
	} as const
	return validNode(node) ? node : undefined
}

const styles = stylex.create({ source: { fontFamily: font.mono } })

const isArgumentType = Schema.is(AutomationArgumentType)
const argumentFieldsOf = (inputSchema: Schema.JsonObject | undefined) =>
	Object.fromEntries(
		mcpArgumentProperties(inputSchema)
			.filter(([name]) => name.length > 0 && name.length <= 256)
			.map(([name, property]) => {
				const type = schemaChild(property, "type")
				const candidates = Array.isArray(type) ? type : [type]
				return [name, [...new Set(candidates.filter(isArgumentType))]]
			}),
	)

function mcpArgumentMappings<M>(
	h: Html.H<M>,
	field: string,
	draft: McpDraft,
	args: Schema.JsonObject,
	samples: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	update: (draft: McpDraft) => M,
) {
	const properties = Object.entries(draft.argumentFields ?? {})
	if (properties.length === 0) {
		return null
	}
	if (samples.length === 0) {
		return h.p
			.attrs(sx(ui.controlHint))
			.children("Load a sample delivery or earlier step output in Try it to map fields.")
	}
	return workflowArgumentFields(
		h,
		properties.map(([name, types]) => {
			const current = schemaChild(args, name)
			return workflowSampleArgument(h, {
				id: `${field}-map-${encodeURIComponent(name.toWellFormed())}`,
				label: `Map ${name}`,
				current,
				samples: samples.filter(
					({ path, value }) =>
						current === `{{${path}}}` || matchesAutomationArgumentTypes(value, types),
				),
				busy,
				edit: (reference) =>
					update({
						...draft,
						arguments: JSON.stringify(setArgument(args, name, reference), null, 2),
					}),
			})
		}),
	)
}

export function workflowMcpFields<M>(
	h: Html.H<M>,
	field: string,
	draft: McpDraft,
	busy: boolean,
	update: (draft: McpDraft) => M,
	showArguments = true,
	samples: ReadonlyArray<WorkflowSampleField> = [],
	connections?: AutomationGraph["connections"],
) {
	const endpoint = draft.url.trim()
	const destination = resolveWorkflowToolUrl(endpoint, connections)
	const credential = draft.credential
	const canList = publicUrl(destination) && credential !== null && !busy
	const urlError =
		destination === undefined
			? "Choose an existing named connection."
			: endpoint !== "" && !validUrl(endpoint)
				? "Enter a public HTTPS URL or a named connection."
				: undefined
	const args = readArguments(draft.arguments)
	const argsError = args._tag === "None"
	const { argumentFields: _argumentFields, ...withoutFields } = draft
	return [
		WorkflowCredentialPicker(h, {
			key: field,
			props: {
				field,
				url: destination ?? "",
				busy,
				fillExactUrl: endpoint === "",
				...(credential === null ? {} : { credential }),
			},
			onEmit: {
				Changed: ({ credential: next, endpoint: savedUrl }) => {
					const sameAccount =
						(savedUrl === undefined || savedUrl === endpoint) &&
						next?.credential_id === credential?.credential_id &&
						next?.vault_id === credential?.vault_id
					return update(
						sameAccount
							? { ...draft, url: savedUrl ?? draft.url, credential: next }
							: { ...withoutFields, url: savedUrl ?? draft.url, credential: next, name: "" },
					)
				},
			},
		}),
		Field(
			h,
			{
				id: `${field}-url`,
				label: "MCP server URL",
				description: "Enter an HTTPS URL or a named connection such as connection:tracker.",
				...(urlError === undefined ? {} : { error: urlError }),
			},
			(attrs) => [
				Input(h, { invalid: urlError !== undefined })
					.attrs({ ...attrs, inputmode: "url", autocapitalize: "off", spellcheck: "false" })
					.value(draft.url)
					.disabled(busy)
					.on("input", ({ value }) =>
						update(
							value.trim() === endpoint
								? { ...draft, url: value }
								: { ...withoutFields, url: value, name: "" },
						),
					),
			],
		),
		canList &&
			ConnectionCheck(h, {
				key: `${field}:${destination}:${credential.vault_id}:${credential.credential_id}`,
				props: {
					id: `${field}-tools`,
					label: "List tools using the selected credential.",
					connection: { ...credential, server_url: destination },
					reconnectHref: vaultCredentialPath(credential.vault_id, credential.credential_id),
					chooseTool: true,
					mapArguments: showArguments,
				},
				onEmit: {
					Selected: ({ name, inputSchema }) =>
						update({
							...(name === draft.name ? draft : withoutFields),
							name,
							...(inputSchema === undefined
								? {}
								: { argumentFields: argumentFieldsOf(inputSchema) }),
						}),
				},
			}),
		Field(h, { id: `${field}-name`, label: "Tool name" }, (attrs) => [
			Input(h)
				.attrs({ ...attrs, maxlength: "256", spellcheck: "false", autocapitalize: "off" })
				.value(draft.name)
				.disabled(busy)
				.on("input", ({ value }) =>
					update({ ...(value.trim() === draft.name.trim() ? draft : withoutFields), name: value }),
				),
		]),
		showArguments
			? Field(
					h,
					{
						id: `${field}-arguments`,
						label: "Tool arguments",
						description:
							"A JSON object. Use templates inside string values to pass data from the run.",
						...(argsError ? { error: "Enter a JSON object for the tool arguments." } : {}),
					},
					(attrs) => [
						Textarea(h, { invalid: argsError, style: styles.source })
							.attrs({ ...attrs, rows: "4", spellcheck: "false", autocapitalize: "off" })
							.value(draft.arguments)
							.disabled(busy)
							.on("input", ({ value }) => update({ ...draft, arguments: value })),
					],
				)
			: null,
		showArguments &&
			args._tag === "Some" &&
			mcpArgumentMappings(h, field, draft, args.value, samples, busy, update),
		...(showArguments
			? workflowToolRetryFields(
					h,
					field,
					draft,
					busy,
					({ idempotent: _repeatable, retry: _retry, ...other }, settings) =>
						update({ ...other, ...settings }),
				)
			: []),
	]
}
