import { Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"

export const styles = stylex.create({
	root: { display: "contents" },
	section: { display: "flex", flexDirection: "column", gap: space.lg },
	firstCredential: {
		maxWidth: "42rem",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	form: {
		maxWidth: "42rem",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
	fields: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.lg },
	stack: { display: "flex", flexDirection: "column", gap: space.half },
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
	inspectionHeader: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.sm,
	},
	alignEnd: { justifyContent: "end" },
	panel: {
		minWidth: "15rem",
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		textAlign: "left",
	},
	standalone: { alignSelf: "flex-start" },
	disclosure: { cursor: "pointer", width: "fit-content" },
	disclosureGap: { marginBlockEnd: space.lg },
})

export const SecretField = <M>(
	h: Html.H<M>,
	{ id, label, change }: { id: string; label: string; change: (value: boolean) => M },
) =>
	Field(
		h,
		{ id, label, description: "Sent using the credential's rule. Never shown again." },
		(attrs) => [
			Input(h, { style: ui.code })
				.attrs({
					...attrs,
					name: "token",
					type: "password",
					required: "",
					autocomplete: "off",
					spellcheck: "false",
				})
				.on("input", ({ value }) => change(value !== "")),
		],
	)
