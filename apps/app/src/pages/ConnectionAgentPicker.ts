import { Button, ButtonLink, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AgentConnection, agentConnectionPath } from "../agent-connection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { styles } from "../effect-ui/VaultControls.ts"
import { ListWorkspaceItems, ReloadWorkspaceItems } from "../effect-ui/WorkspaceData.ts"

const Message = UiSchema.TaggedEnum({
	Selected: { id: Schema.String },
	More: {},
	Retry: {},
})

export const ConnectionAgentPicker = Html.component({
	name: "ConnectionAgentPicker",
	props: Schema.Struct({ connection: AgentConnection, label: Schema.String }),
	model: Schema.String,
	message: Message,
	restore: false,
	queries: {
		agents: {
			query: ListWorkspaceItems,
			args: () => ({ kind: "agents" as const }),
		},
	},
})
	.make({
		init: () => "",
		update: {
			Selected: (_, { id }) => id,
			More: ($) => $.loadMore("agents"),
			Retry: ($) => $.run(ReloadWorkspaceItems.make({ kind: "agents" })),
		},
		view: (h, id) => {
			const { connection, label } = h.props
			const { agents } = h.queries
			const listing = valueOf(agents)
			const available = listing?.items.filter(({ archived }) => !archived) ?? []
			const selected = available.find((agent) => agent.id === id)
			return h.div.attrs(sx(styles.section)).children(
				h.p.attrs(sx(ui.controlHint)).children(label),
				h.code.attrs(sx(ui.codeSmall, ui.breakAnywhere)).children(connection.server_url),
				ButtonLink(h, agentConnectionPath(connection), { size: "sm" }).children(
					"Create a new Agent",
				),
				Field(h, { id: "connection-handoff-agent", label: "Existing Agent" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.disabled(available.length === 0)
						.value(id)
						.on("change", ({ value }) => Message.Selected({ id: value }))
						.children(
							h.option
								.attr("value", "")
								.children(agents.waiting ? "Loading Agents…" : "Choose an Agent"),
							available.map(({ id, name, version }) =>
								h.option
									.key(id)
									.attr("value", id)
									.children(version === null ? name : `${name} · v${version}`),
							),
						),
				]),
				selected !== undefined &&
					ButtonLink(h, agentConnectionPath(connection, selected.id), {
						size: "sm",
						variant: "outline",
					}).children("Open Agent setup"),
				errorOf(agents) !== undefined &&
					Button(h, { size: "sm", variant: "outline" })
						.on("click", Message.Retry())
						.children("Retry loading Agents"),
				listing !== undefined &&
					listing.more._tag !== "End" &&
					Button(h, { size: "sm", variant: "ghost" })
						.disabled(agents.waiting || listing.more._tag === "Loading")
						.on("click", Message.More())
						.children("Load more Agents"),
			)
		},
	})
	.pipe(Component.provide([ListWorkspaceItems.layer, ReloadWorkspaceItems.layer]))
