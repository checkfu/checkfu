import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { Provider } from "../model-provider-credentials.ts"
import { ModelCredentialField } from "./ModelCredentialField.ts"
import { addProviderKey } from "./ProviderKeySetup.ts"

const Event = UiSchema.TaggedEnum({
	Changed: { id: Schema.NullOr(Schema.String) },
	Refresh: {},
	Add: {},
	Focused: {},
})

export const AgentModelCredential = Html.component({
	name: "AgentModelCredential",
	props: Schema.Struct({
		selected: Schema.String,
		keys: Schema.Array(
			Schema.Struct({ id: Schema.String, display_name: Schema.String, provider: Provider }),
		),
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
			keys: h.props.keys,
			waiting: h.props.waiting,
			description: h.props.loadFailed
				? "Could not load provider keys."
				: "Select a saved key for the model’s provider.",
			change: (id) => Event.Changed({ id }),
			refresh: Event.Refresh(),
			keyAction: addProviderKey(h, Event.Add())
				.onMount(FocusOnMount({ enabled: h.props.restoreFocus, onlyWhenUnfocused: true }))
				.on("focus", Event.Focused()),
		}),
})
