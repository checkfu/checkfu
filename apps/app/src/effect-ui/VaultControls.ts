import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect } from "effect"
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

const FocusCancel = Mount.make("FocusVaultCancel", {}, (button: HTMLButtonElement) =>
	Effect.sync(() => {
		button.focus()
		return Component.noop
	}),
)

export const ConfirmVaultAction = <M>(
	h: Html.H<M>,
	options: {
		id: string
		label: string
		description: string
		pending: boolean
		confirm: M
		cancel: M
	},
) =>
	Callout(h, "info", [
		h.div
			.attrs(sx(styles.notice))
			.on(
				"keydown",
				({ key, composing }) =>
					key === "Escape" && !composing && !options.pending ? options.cancel : undefined,
				{ preventDefault: true },
			)
			.children(
				h.p.attr("id", options.id).children(options.description),
				h.div
					.attrs(sx(styles.actions))
					.children(
						Button(h, { variant: "destructive", size: "sm" })
							.attr("aria-describedby", options.id)
							.disabled(options.pending)
							.on("click", options.confirm)
							.children(options.label),
						Button(h, { variant: "ghost", size: "sm" })
							.attr("aria-describedby", options.id)
							.disabled(options.pending)
							.on("click", options.cancel)
							.onMount(FocusCancel())
							.children("Cancel"),
					),
			),
	]).attrs({ role: "group", "aria-labelledby": options.id })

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
