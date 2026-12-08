import { AutomationToolNode, OpenApiBaseUrl, WorkflowToolUrl } from "@checkfu/sdk/Schemas"
import { Field, Input, Textarea } from "@checkfu/ui/controls"
import { font } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { vaultCredentialPath } from "../effect-ui/Navigation.ts"
import { ConnectionCheck } from "./ConnectionCheck.ts"
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker.ts"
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
		...workflowRetrySettings(draft),
		then: { out: null, error: null },
	} as const
	return validNode(node) ? node : undefined
}

const styles = stylex.create({ source: { fontFamily: font.mono } })

export function workflowMcpFields<M>(
	h: Html.H<M>,
	field: string,
	draft: McpDraft,
	busy: boolean,
	update: (draft: McpDraft) => M,
	showArguments = true,
) {
	const endpoint = draft.url.trim()
	const credential = draft.credential
	const canList = publicUrl(endpoint) && credential !== null && !busy
	const urlError = endpoint !== "" && !validUrl(endpoint)
	const argsError = readArguments(draft.arguments)._tag === "None"
	return [
		WorkflowCredentialPicker(h, {
			key: field,
			props: {
				field,
				url: endpoint.startsWith("connection:") ? "" : draft.url,
				busy,
				fillExactUrl: true,
				...(credential === null ? {} : { credential }),
			},
			onEmit: {
				Changed: ({ credential: next, endpoint: savedUrl }) =>
					update({
						...draft,
						url: savedUrl ?? draft.url,
						credential: next,
						name:
							savedUrl === undefined &&
							next?.credential_id === credential?.credential_id &&
							next?.vault_id === credential?.vault_id
								? draft.name
								: "",
					}),
			},
		}),
		Field(
			h,
			{
				id: `${field}-url`,
				label: "MCP server URL",
				description: "Enter an HTTPS URL or a named connection such as connection:tracker.",
				...(urlError ? { error: "Enter a public HTTPS URL or a named connection." } : {}),
			},
			(attrs) => [
				Input(h, { invalid: urlError })
					.attrs({ ...attrs, inputmode: "url", autocapitalize: "off", spellcheck: "false" })
					.value(draft.url)
					.disabled(busy)
					.on("input", ({ value }) =>
						update({ ...draft, url: value, name: value.trim() === endpoint ? draft.name : "" }),
					),
			],
		),
		canList &&
			ConnectionCheck(h, {
				key: `${field}:${endpoint}:${credential.vault_id}:${credential.credential_id}`,
				props: {
					id: `${field}-tools`,
					label: "List tools using the selected credential.",
					connection: { ...credential, server_url: endpoint },
					reconnectHref: vaultCredentialPath(credential.vault_id, credential.credential_id),
					chooseTool: true,
				},
				onEmit: { Selected: ({ name }) => update({ ...draft, name }) },
			}),
		Field(h, { id: `${field}-name`, label: "Tool name" }, (attrs) => [
			Input(h)
				.attrs({ ...attrs, maxlength: "256", spellcheck: "false", autocapitalize: "off" })
				.value(draft.name)
				.disabled(busy)
				.on("input", ({ value }) => update({ ...draft, name: value })),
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
