import { ArtifactAccessLevel } from "@checkfu/sdk/ArtifactAccess"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { artifactDetails } from "../artifact-details-api.ts"
import { styles } from "../artifact-styles.ts"
import { ArtifactVersionKey, LinkReceipt } from "../effect-ui/ArtifactData.ts"
import { AccessSelect } from "./ArtifactShareFields.ts"

const ViewingLink = Component.lazy("ArtifactViewingLinkReceipt", () =>
	import("./ArtifactViewingLink.ts").then(({ ArtifactViewingLink }) => ArtifactViewingLink),
)

const LIFETIMES = [
	{ seconds: 600, label: "10 minutes" },
	{ seconds: 3600, label: "1 hour" },
	{ seconds: 86_400, label: "1 day" },
	{ seconds: 604_800, label: "7 days" },
] as const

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
					: ViewingLink(h, {
							key: JSON.stringify([link.url, link.expires_at]),
							props: link,
							fallback: () => h.p.attr("role", "status").children("Loading viewing link…"),
						}),
			),
	})
	.pipe(Component.provide(CreateLink.layer))
