import { PageHeader } from "@checkfu/ui/collection"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { agentStyles } from "../agent-styles.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const AgentForm = Component.lazy("NewAgentForm", () =>
	import("./AgentForm.ts").then(({ AgentForm }) => AgentForm),
)

const Message = UiSchema.TaggedEnum({ Back: {}, Created: { id: Schema.String } })
type Message = typeof Message.Type

export const NewAgent = Html.component({
	name: "NewAgent",
	model: Schema.Null,
	message: Message,
	restore: false,
}).make({
	init: () => null,
	update: {
		Back: ($) => $.run(Navigate.make({ href: "/agents" })),
		Created: ($, { id }) => $.run(Navigate.make({ href: `/agents/${encodeURIComponent(id)}` })),
	},
	view: (h) =>
		h.div.attrs(sx(agentStyles.root)).children(
			PageHeader(h, {
				title: "New agent",
				breadcrumb: [routeLink<Message>(h, "/agents", Message.Back()).children("Agents")],
			}),
			AgentForm(h, {
				props: { current: null },
				onEmit: { Saved: Message.Created, Cancelled: () => Message.Back() },
				fallback: (result) =>
					h.p
						.attr("role", result._tag === "Failure" ? "alert" : "status")
						.children(result._tag === "Failure" ? "Could not load the editor." : "Loading editor…"),
			}),
		),
})
