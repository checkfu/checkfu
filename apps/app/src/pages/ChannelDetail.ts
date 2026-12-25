import { inboundChannelsRevoke, inboundChannelsUpdate } from "@checkfu/sdk/fetch"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, ButtonLink, Callout } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { apiRequest, errorMessage } from "../api.ts"
import { fillSteps, registrationLabel } from "../channel-setup.ts"
import {
	AgentChannel,
	channelEntryArgs,
	GetAgentChannel,
	GetChannelEntry,
	LatestDeliveryFailure,
	ListAgentChannels,
	WatchFirstMessage,
} from "../effect-ui/ChannelData.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const FinishChannel = Component.lazy("FinishChannel", () =>
	import("./FinishChannel.ts").then(({ FinishChannel }) => FinishChannel),
)

const ChannelPairing = Component.lazy("ChannelPairing", () =>
	import("./ChannelPairing.ts").then(({ ChannelPairing }) => ChannelPairing),
)

/** How long the page waits for a first message before it stops checking. */
const FIRST_MESSAGE_WAIT = "5 minutes"

const styles = stylex.create({
	page: { display: "grid", gap: space.lg, maxWidth: "48rem" },
	panel: {
		display: "grid",
		gap: space.md,
		padding: space.lg,
		minWidth: 0,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	row: { display: "flex", alignItems: "center", gap: space.sm, flexWrap: "wrap" },
	steps: { display: "grid", gap: space.sm, margin: 0, paddingInlineStart: space.xl },
	code: { overflowWrap: "anywhere" },
	manifest: { maxHeight: "20rem", overflow: "auto", margin: 0 },
	stages: { display: "grid", gap: space.lg, margin: 0, paddingInlineStart: space.xl },
	stage: { display: "grid", gap: space.sm },
})

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	CheckAgain: {},
	StopWaiting: { attempt: Schema.Finite },
	ReviewRevoke: {},
	CancelRevoke: {},
	Retry: {},
	Revoke: {},
	Revoked: {},
	SetUpdates: { updates: AgentChannel.fields.agent_updates },
	Updated: {},
	Failed: { error: Schema.String },
})

const StopWaitingAfter = Mount.make(
	"dashboard/StopWaitingForFirstMessage",
	{ args: { attempt: Schema.Finite } },
	(_, { attempt }) =>
		Effect.sleep(FIRST_MESSAGE_WAIT).pipe(Effect.as(Message.StopWaiting({ attempt }))),
)

class RevokeChannel extends Command.Service<RevokeChannel>()("dashboard/RevokeAgentChannel", {
	args: { id: Schema.String, agent: Schema.String },
	success: Message,
	invalidates: ({ id, agent }) => [
		GetAgentChannel.entry({ id }),
		ListAgentChannels.entry({ agent }),
	],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(inboundChannelsRevoke, { path: { channel_id: id }, signal })
				return Message.Revoked()
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

class SetAgentUpdates extends Command.Service<SetAgentUpdates>()("dashboard/SetAgentUpdates", {
	args: { id: Schema.String, updates: AgentChannel.fields.agent_updates },
	success: Message,
	invalidates: ({ id }) => [GetAgentChannel.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, updates }) =>
		Effect.promise(async (signal) => {
			try {
				await apiRequest(inboundChannelsUpdate, {
					path: { channel_id: id },
					body: { agent_updates: updates },
					signal,
				})
				return Message.Updated()
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

class ReloadChannel extends Command.Service<ReloadChannel>()("dashboard/ReloadAgentChannel", {
	args: { id: Schema.String },
	invalidates: ({ id }) => [GetAgentChannel.entry({ id })],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const UpdatesButton = Html.ref("ChannelDetail.updates", "button")
const revokeConfirmationId = "channel-revoke-confirmation"

export const ChannelDetail = Html.component({
	name: "ChannelDetail",
	props: Schema.Struct({ agent: Schema.String, id: Schema.String, back: Schema.String }),
	model: Schema.Struct({
		attempt: Schema.Finite,
		waiting: Schema.Boolean,
		confirm: Schema.Boolean,
		busy: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		channel: { query: GetAgentChannel, args: ({ props }) => ({ id: props.id }) },
		entry: {
			query: GetChannelEntry,
			args: ({ queries }) => {
				const channel = valueOf(queries.channel)
				return channel === undefined ? undefined : channelEntryArgs(channel.type)
			},
		},
		failure: {
			query: LatestDeliveryFailure,
			args: ({ props, queries }) => {
				const channel = valueOf(queries.channel)
				return channel === undefined || channel.registration?.status === "pending"
					? undefined
					: { id: props.id }
			},
		},
		first: {
			query: WatchFirstMessage,
			args: ({ props, model, queries }) => {
				const channel = valueOf(queries.channel)
				// A pending channel refuses every delivery, so there is no first message to wait for.
				return model.waiting && channel !== undefined && channel.registration?.status !== "pending"
					? { id: props.id, attempt: model.attempt }
					: undefined
			},
		},
	},
})
	.make({
		init: () => ({ attempt: 0, waiting: true, confirm: false, busy: false, error: null }),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			CheckAgain: ($) => $.evolve({ attempt: $.model.attempt + 1, waiting: true }),
			StopWaiting: ($, { attempt }) =>
				attempt === $.model.attempt ? $.evolve({ waiting: false }) : $.model,
			ReviewRevoke: ($) => $.evolve({ confirm: true, error: null }),
			CancelRevoke: ($) => ($.model.busy ? $.model : $.evolve({ confirm: false })),
			Revoke: ($) =>
				$.model.busy || !$.model.confirm
					? $.model
					: $.evolve({ busy: true, error: null }).run(
							RevokeChannel.make({ id: $.props.id, agent: $.props.agent }),
						),
			Retry: ($) => $.run(ReloadChannel.make({ id: $.props.id })),
			Revoked: ($) => $.run(Navigate.make({ href: $.props.back, replace: true })),
			SetUpdates: ($, { updates }) =>
				$.model.busy
					? $.model
					: $.evolve({ busy: true, error: null }).run(
							SetAgentUpdates.make({ id: $.props.id, updates }),
						),
			Updated: ($) =>
				$.evolve({ busy: false }).run(HtmlCommand.focus(UpdatesButton, () => Component.noop)),
			Failed: ($, { error }) => {
				const failed = $.evolve({ busy: false, confirm: false, error })
				return $.model.confirm
					? failed
					: failed.run(HtmlCommand.focus(UpdatesButton, () => Component.noop))
			},
		},
		view: (h, model) => {
			const { back } = h.props
			const channel = valueOf(h.queries.channel)
			const vendor = valueOf(h.queries.entry)?.name ?? channel?.type ?? "the vendor"
			const breadcrumb = [routeLink(h, back, Message.Navigate({ href: back })).children("Channels")]
			if (channel === undefined) {
				const failure = errorOf(h.queries.channel)
				return failure === undefined
					? h.section
							.attrs(sx(styles.page))
							.children(
								PageHeader(h, { title: "Channel", breadcrumb }),
								h.p.attr("role", "status").children("Loading channel…"),
							)
					: loadFailure<typeof Message.Type>(h, {
							resource: "Channel",
							error: failure,
							list: { href: back, label: "Channels", open: Message.Navigate({ href: back }) },
							retry: Message.Retry(),
						})
			}
			const steps = fillSteps(channel.setup?.steps ?? [], channel.receiver_url)
			const found = valueOf(h.queries.first)
			const registration = registrationLabel(channel.registration?.status, vendor, {
				stepsLeft: steps.length > 0,
				received: found !== undefined && found !== null,
			})
			const failure = valueOf(h.queries.failure)
			const values = Object.entries(channel.setup?.values ?? {}).filter(
				([key]) => key !== "receiver_url",
			)
			const manifest = channel.setup?.manifest
			const pending = channel.registration?.status === "pending"
			return h.section.attrs(sx(styles.page)).children(
				PageHeader(h, {
					title: `${vendor} channel`,
					id: channel.id,
					breadcrumb,
					accessory: [Chip(h, registration.label, registration.tone)],
					actions: [
						Button(h, { size: "sm", variant: "ghost" })
							.attrs({
								"aria-expanded": model.confirm ? "true" : "false",
								"aria-controls": model.confirm ? revokeConfirmationId : undefined,
							})
							.disabled(model.busy || model.confirm)
							.on("click", Message.ReviewRevoke())
							.children("Revoke"),
					],
				}),
				model.confirm
					? ConfirmAction(h, {
							id: revokeConfirmationId,
							label: model.busy ? "Revoking…" : "Revoke channel",
							description: `Revoke this ${vendor} channel? The agent stops answering on it.`,
							pending: model.busy,
							confirm: Message.Revoke(),
							cancel: Message.CancelRevoke(),
						})
					: null,
				model.error === null ? null : Callout(h, "error", [model.error]),
				channel.registration?.status === "failed" && channel.registration.detail !== undefined
					? Callout(h, "error", [channel.registration.detail])
					: null,
				pending
					? pendingSetup(h, channel, vendor, valueOf(h.queries.entry)?.channel?.credential)
					: firstMessage(h, model, found, errorOf(h.queries.first)?.message),
				failure === undefined || failure === null
					? null
					: Callout(h, "error", [
							`The last delivery failed${failure.why === undefined ? "" : `: ${failure.why}`}. `,
							h.time.attr("datetime", failure.created_at).children(timeAgo(failure.created_at)),
						]),
				pending ? null : agentUpdates(h, channel, model.busy || model.confirm),
				channel.receiver_url === undefined
					? null
					: h.div.attrs(sx(styles.panel)).children(
							h.h2.attrs(sx(ui.label)).children("Receiver URL"),
							h.div.attrs(sx(styles.row)).children(
								h.code.attrs(sx(ui.codeSmall, styles.code)).children(channel.receiver_url),
								CopyButton(h, {
									key: "receiver",
									props: { value: channel.receiver_url, label: "Copy receiver URL" },
								}),
							),
						),
				pending
					? null
					: steps.length === 0
						? h.p
								.attrs(sx(ui.hint))
								.children(`Nothing is left to do at ${vendor}. Message the bot to try it.`)
						: h.div.attrs({ "aria-labelledby": "channel-steps", ...sx(styles.panel) }).children(
								h.h2
									.attr("id", "channel-steps")
									.attrs(sx(ui.label))
									.children(`Still to do at ${vendor}`),
								manifest === undefined
									? null
									: h.div.attrs(sx(styles.row)).children(
											manifest.create_url === undefined
												? null
												: ButtonLink(h, manifest.create_url, { size: "sm" })
														.attrs({ target: "_blank", rel: "noopener noreferrer" })
														.children(`Open in ${vendor}`),
											h.span.attrs(sx(ui.hint)).children("App manifest"),
											CopyButton(h, {
												key: "manifest",
												props: { value: manifest.body, label: "Copy app manifest" },
											}),
										),
								manifest === undefined
									? null
									: h.details.children(
											h.summary.attrs(sx(ui.hint)).children("Show the app manifest"),
											h.pre.attrs(sx(ui.codeSmall, styles.manifest)).children(manifest.body),
										),
								h.ol
									.attrs(sx(styles.steps, ui.body))
									.children(steps.map((step, index) => h.li.key(String(index)).children(step))),
								values.length === 0
									? null
									: DescriptionList(
											h,
											values.flatMap(([key, value]) =>
												Description(h, key, [
													h.code.attrs(sx(ui.codeSmall, styles.code)).children(value),
													CopyButton(h, {
														key: `value-${key}`,
														props: { value, label: `Copy ${key}` },
													}),
												]),
											),
										),
							),
				!pending && !channel.own_vaults && valueOf(h.queries.entry)?.channel?.pairing_codes === true
					? ChannelPairing(h, {
							key: `pairing-${channel.id}`,
							props: { id: channel.id, vendor },
							fallback: (result) => loadingPart(h, result, "pairing panel"),
						})
					: null,
			)
		},
	})
	.pipe(
		Component.provide([
			GetAgentChannel.layer,
			GetChannelEntry.layer,
			LatestDeliveryFailure.layer,
			WatchFirstMessage.layer,
			ReloadChannel.layer,
			RevokeChannel.layer,
			SetAgentUpdates.layer,
		]),
	)

/** What open conversations run once the agent has a newer version, and the last one that could not move there. */
function agentUpdates(h: Html.H<typeof Message.Type>, channel: AgentChannel, busy: boolean) {
	const follows = channel.agent_updates === "follow"
	// The service keeps the last refusal, but a channel that keeps its versions asks no conversation to move.
	const refused = follows ? channel.refused_agent_update : undefined
	const href = `/sessions/${encodeURIComponent(refused?.session_id ?? "")}`
	return h.div.attrs({ "aria-labelledby": "channel-updates", ...sx(styles.panel) }).children(
		h.h2.attr("id", "channel-updates").attrs(sx(ui.label)).children("Agent versions"),
		h.p
			.attrs(sx(ui.hint))
			.children(
				follows
					? "Open conversations move to the agent's current version before their next message."
					: "Open conversations stay on the version they started with. New ones start on the current version.",
			),
		refused === undefined
			? null
			: Callout(h, "error", [
					`A conversation could not move. ${refused.message} `,
					routeLink(h, href, Message.Navigate({ href }))
						.attrs(sx(ui.underlined))
						.children("Open session"),
				]),
		h.div
			.key("change")
			.attrs(sx(styles.row))
			.children(
				Button(h, { size: "sm", variant: "outline" })
					.ref(UpdatesButton)
					.disabled(busy)
					.on("click", Message.SetUpdates({ updates: follows ? "keep" : "follow" }))
					.children(follows ? "Keep open conversations on their version" : "Follow the agent"),
			),
	)
}

/** The three steps that make a pending channel's app and finish the channel with it. */
function pendingSetup(
	h: Html.H<typeof Message.Type>,
	channel: AgentChannel,
	vendor: string,
	credential: string | undefined,
) {
	const manifest = channel.setup?.manifest
	return h.div.attrs({ "aria-labelledby": "channel-pending", ...sx(styles.panel) }).children(
		h.h2.attr("id", "channel-pending").attrs(sx(ui.label)).children(`Set up the ${vendor} app`),
		channel.registration?.detail === undefined
			? null
			: h.p.attrs(sx(ui.hint)).children(channel.registration.detail),
		h.ol.attrs(sx(styles.stages, ui.body)).children(
			h.li
				.key("create")
				.attrs(sx(styles.stage))
				.children(
					h.h3.attrs(sx(ui.label)).children("Create the app"),
					h.p
						.attrs(sx(ui.hint))
						.children(
							`The app manifest has the app's name, permissions and this channel's address already filled in.`,
						),
					manifest === undefined
						? null
						: h.div.attrs(sx(styles.row)).children(
								manifest.create_url === undefined
									? null
									: ButtonLink(h, manifest.create_url, { size: "sm" })
											.attrs({ target: "_blank", rel: "noopener noreferrer" })
											.children(`Create the app in ${vendor}`),
								CopyButton(h, {
									key: "pending-manifest",
									props: { value: manifest.body, label: "Copy manifest" },
								}),
							),
					manifest === undefined
						? null
						: h.details.children(
								h.summary.attrs(sx(ui.hint)).children("Show the app manifest"),
								h.pre.attrs(sx(ui.codeSmall, styles.manifest)).children(manifest.body),
							),
				),
			h.li
				.key("install")
				.attrs(sx(styles.stage))
				.children(
					h.h3.attrs(sx(ui.label)).children("Install it to your workspace"),
					h.p
						.attrs(sx(ui.hint))
						.children(
							`In ${vendor}, install the app to your workspace, then copy its bot token and its signing secret.`,
						),
				),
			h.li
				.key("finish")
				.attrs(sx(styles.stage))
				.children(
					h.h3.attrs(sx(ui.label)).children("Finish"),
					credential === undefined
						? h.p.attr("role", "status").children("Loading…")
						: FinishChannel(h, {
								key: channel.id,
								props: {
									id: channel.id,
									agent: channel.agent_id,
									source: channel.type,
									vendor,
									credential,
								},
								fallback: (result) => loadingPart(h, result, "channel setup"),
							}),
				),
		),
	)
}

function firstMessage(
	h: Html.H<typeof Message.Type>,
	model: { readonly attempt: number; readonly waiting: boolean },
	found: { readonly session_id: string } | null | undefined,
	failure: string | undefined,
) {
	const checkAgain = (label: string) =>
		Button(h, { size: "sm", variant: "outline" }).on("click", Message.CheckAgain()).children(label)
	if (found !== undefined && found !== null) {
		const href = `/sessions/${encodeURIComponent(found.session_id)}`
		return h.div
			.attrs(sx(styles.row))
			.attr("role", "status")
			.children(
				Chip(h, "Connected — first message received", "green"),
				routeLink(h, href, Message.Navigate({ href }))
					.attrs(sx(ui.underlined, ui.body))
					.children("Open session"),
			)
	}
	if (!model.waiting) {
		return h.div
			.attrs(sx(styles.row))
			.attr("role", "status")
			.children(
				h.span.attrs(sx(ui.hint)).children("Stopped waiting for a first message."),
				checkAgain("Check again"),
			)
	}
	return h.div
		.key(`waiting-${model.attempt}`)
		.attrs(sx(styles.row))
		.attr("role", "status")
		.onMount(StopWaitingAfter({ attempt: model.attempt }))
		.children(
			failure === undefined
				? Chip(h, "Waiting for the first message…", "blue", true)
				: h.span.attrs(sx(ui.error, ui.body)).children(failure),
			h.span
				.attrs(sx(ui.hint))
				.children("Send the bot a message; this page checks every few seconds."),
			checkAgain("Check now"),
		)
}
