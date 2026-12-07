import { Description, DescriptionList } from "@checkfu/ui/collection"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { SessionSnapshot } from "../effect-ui/SessionData.ts"
import { sessionModelId } from "../session-summary.ts"

const Message = UiSchema.TaggedEnum({ Link: { href: Schema.String } })

export const SessionInspectorSummary = Html.component({
	name: "SessionInspectorSummary",
	props: Schema.Struct({ session: SessionSnapshot, environmentName: Schema.NullOr(Schema.String) }),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { session, environmentName } = h.props
		const agentHref = hrefWith(`/agents/${encodeURIComponent(session.agent.id)}`, {
			version: session.agent.version,
		})
		const environmentHref = `/environments/${encodeURIComponent(session.environment_id)}`
		const tokens =
			session.usage.input_tokens +
			session.usage.output_tokens +
			(session.usage.cache_read_input_tokens ?? 0) +
			(session.usage.cache_creation_input_tokens ?? 0)
		const link = (href: string) =>
			routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined))
		return DescriptionList(h, [
			...Description(h, "Agent", [
				link(agentHref).children(`${session.agent.name} v${session.agent.version}`),
			]),
			...Description(h, "Environment", [
				link(environmentHref).children(environmentName ?? "Open environment"),
			]),
			...Description(h, "Model", [sessionModelId(session)]),
			...Description(h, "Tokens", [tokens.toLocaleString()]),
		])
	},
})
