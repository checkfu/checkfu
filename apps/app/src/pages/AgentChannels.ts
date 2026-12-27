import { Chip, DataTable } from "@checkfu/ui/collection"
import { Button, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { agentChannelsPath } from "../agent-navigation.ts"
import { registrationLabel } from "../channel-setup.ts"
import { channelEntryArgs, GetChannelEntry, ListAgentChannels } from "../effect-ui/ChannelData.ts"
import { actionLink, Plus, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const AddChannel = Component.lazy("AddChannel", () =>
	import("./AddChannel.ts").then(({ AddChannel }) => AddChannel),
)
const ChannelDetail = Component.lazy("ChannelDetail", () =>
	import("./ChannelDetail.ts").then(({ ChannelDetail }) => ChannelDetail),
)

const styles = stylex.create({
	root: { display: "grid", gap: space.lg },
	row: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: space.sm },
})

class RetryChannels extends Command.Service<RetryChannels>()("dashboard/RetryAgentChannels", {
	args: { agent: Schema.String },
	invalidates: ({ agent }) => [ListAgentChannels.entry({ agent })],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({ Navigate: { href: Schema.String }, Retry: {} })

const loading = <M>(h: Html.H<M>, result: { readonly _tag: string }, label: string) =>
	h.p
		.attr("role", result._tag === "Failure" ? "alert" : "status")
		.children(
			result._tag === "Failure" ? "Could not load this section. Reload to try again." : label,
		)

const ChannelName = Html.component({
	name: "AgentChannelName",
	props: Schema.Struct({ type: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: { entry: { query: GetChannelEntry, args: ({ props }) => channelEntryArgs(props.type) } },
})
	.make({
		init: () => null,
		update: {},
		view: (h) => h.span.children(valueOf(h.queries.entry)?.name ?? h.props.type),
	})
	.pipe(Component.provide(GetChannelEntry.layer))

export const AgentChannels = Html.component({
	name: "AgentChannels",
	props: Schema.Struct({
		agent: Schema.String,
		channel: Schema.optionalKey(Schema.String),
		type: Schema.optionalKey(Schema.String),
		from: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		channels: {
			query: ListAgentChannels,
			args: ({ props }) => (props.channel === undefined ? { agent: props.agent } : undefined),
		},
	},
})
	.make({
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(RetryChannels.make({ agent: $.props.agent })),
		},
		view: (h) => {
			const { agent, channel, type, from } = h.props
			const list = agentChannelsPath(agent, from === undefined ? {} : { from })
			if (channel === "new") {
				return AddChannel(h, {
					key: type ?? "",
					props: {
						agent,
						back: list,
						backLabel: "Channels",
						...(type === undefined ? {} : { source: type }),
					},
					fallback: (result) => loading(h, result, "Loading channel setup…"),
				})
			}
			if (channel !== undefined) {
				return ChannelDetail(h, {
					key: `${agent}:${channel}`,
					props: { agent, id: channel, back: list },
					fallback: (result) => loading(h, result, "Loading channel…"),
				})
			}
			const add = agentChannelsPath(agent, {
				channel: "new",
				...(from === undefined ? {} : { from }),
			})
			const result = valueOf(h.queries.channels)
			const rows = result?.rows
			const failure = errorOf(h.queries.channels)
			return h.section.attrs({ "aria-label": "Channels", ...sx(styles.root) }).children(
				h.div
					.attrs(sx(styles.row))
					.children(
						h.p
							.attrs(sx(ui.hint))
							.children("Chat channels where people message this agent directly."),
						actionLink(h, add, Message.Navigate({ href: add }), "default").children(
							Plus(h),
							"Add channel",
						),
					),
				result?.complete === false
					? h.p
							.attr("role", "status")
							.children("Only part of the workspace was checked. Some channels may be missing.")
					: null,
				failure !== undefined ||
					rows?.some(({ activity }) => activity === "unavailable" || activity === "partial") ||
					result?.complete === false
					? Button(h, { variant: "outline" })
							.disabled(h.queries.channels.waiting)
							.on("click", Message.Retry())
							.children("Try again")
					: null,
				failure !== undefined
					? Callout(h, "error", [failure.message])
					: rows === undefined
						? h.p.attr("role", "status").children("Loading channels…")
						: DataTable(h, {
								label: "Channels",
								rows,
								rowKey: ({ id }) => id,
								empty: result?.complete
									? "This agent is not on any channel yet."
									: "No matching channels in the pages checked.",
								stackOnSmall: true,
								columns: [
									{
										key: "channel",
										heading: "Channel",
										cell: ({ id, type }) => {
											const href = agentChannelsPath(agent, {
												channel: id,
												...(from === undefined ? {} : { from }),
											})
											return routeLink(h, href, Message.Navigate({ href }))
												.attrs(sx(ui.underlined))
												.children(ChannelName(h, { key: id, props: { type } }))
										},
									},
									{
										key: "status",
										heading: "Status",
										cell: ({ registration, stepsLeft, activity }) => {
											const status = registrationLabel(registration?.status, "the vendor", {
												stepsLeft,
												received: activity === "unavailable" ? "unknown" : activity !== "empty",
											})
											return Chip(h, status.label, status.tone)
										},
									},
									{
										key: "activity",
										heading: "Last message",
										cell: ({ activity }) => {
											switch (activity) {
												case "empty":
													return h.span.attrs(sx(ui.hint)).children("No messages yet")
												case "partial":
													return "Latest message unknown"
												case "unavailable":
													return "Activity unavailable"
												default:
													return timeAgo(activity.latest)
											}
										},
									},
								],
							}),
			)
		},
	})
	.pipe(Component.provide([ListAgentChannels.layer, RetryChannels.layer]))
