import { PageHeader } from "@checkfu/ui/compact-page-header"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { agentStyles } from "../agent-styles.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const AgentForm = Component.lazy("NewAgentForm", () =>
	import("./AgentForm.ts").then(({ AgentForm }) => AgentForm),
)

const ConnectionEditor = Component.lazy("AgentConnectionEditor", () =>
	import("./AgentConnectionEditor.ts").then(({ AgentConnectionEditor }) => AgentConnectionEditor),
)
const Message = UiSchema.TaggedEnum({
	Back: {},
	Created: { id: Schema.String },
	ChangedCreate: { pending: Schema.Boolean },
})
const Events = UiSchema.TaggedEnum({ ChangedCreate: { pending: Schema.Boolean } })
type Message = typeof Message.Type

export const NewAgent = Html.component({
	name: "NewAgent",
	props: Schema.Struct({
		connection: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => null,
	update: {
		Back: ($) => $.run(Navigate.make({ href: "/agents" })),
		Created: ($, { id }) => $.run(Navigate.make({ href: `/agents/${encodeURIComponent(id)}` })),
		ChangedCreate: ($, { pending }) => $.emit(Events.ChangedCreate({ pending })),
	},
	view: (h) => {
		const Editor = h.props.connection === undefined ? AgentForm : ConnectionEditor
		return h.div.attrs(sx(agentStyles.root)).children(
			PageHeader(h, {
				title: "New agent",
				breadcrumb: [routeLink<Message>(h, "/agents", Message.Back()).children("Agents")],
			}),
			Editor(h, {
				key: h.props.connection ?? h.props.server ?? "",
				props:
					h.props.connection === undefined
						? {
								current: null,
								...(h.props.server === undefined
									? { retainCreateDraft: true }
									: { initialServer: h.props.server }),
							}
						: { current: null, connection: h.props.connection },
				onEmit: {
					Saved: Message.Created,
					Cancelled: () => Message.Back(),
					ChangedCreate: Message.ChangedCreate,
					ChangedEdit: () => undefined,
					ReviewNavigation: () => undefined,
				},
				fallback: (result) =>
					h.p
						.attr("role", result._tag === "Failure" ? "alert" : "status")
						.children(result._tag === "Failure" ? "Could not load the editor." : "Loading editor…"),
			}),
		)
	},
})
