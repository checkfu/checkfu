import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import type { Receipt } from "./VaultData.ts"

export const styles = stylex.create({
	root: { display: "contents" },
	section: { display: "flex", flexDirection: "column", gap: space.lg },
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
	alignEnd: { justifyContent: "end" },
	panel: {
		minWidth: "15rem",
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		textAlign: "left",
	},
	notice: { maxWidth: "42rem", display: "flex", flexDirection: "column", gap: space.md },
	standalone: { alignSelf: "flex-start" },
})

export const ReceiptNotice = <M>(h: Html.H<M>, receipt: Receipt, checking: boolean, check: M) =>
	Callout(h, "info", [
		h.div.attrs(sx(styles.notice)).children(
			h.p
				.attr("role", "status")
				.children(
					"Change accepted for ",
					h.code.attrs(sx(ui.breakAnywhere)).children(receipt.observation.id),
					". ",
					receipt.signedOut
						? "Sign in again before checking this change."
						: "The change is not visible yet.",
				),
			h.div.attrs(sx(styles.actions)).children(
				Button(h, { size: "sm", variant: "outline" })
					.disabled(checking)
					.on("click", check)
					.children(checking ? "Checking…" : "Check change"),
				receipt.signedOut
					? h.a
							.attrs({
								href: "/sign-in",
								target: "_blank",
								rel: "noopener noreferrer",
								...sx(ui.underlined),
							})
							.children("Sign in (new tab)")
					: null,
			),
		),
	])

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
