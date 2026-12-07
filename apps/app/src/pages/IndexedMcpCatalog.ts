import { indexedConnectors } from "@checkfu/integrations/index"
import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { actionLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"

const styles = stylex.create({
	section: { display: "grid", gap: space.md },
	heading: { display: "grid", gap: space.xs },
	list: {
		listStyle: "none",
		margin: 0,
		padding: 0,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
	},
	item: {
		display: "flex",
		flexWrap: "wrap",
		justifyContent: "space-between",
		alignItems: "center",
		gap: space.sm,
		padding: space.md,
		borderBottomWidth: 1,
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
		":last-child": { borderBottomWidth: 0 },
	},
	details: { minWidth: 0, display: "grid", gap: space.xs, overflowWrap: "anywhere" },
	more: { justifySelf: "start" },
})

const labels = {
	client_id_document: "OAuth client document",
	dynamic: "Dynamic OAuth registration",
	preregistered: "Registered OAuth app",
	key: "API key",
	none: "No credential advertised",
} as const

const activeServers = indexedConnectors
	.filter(({ status }) => status === "active")
	.toSorted((left, right) => left.name.localeCompare(right.name))

const pageSize = 25
const Message = UiSchema.TaggedEnum({ More: {}, Navigate: { href: Schema.String } })

export const IndexedMcpCatalog = Html.component({
	name: "IndexedMcpCatalog",
	props: Schema.Struct({ query: Schema.String }),
	model: Schema.Int,
	message: Message,
	restore: false,
}).make({
	init: () => pageSize,
	update: {
		More: ($) => $.model + pageSize,
		Navigate: ($, { href }) => $.run(Navigate.make({ href })),
	},
	view: (h, limit) => {
		const query = h.props.query
		const matches = activeServers.filter(({ name, domain }) =>
			`${name} ${domain}`.toLowerCase().includes(query),
		)
		return h.section
			.attrs({ "aria-labelledby": "indexed-mcp-heading", ...sx(styles.section) })
			.children(
				h.div
					.attrs(sx(styles.heading))
					.children(
						h.h2
							.attr("id", "indexed-mcp-heading")
							.attrs(sx(ui.label))
							.children("Indexed MCP servers"),
						h.p.attrs(sx(ui.hint)).children("Checkfu hasn’t reviewed these servers."),
					),
				matches.length === 0
					? h.p
							.attrs({ role: "status", ...sx(ui.hint) })
							.children("No indexed servers match your search.")
					: h.ul.attrs(sx(styles.list)).children(
							matches.slice(0, limit).map(({ url, name, domain, registration, checked }) => {
								const href = hrefWith("/agents/new", { server: url })
								return h.li
									.key(url)
									.attrs(sx(styles.item))
									.children(
										h.div
											.attrs(sx(styles.details))
											.children(
												h.h3.attrs(sx(ui.label)).children(name),
												h.p
													.attrs(sx(ui.hint))
													.children(
														domain,
														" · ",
														labels[registration],
														" · Checked ",
														h.time.attr("datetime", checked).children(checked),
													),
											),
										actionLink(h, href, Message.Navigate({ href }), "outline")
											.attr("aria-label", `Use ${name} in a new agent`)
											.children("Use in new agent"),
									)
							}),
						),
				matches.length > limit
					? Button(h, { variant: "outline", size: "sm", style: styles.more })
							.on("click", Message.More())
							.children("Show more")
					: null,
			)
	},
})
