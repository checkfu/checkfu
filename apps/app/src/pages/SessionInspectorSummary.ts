import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { SessionSnapshot } from "../effect-ui/SessionData.ts"
import { sessionPath } from "../session-navigation.ts"
import { machineLabel, serviceLabel, sessionModelId } from "../session-summary.ts"

const wide = "@media (min-width: 62rem)"
const styles = stylex.create({
	facts: {
		display: "grid",
		gridTemplateColumns: {
			default: "repeat(2, minmax(0, 1fr))",
			[wide]: "repeat(4, minmax(0, 1fr))",
		},
		gap: space.lg,
		margin: 0,
		padding: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
	},
	term: { color: color.mutedText, fontSize: font.xs },
	value: { margin: 0, fontSize: font.control, fontWeight: 500, overflowWrap: "anywhere" },
	pair: { minWidth: 0, display: "grid", alignContent: "start", rowGap: space.half },
})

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
		const parentId = session.metadata["parent_session_id"]
		const tokens =
			session.usage.input_tokens +
			session.usage.output_tokens +
			(session.usage.cache_read_input_tokens ?? 0) +
			(session.usage.cache_creation_input_tokens ?? 0)
		const link = (href: string) =>
			routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined))
		return h.dl.attrs({ "aria-label": "Session summary", ...sx(styles.facts) }).children(
			(
				[
					["Agent", link(agentHref).children(`${session.agent.name} v${session.agent.version}`)],
					["Environment", link(environmentHref).children(environmentName ?? "Open environment")],
					["Model", sessionModelId(session)],
					["Tokens", tokens.toLocaleString()],
					...(session.machine === undefined
						? []
						: [["Machine", machineLabel(session.machine)] as const]),
					...(session.services === undefined
						? []
						: [
								[
									"Services",
									session.services.map((service) =>
										h.div.key(service.name).children(serviceLabel(service)),
									),
								] as const,
							]),
					...(parentId === undefined
						? []
						: [
								["Started by", link(sessionPath(parentId, {})).children("Parent session")] as const,
							]),
				] as const
			).map(([label, value]) =>
				h.div
					.key(label)
					.attrs(sx(styles.pair))
					.children(
						h.dt.attrs(sx(styles.term)).children(label),
						h.dd.attrs(sx(styles.value)).children(value),
					),
			),
		)
	},
})
