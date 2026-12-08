import type { ArtifactAccessLevel } from "@checkfu/sdk/ArtifactAccess"
import { CopyButton } from "@checkfu/ui/clipboard"
import { ButtonLink, Field, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import type { Html } from "effect/ui/html"
import { styles } from "../artifact-styles.ts"
import { webUrl } from "../artifact-view.ts"

export const ACCESS_LEVELS = [
	{ value: "view", label: "Files only" },
	{ value: "read", label: "Allow data reads" },
	{ value: "write", label: "Allow data writes" },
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
