import { Button, Field, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import type { NetworkingDraft } from "../environment-draft.ts"

const styles = stylex.create({
	fields: { display: "flex", flexDirection: "column", gap: space.md, minWidth: 0 },
	row: { display: "flex", alignItems: "flex-start", gap: space.md },
})

export function NetworkAccess<M>(
	h: Html.H<M>,
	id: string,
	mode: NetworkingDraft["type"],
	limited: boolean,
	change: (type: NetworkingDraft["type"]) => M,
) {
	return Field(
		h,
		{
			id,
			label: "Network access",
			...(limited
				? {
						description:
							mode === "limited"
								? "This deployment requires limited network access for managed machines."
								: "Choose Limited before changing the machine setup.",
					}
				: {}),
		},
		(attrs) => [
			Select(h)
				.attrs(attrs)
				.value(mode)
				.disabled(limited && mode === "limited")
				.on("change", ({ value }) =>
					change(limited || value === "limited" ? "limited" : "unrestricted"),
				)
				.children(
					!limited
						? h.option.attr("value", "unrestricted").children("Unrestricted (default)")
						: mode === "unrestricted"
							? h.option
									.attrs({ value: "unrestricted", disabled: "" })
									.children("Unrestricted (current)")
							: null,
					h.option.attr("value", "limited").children("Limited"),
				),
		],
	)
}

export function EnvironmentHostFields<M>(
	h: Html.H<M>,
	{
		id,
		hosts,
		change,
	}: {
		readonly id: string
		readonly hosts: NetworkingDraft["hosts"]
		readonly change: (hosts: NetworkingDraft["hosts"]) => M
	},
) {
	const nextKey = hosts.reduce((next, { key }) => Math.max(next, key + 1), 0)
	const replace = (key: number, text: string) => {
		const [value = "", ...extra] = text
			.split(/\r\n?|\n/u)
			.map((host) => host.trim())
			.filter(Boolean)
		return change(
			hosts.flatMap((host) =>
				host.key === key
					? [{ key, value }, ...extra.map((value, index) => ({ key: nextKey + index, value }))]
					: [host],
			),
		)
	}
	const hint = `${id}-hint`
	return h.fieldset.attrs(sx(styles.fields)).children(
		h.legend.attrs(sx(ui.label)).children("Allowed hosts"),
		h.p
			.attrs({ id: hint, ...sx(ui.controlHint) })
			.children(
				"Hosts match exactly. Paste one hostname or IP address per line, with a port if needed.",
			),
		hosts.map(({ key, value }, index) =>
			h.div
				.key(String(key))
				.attrs(sx(styles.row))
				.children(
					Textarea(h, { style: ui.code })
						.attrs({
							"aria-label": `Allowed host ${index + 1}`,
							"aria-describedby": hint,
							autocapitalize: "off",
							spellcheck: "false",
							rows: "1",
						})
						.value(value)
						.on("input", ({ value }) => replace(key, value)),
					Button(h, { size: "sm", variant: "outline" })
						.attr("aria-label", `Remove allowed host ${index + 1}`)
						.on("click", () => change(hosts.filter((host) => host.key !== key)))
						.children("Remove"),
				),
		),
		Button(h, { size: "sm", variant: "outline" })
			.on("click", () => change([...hosts, { key: nextKey, value: "" }]))
			.children("Add host"),
	)
}
