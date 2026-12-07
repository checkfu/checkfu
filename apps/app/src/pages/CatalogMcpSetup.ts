import { mcpSetup, mcpSetupUrl } from "@checkfu/integrations/mcp-setup"
import type { McpSetup, McpSetupAuthentication } from "@checkfu/integrations/mcp-setup"
import { isPublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { PageHeader } from "@checkfu/ui/collection"
import { Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"

const Message = UiSchema.TaggedEnum({
	Edited: { id: Schema.String, value: Schema.String },
	Navigate: { href: Schema.String },
})
type Message = typeof Message.Type
type AddressSetting = McpSetup["settings"][number]
const styles = stylex.create({
	setup: { display: "grid", gap: space.lg, maxWidth: "42rem" },
})

function publicAddress(id: string, setup: McpSetup, settings: Readonly<Record<string, string>>) {
	if (setup.settings.some(({ secret }) => secret === true)) {
		return null
	}
	try {
		const address = mcpSetupUrl(id, settings)
		return isPublicHttpsWebhookUrl(address) ? address : null
	} catch {
		return null
	}
}

function settingField(
	h: Html.H<Message>,
	{ id, label, help, choices, placeholder }: AddressSetting,
	value: string,
): View.Content<Message> {
	return Field(
		h,
		{ id: `catalog-mcp-${id}`, label, ...(help === undefined ? {} : { hint: help }) },
		(attrs) => {
			if (choices === undefined) {
				return [
					Input(h)
						.attrs({ ...attrs, placeholder })
						.value(value)
						.on("input", ({ value }) => Message.Edited({ id, value })),
				]
			}
			return [
				Select(h)
					.attrs(attrs)
					.value(value)
					.on("change", ({ value }) => Message.Edited({ id, value }))
					.children(
						h.option.attr("value", "").children("Select an option"),
						choices.map(({ value, label }) =>
							h.option.key(value).attr("value", value).children(label),
						),
					),
			]
		},
	).key(id)
}

function authenticationHint(
	h: Html.H<Message>,
	method: McpSetupAuthentication,
): View.Content<Message> {
	switch (method.kind) {
		case "oauth":
			return h.span.children(method.label, " through OAuth.")
		case "header":
			return h.span.children(
				"Scope the Vault credential to this MCP address. Set ",
				h.code.children(method.header),
				" to ",
				h.code.children(method.format === "bearer" ? "Bearer {token}" : "{token}"),
				".",
			)
		case "basic":
			return h.span.children("Use HTTP Basic auth in Vault for ", method.label, ".")
		case "manual":
			return h.span.children("Use the vendor’s setup instructions for ", method.label, ".")
	}
}

export const CatalogMcpSetup = Html.component({
	name: "CatalogMcpSetup",
	props: Schema.Struct({ id: Schema.String, back: Schema.String }),
	model: Schema.Record(Schema.String, Schema.String),
	message: Message,
	restore: false,
}).make({
	init: ({ props }) =>
		Object.fromEntries(
			(mcpSetup(props.id)?.settings ?? []).map(({ id, default: value }) => [id, value ?? ""]),
		),
	update: {
		Edited: ($, { id, value }) => ({ ...$.model, [id]: value }),
		Navigate: ($, { href }) => $.run(Navigate.make({ href })),
	},
	view: (h, values) => {
		const { id, back } = h.props
		const connector = mcpSetup(id)
		const backLink = routeLink(h, back, Message.Navigate({ href: back })).children(
			"Integration catalog",
		)
		if (connector === undefined) {
			return h.section.children(
				PageHeader(h, {
					title: "MCP connector unavailable",
					breadcrumb: [backLink],
				}),
			)
		}
		const { settings, authentication } = connector
		const address = publicAddress(id, connector, values)
		const href = address === null ? null : hrefWith("/agents/new", { server: address })
		return h.section.attrs(sx(styles.setup)).children(
			PageHeader(h, { title: `${connector.name} MCP`, breadcrumb: [backLink] }),
			settings
				.filter(({ secret }) => secret !== true)
				.map((setting) => settingField(h, setting, values[setting.id] ?? "")),
			authentication.length > 0
				? h.ul.attr("aria-label", "MCP authentication").children(
						authentication.map((method, position) => {
							const steps = method.kind === "oauth" ? method.clientSetup : undefined
							return h.li
								.key(String(position))
								.children(
									authenticationHint(h, method),
									method.permissions === undefined
										? null
										: h.p.attrs(sx(ui.hint)).children(method.permissions),
									steps === undefined
										? null
										: h.ol.children(
												steps.map((step, index) =>
													h.li
														.key(String(index))
														.children(
															step.replaceAll(
																"{redirect_url}",
																"the callback URL shown in the connection form",
															),
														),
												),
											),
								)
						}),
					)
				: null,
			href === null
				? h.p.attr("role", "status").children("Enter an allowed public HTTPS MCP address.")
				: h.div.children(
						actionLink(h, href, Message.Navigate({ href }), "outline").children("Use in new agent"),
					),
		)
	},
})
