import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { styles } from "../artifact-styles.ts"
import { LinkReceipt } from "../effect-ui/ArtifactData.ts"
import { ACCESS_LEVELS, Address } from "./ArtifactShareFields.ts"

const ViewingMessage = UiSchema.TaggedEnum({ CheckExpiry: {}, Expired: {} })
const isExpired = (expiresAt: string) => {
	const deadline = Date.parse(expiresAt)
	return !Number.isFinite(deadline) || Date.now() >= deadline
}

export const ArtifactViewingLink = Html.component({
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
