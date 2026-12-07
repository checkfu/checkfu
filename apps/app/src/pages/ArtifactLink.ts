import { ArtifactAccessLevel } from "@checkfu/sdk/ArtifactAccess"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, ButtonLink, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { errorMessage } from "../api.ts"
import { artifactDetails } from "../artifact-details-api.ts"
import { styles } from "../artifact-styles.ts"
import { webUrl } from "../artifact-view.ts"
import { ArtifactVersionKey, LinkReceipt } from "../effect-ui/ArtifactData.ts"

export const ACCESS_LEVELS = [
	{ value: "view", label: "Files only" },
	{ value: "read", label: "Allow data reads" },
	{ value: "write", label: "Allow data writes" },
] as const

const LIFETIMES = [
	{ seconds: 600, label: "10 minutes" },
	{ seconds: 3600, label: "1 hour" },
	{ seconds: 86_400, label: "1 day" },
	{ seconds: 604_800, label: "7 days" },
] as const

export function AccessSelect<M>(
	h: Html.H<M>,
	id: string,
	label: string,
	access: ArtifactAccessLevel,
	disabled: boolean,
	change: (value: ArtifactAccessLevel) => M,
) {
	return Field(h, { id, label, style: styles.accessField }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(access)
			.disabled(disabled)
			.on("change", ({ value }) => {
				const selected = ACCESS_LEVELS.find((level) => level.value === value)
				return selected === undefined ? undefined : change(selected.value)
			})
			.children(
				ACCESS_LEVELS.map(({ value, label }) =>
					h.option.key(value).attr("value", value).children(label),
				),
			),
	])
}

export function Address<M>(h: Html.H<M>, url: string, onExpired?: () => M | undefined) {
	const href = webUrl(url)
	const link =
		href === undefined
			? null
			: ButtonLink(h, href, { variant: "outline" }).attrs({
					target: "_blank",
					rel: "noopener noreferrer",
				})
	return h.div
		.attrs(sx(styles.row))
		.children(
			h.div
				.attrs(sx(styles.addressBox))
				.children(
					h.span.attrs({ title: url, ...sx(styles.shrinkable) }).children(url),
					CopyButton(h, { key: url, props: { value: url, label: "Copy link" } }),
				),
			link === null
				? null
				: (onExpired === undefined
						? link
						: link.on("click", onExpired, { preventDefault: true })
					).children("Open"),
		)
}

const ViewingMessage = UiSchema.TaggedEnum({ CheckExpiry: {}, Expired: {} })
const isExpired = (expiresAt: string) => {
	const deadline = Date.parse(expiresAt)
	return !Number.isFinite(deadline) || Date.now() >= deadline
}

const ViewingLink = Html.component({
	name: "ArtifactViewingLink",
	props: LinkReceipt,
	model: Schema.Boolean,
	message: ViewingMessage,
	restore: false,
}).make({
	init: ({ props }) => isExpired(props.expires_at),
	update: {
		CheckExpiry: ($) => isExpired($.props.expires_at),
		Expired: () => true,
	},
	subscriptions: ({ props, model }) =>
		model
			? []
			: [
					Subscription.make("expires", props.expires_at, () =>
						Stream.fromEffect(
							Effect.sleep(Math.max(0, Date.parse(props.expires_at) - Date.now())).pipe(
								Effect.as(ViewingMessage.Expired()),
							),
						),
					),
					HtmlSubscription.onWindow("focus", ViewingMessage.CheckExpiry()),
					HtmlSubscription.onVisibility(() => ViewingMessage.CheckExpiry()),
				],
	view: (h, expired) => {
		const { url, version, expires_at, access } = h.props
		return h.div
			.attrs(sx(styles.stack))
			.children(
				expired
					? null
					: Address(h, url, () => (isExpired(expires_at) ? ViewingMessage.Expired() : undefined)),
				h.p
					.attrs({ role: "status", ...sx(ui.caption) })
					.children(
						expired
							? `Viewing link for v${version} expired.`
							: [
									`Link ready for v${version} · Expires `,
									h.time
										.attr("datetime", expires_at)
										.children(new Date(expires_at).toLocaleString()),
									" · ",
									ACCESS_LEVELS.find((level) => level.value === access)?.label,
								],
					),
			)
	},
})

const Message = UiSchema.TaggedEnum({
	ChangedLifetime: { seconds: Schema.Finite },
	ChangedAccess: { access: ArtifactAccessLevel },
	Create: {},
	Created: { link: LinkReceipt },
	Failed: { error: Schema.String },
})
const LinkDraft = Schema.Struct({ seconds: Schema.Finite, access: ArtifactAccessLevel })

class CreateLink extends Command.Service<CreateLink>()("dashboard/CreateArtifactLink", {
	args: { ...ArtifactVersionKey.fields, ...LinkDraft.fields },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, version, seconds, access }) =>
		Effect.promise(async () => {
			try {
				return Message.Created({
					link: await artifactDetails.link(id, version, { expires_in: seconds, access }),
				})
			} catch (error) {
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

export const ArtifactLink = Html.component({
	name: "CreateArtifactViewingLink",
	props: ArtifactVersionKey,
	model: Schema.Struct({
		...LinkDraft.fields,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
		link: Schema.NullOr(LinkReceipt),
	}),
	message: Message,
	restore: false,
})
	.make({
		init: () => ({ seconds: 3600, access: "view", pending: false, error: null, link: null }),
		update: {
			ChangedLifetime: ($, { seconds }) =>
				LIFETIMES.some((lifetime) => lifetime.seconds === seconds)
					? $.evolve({ seconds })
					: $.model,
			ChangedAccess: ($, { access }) => ($.model.pending ? $.model : $.evolve({ access })),
			Create: ($) =>
				$.model.pending
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							CreateLink.make({
								...$.props,
								seconds: $.model.seconds,
								access: $.model.access,
							}),
						),
			Created: ($, { link }) => $.evolve({ link, pending: false }),
			Failed: ($, { error }) => $.evolve({ error, pending: false }),
		},
		view: (h, { seconds, access, pending, error, link }) =>
			h.section.attrs(sx(styles.section)).children(
				h.div
					.attrs(sx(styles.sectionHeading))
					.children(
						h.h2.attrs(sx(ui.label)).children("Viewing link"),
						h.p
							.attrs(sx(ui.controlHint))
							.children(
								`Anyone with the link can open v${h.props.version} until it expires. Each collection applies its visitor permissions.`,
							),
					),
				h.div.attrs(sx(styles.form)).children(
					Field(
						h,
						{ id: "artifact-link-lifetime", label: "Expires after", style: styles.lifetimeField },
						(attrs) => [
							Select(h)
								.attrs(attrs)
								.value(String(seconds))
								.on("change", ({ value }) => Message.ChangedLifetime({ seconds: Number(value) }))
								.children(
									LIFETIMES.map(({ seconds, label }) =>
										h.option.key(String(seconds)).attr("value", String(seconds)).children(label),
									),
								),
						],
					),
					AccessSelect(h, "artifact-link-access", "Link data access", access, pending, (access) =>
						Message.ChangedAccess({ access }),
					),
					Button(h, { variant: "outline" })
						.disabled(pending)
						.on("click", Message.Create())
						.children("Create link"),
				),
				error === null ? null : Callout(h, "error", [error]),
				link === null
					? null
					: ViewingLink(h, { key: JSON.stringify([link.url, link.expires_at]), props: link }),
			),
	})
	.pipe(Component.provide(CreateLink.layer))
