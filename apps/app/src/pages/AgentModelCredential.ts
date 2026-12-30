import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { Credential } from "../model-provider-credentials.ts"
import { ModelCredentialField } from "./ModelCredentialField.ts"
import { addProviderKey } from "./ProviderKeySetup.ts"

const Event = UiSchema.TaggedEnum({
	Changed: { id: Schema.UndefinedOr(Schema.NullOr(Schema.String)) },
	Refresh: {},
	Add: {},
	Focused: {},
})

export const AgentModelCredential = Html.component({
	name: "AgentModelCredential",
	props: Schema.Struct({
		canAdd: Schema.Boolean,
		selected: Schema.UndefinedOr(Schema.NullOr(Schema.String)),
		creating: Schema.Boolean,
		model: Schema.String,
		keys: Schema.Array(Credential),
		waiting: Schema.Boolean,
		loadFailed: Schema.Boolean,
		restoreFocus: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Event,
	events: Event,
	restore: false,
}).make({
	init: () => null,
	update: {
		Changed: ($, event) => $.emit(event),
		Refresh: ($, event) => $.emit(event),
		Add: ($, event) => $.emit(event),
		Focused: ($, event) => $.emit(event),
	},
	view: (h) =>
		ModelCredentialField(h, {
			id: "agent-model-credential",
			selected: h.props.selected,
			creating: h.props.creating,
			model: h.props.model,
			keys: h.props.keys,
			waiting: h.props.waiting,
			description: h.props.loadFailed
				? "Could not load provider keys."
				: "Select a saved key for the model’s provider.",
			change: (id) => Event.Changed({ id }),
			refresh: Event.Refresh(),
			keyAction: !h.props.canAdd
				? null
				: addProviderKey(h, Event.Add())
						.onMount(FocusOnMount({ enabled: h.props.restoreFocus, onlyWhenUnfocused: true }))
						.on("focus", Event.Focused()),
		}),
})
