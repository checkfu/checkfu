import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { catalogQueries } from "../effect-ui/catalog-queries.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { Catalog } from "./Catalog.ts"

const styles = stylex.create({ root: { display: "contents" } })

const Message = UiSchema.TaggedEnum({ OpenedModels: {} })

// Provider keys and default models have a page of their own; an address that names them here goes there.
const modelsAddress = (provider: string | undefined) => {
	const hash = typeof window === "undefined" ? "" : window.location.hash
	const named = hash === "#provider-credentials" || hash === "#workspace-default-models"
	return named || provider !== undefined ? hrefWith("/models", { provider }) + hash : undefined
}

export const VaultsIndex = Html.component({
	name: "VaultsIndex",
	props: Schema.Struct({
		page: Schema.optionalKey(Schema.String),
		include_archived: Schema.optionalKey(Schema.String),
		connector: Schema.optionalKey(Schema.String),
		provider: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({}),
	message: Message,
	restore: false,
})
	.make({
		init: ($) => {
			const { connector, provider } = $.props
			const href = mcpConnector(connector) === undefined ? modelsAddress(provider) : undefined
			return href === undefined ? $.set({}) : $.set({}).run(Navigate.make({ href, replace: true }))
		},
		update: { OpenedModels: ($) => $.run(Navigate.make({ href: "/models" })) },
		view: (h) => {
			const { page, connector, include_archived } = h.props
			const entry = mcpConnector(connector)
			return h.div.attrs(sx(styles.root)).children(
				Catalog(h, {
					props: {
						kind: "vaults",
						...(page === undefined ? {} : { page }),
						...(entry === undefined && include_archived === "true" ? { include_archived } : {}),
						...(connector === undefined || entry === undefined ? {} : { connector }),
					},
				}),
				entry === undefined &&
					h.p
						.attrs(sx(ui.hint))
						.children(
							"Model provider keys and default models are on the ",
							routeLink(h, "/models", Message.OpenedModels())
								.attrs(sx(ui.underlined))
								.children("Models page"),
							".",
						),
			)
		},
	})
	.pipe(Component.provide(catalogQueries()))
