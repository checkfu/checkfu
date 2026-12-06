import { CredentialHostsInput } from "@checkfu/sdk/CredentialTarget"
import { TOKEN_PLACEHOLDER } from "@checkfu/sdk/CredentialTargetUrl"
import { MachineCredentialEnv } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Option, Redacted, Schema } from "effect"
import { mcpConnectors } from "../mcp-connectors.ts"
import { newIdempotencyKey } from "../api.ts"
import { SecretField, styles } from "./VaultControls.ts"
import { CredentialDraft, draftTarget, Outcome, WriteVault } from "./VaultData.ts"

const Fields = Schema.Struct({
	scope: Schema.Literals(["exact", "prefix", "environment"]),
	name: Schema.String,
	variable: Schema.String,
	server: Schema.String,
	targets: Schema.String,
	send: Schema.Literals(["header", "basic"]),
	headerName: Schema.String,
	headerValue: Schema.String,
	username: Schema.String,
	password: Schema.String,
})
type Fields = typeof Fields.Type

const secretField = "vault-new-token"

const initial: Fields = {
	scope: "exact",
	name: "",
	variable: "",
	server: "",
	targets: "",
	send: "header",
	headerName: "Authorization",
	headerValue: `Bearer ${TOKEN_PLACEHOLDER}`,
	username: TOKEN_PLACEHOLDER,
	password: "X",
}

const targetsOf = (source: string) =>
	source
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")
const bearerConnectors = mcpConnectors.filter(([, { mcp }]) => mcp.auth.includes("bearer"))
const validVariable = Schema.is(MachineCredentialEnv)
const decodeHosts = Schema.decodeUnknownOption(CredentialHostsInput)

const buildDraft = (fields: Fields) => {
	const name = fields.name.trim() || null
	if (fields.scope === "exact") {
		const server = fields.server.trim()
		return server === "" ? undefined : CredentialDraft.Exact({ server, name })
	}
	const targets = targetsOf(fields.targets)
	const headerName = fields.headerName.trim()
	if (targets.length === 0 || (fields.send === "header" && headerName === "")) {
		return undefined
	}
	const send =
		fields.send === "header"
			? { type: "header" as const, name: headerName, value: fields.headerValue }
			: { type: "basic" as const, username: fields.username, password: fields.password }
	if (fields.scope === "prefix") {
		return CredentialDraft.Prefix({ targets, name, send })
	}
	const variable = fields.variable.trim()
	const hosts = decodeHosts(targets)
	return validVariable(variable) && Option.isSome(hosts)
		? CredentialDraft.EnvironmentVariable({ variable, hosts: hosts.value, name, send })
		: undefined
}

const Message = UiSchema.TaggedEnum({
	ChangedScope: { value: Fields.fields.scope },
	ChangedSend: { value: Fields.fields.send },
	ChangedField: {
		key: Schema.Literals([
			"name",
			"variable",
			"server",
			"targets",
			"headerName",
			"headerValue",
			"username",
			"password",
		]),
		value: Schema.String,
	},
	EditedToken: { filled: Schema.Boolean },
	Submitted: { token: Schema.Redacted(Schema.String) },
	Updated: { result: Outcome },
})
const Events = UiSchema.TaggedEnum({ ChangedVault: {} })
const Attempt = Schema.Struct({
	fingerprint: Schema.String,
	key: Schema.String,
	target: Schema.String,
})
const cleared = (fields: Fields) => ({ ...fields, name: "", variable: "", server: "", targets: "" })

const basicLabel = (label: string, value: string) =>
	value.includes(TOKEN_PLACEHOLDER) ? label : `${label} (not secret, stored as shown)`

export const VaultCredentialForm = Html.component({
	name: "VaultCredentialForm",
	props: Schema.Struct({
		vaultId: Schema.String,
		initialConnector: Schema.optionalKey(Schema.String),
		initialServer: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		fields: Fields,
		attempt: Schema.NullOr(Attempt),
		uncertain: Schema.Array(Schema.String),
		error: Schema.NullOr(Schema.String),
		filled: Schema.Boolean,
		saving: Schema.Boolean,
		tokenEdits: Schema.Int,
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: ({ props }) => ({
			fields: {
				...initial,
				server:
					bearerConnectors.find(([id]) => id === props.initialConnector)?.[1].mcp.url ??
					props.initialServer ??
					"",
			},
			attempt: null,
			uncertain: [],
			error: null,
			filled: false,
			saving: false,
			tokenEdits: 0,
		}),
		update: {
			ChangedScope: ($, { value }) => $.evolve({ fields: { ...$.model.fields, scope: value } }),
			ChangedSend: ($, { value }) => $.evolve({ fields: { ...$.model.fields, send: value } }),
			ChangedField: ($, { key, value }) =>
				$.evolve({ fields: { ...$.model.fields, [key]: value } }),
			EditedToken: ($, { filled }) => $.evolve({ filled, tokenEdits: $.model.tokenEdits + 1 }),
			Submitted: ($, { token }) => {
				const { fields, saving, tokenEdits, attempt, uncertain } = $.model
				if (saving || Redacted.value(token) === "") {
					return $.model
				}
				const draft = buildDraft(fields)
				if (draft === undefined) {
					return $.model
				}
				const fingerprint = JSON.stringify({ draft, tokenEdits })
				const key = attempt?.fingerprint === fingerprint ? attempt.key : newIdempotencyKey()
				const target = draftTarget(draft)
				return $.evolve({ saving: true, error: null, attempt: { key, target, fingerprint } }).run(
					WriteVault.make({
						vaultId: $.props.vaultId,
						secretField,
						action: {
							_tag: "CreateCredential",
							draft,
							token,
							key,
							earlierUncertain: uncertain.includes(target),
						},
					}).pipe(Command.map((result) => Message.Updated({ result }))),
				)
			},
			Updated: ($, { result }) => {
				const { fields, attempt, uncertain } = $.model
				switch (result._tag) {
					case "Completed":
						return $.evolve({
							fields: cleared(fields),
							saving: false,
							filled: false,
							attempt: null,
							uncertain: uncertain.filter((target) => target !== attempt?.target),
						}).emit(Events.ChangedVault())
					case "Failed":
						return $.evolve({
							saving: false,
							error: result.signedOut ? null : result.message,
							uncertain:
								result.uncertain && attempt !== null && !uncertain.includes(attempt.target)
									? [...uncertain, attempt.target]
									: uncertain,
						}).emit(Events.ChangedVault())
					default:
						return $.model
				}
			},
		},
		view: (h, { fields, saving, error, filled }) => {
			const connector = bearerConnectors.find(([, { mcp }]) => mcp.url === fields.server)
			const environment = fields.scope === "environment"
			const invalidHosts =
				environment &&
				fields.targets.trim() !== "" &&
				Option.isNone(decodeHosts(targetsOf(fields.targets)))
			const blocked = saving
			const field = (
				key:
					| "name"
					| "variable"
					| "server"
					| "headerName"
					| "headerValue"
					| "username"
					| "password",
				label: string,
				options: { description?: string; error?: string; required?: boolean; url?: boolean } = {},
			) =>
				Field(
					h,
					{
						id: `vault-new-${key}`,
						label,
						...(options.description === undefined ? {} : { description: options.description }),
						...(options.error === undefined ? {} : { error: options.error }),
					},
					(attrs) => [
						Input(h, {
							...(key === "name" ? {} : { style: ui.code }),
							invalid: options.error !== undefined,
						})
							.attrs({
								...attrs,
								required: options.required === true ? "" : undefined,
								type: options.url === true ? "url" : "text",
								placeholder: options.url === true ? "https://mcp.example.com/mcp" : undefined,
							})
							.value(fields[key])
							.on("input", ({ value }) => Message.ChangedField({ key, value })),
					],
				)
			return h.form
				.attrs(sx(styles.form))
				.on("submit", ({ fields }) =>
					Message.Submitted({
						token: Redacted.make(fields.token ?? ""),
					}),
				)
				.children(
					h.fieldset
						.attrs(sx(styles.fields))
						.disabled(blocked)
						.children(
							h.h3.attrs(sx(ui.label)).children("Add a credential"),
							field("name", "Name"),
							Field(h, { id: "vault-new-scope", label: "Credential type" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(fields.scope)
									.on("change", ({ value }) =>
										Message.ChangedScope({
											value: value === "prefix" || value === "environment" ? value : "exact",
										}),
									)
									.children(
										h.option.attr("value", "exact").children("Exact MCP server URL"),
										h.option.attr("value", "prefix").children("MCP server URL prefixes"),
										h.option.attr("value", "environment").children("Environment variable"),
									),
							]),
							fields.scope === "exact"
								? [
										Field(h, { id: "vault-new-connector", label: "Connector" }, (attrs) => [
											Select(h)
												.attrs(attrs)
												.value(connector?.[0] ?? "")
												.on("change", ({ value }) =>
													Message.ChangedField({
														key: "server",
														value: bearerConnectors.find(([id]) => id === value)?.[1].mcp.url ?? "",
													}),
												)
												.children(
													h.option.attr("value", "").children("Custom MCP server"),
													bearerConnectors.map(([id, entry]) =>
														h.option.key(id).attr("value", id).children(entry.name),
													),
												),
										]),
										field("server", "MCP server URL", {
											url: true,
											required: true,
											description:
												"The token is only ever sent to this URL. A vault holds one credential per server.",
										}),
									]
								: [
										environment
											? field("variable", "Variable name", {
													required: true,
													description:
														"For example, API_TOKEN. Sessions using this vault get a placeholder in this variable.",
													...(fields.variable.trim() !== "" &&
													!validVariable(fields.variable.trim())
														? {
																error:
																	"Choose an available name using capitals, digits and underscores.",
															}
														: {}),
												})
											: null,
										Field(
											h,
											{
												id: "vault-new-targets",
												label: environment ? "Allowed hosts" : "Send to",
												description: environment
													? "Enter up to 8 hosts, one per line. The token is sent only to these hosts over HTTPS."
													: "Enter up to 8 HTTPS prefixes, one per line. Select this credential for a named MCP server. Requests must match the origin and path prefix.",
												...(invalidHosts
													? { error: "Enter distinct host names, without a scheme or path." }
													: {}),
											},
											(attrs) => [
												Textarea(h, { style: ui.code, invalid: invalidHosts })
													.attrs({
														...attrs,
														required: "",
														rows: "3",
														placeholder: environment
															? "api.example.com"
															: "https://api.example.com",
													})
													.value(fields.targets)
													.on("input", ({ value }) =>
														Message.ChangedField({ key: "targets", value }),
													),
											],
										),
										Field(h, { id: "vault-new-send", label: "Send it as" }, (attrs) => [
											Select(h)
												.attrs(attrs)
												.value(fields.send)
												.on("change", ({ value }) =>
													Message.ChangedSend({ value: value === "basic" ? "basic" : "header" }),
												)
												.children(
													h.option.attr("value", "header").children("A request header"),
													h.option.attr("value", "basic").children("HTTP Basic auth"),
												),
										]),
										...(fields.send === "header"
											? [
													field("headerName", "Header name", { required: true }),
													field("headerValue", "Header value", {
														required: true,
														description: `${TOKEN_PLACEHOLDER} is replaced with the token.`,
													}),
												]
											: [
													h.p
														.attrs(sx(ui.caption))
														.children(
															`Put ${TOKEN_PLACEHOLDER} in exactly one of the two. The token is the only secret: the other value is stored and shown as written.`,
														),
													field("username", basicLabel("Username", fields.username)),
													field("password", basicLabel("Password", fields.password)),
												]),
									],
							SecretField(h, {
								id: secretField,
								label: "Token",
								change: (filled) => Message.EditedToken({ filled }),
							}),
							error === null ? null : Callout(h, "error", [error]),
							Button(h, { type: "submit" })
								.disabled(blocked || !filled || buildDraft(fields) === undefined)
								.children("Save credential"),
						),
				)
		},
	})
	.pipe(Component.provide([WriteVault.layer]))
