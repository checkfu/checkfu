import { IMAGE_MEDIA_TYPES, MAX_MESSAGE_IMAGES } from "@checkfu/sdk/Limits"
import { Button, Field } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { readSessionImages } from "../effect-ui/ReadSessionImages.ts"
import { SessionImageDraft, SessionImageRead } from "../effect-ui/SessionImages.ts"

const styles = stylex.create({
	picker: { maxWidth: "100%" },
	drafts: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.xs,
		listStyle: "none",
		padding: 0,
		margin: 0,
	},
})
const Message = UiSchema.TaggedEnum({
	Pick: { files: Schema.Array(Schema.instanceOf(File)) },
	Read: { result: SessionImageRead },
	Remove: { index: Schema.Int },
})
const Changed = UiSchema.TaggedEnum({
	Changed: { images: Schema.Array(SessionImageDraft), reading: Schema.Boolean },
})
class ReadImages extends Command.Service<ReadImages>()("dashboard/ReadSessionImages", {
	args: {
		files: Schema.Array(Schema.instanceOf(File)),
		text: Schema.String,
		images: Schema.Array(SessionImageDraft),
	},
	success: SessionImageRead,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(({ files, text, images }) =>
		Effect.promise(async (signal) => {
			try {
				return await readSessionImages(files, text, images, signal)
			} catch {
				return { images: [], error: "Could not read the images. Choose them again." }
			}
		}),
	)
}

export const SessionImagePicker = Html.component({
	name: "SessionImagePicker",
	props: Schema.Struct({
		images: Schema.Array(SessionImageDraft),
		text: Schema.String,
		disabled: Schema.Boolean,
	}),
	model: Schema.Struct({ reading: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
	message: Message,
	events: Changed,
	restore: false,
})
	.make({
		init: () => ({ reading: false, error: null }),
		update: {
			Pick: ($, { files }) => {
				const { images, text, disabled } = $.props
				if (disabled || $.model.reading || files.length === 0) {
					return $.model
				}
				return $.evolve({ reading: true, error: null })
					.emit(Changed.Changed({ images, reading: true }))
					.run(
						Command.map(ReadImages.make({ files, images, text }), (result) =>
							Message.Read({ result }),
						),
					)
			},
			Read: ($, { result }) =>
				$.evolve({ reading: false, error: result.error }).emit(
					Changed.Changed({ images: [...$.props.images, ...result.images], reading: false }),
				),
			Remove: ($, { index }) =>
				$.props.disabled || $.model.reading
					? $.model
					: $.evolve({ error: null }).emit(
							Changed.Changed({
								images: $.props.images.filter((_, i) => i !== index),
								reading: false,
							}),
						),
		},
		view: (h, model) => {
			const disabled = h.props.disabled || model.reading
			return h.div.children(
				Field(
					h,
					{
						id: "session-message-images",
						label: "Choose image files",
						...(model.error === null ? {} : { error: model.error }),
					},
					(attrs) => [
						h.input
							.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
							.attrs({
								...attrs,
								...sx(styles.picker),
								type: "file",
								accept: IMAGE_MEDIA_TYPES.join(","),
								multiple: "",
							})
							.value("")
							.disabled(disabled || h.props.images.length >= MAX_MESSAGE_IMAGES)
							.on("change", ({ files }) => Message.Pick({ files: Array.from(files) })),
					],
				),
				model.reading ? h.p.attr("role", "status").children("Reading images…") : null,
				h.props.images.length === 0
					? null
					: h.ul
							.attrs(sx(styles.drafts))
							.children(
								h.props.images.map(({ name }, index) =>
									h.li
										.key(`${index}:${name}`)
										.children(
											Button(h, { type: "button", variant: "outline", size: "sm" })
												.attr("aria-label", `Remove ${name}`)
												.disabled(disabled)
												.on("click", Message.Remove({ index }))
												.children(name, " ×"),
										),
								),
							),
			)
		},
	})
	.pipe(Component.provide([ReadImages.layer]))
