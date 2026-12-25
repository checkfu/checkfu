import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { GetRunningExperiment } from "../effect-ui/AgentExperimentRead.ts"
import { GetAgent } from "../effect-ui/AgentReads.ts"
import { Automation } from "../effect-ui/AutomationData.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { GetWorkspaceEnvironment } from "../effect-ui/WorkspaceData.ts"
import { valueOf } from "../effect-ui/query-result.ts"

const Event = UiSchema.TaggedEnum({
	Link: { href: Schema.String },
	Repin: { version: Schema.Finite },
})

export const AutomationDefaults = Html.component({
	name: "AutomationDefaults",
	props: Schema.Struct({
		agent: Automation.fields.agent,
		agentName: Schema.NullOr(Schema.String),
		environment_id: Automation.fields.environment_id,
		archived: Schema.Boolean,
		busy: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Event,
	events: Event,
	restore: false,
	queries: {
		head: {
			query: GetAgent,
			args: ({ props }) =>
				props.archived || props.agent === null ? undefined : { id: props.agent.id },
			dropPrevious: true,
		},
		experiment: {
			query: GetRunningExperiment,
			args: ({ props: { agent }, queries }) => {
				const head = valueOf(queries.head)
				return agent !== null &&
					agent.profile === undefined &&
					head?.archived_at === null &&
					head.version > agent.version
					? { id: agent.id }
					: undefined
			},
			dropPrevious: true,
		},
		environment: {
			query: GetWorkspaceEnvironment,
			args: ({ props }) =>
				props.environment_id === null ? undefined : { id: props.environment_id },
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: ($, event) => $.emit(event),
		view: (h) => {
			const { agent, agentName, environment_id, busy } = h.props
			const head = valueOf(h.queries.head)
			const experiment = valueOf(h.queries.experiment)
			// A candidate waits for its decision, so an Automation is offered the baseline.
			const newest = experiment === undefined ? undefined : (experiment?.baseline ?? head?.version)
			const environment = valueOf(h.queries.environment)
			const link = (href: string, name: string) =>
				routeLink(h, href, Event.Link({ href })).attrs(sx(ui.link)).children(name)
			return DescriptionList(h, [
				...(agent === null
					? []
					: Description(h, "Default Agent", [
							link(
								hrefWith(`/agents/${encodeURIComponent(agent.id)}`, { version: agent.version }),
								agentName ?? shortId(agent.id),
							),
							" ",
							h.span
								.attrs(sx(ui.muted))
								.children(
									agent.profile === undefined
										? `pinned to v${agent.version}`
										: `profile ${agent.profile} · v${agent.version} when saved`,
								),
							agent.profile === undefined &&
							head?.archived_at === null &&
							newest !== undefined &&
							newest > agent.version
								? Button(h, { size: "sm", variant: "outline" })
										.disabled(busy)
										.on("click", Event.Repin({ version: newest }))
										.children(`Use v${newest}`)
								: null,
						])),
				...(environment_id === null
					? []
					: Description(h, "Default Environment", [
							link(
								`/environments/${encodeURIComponent(environment_id)}`,
								environment?.name ?? shortId(environment_id),
							),
						])),
			])
		},
	})
	.pipe(
		Component.provide([GetAgent.layer, GetRunningExperiment.layer, GetWorkspaceEnvironment.layer]),
	)
