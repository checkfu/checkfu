import { PageHeader } from "@checkfu/ui/compact-page-header"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Mount, Router, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { agentStyles } from "../agent-styles.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { RetryDiscardedNavigation } from "../effect-ui/DraftNavigation.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const AgentForm = Component.lazy("NewAgentForm", () =>
	import("./AgentForm.ts").then(({ AgentForm }) => AgentForm),
)
const CatalogApiKey = Component.lazy("CatalogApiKey", () =>
	import("./CatalogApiKey.ts").then(({ CatalogApiKey }) => CatalogApiKey),
)

const ConnectionEditor = Component.lazy("AgentConnectionEditor", () =>
	import("./AgentConnectionEditor.ts").then(({ AgentConnectionEditor }) => AgentConnectionEditor),
)
const DraftDiscardDialog = Component.lazy("DraftDiscardDialog", () =>
	import("../effect-ui/DraftDiscardDialog.ts").then(({ DraftDiscardDialog }) => DraftDiscardDialog),
)
const Message = UiSchema.TaggedEnum({
	Back: {},
	Created: { id: Schema.String },
	ChangedCreate: { pending: Schema.Boolean },
	ChangedEdit: { pending: Schema.Boolean },
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	Discard: {},
	ResumeNavigation: { attempt: Router.Attempt },
})
const Events = UiSchema.TaggedEnum({ ChangedCreate: { pending: Schema.Boolean } })
type Message = typeof Message.Type

// The form releases its navigation guard when it unmounts.
const ResumeNavigation = Mount.make(
	"dashboard/LeaveNewAgent",
	{ args: { attempt: Router.Attempt } },
	(_element: HTMLElement, { attempt }) => Effect.succeed(Message.ResumeNavigation({ attempt })),
)

export const NewAgent = Html.component({
	name: "NewAgent",
	props: Schema.Struct({
		connection: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
		api: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		pending: Schema.Boolean,
		discard: Schema.NullOr(Router.Attempt),
		leaving: Schema.NullOr(Router.Attempt),
	}),
	message: Message,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({ pending: false, discard: null, leaving: null }),
		update: {
			Back: ($) => $.run(Navigate.make({ href: "/agents" })),
			Created: ($, { id }) => $.run(Navigate.make({ href: `/agents/${encodeURIComponent(id)}` })),
			ChangedCreate: ($, { pending }) => $.emit(Events.ChangedCreate({ pending })),
			ChangedEdit: ($, { pending }) => $.evolve({ pending }),
			ReviewNavigation: ($, { attempt }) => $.evolve({ discard: attempt }),
			KeepEditing: ($) => $.evolve({ discard: null }),
			Discard: ($) =>
				$.model.pending ? $.model : $.evolve({ discard: null, leaving: $.model.discard }),
			ResumeNavigation: ($, { attempt }) =>
				$.run(RetryDiscardedNavigation.make({ attempt }).pipe(Command.asNoop)),
		},
		view: (h, { pending, discard, leaving }) => {
			if (leaving !== null) {
				return h.p
					.attr("role", "status")
					.onMount(ResumeNavigation({ attempt: leaving }))
					.children("Leaving…")
			}
			const { connection, server, api } = h.props
			const Editor = connection === undefined ? AgentForm : ConnectionEditor
			const fallback = (result: { readonly _tag: string }) =>
				h.p
					.attr("role", result._tag === "Failure" ? "alert" : "status")
					.children(result._tag === "Failure" ? "Could not load the editor." : "Loading editor…")
			return h.div.attrs(sx(agentStyles.root)).children(
				PageHeader(h, {
					title: "New agent",
					breadcrumb: [routeLink<Message>(h, "/agents", Message.Back()).children("Agents")],
				}),
				connection === undefined && api !== undefined
					? CatalogApiKey(h, { props: { service: api }, fallback })
					: null,
				Editor(h, {
					key: connection ?? server ?? api ?? "",
					props:
						connection === undefined
							? { current: null, create: true, server, api }
							: { current: null, connection },
					onEmit: {
						Saved: Message.Created,
						Cancelled: () => Message.Back(),
						ChangedCreate: Message.ChangedCreate,
						ChangedEdit: ({ pending }) => Message.ChangedEdit({ pending }),
						ReviewNavigation: Message.ReviewNavigation,
					},
					fallback,
				}),
				discard === null
					? null
					: DraftDiscardDialog(h, {
							props: { resource: "agent", closing: false, pending },
							onEmit: {
								KeepEditing: () => Message.KeepEditing(),
								Discard: () => Message.Discard(),
							},
							fallback,
						}),
			)
		},
	})
	.pipe(Component.provide([RetryDiscardedNavigation.layer]))
